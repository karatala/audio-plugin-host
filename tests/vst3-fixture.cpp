#include "public.sdk/source/vst/vstaudioeffect.h"
#include "public.sdk/source/vst/vsteditcontroller.h"
#include "public.sdk/source/main/pluginfactory.h"
#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include "pluginterfaces/vst/ivstnoteexpression.h"
#include "public.sdk/source/common/pluginview.h"
#include "public.sdk/source/vst/utility/stringconvert.h"
#include <cmath>
#include <map>
#include <deque>
#include <cstring>
#include <locale>
#include <sstream>
#if defined(_WIN32)
#include <windows.h>
#endif

namespace RachanaAudioTest {
using namespace Steinberg;
using namespace Steinberg::Vst;
const FUID instrumentId(0x52414348, 0x414E4154, 0x45535449, 0x4E535452);
const FUID effectId(0x52414348, 0x414E4154, 0x45535445, 0x46464543);
const FUID controllerId(0x52414348, 0x414E4154, 0x45535443, 0x4F4E5452);
// Test-only identity exercises the verified Magical 8bit range adapter. Never distribute this fixture.
const FUID midiInstrumentId(0xABCDEF01, 0x9182FAEB, 0x596D636B, 0x73796E6A);
const FUID midiControllerId(0x52414348, 0x414E4154, 0x4553544D, 0x49444943);
const FUID discreteInstrumentId(0x56535456, 0x69746176, 0x6974616C, 0x00000000);
const FUID discreteControllerId(0x52414348, 0x414E4154, 0x45535444, 0x49534352);
const FUID noteIdInstrumentId(0x52414348, 0x414E4154, 0x4553544E, 0x4F544549);
const FUID multiOutputInstrumentId(0x52414348, 0x414E4154, 0x45535455, 0x4C544F55);

#if defined(_WIN32)
class FixtureView final : public CPluginView {
public:
    explicit FixtureView(EditController* controller) : controller(controller) { ViewRect size(0, 0, 240, 100); this->setRect(size); }
    tresult PLUGIN_API isPlatformTypeSupported(FIDString type) override { return std::strcmp(type, kPlatformTypeHWND) == 0 ? kResultTrue : kResultFalse; }
    tresult PLUGIN_API attached(void* parent, FIDString type) override {
        if (CPluginView::attached(parent, type) != kResultOk) return kResultFalse;
        this->child = CreateWindowW(L"STATIC", L"Rachana VST3 editor test", WS_CHILD | WS_VISIBLE, 0, 0, 220, 80, static_cast<HWND>(parent), nullptr, GetModuleHandleW(nullptr), nullptr);
        if (!this->child) return kResultFalse;
        SetWindowLongPtrW(this->child, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));
        this->controller->setParamNormalized(20, 1);
        this->controller->setParamNormalized(21, this->controller->getParamNormalized(21) + 0.01);
        SetTimer(this->child, 1, 30, timerProcedure); return kResultOk;
    }
    tresult PLUGIN_API removed() override {
        if (this->child) { KillTimer(this->child, 1); DestroyWindow(this->child); this->child = nullptr; }
        this->controller->setParamNormalized(20, 0); return CPluginView::removed();
    }
private:
    static void CALLBACK timerProcedure(HWND handle, UINT, UINT_PTR, DWORD) {
        auto* owner = reinterpret_cast<FixtureView*>(GetWindowLongPtrW(handle, GWLP_USERDATA));
        KillTimer(handle, 1);
        owner->controller->beginEdit(17); owner->controller->setParamNormalized(17, 0.75); owner->controller->performEdit(17, 0.75); owner->controller->endEdit(17);
        ViewRect size(0, 0, 320, 120); RECT client {};
        if (!owner->plugFrame || owner->plugFrame->resizeView(owner, &size) != kResultOk || !GetClientRect(static_cast<HWND>(owner->systemWindow), &client) || client.right != 320 || client.bottom != 120) owner->controller->setParamNormalized(20, 0);
    }
    IPtr<EditController> controller;
    HWND child = nullptr;
};
#endif

