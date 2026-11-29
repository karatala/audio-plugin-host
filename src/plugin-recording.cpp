#include "plugin-recording.h"
#include <algorithm>
#include <cmath>
#include <utility>

namespace RachanaAudio {
void PluginRecording::configure(uint64_t generation, const std::string& mode, const std::map<uint32_t, double>& baselines, const std::map<uint32_t, double>& readValues, const std::map<uint32_t, double>& resumeValues) {
    this->currentGeneration = generation; this->currentMode = mode; this->savedBaselines = baselines; this->readValues = readValues; this->resumeValues = resumeValues;
    this->pending.clear(); this->active.clear(); this->ending.clear(); this->physicalStarts.clear(); this->restoreIds.clear(); this->failure.clear(); this->failed = false; this->started = false;
}
void PluginRecording::gesture(const std::string& kind, uint32_t id, double value) {
    if (this->currentMode == "read" || !this->playing || this->failed || !this->savedBaselines.count(id) || !std::isfinite(value) || value < 0 || value > 1) return;
    if (this->pending.size() + this->completed.size() >= 32768) { this->overflow(); return; }
    this->pending.push_back({ kind, id, value });
}
void PluginRecording::forceRelease(const std::string& kind, uint32_t id) {
    const auto active = this->active.find(id);
    if (active != this->active.end() && this->hasEnd) this->append(kind, id, active->second, this->lastEndSample, this->lastEndQuarter);
    this->active.erase(id); this->ending.erase(id); this->physicalStarts.erase(id); this->restoreIds.erase(id); this->resumeValues.erase(id); this->readValues.erase(id);
    this->pending.erase(std::remove_if(this->pending.begin(), this->pending.end(), [id](const PendingParameterGesture& event) { return event.id == id; }), this->pending.end());
}
void PluginRecording::beginBlock(bool playing, int64_t samplePosition, double quarterPosition, uint32_t frames, double tempo, double sampleRate) {
    if (!playing) { this->finish(); return; }
    this->playing = true; this->restoreIds.clear();
    if (samplePosition > 9007199254740991LL - frames) { this->fail("Plugin recording stopped because the playback position is invalid. Stop playback, return to a bar in this project and restart recording."); return; }
    const auto endSample = samplePosition + frames;
    const auto endQuarter = quarterPosition + frames * tempo / (sampleRate * 60);
    if (endSample > 9007199254740991LL || !std::isfinite(endQuarter)) { this->fail("Plugin recording stopped because the playback position is invalid. Stop playback, return to a bar in this project and restart recording."); return; }
    this->lastEndSample = endSample; this->lastEndQuarter = endQuarter; this->hasEnd = true;
    if (this->currentMode == "read" || this->failed) return;
    if (!this->started) {
        this->started = true;
        auto initial = this->currentMode == "write" ? this->readValues : std::map<uint32_t, double> {};
        for (const auto& value : this->resumeValues) initial[value.first] = value.second;
        this->resumeValues.clear();
        for (const auto& value : initial) {
            this->active[value.first] = value.second; this->append("begin", value.first, value.second, samplePosition, quarterPosition); this->append("change", value.first, value.second, samplePosition, quarterPosition);
            if (this->failed) return;
        }
    }
    const auto gestures = std::move(this->pending); this->pending.clear();
    for (const auto& gesture : gestures) {
        if (this->failed) break;
        const auto existing = this->active.find(gesture.id);
        if (gesture.kind == "cancel") {
            if (existing != this->active.end()) {
                const auto initial = this->physicalStarts.find(gesture.id);
                if (initial != this->physicalStarts.end() && initial->second) {
                    const auto restored = *initial->second;
                    if (existing->second != restored) this->append("change", gesture.id, restored, samplePosition, quarterPosition);
                    if (this->failed) break;
                    this->active[gesture.id] = restored;
                } else {
                    this->append("cancel", gesture.id, gesture.value, samplePosition, quarterPosition);
                    if (this->failed) break;
                    this->active.erase(gesture.id); this->restoreIds.insert(gesture.id);
                }
            }
            this->physicalStarts.erase(gesture.id); this->ending.erase(gesture.id);
            continue;
        }
        if (gesture.kind == "end") {
            if (existing != this->active.end() && this->currentMode == "touch") this->ending[gesture.id] = "end";
            this->physicalStarts.erase(gesture.id);
            continue;
        }
        if (!this->physicalStarts.count(gesture.id)) this->physicalStarts.emplace(gesture.id, existing == this->active.end() ? std::nullopt : std::optional<double>(existing->second));
        this->ending.erase(gesture.id);
        if (existing == this->active.end()) { this->active[gesture.id] = gesture.value; this->append("begin", gesture.id, gesture.value, samplePosition, quarterPosition); }
        if (this->failed) break;
        if (gesture.kind == "change") { this->active[gesture.id] = gesture.value; this->append("change", gesture.id, gesture.value, samplePosition, quarterPosition); }
    }
}
void PluginRecording::endBlock() {
    if (!this->playing || this->failed) return;
    const auto endings = this->ending;
    for (const auto& ending : endings) {
        const auto value = this->active.find(ending.first);
        if (value != this->active.end()) { this->append(ending.second, ending.first, value->second, this->lastEndSample, this->lastEndQuarter); this->active.erase(ending.first); }
        if (this->failed) break;
    }
    this->ending.clear();
}
void PluginRecording::finish(bool retainPlaying) {
    if (this->hasEnd && !this->failed) {
        const auto active = this->active;
        for (const auto& value : active) { this->append("end", value.first, value.second, this->lastEndSample, this->lastEndQuarter); if (this->failed) break; }
    }
    this->pending.clear(); this->active.clear(); this->ending.clear(); this->physicalStarts.clear(); this->restoreIds.clear(); this->resumeValues.clear(); this->playing = retainPlaying && this->playing; this->started = false;
}
void PluginRecording::drained() { this->completed.clear(); this->failure.clear(); }
bool PluginRecording::suppresses(uint32_t id) const { return this->playing && !this->failed && this->active.count(id); }
bool PluginRecording::protectsManual(uint32_t id) const { return this->playing && this->currentMode != "read" && this->savedBaselines.count(id); }
void PluginRecording::updateBaseline(uint32_t id, double value) {
    if (!this->protectsManual(id) && this->savedBaselines.count(id)) { this->savedBaselines[id] = value; if (this->readValues.count(id)) this->readValues[id] = value; }
}
uint64_t PluginRecording::generation() const { return this->currentGeneration; }
const std::string& PluginRecording::mode() const { return this->currentMode; }
const std::map<uint32_t, double>& PluginRecording::baselines() const { return this->savedBaselines; }
const std::map<uint32_t, double>& PluginRecording::held() const { return this->active; }
const std::set<uint32_t>& PluginRecording::restores() const { return this->restoreIds; }
const std::vector<RecordedParameterGesture>& PluginRecording::events() const { return this->completed; }
const std::string& PluginRecording::error() const { return this->failure; }
void PluginRecording::append(const std::string& kind, uint32_t id, double value, int64_t samplePosition, double quarterPosition) {
    if (this->failed) return;
    if (this->completed.size() >= 32768 || this->sequence >= 9007199254740991ULL) { this->overflow(); return; }
    this->completed.push_back({ this->currentGeneration, ++this->sequence, kind, id, value, samplePosition, quarterPosition });
}
void PluginRecording::overflow() {
    this->fail("Plugin recording stopped because its event buffer is full. Keep playback running if needed, finish this take, then restart recording.");
}
void PluginRecording::fail(const std::string& message) {
    this->failure = message;
    this->failed = true; this->pending.clear(); this->active.clear(); this->ending.clear(); this->physicalStarts.clear(); this->restoreIds.clear();
}
}
