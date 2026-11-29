#include "host-input.h"
#include <algorithm>
#include <iostream>
#include <stdexcept>
#if defined(_WIN32)
#include <windows.h>
#include <array>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <thread>
#include <vector>
#endif

namespace RachanaAudio {
#if defined(_WIN32)
void pumpHostMessages() {
    MSG message {};
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) { TranslateMessage(&message); DispatchMessageW(&message); }
}
class WindowsHostInput {
public:
    WindowsHostInput() {
        this->ready = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!this->ready) throw std::runtime_error("Cannot start plugin input. Reopen the plugin and try again.");
        this->reader = std::thread([this] { this->receive(); });
    }
    ~WindowsHostInput() {
        { std::lock_guard<std::mutex> lock(this->mutex); this->stopping = true; }
        this->space.notify_all();
        do { CancelSynchronousIo(this->reader.native_handle()); } while (WaitForSingleObject(this->reader.native_handle(), 50) == WAIT_TIMEOUT);
        this->reader.join(); CloseHandle(this->ready);
    }
    size_t read(char* output, size_t size) {
        while (true) {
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
            }
            MsgWaitForMultipleObjects(1, &this->ready, FALSE, INFINITE, QS_ALLINPUT);
            pumpHostMessages();
        }
    }
private:
    void receive() {
        std::array<char, 65536> bytes {};
        while (true) {
            { std::unique_lock<std::mutex> lock(this->mutex); this->space.wait(lock, [this] { return this->stopping || this->chunks.size() < 2; }); if (this->stopping) return; }
            DWORD received = 0;
            const bool accepted = ReadFile(GetStdHandle(STD_INPUT_HANDLE), bytes.data(), static_cast<DWORD>(bytes.size()), &received, nullptr) && received;
            std::lock_guard<std::mutex> lock(this->mutex);
            if (!accepted) { this->finished = true; SetEvent(this->ready); return; }
            this->chunks.emplace_back(bytes.data(), bytes.data() + received); SetEvent(this->ready);
        }
    }
    HANDLE ready = nullptr;
    std::thread reader;
    std::mutex mutex;
    std::condition_variable space;
    std::deque<std::vector<char>> chunks;
    size_t offset = 0;
    bool finished = false;
    bool stopping = false;
};
WindowsHostInput& hostInput() {
    static WindowsHostInput input;
    return input;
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