class FixtureController final : public EditController, public IMidiMapping, public INoteExpressionController {
public:
    explicit FixtureController(bool midiOnly = false, bool discretePitch = false) : midiOnly(midiOnly), discretePitch(discretePitch) {}
    static FUnknown* create(void*) { return static_cast<IEditController*>(new FixtureController()); }
    static FUnknown* createMidi(void*) { return static_cast<IEditController*>(new FixtureController(true)); }
    static FUnknown* createDiscrete(void*) { return static_cast<IEditController*>(new FixtureController(true, true)); }
    tresult PLUGIN_API initialize(FUnknown* context) override {
        const auto result = EditController::initialize(context);
        if (result != kResultOk) return result;
        this->parameters.addParameter(STR16("Gain"), STR16(""), 0, 0.25, ParameterInfo::kCanAutomate, 17);
        this->parameters.addParameter(STR16("Editor attached"), STR16(""), 1, 0, ParameterInfo::kIsReadOnly, 20);
        this->parameters.addParameter(STR16("Editor attachment count"), STR16(""), 100, 0, ParameterInfo::kIsReadOnly, 21);
        if (this->midiOnly && !this->discretePitch) this->parameters.addParameter(STR16("Bend Range"), STR16(""), 0, 4.0 / 576, ParameterInfo::kCanAutomate, 676106116);
        if (this->discretePitch) {
            this->parameters.addParameter(STR16("Pitch Bend Range"), STR16(""), 48, 2.0 / 48, ParameterInfo::kCanAutomate, 51602);
            this->parameters.addParameter(STR16("MPE Enabled"), STR16(""), 1, 0, ParameterInfo::kCanAutomate, 52567);
        }
        return kResultOk;
    }
    tresult PLUGIN_API setComponentState(IBStream* state) override {
        float gain = 0;
        if (!state || state->read(&gain, sizeof(gain), nullptr) != kResultOk) return kResultFalse;
        return this->setParamNormalized(17, gain);
    }
    IPlugView* PLUGIN_API createView(FIDString name) override {
#if defined(_WIN32)
        if (std::strcmp(name, ViewType::kEditor) == 0) return new FixtureView(this);
#endif
        return nullptr;
    }
    tresult PLUGIN_API getMidiControllerAssignment(int32 bus, int16 channel, CtrlNumber controller, ParamID& parameter) override {
        if (bus != 0 || channel != 0 || (controller != 1 && controller != 129)) return kResultFalse;
        parameter = controller == 1 ? 17 : 18; return kResultOk;
    }
    int32 PLUGIN_API getNoteExpressionCount(int32 bus, int16 channel) override { return !this->midiOnly && bus == 0 && channel == 0 ? 2 : 0; }
    tresult PLUGIN_API getNoteExpressionInfo(int32 bus, int16 channel, int32 index, NoteExpressionTypeInfo& info) override {
        if (this->midiOnly || bus != 0 || channel != 0 || index < 0 || index > 1) return kResultFalse;
        info = {}; info.typeId = index == 0 ? kVolumeTypeID : kTuningTypeID;
        info.valueDesc = { index == 0 ? 0.25 : 0.5, 0, 1, 0 }; return kResultOk;
    }
    tresult PLUGIN_API getNoteExpressionStringByValue(int32, int16, NoteExpressionTypeID, NoteExpressionValue, String128) override { return kNotImplemented; }
    tresult PLUGIN_API getNoteExpressionValueByString(int32, int16, NoteExpressionTypeID, const TChar*, NoteExpressionValue&) override { return kNotImplemented; }
    tresult PLUGIN_API getParamStringByValue(ParamID id, ParamValue value, String128 text) override {
        if (id == 51602 && this->discretePitch) { StringConvert::convert(std::to_string(std::lround(value * 48)) + " semitones", text); return kResultOk; }
        if (id != 676106116 || !this->midiOnly) return EditController::getParamStringByValue(id, value, text);
        StringConvert::convert(std::to_string(std::sqrt(value) * 24), text); return kResultOk;
    }
    tresult PLUGIN_API getParamValueByString(ParamID id, TChar* text, ParamValue& value) override {
        if (id == 51602 && this->discretePitch) return kNotImplemented;
        if (id != 676106116 || !this->midiOnly) return EditController::getParamValueByString(id, text, value);
        std::istringstream parsed(StringConvert::convert(text)); parsed.imbue(std::locale::classic()); double semitones = 0;
        if (!(parsed >> semitones) || semitones < 1 || semitones > 24) return kResultFalse;
        value = semitones * semitones / 576; return kResultOk;
    }
    OBJ_METHODS(FixtureController, EditController)
    DEFINE_INTERFACES
        DEF_INTERFACE(IMidiMapping)
        DEF_INTERFACE(INoteExpressionController)
    END_DEFINE_INTERFACES(EditController)
    REFCOUNT_METHODS(EditController)
private:
    bool midiOnly;
    bool discretePitch;
};

