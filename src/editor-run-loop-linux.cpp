#include "editor-run-loop-linux.h"
#include "pluginterfaces/base/smartpointer.h"
#include <algorithm>
#include <array>
#include <cerrno>
#include <chrono>
#include <climits>
#include <cstdint>
#include <fcntl.h>
#include <map>
#include <poll.h>
#include <stdexcept>
#include <thread>
#include <unistd.h>
#include <vector>

namespace RachanaAudio {
using namespace Steinberg;

class LinuxEditorRunLoop final : public Linux::IRunLoop {
public:
    using Clock = std::chrono::steady_clock;
    using TimePoint = Clock::time_point;
    struct EventHandler { IPtr<Linux::IEventHandler> handler; uint64_t token; };
    struct TimerHandler { IPtr<Linux::ITimerHandler> handler; uint64_t interval; TimePoint deadline; };
    struct NativeSource { int descriptor; uint64_t token; std::function<bool()> pump; };
    struct PollEntry { pollfd descriptor; void* owner; uint64_t token; };

    tresult PLUGIN_API queryInterface(const TUID iid, void** output) override {
        if (!output) return kInvalidArgument;
        *output = nullptr;
        if (!FUnknownPrivate::iidEqual(iid, getTUID<Linux::IRunLoop>()) && !FUnknownPrivate::iidEqual(iid, getTUID<FUnknown>())) return kNoInterface;
        *output = static_cast<Linux::IRunLoop*>(this); this->addRef(); return kResultOk;
    }
    uint32 PLUGIN_API addRef() override { return 1; }
    uint32 PLUGIN_API release() override { return 1; }

