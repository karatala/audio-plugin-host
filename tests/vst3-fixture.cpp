#include "public.sdk/source/vst/vstaudioeffect.h"
#include "public.sdk/source/vst/vsteditcontroller.h"
#include "public.sdk/source/main/pluginfactory.h"
#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include "pluginterfaces/vst/ivstnoteexpression.h"
#include <cmath>
#include <map>
#include <deque>

namespace RachanaAudioTest {
using namespace Steinberg;
using namespace Steinberg::Vst;
const FUID instrumentId(0x52414348, 0x414E4154, 0x45535449, 0x4E535452);
const FUID effectId(0x52414348, 0x414E4154, 0x45535445, 0x46464543);
const FUID controllerId(0x52414348, 0x414E4154, 0x45535443, 0x4F4E5452);

class FixtureController final : public EditController, public IMidiMapping, public INoteExpressionController {
public:
    static FUnknown* create(void*) { return static_cast<IEditController*>(new FixtureController()); }
    tresult PLUGIN_API getMidiControllerAssignment(int32 bus, int16 channel, CtrlNumber controller, ParamID& parameter) override {
        if (bus != 0 || channel != 0 || (controller != 1 && controller != 129)) return kResultFalse;
        parameter = controller == 1 ? 17 : 18; return kResultOk;
    }
    int32 PLUGIN_API getNoteExpressionCount(int32 bus, int16 channel) override { return bus == 0 && channel == 0 ? 2 : 0; }
    tresult PLUGIN_API getNoteExpressionInfo(int32 bus, int16 channel, int32 index, NoteExpressionTypeInfo& info) override {
        if (bus != 0 || channel != 0 || index < 0 || index > 1) return kResultFalse;
        info = {}; info.typeId = index == 0 ? kVolumeTypeID : kTuningTypeID;
        info.valueDesc = { index == 0 ? 0.25 : 0.5, 0, 1, 0 }; return kResultOk;
    }
    tresult PLUGIN_API getNoteExpressionStringByValue(int32, int16, NoteExpressionTypeID, NoteExpressionValue, String128) override { return kNotImplemented; }
    tresult PLUGIN_API getNoteExpressionValueByString(int32, int16, NoteExpressionTypeID, const TChar*, NoteExpressionValue&) override { return kNotImplemented; }
    OBJ_METHODS(FixtureController, EditController)
    DEFINE_INTERFACES
        DEF_INTERFACE(IMidiMapping)
        DEF_INTERFACE(INoteExpressionController)
    END_DEFINE_INTERFACES(EditController)
    REFCOUNT_METHODS(EditController)
};

class Fixture final : public AudioEffect {
public:
    explicit Fixture(bool instrument) : instrument(instrument) { this->setControllerClass(controllerId); }
    static FUnknown* createInstrument(void*) { return static_cast<IAudioProcessor*>(new Fixture(true)); }
    static FUnknown* createEffect(void*) { return static_cast<IAudioProcessor*>(new Fixture(false)); }
    tresult PLUGIN_API initialize(FUnknown* context) override {
        const auto result = AudioEffect::initialize(context);
        if (result != kResultOk) return result;
        if (this->instrument) this->addEventInput(STR16("Notes"), 1);
        else this->addAudioInput(STR16("Input"), SpeakerArr::kStereo);
        this->addAudioOutput(STR16("Output"), SpeakerArr::kStereo); return kResultOk;
    }
    tresult PLUGIN_API canProcessSampleSize(int32 size) override { return size == kSample32 ? kResultTrue : kResultFalse; }
    tresult PLUGIN_API setProcessing(TBool) override { return kResultOk; }
    uint32 PLUGIN_API getLatencySamples() override { return this->latency; }
    tresult PLUGIN_API getState(IBStream* state) override { if (state->write(&this->gain, sizeof(this->gain), nullptr) != kResultOk) return kResultFalse; return state->write(&this->latency, sizeof(this->latency), nullptr); }
    tresult PLUGIN_API setState(IBStream* state) override {
        uint32 latency = 0;
        if (state->read(&this->gain, sizeof(this->gain), nullptr) != kResultOk || state->read(&latency, sizeof(latency), nullptr) != kResultOk || latency > 8192) return kResultFalse;
        this->setLatency(latency); return kResultOk;
    }
    tresult PLUGIN_API process(ProcessData& data) override {
        int32 nextEvent = 0;
        for (int32 frame = 0; frame < data.numSamples; frame++) {
            if (data.inputParameterChanges) for (int32 idx = 0; idx < data.inputParameterChanges->getParameterCount(); idx++) {
                auto* queue = data.inputParameterChanges->getParameterData(idx);
                for (int32 point = 0; point < queue->getPointCount(); point++) {
                    int32 offset = 0; ParamValue value = 0; queue->getPoint(point, offset, value);
                    if (offset != frame) continue;
                    if (queue->getParameterId() == 17) this->gain = static_cast<float>(value);
                    if (queue->getParameterId() == 18) this->bend = (value - 0.5) * 4;
                    if (queue->getParameterId() == 19) this->setLatency(static_cast<uint32>(value * 128));
                }
            }
            while (data.inputEvents && nextEvent < data.inputEvents->getEventCount()) {
                Event event {}; data.inputEvents->getEvent(nextEvent, event);
                if (event.sampleOffset > frame) break;
                nextEvent++;
                if (event.type == Event::kNoteOnEvent) this->voices[event.noteOn.noteId] = { event.noteOn.pitch, 0, event.noteOn.velocity, 1, event.noteOn.tuning / 100.0, 0 };
                if (event.type == Event::kNoteOffEvent) this->voices.erase(event.noteOff.noteId);
                if (event.type == Event::kNoteExpressionValueEvent) {
                    const auto voice = this->voices.find(event.noteExpressionValue.noteId);
                    if (voice == this->voices.end()) continue;
                    if (event.noteExpressionValue.typeId == kVolumeTypeID) voice->second.gain = event.noteExpressionValue.value * 4;
                    if (event.noteExpressionValue.typeId == kTuningTypeID) voice->second.expression = (event.noteExpressionValue.value - 0.5) * 240;
                }
            }
            double sample = 0;
            if (this->instrument) for (auto& entry : this->voices) {
                auto& voice = entry.second;
                voice.phase += 440.0 * std::pow(2.0, (voice.pitch - 69 + voice.tuning + voice.expression + this->bend) / 12.0) / this->processSetup.sampleRate;
                voice.phase -= std::floor(voice.phase);
                sample += std::sin(voice.phase * 6.283185307179586) * voice.velocity * voice.gain * this->gain;
            }
            for (int32 channel = 0; channel < 2; channel++) {
                this->delayLine.push_back(static_cast<float>(this->instrument ? sample : data.inputs[0].channelBuffers32[channel][frame] * this->gain));
                data.outputs[0].channelBuffers32[channel][frame] = this->delayLine.front(); this->delayLine.pop_front();
            }
        }
        data.outputs[0].silenceFlags = 0; return kResultOk;
    }
private:
    void setLatency(uint32 latency) { this->latency = latency; this->delayLine.assign(static_cast<size_t>(latency) * 2, 0); }
    uint32 latency = 0;
    std::deque<float> delayLine;
    bool instrument;
    float gain = 0.25f;
    double bend = 0;
    struct Voice { int16 pitch; double phase; float velocity; double gain; double tuning; double expression; };
    std::map<int32, Voice> voices;
};
}

BEGIN_FACTORY_DEF("Rachana Tests", "", "")
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::instrumentId), Steinberg::PClassInfo::kManyInstances, kVstAudioEffectClass, "Rachana Test Instrument", 0, "Instrument|Synth", "1.0.0", kVstVersionString, RachanaAudioTest::Fixture::createInstrument)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::effectId), Steinberg::PClassInfo::kManyInstances, kVstAudioEffectClass, "Rachana Test Effect", 0, "Fx", "1.0.0", kVstVersionString, RachanaAudioTest::Fixture::createEffect)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::controllerId), Steinberg::PClassInfo::kManyInstances, kVstComponentControllerClass, "Rachana Test Controller", 0, "", "1.0.0", kVstVersionString, RachanaAudioTest::FixtureController::create)
END_FACTORY
