#pragma once
#include <cstdint>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace RachanaAudio {
struct RecordedParameterGesture { uint64_t generation; uint64_t sequence; std::string kind; uint32_t id; double value; int64_t samplePosition; double quarterPosition; };
struct PendingParameterGesture { std::string kind; uint32_t id; double value; };

class PluginRecording {
public:
    void configure(uint64_t generation, const std::string& mode, const std::map<uint32_t, double>& baselines, const std::map<uint32_t, double>& readValues, const std::map<uint32_t, double>& resumeValues);
    void gesture(const std::string& kind, uint32_t id, double value);
    void forceRelease(const std::string& kind, uint32_t id);
    void beginBlock(bool playing, int64_t samplePosition, double quarterPosition, uint32_t frames, double tempo, double sampleRate);
    void endBlock();
    void finish(bool retainPlaying = false);
    void drained();
    bool suppresses(uint32_t id) const;
    bool protectsManual(uint32_t id) const;
    void updateBaseline(uint32_t id, double value);
    uint64_t generation() const;
    const std::string& mode() const;
    const std::map<uint32_t, double>& baselines() const;
    const std::map<uint32_t, double>& held() const;
    const std::set<uint32_t>& restores() const;
    const std::vector<RecordedParameterGesture>& events() const;
    const std::string& error() const;
private:
    void append(const std::string& kind, uint32_t id, double value, int64_t samplePosition, double quarterPosition);
    void overflow();
    void fail(const std::string& message);
    uint64_t currentGeneration = 0, sequence = 0;
    std::string currentMode = "read", failure;
    std::map<uint32_t, double> savedBaselines, active, readValues, resumeValues;
    std::map<uint32_t, std::string> ending;
    std::map<uint32_t, std::optional<double>> physicalStarts;
    std::set<uint32_t> restoreIds;
    std::vector<PendingParameterGesture> pending;
    std::vector<RecordedParameterGesture> completed;
    bool playing = false, started = false, failed = false, hasEnd = false;
    int64_t lastEndSample = 0;
    double lastEndQuarter = 0;
};
}