    tresult PLUGIN_API registerEventHandler(Linux::IEventHandler* handler, Linux::FileDescriptor descriptor) override {
        if (!this->isOwnerThread() || this->clearing || !handler || descriptor <= STDIN_FILENO || fcntl(descriptor, F_GETFD) == -1 || this->events.count(descriptor)) return kInvalidArgument;
        this->events.emplace(descriptor, EventHandler { handler, ++this->nextToken });
        return kResultOk;
    }
    tresult PLUGIN_API unregisterEventHandler(Linux::IEventHandler* handler) override {
        if (!this->isOwnerThread() || !handler) return kInvalidArgument;
        std::vector<IPtr<Linux::IEventHandler>> removed;
        for (auto entry = this->events.begin(); entry != this->events.end();) {
            if (entry->second.handler.get() != handler) { ++entry; continue; }
            removed.push_back(std::move(entry->second.handler)); entry = this->events.erase(entry);
        }
        return removed.empty() ? kResultFalse : kResultOk;
    }
    tresult PLUGIN_API registerTimer(Linux::ITimerHandler* handler, Linux::TimerInterval interval) override {
        if (!this->isOwnerThread() || this->clearing || !handler || !interval) return kInvalidArgument;
        this->timers.emplace(++this->nextToken, TimerHandler { handler, interval, nextDeadline(Clock::now(), interval) });
        return kResultOk;
    }
    tresult PLUGIN_API unregisterTimer(Linux::ITimerHandler* handler) override {
        if (!this->isOwnerThread() || !handler) return kInvalidArgument;
        std::vector<IPtr<Linux::ITimerHandler>> removed;
        for (auto entry = this->timers.begin(); entry != this->timers.end();) {
            if (entry->second.handler.get() != handler) { ++entry; continue; }
            removed.push_back(std::move(entry->second.handler)); entry = this->timers.erase(entry);
        }
        return removed.empty() ? kResultFalse : kResultOk;
    }
    bool registerSource(void* owner, int descriptor, std::function<bool()> pump) {
        if (!this->isOwnerThread() || this->clearing || !owner || descriptor < 0 || !pump) return false;
        this->sources[owner] = { descriptor, ++this->nextToken, std::move(pump) };
        return true;
    }
    void unregisterSource(void* owner) {
        if (this->isOwnerThread()) this->sources.erase(owner);
    }
    void clear() {
        if (!this->isOwnerThread() || this->clearing) return;
        this->clearing = true;
        auto oldEvents = std::move(this->events);
        auto oldTimers = std::move(this->timers);
        auto oldSources = std::move(this->sources);
        this->events.clear(); this->timers.clear(); this->sources.clear();
        oldEvents.clear(); oldTimers.clear(); oldSources.clear();
        this->clearing = false;
    }
    bool pump(bool waitForInput) {
        if (!this->isOwnerThread()) throw std::runtime_error("Cannot handle this plugin window outside its main thread. Reopen the plugin and try again.");
        const bool pendingNative = this->pumpNativeSources();
        this->pumpTimers();
        std::vector<PollEntry> entries;
        if (waitForInput) entries.push_back({ { STDIN_FILENO, POLLIN, 0 }, nullptr, 0 });
        for (const auto& source : this->sources) entries.push_back({ { source.second.descriptor, POLLIN, 0 }, source.first, source.second.token });
        for (const auto& event : this->events) entries.push_back({ { event.first, POLLIN, 0 }, nullptr, event.second.token });
        std::vector<pollfd> descriptors;
        descriptors.reserve(entries.size());
        for (const auto& entry : entries) descriptors.push_back(entry.descriptor);
        const int timeout = waitForInput && !pendingNative ? this->timeout() : 0;
        const int available = ::poll(descriptors.data(), descriptors.size(), timeout);
        if (available < 0) {
            if (errno == EINTR) return false;
            throw std::runtime_error("Cannot wait for plugin input or its window. Reopen the plugin and try again.");
        }
        bool inputReady = false;
        for (size_t idx = 0; idx < descriptors.size(); idx++) {
            const auto& descriptor = descriptors[idx];
            if (!descriptor.revents) continue;
            const auto& entry = entries[idx];
            if (waitForInput && idx == 0) {
                if (descriptor.revents & POLLNVAL) throw std::runtime_error("The plugin input was closed. Reopen the plugin and try again.");
                inputReady = true; continue;
            }
            if (entry.owner) {
                auto source = this->sources.find(entry.owner);
                if (source != this->sources.end() && source->second.token == entry.token) {
                    const auto callback = source->second.pump;
                    callback();
                }
                continue;
            }
            auto event = this->events.find(descriptor.fd);
            if (event == this->events.end() || event->second.token != entry.token) continue;
            auto handler = event->second.handler;
            if (descriptor.revents & POLLNVAL) { this->events.erase(event); continue; }
            handler->onFDIsSet(descriptor.fd);
            if ((descriptor.revents & (POLLHUP | POLLERR)) && !(descriptor.revents & POLLIN)) {
                event = this->events.find(descriptor.fd);
                if (event != this->events.end() && event->second.token == entry.token) this->events.erase(event);
            }
        }
        this->pumpTimers();
        return inputReady;
    }

private:
    static TimePoint nextDeadline(TimePoint now, uint64_t interval) {
        const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(TimePoint::max() - now).count();
        return interval >= static_cast<uint64_t>(remaining) ? TimePoint::max() : now + std::chrono::milliseconds(static_cast<int64_t>(interval));
    }
    bool isOwnerThread() const { return this->ownerThread == std::this_thread::get_id(); }
    bool pumpNativeSources() {
        const auto snapshot = this->sources;
        bool pending = false;
        for (const auto& entry : snapshot) {
            const auto source = this->sources.find(entry.first);
            if (source != this->sources.end() && source->second.token == entry.second.token) pending = entry.second.pump() || pending;
        }
        return pending;
    }
    void pumpTimers() {
        const auto now = Clock::now();
        std::vector<std::pair<uint64_t, IPtr<Linux::ITimerHandler>>> ready;
        for (const auto& timer : this->timers) if (timer.second.deadline <= now) ready.emplace_back(timer.first, timer.second.handler);
        for (const auto& timer : ready) {
            const auto current = this->timers.find(timer.first);
            if (current == this->timers.end()) continue;
            current->second.deadline = nextDeadline(Clock::now(), current->second.interval);
            timer.second->onTimer();
        }
    }
    int timeout() const {
        int timeout = -1;
        const auto now = Clock::now();
        for (const auto& timer : this->timers) {
            if (timer.second.deadline <= now) return 0;
            const auto duration = timer.second.deadline - now;
            const auto milliseconds = std::chrono::duration_cast<std::chrono::milliseconds>(duration);
            const int interval = milliseconds.count() >= INT_MAX ? INT_MAX : static_cast<int>(milliseconds.count()) + (milliseconds < duration ? 1 : 0);
            timeout = timeout < 0 ? interval : std::min(timeout, interval);
        }
        return timeout;
    }
    std::thread::id ownerThread = std::this_thread::get_id();
    std::map<int, EventHandler> events;
    std::map<uint64_t, TimerHandler> timers;
    std::map<void*, NativeSource> sources;
    uint64_t nextToken = 0;
    bool clearing = false;
};

LinuxEditorRunLoop& linuxRunLoop() {
    static LinuxEditorRunLoop loop;
    return loop;
}

Linux::IRunLoop* linuxEditorRunLoop() { return &linuxRunLoop(); }
void clearLinuxEditorRunLoop() { linuxRunLoop().clear(); }
bool registerLinuxEditorEventSource(void* owner, int descriptor, std::function<bool()> pump) { return linuxRunLoop().registerSource(owner, descriptor, std::move(pump)); }
void unregisterLinuxEditorEventSource(void* owner) { linuxRunLoop().unregisterSource(owner); }
void pumpLinuxHostEvents() { linuxRunLoop().pump(false); }

size_t readLinuxHostInput(char* output, size_t size) {
    static std::array<char, 65536> buffer {};
    static size_t offset = 0, buffered = 0;
    if (!size) return 0;
    while (offset == buffered) {
        while (!linuxRunLoop().pump(true)) {}
        const auto received = ::read(STDIN_FILENO, buffer.data(), buffer.size());
        if (received < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (received < 0) throw std::runtime_error("Cannot read plugin input. Reopen the plugin and try again.");
        if (!received) return 0;
        offset = 0; buffered = static_cast<size_t>(received);
    }
    const size_t count = std::min(size, buffered - offset);
    std::copy_n(buffer.data() + offset, count, output); offset += count;
    return count;
}
}
