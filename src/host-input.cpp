#include "host-input.h"
#include <algorithm>
#include <iostream>
#include <sstream>
#include <stdexcept>
#if defined(_WIN32)
#include <windows.h>
#include <array>
#include <atomic>
#include <condition_variable>
#include <deque>
#include <exception>
#include <mutex>
#include <optional>
#include <thread>
#include <vector>
#endif

namespace RachanaAudio {
// Commands that can run while the main thread is inside a native modal loop, for example while the user moves the plugin window or holds a plugin menu open.
// Commands that open, close, load or reset wait until that loop ends.
bool isNestedSafeHostCommand(const std::string& line) {
    std::istringstream command(line);
    std::string operation, action, extra; command >> operation;
    if (operation == "render" || operation == "save" || operation == "parameters" || operation == "parameter" || operation == "parameter-conversion" || operation == "pitch-capabilities" || operation == "midi-controllers" || operation == "recording-config" || operation == "recording-gesture" || operation == "recording-drain") return true;
    return operation == "editor" && command >> action && action == "status" && !(command >> extra);
}
#if defined(_WIN32)
void pumpHostMessages() {
    MSG message {};
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) { TranslateMessage(&message); DispatchMessageW(&message); }
}
// Windows runs its own message loop while the user moves or resizes a window or holds a menu open. Our command loop then does not run.
// That modal loop still dispatches messages posted to a window, so the reader posts a wake message to a message-only window and its procedure serves the commands.
constexpr UINT hostInputWakeMessage = WM_APP + 1;
class WindowsHostInput {
public:
    WindowsHostInput() {
        this->ready = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!this->ready) throw std::runtime_error("Cannot start plugin input. Reopen the plugin and try again.");
        const auto instance = GetModuleHandleW(nullptr);
        WNDCLASSW definition {}; definition.lpfnWndProc = wakeProcedure; definition.hInstance = instance; definition.lpszClassName = L"RachanaHostInputWake";
        RegisterClassW(&definition);
        this->wakeWindow = CreateWindowExW(0, definition.lpszClassName, L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, instance, nullptr);
        if (!this->wakeWindow) { CloseHandle(this->ready); throw std::runtime_error("Cannot start plugin input. Reopen the plugin and try again."); }
        SetWindowLongPtrW(this->wakeWindow, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));
        try { this->reader = std::thread([this] { this->receive(); }); }
        catch (...) { DestroyWindow(this->wakeWindow); CloseHandle(this->ready); throw; }
    }
    ~WindowsHostInput() {
        { std::lock_guard<std::mutex> lock(this->mutex); this->stopping = true; }
        this->space.notify_all();
        do { CancelSynchronousIo(this->reader.native_handle()); } while (WaitForSingleObject(this->reader.native_handle(), 50) == WAIT_TIMEOUT);
        this->reader.join(); DestroyWindow(this->wakeWindow); CloseHandle(this->ready);
    }
    size_t read(char* output, size_t size) {
        while (true) {
            bool waitOnly = false;
            {
                std::lock_guard<std::mutex> lock(this->mutex);
                if (!this->chunks.empty()) {
                    const auto& chunk = this->chunks.front(); const size_t count = std::min(size, chunk.size() - this->offset);
                    std::copy_n(chunk.data() + this->offset, count, output); this->offset += count;
                    if (this->offset == chunk.size()) { this->chunks.pop_front(); this->offset = 0; this->space.notify_one(); }
                    if (this->chunks.empty() && !this->finished) ResetEvent(this->ready);
                    return count;
                }
                if (this->finished) return 0;
                waitOnly = this->dispatching;
            }
            // A running command reads its payload without dispatching window messages, so a window move cannot start inside it and stop the command.
            if (waitOnly) WaitForSingleObject(this->ready, INFINITE);
            else { MsgWaitForMultipleObjects(1, &this->ready, FALSE, INFINITE, QS_ALLINPUT); pumpHostMessages(); }
        }
    }
    // One complete command line, or nothing while the line is not complete. Payload bytes stay for read().
    std::optional<std::string> takeHeader() {
        std::lock_guard<std::mutex> lock(this->mutex);
        std::string line;
        for (size_t idx = 0; idx < this->chunks.size(); idx++) {
            const auto& chunk = this->chunks[idx];
            for (size_t position = idx == 0 ? this->offset : 0; position < chunk.size(); position++) {
                if (chunk[position] == '\n') {
                    size_t remaining = line.size() + 1;
                    while (remaining) {
                        const size_t consumed = std::min(remaining, this->chunks.front().size() - this->offset);
                        this->offset += consumed; remaining -= consumed;
                        if (this->offset == this->chunks.front().size()) { this->chunks.pop_front(); this->offset = 0; }
                    }
                    if (this->chunks.empty() && !this->finished) ResetEvent(this->ready);
                    this->space.notify_one(); return line;
                }
                line += chunk[position];
                if (line.size() > 256) throw std::runtime_error("Cannot read the audio command. Reopen the plugin and try again.");
            }
        }
        // The reader sets the event again when more bytes arrive, so the command loop does not spin on an incomplete line.
        if (!this->finished) ResetEvent(this->ready);
        return std::nullopt;
    }
    bool atEnd() { std::lock_guard<std::mutex> lock(this->mutex); return this->finished && this->chunks.empty(); }
    void setDispatching(bool value) { std::lock_guard<std::mutex> lock(this->mutex); this->dispatching = value; }
    void setCommandService(std::function<void()> service) { this->commandService = std::move(service); }
    HANDLE readyEvent() const { return this->ready; }
