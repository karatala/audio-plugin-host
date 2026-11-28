#pragma once

#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include <string>
#include <vector>

namespace RachanaAudio {

class PluginPitch {
public:
    PluginPitch(Steinberg::Vst::IEditController* controller, const std::string& classId);
    void refresh();
    bool supportsNoteTuning() const;
    bool supportsChannelPitch() const;
    bool tryAddChannelPitch(Steinberg::Vst::ParameterChanges& changes, Steinberg::int16 channel, Steinberg::int32 offset, Steinberg::uint32 requestedCents, double value);

private:
    struct RangeParameter { Steinberg::Vst::ParamID id; std::string title; Steinberg::int32 steps = 0; };
    bool matchesRange(Steinberg::Vst::ParamID id, int semitones, double normalized) const;
    bool readRange(const RangeParameter& parameter, int semitones, double& normalized) const;
    bool supportsOrdinaryMidiMode() const;
    Steinberg::Vst::IEditController* controller;
    std::vector<RangeParameter> rangeParameters;
    std::vector<std::vector<double>> rangeValues;
    int maximumRange = 0;
    bool rangeSupported = false;
    bool requiresMpeOff = false;
};

}