class Fixture final : public AudioEffect {
public:
    explicit Fixture(bool instrument, bool midiOnly = false, bool discretePitch = false, bool keyBasedRelease = false) : instrument(instrument), keyBasedRelease(keyBasedRelease) { this->setControllerClass(discretePitch ? discreteControllerId : midiOnly ? midiControllerId : controllerId); }
    static FUnknown* createInstrument(void*) { return static_cast<IAudioProcessor*>(new Fixture(true)); }
    static FUnknown* createEffect(void*) { return static_cast<IAudioProcessor*>(new Fixture(false)); }
    static FUnknown* createMidi(void*) { return static_cast<IAudioProcessor*>(new Fixture(true, true, false, true)); }
    static FUnknown* createDiscrete(void*) { return static_cast<IAudioProcessor*>(new Fixture(true, true, true, true)); }
    static FUnknown* createNoteIds(void*) { return static_cast<IAudioProcessor*>(new Fixture(true, true)); }
    // The multi-output instrument adds a stereo output (twice the main signal) and a mono output (half of it).
    static FUnknown* createMultiOutput(void*) { auto* fixture = new Fixture(true); fixture->multiOutput = true; return static_cast<IAudioProcessor*>(fixture); }
    tresult PLUGIN_API initialize(FUnknown* context) override {
        const auto result = AudioEffect::initialize(context);
        if (result != kResultOk) return result;
        if (this->instrument) this->addEventInput(STR16("Notes"), 1);
        else this->addAudioInput(STR16("Input"), SpeakerArr::kStereo);
        this->addAudioOutput(STR16("Output"), SpeakerArr::kStereo);
        if (this->multiOutput) { this->addAudioOutput(STR16("Snare"), SpeakerArr::kStereo, kAux, 0); this->addAudioOutput(STR16("Kick"), SpeakerArr::kMono, kAux, 0); }
        return kResultOk;
    }
    tresult PLUGIN_API canProcessSampleSize(int32 size) override { return size == kSample32 ? kResultTrue : kResultFalse; }
    tresult PLUGIN_API setProcessing(TBool) override { return kResultOk; }
    tresult PLUGIN_API setActive(TBool state) override { if (!state) { if (this->deferredStateClear) this->voices.clear(); this->delayLine.assign(static_cast<size_t>(this->latency) * 2, 0); this->bend = 0; this->deferredStateClear = false; } return AudioEffect::setActive(state); }
    uint32 PLUGIN_API getLatencySamples() override { return this->latency; }
    tresult PLUGIN_API getState(IBStream* state) override { if (state->write(&this->gain, sizeof(this->gain), nullptr) != kResultOk) return kResultFalse; return state->write(&this->latency, sizeof(this->latency), nullptr); }
    tresult PLUGIN_API setState(IBStream* state) override {
        uint32 latency = 0;
        if (state->read(&this->gain, sizeof(this->gain), nullptr) != kResultOk || state->read(&latency, sizeof(latency), nullptr) != kResultOk || latency > 8192) return kResultFalse;
        this->setLatency(latency); this->deferredStateClear = true; return kResultOk;
    }
    tresult PLUGIN_API process(ProcessData& data) override {
        if (!data.numSamples) { this->applyParameters(data, 0); return kResultOk; }
        int32 nextEvent = 0;
        for (int32 frame = 0; frame < data.numSamples; frame++) {
            this->applyParameters(data, frame);
            while (data.inputEvents && nextEvent < data.inputEvents->getEventCount()) {
                Event event {}; data.inputEvents->getEvent(nextEvent, event);
                if (event.sampleOffset > frame) break;
                nextEvent++;
                if (event.type == Event::kNoteOnEvent) this->voices[event.noteOn.noteId] = { event.noteOn.channel, event.noteOn.pitch, 0, event.noteOn.velocity, 1, event.noteOn.tuning / 100.0, 0 };
                if (event.type == Event::kNoteOffEvent) {
                    if (this->keyBasedRelease) for (auto voice = this->voices.begin(); voice != this->voices.end();) {
                        if (voice->second.channel == event.noteOff.channel && voice->second.pitch == event.noteOff.pitch) voice = this->voices.erase(voice); else ++voice;
                    }
                    else this->voices.erase(event.noteOff.noteId);
                }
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
                voice.phase += 440.0 * std::pow(2.0, (voice.pitch - 69 + voice.tuning + voice.expression + this->bend * this->bendRange) / 12.0) / this->processSetup.sampleRate;
                voice.phase -= std::floor(voice.phase);
                sample += std::sin(voice.phase * 6.283185307179586) * voice.velocity * voice.gain * this->gain;
            }
            for (int32 channel = 0; channel < 2; channel++) {
                this->delayLine.push_back(static_cast<float>(this->instrument ? sample : data.inputs[0].channelBuffers32[channel][frame] * this->gain));
                data.outputs[0].channelBuffers32[channel][frame] = this->delayLine.front(); this->delayLine.pop_front();
            }
            if (this->multiOutput && data.numOutputs > 2 && data.outputs[1].channelBuffers32 && data.outputs[2].channelBuffers32) {
                for (int32 channel = 0; channel < 2; channel++) data.outputs[1].channelBuffers32[channel][frame] = static_cast<float>(sample) * 2.0f;
                data.outputs[2].channelBuffers32[0][frame] = static_cast<float>(sample) * 0.5f;
            }
        }
        if (this->deferredStateClear) { this->voices.clear(); this->deferredStateClear = false; }
        for (int32 bus = 0; bus < data.numOutputs; bus++) data.outputs[bus].silenceFlags = 0;
        return kResultOk;
    }
private:
    void applyParameters(ProcessData& data, int32 frame) {
        if (data.inputParameterChanges) for (int32 idx = 0; idx < data.inputParameterChanges->getParameterCount(); idx++) {
            auto* queue = data.inputParameterChanges->getParameterData(idx);
            for (int32 point = 0; point < queue->getPointCount(); point++) {
                int32 offset = 0; ParamValue value = 0; queue->getPoint(point, offset, value);
                if (offset != frame) continue;
                if (queue->getParameterId() == 17) this->gain = static_cast<float>(value);
                if (queue->getParameterId() == 18) this->bend = (value - 0.5) * 2;
                if (queue->getParameterId() == 676106116) this->bendRange = std::sqrt(value) * 24;
                if (queue->getParameterId() == 51602) this->bendRange = value * 48;
                if (queue->getParameterId() == 19) this->setLatency(static_cast<uint32>(value * 128));
            }
        }
    }
    void setLatency(uint32 latency) { this->latency = latency; this->delayLine.assign(static_cast<size_t>(latency) * 2, 0); }
    uint32 latency = 0;
    std::deque<float> delayLine;
    bool instrument;
    bool keyBasedRelease;
    bool multiOutput = false;
    float gain = 0.25f;
    double bend = 0;
    double bendRange = 2;
    bool deferredStateClear = false;
    struct Voice { int16 channel; int16 pitch; double phase; float velocity; double gain; double tuning; double expression; };
    std::map<int32, Voice> voices;
};
}

