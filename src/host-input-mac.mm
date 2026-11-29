#include "host-input.h"
#import <Cocoa/Cocoa.h>
#include <CoreFoundation/CoreFoundation.h>
#include <algorithm>
#include <array>
#include <cerrno>
#include <condition_variable>
#include <deque>
#include <exception>
#include <fcntl.h>
#include <functional>
#include <mutex>
#include <optional>
#include <poll.h>
#include <sstream>
#include <stdexcept>
#include <thread>
#include <unistd.h>
#include <vector>

namespace RachanaAudio {

void pumpMacHostEvents() {
    @autoreleasepool {
        if (NSApp) {
            while (NSEvent* event = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:[NSDate distantPast] inMode:NSDefaultRunLoopMode dequeue:YES]) [NSApp sendEvent:event];
            [NSApp updateWindows];
        }
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0, true);
    }
}

class MacHostInput {
public:
    MacHostInput() {
        if (pipe(this->stopPipe) != 0) throw std::runtime_error("Cannot start plugin input. Reopen the plugin and try again.");
        fcntl(this->stopPipe[0], F_SETFD, FD_CLOEXEC); fcntl(this->stopPipe[1], F_SETFD, FD_CLOEXEC);
        this->runLoop = CFRunLoopGetCurrent(); CFRetain(this->runLoop);
        CFRunLoopSourceContext context {}; context.info = this; context.perform = sourceReady;
        this->ready = CFRunLoopSourceCreate(kCFAllocatorDefault, 0, &context);
        if (!this->ready) { ::close(this->stopPipe[0]); ::close(this->stopPipe[1]); CFRelease(this->runLoop); throw std::runtime_error("Cannot start plugin input. Reopen the plugin and try again."); }
        CFRunLoopAddSource(this->runLoop, this->ready, kCFRunLoopCommonModes);
        CFRunLoopAddSource(this->runLoop, this->ready, (__bridge CFStringRef)NSEventTrackingRunLoopMode);
        CFRunLoopAddSource(this->runLoop, this->ready, (__bridge CFStringRef)NSModalPanelRunLoopMode);
        try { this->reader = std::thread([this] { this->receive(); }); }
        catch (...) { CFRunLoopSourceInvalidate(this->ready); CFRelease(this->ready); CFRelease(this->runLoop); ::close(this->stopPipe[0]); ::close(this->stopPipe[1]); throw; }
    }
    ~MacHostInput() {
        { std::lock_guard<std::mutex> lock(this->mutex); this->stopping = true; }
        this->space.notify_all();
        const char stop = 1; while (write(this->stopPipe[1], &stop, 1) < 0 && errno == EINTR) {}
        this->reader.join();
        CFRunLoopRemoveSource(this->runLoop, this->ready, kCFRunLoopCommonModes); CFRunLoopSourceInvalidate(this->ready);
        CFRelease(this->ready); CFRelease(this->runLoop); ::close(this->stopPipe[0]); ::close(this->stopPipe[1]);
    }
    size_t read(char* output, size_t size) {
        bool handledEvents = false;
        while (true) {
            {
                std::unique_lock<std::mutex> lock(this->mutex);
                if (this->dispatching) this->dataReady.wait(lock, [this] { return !this->chunks.empty() || this->finished; });
                if (!this->chunks.empty()) {
                    const auto& chunk = this->chunks.front(); const size_t count = std::min(size, chunk.size() - this->offset);
                    std::copy_n(chunk.data() + this->offset, count, output); this->offset += count;
                    if (this->offset == chunk.size()) { this->chunks.pop_front(); this->offset = 0; this->space.notify_one(); }
                    return count;
                }
                if (this->finished) return 0;
            }
            if (!handledEvents) { pumpMacHostEvents(); handledEvents = true; continue; }
            @autoreleasepool { CFRunLoopRunInMode(kCFRunLoopDefaultMode, 1.0e10, true); }
            handledEvents = false;
        }
    }
    void setCommandService(std::function<void()> service) { this->commandService = std::move(service); }
    void setDispatching(bool value) { this->dispatching = value; }
    bool atEnd() { std::lock_guard<std::mutex> lock(this->mutex); return this->finished; }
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
                    this->space.notify_one(); return line;
                }
                line += chunk[position];
                if (line.size() > 256) throw std::runtime_error("Cannot read the audio command. Reopen the plugin and try again.");
            }
        }
        return std::nullopt;
    }
