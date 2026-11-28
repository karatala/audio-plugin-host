#include "plugin-pitch.h"
#include "pluginterfaces/base/funknownimpl.h"
#include "pluginterfaces/vst/ivstnoteexpression.h"
#include "public.sdk/source/vst/utility/stringconvert.h"
#include <algorithm>
#include <cmath>
#include <locale>
#include <sstream>
#include <stdexcept>

namespace RachanaAudio {

using namespace Steinberg;
using namespace Steinberg::Vst;

PluginPitch::PluginPitch(IEditController* controller, const std::string& classId) : controller(controller) {
    if (classId == "ABCDEF019182FAEB596D636B73796E6A") {
        this->maximumRange = 24; this->rangeParameters = { { 676106116, "Bend Range" } };
    } else if (classId == "56535456697461766974616C00000000") {
        this->maximumRange = 48; this->rangeParameters = { { 51602, "Pitch Bend Range" } };
        this->requiresMpeOff = true;
    } else if (classId == "ABCDEF019182FAEB566D624153675854") {
        this->maximumRange = 24;
        this->rangeParameters = { { 1553223533, "A Pitch Bend Up Range" }, { 1553223004, "A Pitch Bend Down Range" }, { 1682306252, "B Pitch Bend Up Range" }, { 1682305723, "B Pitch Bend Down Range" } };
    }
    this->refresh();
}

bool PluginPitch::matchesRange(ParamID id, int semitones, double normalized) const {
    String128 display {};
    if (!std::isfinite(normalized) || normalized < 0 || normalized > 1 || this->controller->getParamStringByValue(id, normalized, display) != kResultOk) return false;
    display[127] = 0;
    std::istringstream parsed(StringConvert::convert(display)); parsed.imbue(std::locale::classic());
    double actual = 0;
    return (parsed >> actual) && std::isfinite(actual) && std::abs(actual - semitones) < 0.0001;
}

bool PluginPitch::readRange(const RangeParameter& parameter, int semitones, double& normalized) const {
    String128 text {}; StringConvert::convert(std::to_string(semitones), text);
    if (this->controller->getParamValueByString(parameter.id, text, normalized) == kResultOk && this->matchesRange(parameter.id, semitones, normalized)) return true;
    // VST3 defines discrete values on idx / stepCount. Verify the label instead of assuming its units or scale.
    if (parameter.steps > 0 && parameter.steps <= 1024) for (int32 idx = 0; idx <= parameter.steps; idx++) {
        normalized = static_cast<double>(idx) / parameter.steps;
        if (this->matchesRange(parameter.id, semitones, normalized)) return true;
    }
    return false;
}

void PluginPitch::refresh() {
    this->rangeSupported = false;
    this->rangeValues.clear();
    if (!this->controller || this->rangeParameters.empty()) return;
    const int32 count = this->controller->getParameterCount();
    if (count < 0 || count > 65536) return;
    for (auto& parameter : this->rangeParameters) {
        bool found = false;
        for (int32 idx = 0; idx < count; idx++) {
            ParameterInfo info {};
            if (this->controller->getParameterInfo(idx, info) != kResultOk || info.id != parameter.id) continue;
            info.title[127] = 0;
            found = StringConvert::convert(info.title) == parameter.title && !(info.flags & ParameterInfo::kIsReadOnly);
            parameter.steps = info.stepCount;
            break;
        }
        if (!found) return;
    }
    if (this->requiresMpeOff) {
        bool found = false;
        for (int32 idx = 0; idx < count; idx++) {
            ParameterInfo info {};
            if (this->controller->getParameterInfo(idx, info) != kResultOk || info.id != 52567) continue;
            info.title[127] = 0; found = StringConvert::convert(info.title) == "MPE Enabled"; break;
        }
        if (!found) return;
    }
    this->rangeValues.resize(this->maximumRange + 1);
    for (int range = 1; range <= this->maximumRange; range++) {
        auto& values = this->rangeValues[range];
        for (const auto& parameter : this->rangeParameters) {
            double normalized = 0;
            if (!this->readRange(parameter, range, normalized)) { values.clear(); break; }
            values.push_back(normalized);
        }
    }
    if (this->rangeValues[std::min(16, this->maximumRange)].empty()) return;
    this->rangeSupported = true;
}

bool PluginPitch::supportsNoteTuning() const {
    const auto expression = U::cast<INoteExpressionController>(this->controller);
    if (!expression) return false;
    for (int32 idx = 0; idx < expression->getNoteExpressionCount(0, 0); idx++) {
        NoteExpressionTypeInfo info {};
        if (expression->getNoteExpressionInfo(0, 0, idx, info) == kResultOk && info.typeId == kTuningTypeID && !(info.flags & NoteExpressionTypeInfo::kIsOneShot) && info.valueDesc.stepCount == 0 && info.valueDesc.minimum >= 0 && info.valueDesc.maximum <= 1 && info.valueDesc.minimum < info.valueDesc.maximum && info.valueDesc.minimum <= 0.5 && info.valueDesc.maximum >= 0.5) return true;
    }
    return false;
}

bool PluginPitch::supportsChannelPitch() const {
    const auto mapping = U::cast<IMidiMapping>(this->controller);
    ParamID parameter = 0;
    return this->rangeSupported && this->supportsOrdinaryMidiMode() && mapping && mapping->getMidiControllerAssignment(0, 0, 129, parameter) == kResultOk;
}

bool PluginPitch::supportsOrdinaryMidiMode() const { return !this->requiresMpeOff || this->controller->getParamNormalized(52567) == 0; }

void PluginPitch::addChannelPitch(ParameterChanges& changes, int16 channel, int32 offset, uint32 requestedCents, double value) {
    const auto mapping = U::cast<IMidiMapping>(this->controller);
    ParamID wheel = 0;
    const double semitones = (value - 0.5) * 240;
    if (!this->rangeSupported || channel != 0 || !this->supportsOrdinaryMidiMode() || !mapping || mapping->getMidiControllerAssignment(0, channel, 129, wheel) != kResultOk || std::abs(semitones) > this->maximumRange) throw std::runtime_error("This VST3 plugin cannot play this pitch bend accurately. Select a plugin with supported pitch-bend range control or Note Expression tuning, or use a sample instrument.");
    const int range = std::max(1, static_cast<int>(std::ceil(std::max(std::abs(semitones), std::min(static_cast<double>(requestedCents) / 100, static_cast<double>(this->maximumRange))))));
    const auto& values = this->rangeValues[range];
    if (values.empty()) throw std::runtime_error("The VST3 plugin rejected the required pitch-bend range. Select another instrument or use a sample instrument.");
    for (size_t idx = 0; idx < this->rangeParameters.size(); idx++) {
        const auto& parameter = this->rangeParameters[idx]; const double normalized = values[idx];
        int32 queueIndex = 0, pointIndex = 0;
        changes.addParameterData(parameter.id, queueIndex)->addPoint(offset, normalized, pointIndex);
        this->controller->setParamNormalized(parameter.id, normalized);
    }
    int32 queueIndex = 0, pointIndex = 0;
    changes.addParameterData(wheel, queueIndex)->addPoint(offset, 0.5 + semitones / (2 * range), pointIndex);
}

}