BEGIN_FACTORY_DEF("Rachana Tests", "", "")
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::instrumentId), Steinberg::PClassInfo::kManyInstances, kVstAudioEffectClass, "Rachana Test Instrument", 0, "Instrument|Synth", "1.0.0", kVstVersionString, RachanaAudioTest::Fixture::createInstrument)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::effectId), Steinberg::PClassInfo::kManyInstances, kVstAudioEffectClass, "Rachana Test Effect", 0, "Fx", "1.0.0", kVstVersionString, RachanaAudioTest::Fixture::createEffect)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::midiInstrumentId), Steinberg::PClassInfo::kManyInstances, kVstAudioEffectClass, "Rachana Test MIDI Instrument", 0, "Instrument|Synth", "1.0.0", kVstVersionString, RachanaAudioTest::Fixture::createMidi)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::discreteInstrumentId), Steinberg::PClassInfo::kManyInstances, kVstAudioEffectClass, "Rachana Test Discrete Instrument", 0, "Instrument|Synth", "1.0.0", kVstVersionString, RachanaAudioTest::Fixture::createDiscrete)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::noteIdInstrumentId), Steinberg::PClassInfo::kManyInstances, kVstAudioEffectClass, "Rachana Test Note ID Instrument", 0, "Instrument|Synth", "1.0.0", kVstVersionString, RachanaAudioTest::Fixture::createNoteIds)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::multiOutputInstrumentId), Steinberg::PClassInfo::kManyInstances, kVstAudioEffectClass, "Rachana Test Multi-Output Instrument", 0, "Instrument|Synth", "1.0.0", kVstVersionString, RachanaAudioTest::Fixture::createMultiOutput)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::controllerId), Steinberg::PClassInfo::kManyInstances, kVstComponentControllerClass, "Rachana Test Controller", 0, "", "1.0.0", kVstVersionString, RachanaAudioTest::FixtureController::create)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::midiControllerId), Steinberg::PClassInfo::kManyInstances, kVstComponentControllerClass, "Rachana Test MIDI Controller", 0, "", "1.0.0", kVstVersionString, RachanaAudioTest::FixtureController::createMidi)
DEF_CLASS2(INLINE_UID_FROM_FUID(RachanaAudioTest::discreteControllerId), Steinberg::PClassInfo::kManyInstances, kVstComponentControllerClass, "Rachana Test Discrete Controller", 0, "", "1.0.0", kVstVersionString, RachanaAudioTest::FixtureController::createDiscrete)
END_FACTORY
