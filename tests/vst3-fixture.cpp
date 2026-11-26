#include "public.sdk/source/vst/vstaudioeffect.h"
#include "public.sdk/source/vst/vsteditcontroller.h"
#include "public.sdk/source/main/pluginfactory.h"
#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include <array>
#include <cmath>

namespace RachanaAudioTest {
using namespace Steinberg;
using namespace Steinberg::Vst;
const FUID instrumentId(0x52414348, 0x414E4154, 0x45535449, 0x4E535452);
const FUID effectId(0x52414348, 0x414E4154, 0x45535445, 0x46464543);
const FUID controllerId(0x52414348, 0x414E4154, 0x45535443, 0x4F4E5452);

class FixtureController final : public EditController {
public:
    static FUnknown* create(void*) { return static_cast<IEditController*>(new FixtureController()); }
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
    tresult PLUGIN_API getState(IBStream* state) override { return state->write(&this->gain, sizeof(this->gain), nullptr); }
    tresult PLUGIN_API setState(IBStream* state) override { return state->read(&this->gain, sizeof(this->gain), nullptr); }
    tresult PLUGIN_API process(ProcessData& data) override {
        int32 nextEvent = 0;
        IParamValueQueue* gainChanges = nullptr;
        if (data.inputParameterChanges) for (int32 idx = 0; idx < data.inputParameterChanges->getParameterCount(); idx++) { auto* queue = data.inputParameterChanges->getParameterData(idx); if (queue->getParameterId() == 17) gainChanges = queue; }
        int32 nextPoint = 0;
        for (int32 frame = 0; frame < data.numSamples; frame++) {
            while (gainChanges && nextPoint < gainChanges->getPointCount()) {
                int32 offset = 0; ParamValue value = 0; gainChanges->getPoint(nextPoint, offset, value);
                if (offset > frame) break;
                this->gain = static_cast<float>(value); nextPoint++;
            }
            while (data.inputEvents && nextEvent < data.inputEvents->getEventCount()) {
                Event event {}; data.inputEvents->getEvent(nextEvent, event);
                if (event.sampleOffset > frame) break;
                nextEvent++;
                if (event.type == Event::kNoteOnEvent) this->velocities[event.noteOn.pitch] = event.noteOn.velocity;
                if (event.type == Event::kNoteOffEvent) this->velocities[event.noteOff.pitch] = 0;
            }
            double sample = 0;
            if (this->instrument) for (int32 pitch = 0; pitch < 128; pitch++) if (this->velocities[pitch]) {
                this->phases[pitch] += 440.0 * std::pow(2.0, (pitch - 69) / 12.0) / this->processSetup.sampleRate;
                this->phases[pitch] -= std::floor(this->phases[pitch]);
                sample += std::sin(this->phases[pitch] * 6.283185307179586) * this->velocities[pitch] * this->gain;
            }
            for (int32 channel = 0; channel < 2; channel++) data.outputs[0].channelBuffers32[channel][frame] = static_cast<float>(this->instrument ? sample : data.inputs[0].channelBuffers32[channel][frame] * this->gain);
        }
        data.outputs[0].silenceFlags = 0; return kResultOk;
    }
private:
    bool instrument;
    float gain = 0.25f;
    std::array<double, 128> phases {};
    std::array<float, 128> velocities {};
};
}

BEGIN_FACTORY_DEF("Rachana Tests", "", "")
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::instrumentId), Steinberg::PClassInfo::kManyInstances, kVstAudioEffectClass, "Rachana Test Instrument", 0, "Instrument|Synth", "1.0.0", kVstVersionString, RachanaAudioTest::Fixture::createInstrument)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::effectId), Steinberg::PClassInfo::kManyInstances, kVstAudioEffectClass, "Rachana Test Effect", 0, "Fx", "1.0.0", kVstVersionString, RachanaAudioTest::Fixture::createEffect)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::controllerId), Steinberg::PClassInfo::kManyInstances, kVstComponentControllerClass, "Rachana Test Controller", 0, "", "1.0.0", kVstVersionString, RachanaAudioTest::FixtureController::create)
END_FACTORY