private:
    static void sourceReady(void* context) {
        auto* input = static_cast<MacHostInput*>(context);
        if (input->commandService) input->commandService();
    }
    void wake() { CFRunLoopSourceSignal(this->ready); CFRunLoopWakeUp(this->runLoop); }
    void receive() {
        std::array<char, 65536> bytes {};
        while (true) {
            { std::unique_lock<std::mutex> lock(this->mutex); this->space.wait(lock, [this] { return this->stopping || this->chunks.size() < 2; }); if (this->stopping) break; }
            pollfd inputs[] = {{STDIN_FILENO, POLLIN, 0}, {this->stopPipe[0], POLLIN, 0}};
            const int available = poll(inputs, 2, -1);
            if (available < 0 && errno == EINTR) continue;
            if (available < 0 || inputs[1].revents || inputs[0].revents & (POLLERR | POLLNVAL)) break;
            if (!(inputs[0].revents & (POLLIN | POLLHUP))) continue;
            const ssize_t received = ::read(STDIN_FILENO, bytes.data(), bytes.size());
            if (received < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            if (received <= 0) break;
            { std::lock_guard<std::mutex> lock(this->mutex); this->chunks.emplace_back(bytes.data(), bytes.data() + received); }
            this->dataReady.notify_one(); this->wake();
        }
        { std::lock_guard<std::mutex> lock(this->mutex); this->finished = true; }
        this->dataReady.notify_one(); this->wake();
    }
    int stopPipe[2] {-1, -1};
    CFRunLoopRef runLoop = nullptr;
    CFRunLoopSourceRef ready = nullptr;
    std::thread reader;
    std::mutex mutex;
    std::condition_variable space;
    std::condition_variable dataReady;
    std::function<void()> commandService;
    std::deque<std::vector<char>> chunks;
    size_t offset = 0;
    bool stopping = false;
    bool finished = false;
    bool dispatching = false;
};

MacHostInput& macHostInput() {
    static MacHostInput input;
    return input;
}

class MacHostCommands {
public:
    explicit MacHostCommands(const std::function<bool(const std::string&)>& handler) : input(macHostInput()), handler(handler) { this->input.setCommandService([this] { this->serviceNested(); }); }
    ~MacHostCommands() { this->input.setCommandService({}); this->input.setDispatching(false); }
    void run() {
        while (!this->stopped) {
            pumpMacHostEvents();
            if (this->failure) std::rethrow_exception(this->failure);
            if (this->stopped) return;
            if (this->deferred) {
                const std::string line = std::move(*this->deferred); this->deferred.reset();
                this->dispatch(line); continue;
            }
            if (const auto line = this->input.takeHeader()) { this->dispatch(*line); continue; }
            if (this->input.atEnd()) return;
            @autoreleasepool { CFRunLoopRunInMode(kCFRunLoopDefaultMode, 1.0e10, true); }
        }
    }
private:
    static bool safeNested(const std::string& line) {
        std::istringstream command(line);
        std::string operation, action, extra; command >> operation;
        if (operation == "render" || operation == "save" || operation == "parameters" || operation == "parameter" || operation == "parameter-conversion" || operation == "pitch-capabilities" || operation == "midi-controllers" || operation == "recording-config" || operation == "recording-gesture" || operation == "recording-drain") return true;
        return operation == "editor" && command >> action && action == "status" && !(command >> extra);
    }
    void dispatch(const std::string& line) {
        this->dispatching = true; this->input.setDispatching(true);
        try { @autoreleasepool { this->stopped = !this->handler(line); } }
        catch (...) { this->dispatching = false; this->input.setDispatching(false); throw; }
        this->dispatching = false; this->input.setDispatching(false);
    }
    void serviceNested() noexcept {
        if (this->dispatching || this->deferred || this->failure || this->stopped) return;
        try {
            while (const auto line = this->input.takeHeader()) {
                if (!safeNested(*line)) { this->deferred = *line; return; }
                this->dispatch(*line);
                if (this->stopped) return;
            }
        } catch (...) { this->failure = std::current_exception(); }
    }
    MacHostInput& input;
    const std::function<bool(const std::string&)>& handler;
    std::optional<std::string> deferred;
    std::exception_ptr failure;
    bool dispatching = false;
    bool stopped = false;
};

size_t readMacHostInput(char* output, size_t size) { return macHostInput().read(output, size); }
void runMacHostCommands(const std::function<bool(const std::string&)>& handler) {
    MacHostCommands commands(handler);
    commands.run();
}
}