private:
    static LRESULT CALLBACK wakeProcedure(HWND handle, UINT message, WPARAM first, LPARAM second) {
        if (message == hostInputWakeMessage) {
            auto* input = reinterpret_cast<WindowsHostInput*>(GetWindowLongPtrW(handle, GWLP_USERDATA));
            if (input) { input->wakePending = false; if (input->commandService) input->commandService(); }
            return 0;
        }
        return DefWindowProcW(handle, message, first, second);
    }
    void wake() { if (!this->wakePending.exchange(true)) PostMessageW(this->wakeWindow, hostInputWakeMessage, 0, 0); }
    void receive() {
        std::array<char, 65536> bytes {};
        while (true) {
            { std::unique_lock<std::mutex> lock(this->mutex); this->space.wait(lock, [this] { return this->stopping || this->chunks.size() < 2; }); if (this->stopping) return; }
            DWORD received = 0;
            const bool accepted = ReadFile(GetStdHandle(STD_INPUT_HANDLE), bytes.data(), static_cast<DWORD>(bytes.size()), &received, nullptr) && received;
            {
                std::lock_guard<std::mutex> lock(this->mutex);
                if (!accepted) this->finished = true;
                else this->chunks.emplace_back(bytes.data(), bytes.data() + received);
                SetEvent(this->ready);
            }
            this->wake();
            if (!accepted) return;
        }
    }
    HANDLE ready = nullptr;
    HWND wakeWindow = nullptr;
    std::atomic<bool> wakePending { false };
    std::function<void()> commandService;
    std::thread reader;
    std::mutex mutex;
    std::condition_variable space;
    std::deque<std::vector<char>> chunks;
    size_t offset = 0;
    bool finished = false;
    bool stopping = false;
    bool dispatching = false;
};
WindowsHostInput& hostInput() {
    static WindowsHostInput input;
    return input;
}

// The same command order as the macOS loop: the main loop serves commands, and while a native modal loop runs, the wake window serves safe commands.
class WindowsHostCommands {
public:
    explicit WindowsHostCommands(const std::function<bool(const std::string&)>& handler) : input(hostInput()), handler(handler) { this->input.setCommandService([this] { this->serviceNested(); }); }
    ~WindowsHostCommands() { this->input.setCommandService({}); this->input.setDispatching(false); }
    void run() {
        while (!this->stopped) {
            pumpHostMessages();
            if (this->failure) std::rethrow_exception(this->failure);
            if (this->stopped) return;
            if (this->deferred) {
                const std::string line = std::move(*this->deferred); this->deferred.reset();
                this->dispatch(line); continue;
            }
            if (const auto line = this->input.takeHeader()) { this->dispatch(*line); continue; }
            if (this->input.atEnd()) return;
            HANDLE ready = this->input.readyEvent();
            MsgWaitForMultipleObjects(1, &ready, FALSE, INFINITE, QS_ALLINPUT);
        }
    }
private:
    void dispatch(const std::string& line) {
        this->dispatching = true; this->input.setDispatching(true);
        try { this->stopped = !this->handler(line); }
        catch (...) { this->dispatching = false; this->input.setDispatching(false); throw; }
        this->dispatching = false; this->input.setDispatching(false);
    }
    void serviceNested() noexcept {
        if (this->dispatching || this->deferred || this->failure || this->stopped) return;
        try {
            while (const auto line = this->input.takeHeader()) {
                if (!isNestedSafeHostCommand(*line)) { this->deferred = *line; return; }
                this->dispatch(*line);
                if (this->stopped) return;
            }
        } catch (...) { this->failure = std::current_exception(); }
    }
    WindowsHostInput& input;
    const std::function<bool(const std::string&)>& handler;
    std::optional<std::string> deferred;
    std::exception_ptr failure;
    bool dispatching = false;
    bool stopped = false;
};
void runWindowsHostCommands(const std::function<bool(const std::string&)>& handler) {
    WindowsHostCommands commands(handler);
    commands.run();
}
#endif

size_t readPlatformInput(char* output, size_t size) {
#if defined(_WIN32)
    return hostInput().read(output, size);
#elif defined(__APPLE__)
    return readMacHostInput(output, size);
#elif defined(__linux__)
    return readLinuxHostInput(output, size);
#else
    std::cin.read(output, size); return static_cast<size_t>(std::cin.gcount());
#endif
}

void readHostBytes(void* output, size_t size) {
    auto* bytes = static_cast<char*>(output);
    size_t position = 0;
    while (position < size) {
        const size_t received = readPlatformInput(bytes + position, size - position);
        if (!received) throw std::runtime_error("The audio request ended before all data arrived. Reopen the plugin and try again.");
        position += received;
    }
}

bool readHostLine(std::string& line) {
    line.clear();
#if defined(_WIN32)
    pumpHostMessages();
#elif defined(__APPLE__)
    pumpMacHostEvents();
#elif defined(__linux__)
    pumpLinuxHostEvents();
#endif
    while (true) {
        char character = 0;
        if (!readPlatformInput(&character, 1)) return false;
        if (character == '\n') return true;
        line += character;
        if (line.size() > 256) throw std::runtime_error("Cannot read the audio command. Reopen the plugin and try again.");
    }
}
}
