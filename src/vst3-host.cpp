#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/hosting/plugprovider.h"
#include "public.sdk/source/vst/hosting/hostclasses.h"
#include "public.sdk/source/vst/hosting/processdata.h"
#include "public.sdk/source/vst/hosting/eventlist.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include "public.sdk/source/vst/utility/memoryibstream.h"
#include "public.sdk/source/vst/utility/stringconvert.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstnoteexpression.h"
#include "host-input.h"
#include "plugin-editor.h"
#include "plugin-pitch.h"
#if defined(__linux__)
#include "editor-run-loop-linux.h"
#endif
#include <algorithm>
#include <cmath>
#include <iostream>
#include <iomanip>
#include <locale>
#include <map>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>
#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#endif

namespace RachanaAudio {

using namespace Steinberg;
using namespace Steinberg::Vst;

#if defined(__linux__)
class PluginApplication final : public HostApplication {
public:
    tresult PLUGIN_API queryInterface(const TUID interfaceId, void** object) override {
        if (FUnknownPrivate::iidEqual(interfaceId, getTUID<Linux::IRunLoop>())) return linuxEditorRunLoop()->queryInterface(interfaceId, object);
        return HostApplication::queryInterface(interfaceId, object);
    }
};
#else
using PluginApplication = HostApplication;
#endif
class PluginRunLoopLifetime {
public:
    ~PluginRunLoopLifetime() {
#if defined(__linux__)
        clearLinuxEditorRunLoop();
#endif
    }
};

std::string jsonString(const std::string& value) {
    std::string result = "\"";
    const char digits[] = "0123456789abcdef";
    for (const unsigned char character : value) {
        if (character == '"' || character == '\\') { result += '\\'; result += character; }
        else if (character < 32) { result += "\\u00"; result += digits[character >> 4]; result += digits[character & 15]; }
        else result += character;
    }
    return result + '"';
}

void readBytes(void* output, size_t size) {
    readHostBytes(output, size);
}

class ParameterRecordingError : public std::runtime_error { public: using std::runtime_error::runtime_error; };
void writeRecordingError(const std::string& message) {
    const auto bytes = "{\"error\":" + jsonString(message) + '}';
    std::cout << "RECORDING_ERROR " << bytes.size() << '\n'; std::cout.write(bytes.data(), bytes.size()); std::cout.flush();
}

class Plugin {
public:
    Plugin(const std::string& path, const std::string& classId, double sampleRate, bool protectAutomationState = false) : sampleRate(sampleRate), protectAutomationState(protectAutomationState) {
        std::string error;
        this->module = VST3::Hosting::Module::create(path, error);
        if (!this->module) throw std::runtime_error("Cannot load the VST3 plugin. Use a complete plugin for this operating system and processor, then scan again.");
        PluginContextFactory::instance().setPluginContext(&this->application);
#if defined(__linux__)
        this->module->getFactory().setHostContext(&this->application);
#endif
        for (const auto& info : this->module->getFactory().classInfos()) if (info.category() == kVstAudioEffectClass && info.ID().toString() == classId) {
            this->provider = owned(new PlugProvider(this->module->getFactory(), info, true));
            break;
        }
        if (!this->provider || !this->provider->initialize()) throw std::runtime_error("Cannot start this VST3 instrument or effect. Select another plugin or reinstall this one.");
        this->component = this->provider->getComponentPtr();
        this->controller = this->provider->getControllerPtr();
        this->pitch = std::make_unique<PluginPitch>(this->controller, classId);
        this->keyBasedReleases = !this->pitch->supportsNoteTuning() && (classId == "ABCDEF019182FAEB596D636B73796E6A" || classId == "56535456697461766974616C00000000" || classId == "ABCDEF019182FAEB566D624153675854");
        this->editor = owned(new PluginEditor(this->controller));
        this->processor = U::cast<IAudioProcessor>(this->component);
        if (!this->processor || this->processor->canProcessSampleSize(kSample32) != kResultTrue) throw std::runtime_error("This plugin cannot process float32 audio. Select a plugin that supports float32 processing.");
        this->configureAudioBuses();
        ProcessSetup setup { kRealtime, kSample32, 4096, sampleRate };
        if (this->processor->setupProcessing(setup) != kResultOk || !this->data.prepare(*this->component, 4096, kSample32)) throw std::runtime_error("Cannot prepare plugin audio. Select another plugin and try again.");
        if (!this->data.numOutputs || this->data.outputs[0].numChannels < 1 || this->data.outputs[0].numChannels > 2) throw std::runtime_error("This audio connection needs a mono or stereo plugin output. Select a mono or stereo instrument or effect.");
        if (this->component->setActive(true) != kResultOk || this->processor->setProcessing(true) != kResultOk) throw std::runtime_error("Cannot activate the plugin. Close its other instances and try again.");
        this->active = true;
        this->data.inputEvents = &this->events;
        this->data.inputParameterChanges = &this->parameters;
        this->data.outputParameterChanges = &this->outputParameters;
        this->data.processContext = &this->context;
        this->data.processMode = kRealtime;
        this->data.symbolicSampleSize = kSample32;
        this->reportedLatency = this->processor->getLatencySamples();
        this->writeProcessingStatus("READY");
    }

    ~Plugin() {
        this->editor->close();
        if (this->controller) this->controller->setComponentHandler(nullptr);
        this->editor.reset();
        if (this->active) { this->processor->setProcessing(false); this->component->setActive(false); }
        this->data.unprepare();
        this->processor.reset(); this->controller.reset(); this->component.reset(); this->provider.reset();
        PluginContextFactory::instance().setPluginContext(nullptr);
    }

    void render(std::istringstream& command) {
        this->checkLatency();
        uint32_t frames = 0, noteCount = 0, parameterCount = 0, controlCount = 0, inputCount = 0;
        int64 samplePosition = 0;
        double tempo = 0, quarterPosition = 0;
        int playing = 0;
        if (!(command >> frames >> samplePosition >> tempo >> quarterPosition >> playing >> noteCount >> parameterCount >> controlCount >> inputCount) || frames < 1 || frames > 4096 || samplePosition < 0 || !std::isfinite(tempo) || tempo <= 0 || !std::isfinite(quarterPosition) || noteCount > 4096 || parameterCount > 4096 || controlCount > 4096 || inputCount > 16 || (playing != 0 && playing != 1)) throw std::runtime_error("Cannot read the audio block. Use up to 4096 stereo frames and 16 auxiliary inputs, then reopen the plugin and try again.");
        std::vector<float> samples(frames * 2);
        readBytes(samples.data(), samples.size() * sizeof(float));
        if (std::any_of(samples.begin(), samples.end(), [](float value) { return !std::isfinite(value); })) throw std::runtime_error("Cannot process non-finite audio samples. Send finite stereo audio and try again.");
        for (const auto direction : { kInput, kOutput }) {
            const int32 busCount = direction == kInput ? this->data.numInputs : this->data.numOutputs;
            auto* buses = direction == kInput ? this->data.inputs : this->data.outputs;
            for (int32 idx = 0; idx < busCount; idx++) {
                buses[idx].silenceFlags = 0;
                for (int32 channel = 0; channel < buses[idx].numChannels; channel++) {
                    auto* buffer = buses[idx].channelBuffers32[channel];
                    for (uint32_t frame = 0; frame < frames; frame++) buffer[frame] = direction == kInput && idx == 0 ? samples[frame * 2 + std::min(channel, 1)] : 0;
                }
            }
        }
        std::set<uint32_t> inputIndices;
        for (uint32_t idx = 0; idx < inputCount; idx++) {
            uint32_t busIndex = 0; readBytes(&busIndex, sizeof(busIndex));
            const auto bus = std::find_if(this->audioInputBuses.begin(), this->audioInputBuses.end(), [busIndex](const AudioInputBus& candidate) { return candidate.index == busIndex && candidate.auxiliary; });
            if (!busIndex || bus == this->audioInputBuses.end() || busIndex >= static_cast<uint32_t>(this->data.numInputs) || this->data.inputs[busIndex].numChannels != bus->channels || !inputIndices.insert(busIndex).second) throw std::runtime_error("Cannot use sidechain input \"" + std::to_string(busIndex) + "\". Select an available auxiliary input once, or remove that sidechain connection.");
            std::vector<float> auxiliary(frames * 2); readBytes(auxiliary.data(), auxiliary.size() * sizeof(float));
            if (std::any_of(auxiliary.begin(), auxiliary.end(), [](float value) { return !std::isfinite(value); })) throw std::runtime_error("Cannot process non-finite sidechain samples. Send finite stereo audio with the same frame count as the main input.");
            for (uint32_t frame = 0; frame < frames; frame++) {
                if (bus->channels == 1) this->data.inputs[busIndex].channelBuffers32[0][frame] = auxiliary[frame * 2] * 0.5f + auxiliary[frame * 2 + 1] * 0.5f;
                else for (int32 channel = 0; channel < 2; channel++) this->data.inputs[busIndex].channelBuffers32[channel][frame] = auxiliary[frame * 2 + channel];
            }
        }
        this->events.clear();
        this->parameters.clearQueue();
        this->outputParameters.clearQueue();
        this->editor->feed(this->parameters);
        this->retainManualAutomationValues();
        this->editor->recording().beginBlock(playing != 0, samplePosition, quarterPosition, frames, tempo, this->sampleRate);
        if (playing && this->editor->recording().mode() != "read") for (const auto& baseline : this->editor->recording().baselines()) this->automationBaseline.emplace(baseline.first, baseline.second);
        for (const auto id : this->editor->recording().restores()) {
            const auto baseline = this->automationBaseline.find(id);
            if (baseline == this->automationBaseline.end()) continue;
            int32 queueIndex = 0, pointIndex = 0;
            this->parameters.addParameterData(id, queueIndex)->addPoint(0, baseline->second, pointIndex);
            this->editor->setControllerParameter(id, baseline->second);
        }
        std::vector<Event> inputEvents;
        inputEvents.reserve(noteCount + controlCount);
        for (uint32_t idx = 0; idx < noteCount; idx++) {
            uint32_t fields[5]; float velocity = 0, tuning = 0;
            readBytes(fields, sizeof(fields)); readBytes(&velocity, sizeof(velocity)); readBytes(&tuning, sizeof(tuning));
            if (fields[0] > 1 || fields[1] >= frames || fields[2] > 15 || fields[3] > 127 || fields[4] > 0x7fffffff || !std::isfinite(velocity) || velocity < 0 || velocity > 1 || !std::isfinite(tuning) || std::abs(tuning) > 12000) throw std::runtime_error("Cannot read the plugin note. Reopen the plugin and try again.");
            Event event {};
            event.sampleOffset = static_cast<int32>(fields[1]);
            event.type = fields[0] ? Event::kNoteOnEvent : Event::kNoteOffEvent;
            if (fields[0]) event.noteOn = { static_cast<int16>(fields[2]), static_cast<int16>(fields[3]), tuning, velocity, 0, static_cast<int32>(fields[4]) };
            else event.noteOff = { static_cast<int16>(fields[2]), static_cast<int16>(fields[3]), velocity, static_cast<int32>(fields[4]), tuning };
            inputEvents.push_back(event);
        }
        for (uint32_t idx = 0; idx < parameterCount; idx++) {
            uint32_t fields[2]; double value = 0;
            readBytes(fields, sizeof(fields)); readBytes(&value, sizeof(value));
            if (fields[1] >= frames || !std::isfinite(value) || (value != -1 && (value < 0 || value > 1))) throw std::runtime_error("Cannot read a plugin parameter. Use a value from 0 to 1, for example 0.5, or the saved-value restore command, and try again.");
            if (this->editor->recording().suppresses(fields[0])) continue;
            int32 queueIndex = 0, pointIndex = 0;
            if (value == -1) {
                if (!this->controller) continue;
                const int32 count = this->controller->getParameterCount();
                if (count < 0 || count > 65536) continue;
                bool supported = false;
                for (int32 idx = 0; idx < count; idx++) {
                    ParameterInfo info {};
                    if (this->controller->getParameterInfo(idx, info) == kResultOk && info.id == fields[0]) { supported = (info.flags & ParameterInfo::kCanAutomate) && !(info.flags & (ParameterInfo::kIsReadOnly | ParameterInfo::kIsHidden)); break; }
                }
                if (!supported) continue;
                const auto saved = this->automationBaseline.find(fields[0]);
                value = saved == this->automationBaseline.end() ? this->controller->getParamNormalized(fields[0]) : saved->second;
                if (!std::isfinite(value) || value < 0 || value > 1) continue;
            } else if (this->protectAutomationState && this->controller && !this->automationBaseline.count(fields[0])) this->automationBaseline[fields[0]] = this->controller->getParamNormalized(fields[0]);
            this->parameters.addParameterData(fields[0], queueIndex)->addPoint(fields[1], value, pointIndex);
            if (this->controller) this->editor->setControllerParameter(fields[0], value);
        }
        for (const auto& value : this->editor->recording().held()) {
            int32 queueIndex = 0, pointIndex = 0;
            this->parameters.addParameterData(value.first, queueIndex)->addPoint(0, value.second, pointIndex);
            if (this->controller) this->editor->setControllerParameter(value.first, value.second);
        }
        for (uint32_t idx = 0; idx < controlCount; idx++) {
            uint32_t fields[4]; double value = 0;
            readBytes(fields, sizeof(fields)); readBytes(&value, sizeof(value));
            if (fields[0] > 3 || fields[1] >= frames || fields[2] > 15 || fields[3] > (fields[0] == 0 ? 129u : fields[0] == 3 ? 12000u : 0x7fffffffu) || !std::isfinite(value) || value < 0 || value > 1) throw std::runtime_error("Cannot read plugin expression. Use a value from 0 to 1, for example 0.5, and try again.");
            if (fields[0] == 3) { this->pitch->tryAddChannelPitch(this->parameters, static_cast<int16>(fields[2]), static_cast<int32>(fields[1]), fields[3], value); continue; }
            if (fields[0] == 0) {
                const auto mapping = U::cast<IMidiMapping>(this->controller);
                ParamID parameter = 0;
                if (mapping && mapping->getMidiControllerAssignment(0, static_cast<int16>(fields[2]), static_cast<CtrlNumber>(fields[3]), parameter) == kResultOk) {
                    int32 queueIndex = 0, pointIndex = 0;
                    this->parameters.addParameterData(parameter, queueIndex)->addPoint(fields[1], value, pointIndex);
                }
                continue;
            }
            const auto expression = U::cast<INoteExpressionController>(this->controller);
            const NoteExpressionTypeID type = fields[0] == 1 ? kVolumeTypeID : kTuningTypeID;
            bool supported = false;
            if (expression) for (int32 typeIdx = 0; typeIdx < expression->getNoteExpressionCount(0, static_cast<int16>(fields[2])); typeIdx++) {
                NoteExpressionTypeInfo info {};
                if (expression->getNoteExpressionInfo(0, static_cast<int16>(fields[2]), typeIdx, info) == kResultOk && info.typeId == type && !(info.flags & NoteExpressionTypeInfo::kIsOneShot) && info.valueDesc.stepCount == 0 && value >= info.valueDesc.minimum && value <= info.valueDesc.maximum) { supported = true; break; }
            }
            if (!supported) continue;
            Event event {};
            event.sampleOffset = static_cast<int32>(fields[1]); event.type = Event::kNoteExpressionValueEvent;
            event.noteExpressionValue = { type, static_cast<int32>(fields[3]), value };
            inputEvents.push_back(event);
        }
        this->orderEvents(inputEvents);
        for (auto& event : this->resetNotes) if (this->events.addEvent(event) != kResultOk) throw std::runtime_error("Too many plugin notes in one audio block. Reduce the notes in this passage and try again.");
        auto nextNotes = this->activeNotes;
        bool hasPlayedNotes = this->hasPlayedNotes;
        for (auto& event : inputEvents) {
            bool forward = true;
            if (event.type == Event::kNoteOnEvent) {
                if (this->keyBasedReleases) for (const auto& held : nextNotes) if (held.second.noteOff.channel == event.noteOn.channel && held.second.noteOff.pitch == event.noteOn.pitch) {
                    auto release = held.second; release.sampleOffset = event.sampleOffset;
                    if (this->events.addEvent(release) != kResultOk) throw std::runtime_error("Too many plugin notes in one audio block. Reduce the notes in this passage and try again.");
                    break;
                }
                Event release {}; release.type = Event::kNoteOffEvent; release.noteOff = { event.noteOn.channel, event.noteOn.pitch, 0, event.noteOn.noteId, event.noteOn.tuning };
                nextNotes[{ event.noteOn.channel, event.noteOn.noteId }] = release; hasPlayedNotes = true;
            } else if (event.type == Event::kNoteOffEvent) {
                const auto previous = nextNotes.find({ event.noteOff.channel, event.noteOff.noteId });
                if (this->keyBasedReleases) {
                    forward = previous != nextNotes.end();
                    if (forward) for (const auto& held : nextNotes) {
                        if (held.first != previous->first && held.second.noteOff.channel == previous->second.noteOff.channel && held.second.noteOff.pitch == previous->second.noteOff.pitch) { forward = false; break; }
                    }
                }
                if (previous != nextNotes.end()) nextNotes.erase(previous);
            }
            if (forward && this->events.addEvent(event) != kResultOk) throw std::runtime_error("Too many plugin notes in one audio block. Reduce the notes in this passage and try again.");
        }
        this->data.numSamples = static_cast<int32>(frames);
        this->context.sampleRate = this->sampleRate;
        this->context.projectTimeSamples = samplePosition;
        this->context.projectTimeMusic = quarterPosition;
        this->context.tempo = tempo;
        this->context.state = ProcessContext::kProjectTimeMusicValid | ProcessContext::kTempoValid | (playing ? ProcessContext::kPlaying : 0);
        if (this->processor->process(this->data) != kResultOk) throw std::runtime_error("The plugin could not process this audio block. Reopen it or select another plugin.");
        this->resetNotes.clear();
        this->activeNotes = std::move(nextNotes); this->hasPlayedNotes = hasPlayedNotes;
        this->editor->update(this->outputParameters);
        this->checkLatency();
        for (uint32_t idx = 0; idx < frames; idx++) for (int32 channel = 0; channel < 2; channel++) {
            const float value = this->data.outputs[0].channelBuffers32[std::min(channel, this->data.outputs[0].numChannels - 1)][idx];
            if (!std::isfinite(value)) throw std::runtime_error("The plugin returned invalid audio. Stop playback and select another plugin.");
            samples[idx * 2 + channel] = value;
        }
        // Additional output buses follow the main output as stereo blocks of the same size, in the reported order. A mono bus is copied to both channels.
        for (const auto& bus : this->audioOutputBuses) {
            if (bus.index >= static_cast<uint32_t>(this->data.numOutputs) || this->data.outputs[bus.index].numChannels < 1) throw std::runtime_error("The plugin changed its audio outputs. Stop playback and reopen the instrument.");
            const auto& output = this->data.outputs[bus.index];
            for (uint32_t idx = 0; idx < frames; idx++) for (int32 channel = 0; channel < 2; channel++) {
                const float value = output.channelBuffers32[std::min(channel, output.numChannels - 1)][idx];
                if (!std::isfinite(value)) throw std::runtime_error("The plugin returned invalid audio. Stop playback and select another plugin.");
                samples.push_back(value);
            }
        }
        this->editor->recording().endBlock();
        std::cout << "AUDIO " << samples.size() * sizeof(float) << '\n';
        std::cout.write(reinterpret_cast<const char*>(samples.data()), samples.size() * sizeof(float));
        std::cout.flush();
    }

    void save() {
        this->flushEditorChanges();
        std::map<ParamID, ParamValue> current;
        for (const auto& entry : this->automationBaseline) current[entry.first] = this->controller->getParamNormalized(entry.first);
        this->flushAutomationValues(this->automationBaseline);
        ResizableMemoryIBStream componentState, controllerState;
        try {
            if (this->component->getState(&componentState) != kResultOk) throw std::runtime_error("The plugin could not save its state. Keep the project open and try again.");
            if (this->controller) this->controller->getState(&controllerState);
        } catch (...) { this->flushAutomationValues(current); throw; }
        this->flushAutomationValues(current);
        const auto componentBytes = componentState.take(); const auto controllerBytes = controllerState.take();
        std::cout << "STATE " << componentBytes.size() << ' ' << controllerBytes.size() << '\n';
        std::cout.write(reinterpret_cast<const char*>(componentBytes.data()), componentBytes.size());
        std::cout.write(reinterpret_cast<const char*>(controllerBytes.data()), controllerBytes.size()); std::cout.flush();
    }

    void reset() {
        this->flushEditorChanges();
        this->editor->recording().finish();
        this->editor->clearParameterGestures();
        this->flushAutomationValues(this->automationBaseline); this->automationBaseline.clear();
        if (this->controller) for (const auto& baseline : this->editor->recording().baselines()) {
            const auto value = this->controller->getParamNormalized(baseline.first);
            if (std::isfinite(value) && value >= 0 && value <= 1) this->editor->recording().updateBaseline(baseline.first, value);
        }
        this->stopNotes();
        if (this->processor->setProcessing(false) != kResultOk || this->component->setActive(false) != kResultOk) throw std::runtime_error("Cannot reset this plugin's sound. Stop playback and reopen the plugin.");
        this->active = false;
        this->events.clear(); this->parameters.clearQueue(); this->outputParameters.clearQueue();
        this->context = {}; this->data.numSamples = 0;
        this->configureAudioBuses();
        if (!this->data.prepare(*this->component, 4096, kSample32) || !this->data.numOutputs || this->data.outputs[0].numChannels < 1 || this->data.outputs[0].numChannels > 2) throw std::runtime_error("Cannot prepare this plugin's audio connections after reset. Select a plugin with a mono or stereo main output.");
        for (const auto direction : { kInput, kOutput }) {
            const int32 busCount = direction == kInput ? this->data.numInputs : this->data.numOutputs;
            auto* buses = direction == kInput ? this->data.inputs : this->data.outputs;
            for (int32 idx = 0; idx < busCount; idx++) {
                buses[idx].silenceFlags = 0;
                for (int32 channel = 0; channel < buses[idx].numChannels; channel++) std::fill_n(buses[idx].channelBuffers32[channel], 4096, 0.0f);
            }
        }
        if (this->component->setActive(true) != kResultOk) throw std::runtime_error("Cannot reactivate this plugin after resetting sound. Reopen the plugin and try again.");
        this->active = true;
        if (this->processor->setProcessing(true) != kResultOk) throw std::runtime_error("Cannot resume this plugin after resetting sound. Reopen the plugin and try again.");
        this->reportedLatency = this->processor->getLatencySamples();
        this->pitch->refresh();
        this->writeProcessingStatus("OK");
    }

    void load(std::istringstream& command) {
        uint32_t componentSize = 0, controllerSize = 0;
        if (!(command >> componentSize >> controllerSize) || uint64_t(componentSize) + controllerSize > 64 * 1024 * 1024) throw std::runtime_error("Cannot read the plugin state. Select a complete state smaller than 64 MiB and try again.");
        this->flushEditorChanges();
        this->editor->recording().finish();
        this->editor->clearParameterGestures();
        this->automationBaseline.clear();
        ResizableMemoryIBStream componentState, controllerState;
        std::vector<uint8> bytes(componentSize); readBytes(bytes.data(), bytes.size()); componentState.write(bytes.data(), componentSize, nullptr); componentState.rewind();
        if (this->component->setState(&componentState) != kResultOk) throw std::runtime_error("The plugin rejected its saved state. Install the matching plugin version and try again.");
        if (this->controller) { componentState.rewind(); this->controller->setComponentState(&componentState); }
        bytes.resize(controllerSize); readBytes(bytes.data(), bytes.size()); controllerState.write(bytes.data(), controllerSize, nullptr); controllerState.rewind();
        if (controllerSize && this->controller && this->controller->setState(&controllerState) != kResultOk) throw std::runtime_error("The plugin rejected its controller settings. Install the matching plugin version and try again.");
        if (this->controller) for (const auto& baseline : this->editor->recording().baselines()) {
            const auto value = this->controller->getParamNormalized(baseline.first);
            if (std::isfinite(value) && value >= 0 && value <= 1) this->editor->recording().updateBaseline(baseline.first, value);
        }
        this->reset();
    }

    void edit(std::istringstream& command) {
        std::string action; command >> action;
        if (action == "open") this->editor->open();
        else if (action == "close") this->editor->close();
        else if (action != "status") throw std::runtime_error("Cannot change the plugin window. Use open, close or status and try again.");
        std::cout << "EDITOR " << (this->editor->isOpen() ? 1 : 0) << ' ' << this->editor->revision() << '\n' << std::flush;
    }

    void describeMidiControllers() {
        const auto mapping = U::cast<IMidiMapping>(this->controller);
        std::cout << "MIDI-CONTROLLERS [";
        bool first = true;
        if (mapping) for (int32 controller = 0; controller < 128; controller++) {
            ParamID parameter = 0;
            if (mapping->getMidiControllerAssignment(0, 0, static_cast<CtrlNumber>(controller), parameter) != kResultOk) continue;
            if (!first) std::cout << ',';
            first = false;
            std::cout << controller;
        }
        std::cout << "]\n" << std::flush;
    }

    void describeParameters() {
        this->flushEditorChanges();
        std::ostringstream description; description.imbue(std::locale::classic()); description << std::setprecision(17) << '[';
        const int32 count = this->controller ? this->controller->getParameterCount() : 0;
        if (count < 0 || count > 65536) throw std::runtime_error("Cannot read the plugin parameters. Update the plugin or select another one.");
        for (int32 idx = 0; idx < count; idx++) {
            ParameterInfo info {}; String128 label {};
            if (this->controller->getParameterInfo(idx, info) != kResultOk) throw std::runtime_error("Cannot read the plugin parameters. Update the plugin or select another one.");
            const auto saved = this->automationBaseline.find(info.id);
            const auto value = saved == this->automationBaseline.end() ? this->controller->getParamNormalized(info.id) : saved->second;
            if (!std::isfinite(value) || value < 0 || value > 1 || !std::isfinite(info.defaultNormalizedValue) || info.defaultNormalizedValue < 0 || info.defaultNormalizedValue > 1 || info.stepCount < 0) throw std::runtime_error("The plugin returned an invalid parameter. Update the plugin or select another one.");
            this->controller->getParamStringByValue(info.id, value, label);
            info.title[127] = 0; info.units[127] = 0; label[127] = 0;
            if (idx) description << ',';
            description << "{\"id\":" << info.id << ",\"title\":" << jsonString(StringConvert::convert(info.title)) << ",\"units\":" << jsonString(StringConvert::convert(info.units)) << ",\"stepCount\":" << info.stepCount << ",\"defaultValue\":" << info.defaultNormalizedValue << ",\"value\":" << value << ",\"display\":" << jsonString(StringConvert::convert(label)) << ",\"flags\":" << info.flags << '}';
            if (description.tellp() > 8 * 1024 * 1024 - 1) throw std::runtime_error("The plugin returned too many parameter details. Select another plugin or use its native window.");
        }
        description << ']'; const auto bytes = description.str();
        std::cout << "PARAMETERS " << bytes.size() << '\n'; std::cout.write(bytes.data(), bytes.size()); std::cout.flush();
    }

    void describePitch() {
        this->pitch->refresh();
        std::cout << "PITCH " << (this->pitch->supportsNoteTuning() ? 1 : 0) << ' ' << (this->pitch->supportsChannelPitch() ? 1 : 0) << '\n' << std::flush;
    }

    void setParameter(std::istringstream& command) {
        uint32 id = 0; double value = 0;
        if (!(command >> id >> value) || !this->editor->setParameter(id, value)) throw std::runtime_error("Cannot change this plugin parameter. Select an editable parameter and a value from 0 to 1, for example 0.5.");
        std::cout << "EDITOR " << (this->editor->isOpen() ? 1 : 0) << ' ' << this->editor->revision() << '\n' << std::flush;
    }

    void convertParameter(std::istringstream& command) {
        uint64_t identifier = 0; std::string kind, extra, text; double requested = 0;
        if (!(command >> identifier >> kind)) throw std::runtime_error("Cannot read this plugin value. Select a parameter and use a value such as 440 Hz.");
        if (kind == "text") {
            uint32_t length = 0;
            if (!(command >> length) || length > 508 || command >> extra) throw std::runtime_error("Cannot read this plugin value. Use text of at most 127 characters, for example 440 Hz.");
            text.resize(length); readBytes(text.data(), length);
        } else if (!(command >> requested) || command >> extra) throw std::runtime_error("Cannot read this plugin value. Use a finite number, for example 440.");
        std::ostringstream response; response.imbue(std::locale::classic()); response << std::setprecision(17);
        try {
            if (identifier > 0xffffffff || !this->controller) throw std::runtime_error("Cannot convert this plugin value. Select a parameter from a plugin with an edit controller and try again.");
            const auto id = static_cast<ParamID>(identifier);
            ParameterInfo info {}; bool found = false;
            const int32 count = this->controller->getParameterCount();
            if (count < 0 || count > 65536) throw std::runtime_error("Cannot read this plugin's parameter list. Update the plugin or select another one.");
            for (int32 idx = 0; idx < count; idx++) if (this->controller->getParameterInfo(idx, info) == kResultOk && info.id == id) { found = true; break; }
            if (!found) throw std::runtime_error("Cannot find plugin parameter \"" + std::to_string(id) + "\". Refresh the parameter list and select an existing parameter.");
            ParamValue normalized = requested;
            if (kind == "text") {
                String128 input {};
                if (text.empty() || text.find('\0') != std::string::npos || !StringConvert::convert(text, input) || StringConvert::convert(input) != text) throw std::runtime_error("Cannot read this plugin value. Use text of at most 127 characters, for example 440 Hz.");
                if (this->controller->getParamValueByString(id, input, normalized) != kResultOk) throw std::runtime_error("This plugin cannot convert the text \"" + text + "\" for this parameter. Use its displayed value format, for example 440 Hz, or enter a normalized value from 0 to 1.");
            } else if (kind == "plain") {
                if (!std::isfinite(requested)) throw std::runtime_error("Cannot convert this plugin value. Use a finite plain value, for example 440.");
                normalized = this->controller->plainParamToNormalized(id, requested);
            } else if (kind != "normalized") throw std::runtime_error("Cannot convert this plugin value. Choose normalized, plain or text conversion and try again.");
            if (!std::isfinite(normalized) || normalized < 0 || normalized > 1) throw std::runtime_error("This plugin cannot convert that value to its parameter scale. Use its displayed value format or a normalized value from 0 to 1, for example 0.5.");
            String128 display {};
            if (this->controller->getParamStringByValue(id, normalized, display) != kResultOk) throw std::runtime_error("This plugin cannot format this parameter value. Use normalized values from 0 to 1 or the plugin's native controls.");
            display[127] = 0; info.units[127] = 0;
            const auto plain = this->controller->normalizedParamToPlain(id, normalized);
            response << "{\"id\":" << id << ",\"normalized\":" << normalized << ",\"plain\":";
            if (std::isfinite(plain)) response << plain; else response << "null";
            response << ",\"display\":" << jsonString(StringConvert::convert(display)) << ",\"units\":" << jsonString(StringConvert::convert(info.units)) << '}';
        } catch (const std::exception& error) { response.str(""); response.clear(); response << "{\"error\":" << jsonString(error.what()) << '}'; }
        const auto bytes = response.str();
        std::cout << "PARAMETER_CONVERSION " << bytes.size() << '\n'; std::cout.write(bytes.data(), bytes.size()); std::cout.flush();
    }

    void configureRecording(std::istringstream& command) {
        uint64_t generation = 0; uint32_t count = 0, readCount = 0; std::string mode, extra;
        if (!(command >> generation >> mode >> count >> readCount) || count > 65536 || readCount > 65536 || command >> extra) throw std::runtime_error("Cannot read plugin recording settings. Reopen the plugin and try again.");
        std::vector<uint32_t> ids(count), reads(readCount); readBytes(ids.data(), ids.size() * sizeof(uint32_t)); readBytes(reads.data(), reads.size() * sizeof(uint32_t));
        const std::set<uint32_t> parameters(ids.begin(), ids.end()), readIds(reads.begin(), reads.end());
        if (!generation || generation > 9007199254740991ULL || (mode != "read" && mode != "touch" && mode != "latch" && mode != "write") || parameters.size() != ids.size() || readIds.size() != reads.size() || !std::includes(parameters.begin(), parameters.end(), readIds.begin(), readIds.end())) throw ParameterRecordingError("Cannot arm plugin recording. Use Read, Touch, Latch or Write with distinct available parameters, then try again.");
        const auto available = this->recordingParameterInfo();
        for (const auto id : parameters) if (!available.count(id) || !(available.at(id).flags & ParameterInfo::kCanAutomate) || available.at(id).flags & (ParameterInfo::kIsReadOnly | ParameterInfo::kIsHidden)) throw ParameterRecordingError("Cannot record plugin parameter \"" + std::to_string(id) + "\". Refresh the parameter list and select an editable automatable parameter.");
        this->flushEditorChanges();
        std::map<uint32_t, double> baselines, readValues, resumeValues;
        for (const auto id : parameters) {
            const auto previous = this->automationBaseline.find(id);
            const auto value = previous == this->automationBaseline.end() ? this->controller->getParamNormalized(id) : previous->second;
            if (!std::isfinite(value) || value < 0 || value > 1) throw ParameterRecordingError("Cannot save this plugin parameter's starting value. Reopen the plugin and restart recording.");
            baselines[id] = value;
            if (readIds.count(id)) {
                const auto current = this->controller->getParamNormalized(id);
                if (!std::isfinite(current) || current < 0 || current > 1) throw ParameterRecordingError("Cannot read this plugin parameter's current value. Reopen the plugin and restart recording.");
                readValues[id] = current;
            }
        }
        if (mode == this->editor->recording().mode() && mode != "read") for (const auto& value : this->editor->recording().held()) if (parameters.count(value.first)) resumeValues.insert(value);
        this->editor->recording().finish(true); this->drainRecording();
        this->editor->clearParameterGestures();
        this->editor->recording().configure(generation, mode, baselines, readValues, resumeValues);
        if (mode != "read") for (const auto& baseline : baselines) this->automationBaseline.emplace(baseline.first, baseline.second);
    }

    void gestureParameters(std::istringstream& command) {
        uint64_t generation = 0; uint32_t count = 0; std::string kind, extra;
        if (!(command >> generation >> kind >> count) || count < 1 || count > 65536 || command >> extra) throw std::runtime_error("Cannot read these plugin controls. Reopen the plugin and try again.");
        std::vector<std::pair<uint32_t, double>> values(count);
        for (auto& value : values) { readBytes(&value.first, sizeof(value.first)); readBytes(&value.second, sizeof(value.second)); }
        if (generation && generation != this->editor->recording().generation()) throw ParameterRecordingError("Plugin recording changed before this gesture was applied. Start the gesture again in the current recording mode.");
        if (kind != "begin" && kind != "change" && kind != "end" && kind != "cancel") throw ParameterRecordingError("Cannot change these plugin controls. Use begin, change, end or cancel, then try again.");
        const bool editing = kind == "begin" || kind == "change";
        const auto available = editing ? this->recordingParameterInfo() : std::map<uint32_t, ParameterInfo> {}; std::set<uint32_t> ids;
        for (const auto& value : values) if (!ids.insert(value.first).second || !std::isfinite(value.second) || value.second < 0 || value.second > 1 || editing && (!available.count(value.first) || available.at(value.first).flags & ParameterInfo::kIsReadOnly)) throw ParameterRecordingError("Cannot change plugin parameter \"" + std::to_string(value.first) + "\". Select a distinct editable parameter and a value from 0 to 1, for example 0.5.");
        for (const auto& value : values) {
            if (kind == "begin" || kind == "change") {
                const auto baseline = this->automationBaseline.find(value.first);
                if (baseline != this->automationBaseline.end()) this->editor->rememberGestureStart(value.first, baseline->second);
            }
            if (!this->editor->parameterGesture(kind, value.first, value.second)) throw ParameterRecordingError("The plugin rejected parameter \"" + std::to_string(value.first) + "\". Refresh its controls and try the gesture again.");
        }
        std::cout << "RECORDING_OK\n" << std::flush;
    }

    void drainRecording() {
        const auto& recording = this->editor->recording();
        std::ostringstream response; response.imbue(std::locale::classic()); response << std::setprecision(17) << "{\"generation\":" << recording.generation() << ",\"events\":[";
        bool first = true;
        for (const auto& event : recording.events()) {
            if (!first) response << ','; first = false;
            response << "{\"generation\":" << event.generation << ",\"sequence\":" << event.sequence << ",\"kind\":" << jsonString(event.kind) << ",\"id\":" << event.id << ",\"value\":" << event.value << ",\"samplePosition\":" << event.samplePosition << ",\"quarterPosition\":" << event.quarterPosition << '}';
        }
        response << "],\"error\":" << (recording.error().empty() ? "null" : jsonString(recording.error())) << '}';
        const auto bytes = response.str();
        std::cout << "RECORDING " << bytes.size() << '\n'; std::cout.write(bytes.data(), bytes.size()); std::cout.flush();
        this->editor->recording().drained();
    }

private:
    std::map<uint32_t, ParameterInfo> recordingParameterInfo() const {
        std::map<uint32_t, ParameterInfo> result;
        const int32 count = this->controller ? this->controller->getParameterCount() : 0;
        if (count < 0 || count > 65536) throw ParameterRecordingError("Cannot read this plugin's controls for recording. Refresh its parameter list or select another plugin.");
        for (int32 idx = 0; idx < count; idx++) {
            ParameterInfo info {};
            if (this->controller->getParameterInfo(idx, info) != kResultOk || !result.emplace(info.id, info).second) throw ParameterRecordingError("Cannot read distinct plugin controls for recording. Refresh its parameter list or select another plugin.");
        }
        return result;
    }
    struct AudioInputBus { uint32_t index; int32 channels; std::string name; bool auxiliary; };
    struct AudioOutputBus { uint32_t index; int32 channels; std::string name; };
    void configureAudioBuses() {
        this->audioInputBuses.clear(); this->audioOutputBuses.clear();
        const int32 inputCount = this->component->getBusCount(kAudio, kInput);
        if (inputCount < 0 || inputCount > 64) throw std::runtime_error("Cannot read this plugin's audio inputs. Use a plugin with at most 64 input buses.");
        for (const auto direction : { kInput, kOutput }) {
            for (int32 idx = 0; idx < this->component->getBusCount(kAudio, direction); idx++) {
                BusInfo info {};
                if (this->component->getBusInfo(kAudio, direction, idx, info) != kResultOk) throw std::runtime_error("Cannot read the plugin audio connections. Reinstall the plugin or select another one.");
                const bool ordinary = !(info.flags & BusInfo::kIsControlVoltage);
                const bool supported = ordinary && info.channelCount >= 1 && info.channelCount <= 2;
                // Additional outputs are aux buses after the main output. At most 16 are activated and returned after the main output in each render reply.
                const bool auxiliaryOutput = direction == kOutput && idx > 0 && info.busType == kAux && supported && this->audioOutputBuses.size() < 16;
                const bool auxiliary = direction == kInput && idx > 0 && info.busType == kAux && supported;
                const bool enabled = info.busType == kMain || auxiliary || auxiliaryOutput;
                const auto activated = this->component->activateBus(kAudio, direction, idx, enabled);
                if (direction == kInput && enabled && supported && activated == kResultOk) {
                    info.name[127] = 0;
                    this->audioInputBuses.push_back({ static_cast<uint32_t>(idx), info.channelCount, StringConvert::convert(info.name), info.busType == kAux });
                }
                if (auxiliaryOutput && activated == kResultOk) {
                    info.name[127] = 0;
                    this->audioOutputBuses.push_back({ static_cast<uint32_t>(idx), info.channelCount, StringConvert::convert(info.name) });
                }
            }
            for (int32 idx = 0; idx < this->component->getBusCount(kEvent, direction); idx++) this->component->activateBus(kEvent, direction, idx, idx == 0);
        }
    }
    void writeProcessingStatus(const char* status) const {
        std::ostringstream description; description.imbue(std::locale::classic()); description << '[';
        for (size_t idx = 0; idx < this->audioInputBuses.size(); idx++) {
            const auto& bus = this->audioInputBuses[idx];
            if (idx) description << ',';
            description << "{\"index\":" << bus.index << ",\"name\":" << jsonString(bus.name) << ",\"channels\":" << bus.channels << ",\"kind\":" << jsonString(bus.auxiliary ? "aux" : "main") << '}';
        }
        for (size_t idx = 0; idx < this->audioOutputBuses.size(); idx++) {
            const auto& bus = this->audioOutputBuses[idx];
            if (idx || !this->audioInputBuses.empty()) description << ',';
            description << "{\"index\":" << bus.index << ",\"name\":" << jsonString(bus.name) << ",\"channels\":" << bus.channels << ",\"kind\":\"output\"}";
        }
        description << ']'; const auto bytes = description.str();
        if (bytes.size() > 64 * 1024) throw std::runtime_error("The plugin returned too many audio input details. Select another plugin.");
        std::cout << status << ' ' << this->reportedLatency << ' ' << this->processor->getTailSamples() << ' ' << bytes.size() << '\n';
        std::cout.write(bytes.data(), bytes.size()); std::cout.flush();
    }
    void orderEvents(std::vector<Event>& inputEvents) const {
        std::stable_sort(inputEvents.begin(), inputEvents.end(), [](const Event& first, const Event& second) { return first.sampleOffset < second.sampleOffset; });
        std::set<std::pair<int16, int32>> held;
        for (const auto& entry : this->activeNotes) held.insert(entry.first);
        auto first = inputEvents.begin();
        while (first != inputEvents.end()) {
            auto last = first;
            while (last != inputEvents.end() && last->sampleOffset == first->sampleOffset) ++last;
            std::set<std::pair<int16, int32>> attacks;
            std::set<int32> attackIds;
            for (auto current = first; current != last; ++current) if (current->type == Event::kNoteOnEvent) { attacks.insert({ current->noteOn.channel, current->noteOn.noteId }); attackIds.insert(current->noteOn.noteId); }
            const auto rank = [&](const Event& event) {
                if (event.type == Event::kNoteOnEvent) return 2;
                if (event.type == Event::kNoteOffEvent) { const auto key = std::make_pair(event.noteOff.channel, event.noteOff.noteId); return held.count(key) || !attacks.count(key) ? 1 : 4; }
                return attackIds.count(event.noteExpressionValue.noteId) ? 3 : 0;
            };
            std::stable_sort(first, last, [&](const Event& left, const Event& right) { return rank(left) < rank(right); });
            for (auto current = first; current != last; ++current) {
                if (current->type == Event::kNoteOnEvent) held.insert({ current->noteOn.channel, current->noteOn.noteId });
                else if (current->type == Event::kNoteOffEvent) held.erase({ current->noteOff.channel, current->noteOff.noteId });
            }
            first = last;
        }
    }
    void stopNotes() {
        if (!this->hasPlayedNotes && this->resetNotes.empty()) return;
        for (const auto& entry : this->activeNotes) this->resetNotes.push_back(entry.second);
        this->activeNotes.clear(); this->hasPlayedNotes = false;
        this->events.clear(); this->parameters.clearQueue(); this->outputParameters.clearQueue();
        for (auto& event : this->resetNotes) if (this->events.addEvent(event) != kResultOk) throw std::runtime_error("Cannot stop the plugin's held notes. Reopen the instrument and try again.");
        const auto mapping = U::cast<IMidiMapping>(this->controller);
        if (mapping) for (int16 channel = 0; channel < 16; channel++) for (const auto controller : { 64, 123, 120 }) {
            ParamID parameter = 0;
            if (mapping->getMidiControllerAssignment(0, channel, static_cast<CtrlNumber>(controller), parameter) != kResultOk) continue;
            int32 queueIndex = 0, pointIndex = 0;
            this->parameters.addParameterData(parameter, queueIndex)->addPoint(0, 0, pointIndex);
        }
        ProcessData flush {}; flush.processMode = kRealtime; flush.symbolicSampleSize = kSample32; flush.inputEvents = &this->events; flush.inputParameterChanges = &this->parameters; flush.outputParameterChanges = &this->outputParameters;
        if (this->processor->process(flush) != kResultOk) throw std::runtime_error("Cannot stop the plugin's held notes. Reopen the instrument and try again.");
        this->editor->update(this->outputParameters);
    }
    void flushEditorChanges() {
        if (!this->editor->hasPendingChanges()) return;
        this->parameters.clearQueue(); this->outputParameters.clearQueue(); this->editor->feed(this->parameters);
        this->retainManualAutomationValues();
        ProcessData flush {}; flush.processMode = kRealtime; flush.symbolicSampleSize = kSample32; flush.inputParameterChanges = &this->parameters; flush.outputParameterChanges = &this->outputParameters;
        if (this->processor->process(flush) != kResultOk) throw std::runtime_error("The plugin could not apply its edited settings. Keep the project open, reopen the plugin and try again.");
        this->editor->update(this->outputParameters);
    }
    void retainManualAutomationValues() {
        for (int32 idx = 0; idx < this->parameters.getParameterCount(); idx++) {
            auto* queue = this->parameters.getParameterData(idx); int32 offset = 0; ParamValue value = 0;
            if (!queue || !queue->getPointCount() || queue->getPoint(queue->getPointCount() - 1, offset, value) != kResultOk || this->editor->recording().protectsManual(queue->getParameterId())) continue;
            if (this->automationBaseline.count(queue->getParameterId())) this->automationBaseline[queue->getParameterId()] = value;
            this->editor->recording().updateBaseline(queue->getParameterId(), value);
        }
    }
    void flushAutomationValues(const std::map<ParamID, ParamValue>& values) {
        if (values.empty()) return;
        ParameterChanges changes;
        for (const auto& entry : values) { int32 queueIndex = 0, pointIndex = 0; changes.addParameterData(entry.first, queueIndex)->addPoint(0, entry.second, pointIndex); this->editor->setControllerParameter(entry.first, entry.second); }
        ProcessData flush {}; flush.processMode = kRealtime; flush.symbolicSampleSize = kSample32; flush.inputParameterChanges = &changes;
        if (this->processor->process(flush) != kResultOk) throw std::runtime_error("Cannot separate automation from this plugin's saved settings. Keep the project open and reopen the plugin before saving again.");
        this->checkLatency();
    }
    void checkLatency() const { if (this->processor->getLatencySamples() != this->reportedLatency) throw std::runtime_error("The VST3 plugin changed its audio delay. Stop playback and reopen the instrument, then try again."); }
    uint32 reportedLatency = 0;
    PluginApplication application;
    VST3::Hosting::Module::Ptr module;
    PluginRunLoopLifetime runLoopLifetime;
    IPtr<PlugProvider> provider;
    IPtr<IComponent> component;
    IPtr<IEditController> controller;
    IPtr<IAudioProcessor> processor;
    IPtr<PluginEditor> editor;
    std::unique_ptr<PluginPitch> pitch;
    HostProcessData data;
    EventList events { 8192 };
    ParameterChanges parameters;
    ParameterChanges outputParameters;
    ProcessContext context {};
    std::vector<AudioInputBus> audioInputBuses;
    std::vector<AudioOutputBus> audioOutputBuses;
    std::map<std::pair<int16, int32>, Event> activeNotes;
    bool keyBasedReleases = false;
    std::vector<Event> resetNotes;
    bool hasPlayedNotes = false;
    double sampleRate;
    bool active = false;
    bool protectAutomationState = false;
    std::map<ParamID, ParamValue> automationBaseline;
};

bool processHostCommand(Plugin& plugin, const std::string& line) {
    if (line.size() > 256) throw std::runtime_error("Cannot read the audio command. Reopen the plugin and try again.");
    std::istringstream command(line); command.imbue(std::locale::classic());
    std::string operation; command >> operation;
    if (operation == "render") {
        try { plugin.render(command); }
        catch (const std::exception& error) { std::cout << "ERROR " << jsonString(error.what()) << '\n' << std::flush; throw; }
    }
    else if (operation == "save") plugin.save();
    else if (operation == "load") plugin.load(command);
    else if (operation == "reset") {
        try { plugin.reset(); }
        catch (const std::exception& error) { std::cout << "ERROR " << jsonString(error.what()) << '\n' << std::flush; throw; }
    }
    else if (operation == "editor") plugin.edit(command);
    else if (operation == "parameters") plugin.describeParameters();
    else if (operation == "pitch-capabilities") plugin.describePitch();
    else if (operation == "midi-controllers") plugin.describeMidiControllers();
    else if (operation == "parameter") plugin.setParameter(command);
    else if (operation == "parameter-conversion") plugin.convertParameter(command);
    else if (operation == "recording-config" || operation == "recording-gesture" || operation == "recording-drain") {
        try {
            if (operation == "recording-config") plugin.configureRecording(command);
            else if (operation == "recording-gesture") plugin.gestureParameters(command);
            else plugin.drainRecording();
        } catch (const ParameterRecordingError& error) { writeRecordingError(error.what()); }
    }
    else if (operation == "close") return false;
    else throw std::runtime_error("Cannot read the audio command. Reopen the plugin and try again.");
    return true;
}

int run(const std::vector<std::string>& arguments) {
#if defined(__linux__)
    prepareEditorWindowPlatform();
#endif
    PlugProvider::setErrorStream(&std::cerr);
    if (arguments.size() == 2 && arguments[0] == "--scan") {
        std::string error;
        const auto module = VST3::Hosting::Module::create(arguments[1], error);
        if (!module) throw std::runtime_error("Cannot load this VST3 file. Use a complete plugin for this operating system and processor, then scan again.");
        std::cout << "[";
        bool first = true;
        for (const auto& info : module->getFactory().classInfos()) if (info.category() == kVstAudioEffectClass) {
            if (!first) std::cout << ',';
            first = false;
            std::cout << "{\"id\":" << jsonString(info.ID().toString()) << ",\"name\":" << jsonString(info.name()) << ",\"vendor\":" << jsonString(info.vendor()) << ",\"version\":" << jsonString(info.version()) << ",\"category\":" << jsonString(info.subCategoriesString()) << "}";
        }
        std::cout << "]\n"; return 0;
    }
    if ((arguments.size() != 4 && (arguments.size() != 5 || arguments[4] != "--protect-automation-state")) || arguments[0] != "--process") throw std::runtime_error("Choose --scan with a VST3 path, or --process with a VST3 path, class ID and sample rate, for example 48000.");
    const double sampleRate = std::stod(arguments[3]);
    if (!std::isfinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) throw std::runtime_error("Cannot use this sample rate. Select a rate from 8000 to 192000 Hz, for example 48000.");
    Plugin plugin(arguments[1], arguments[2], sampleRate, arguments.size() == 5);
#if defined(__APPLE__)
    runMacHostCommands([&plugin](const std::string& line) { return processHostCommand(plugin, line); });
#elif defined(_WIN32)
    runWindowsHostCommands([&plugin](const std::string& line) { return processHostCommand(plugin, line); });
#else
    std::string line;
    while (readHostLine(line)) if (!processHostCommand(plugin, line)) break;
#endif
    return 0;
}

}

#if defined(_WIN32)
int wmain(int count, wchar_t* values[]) {
    _setmode(_fileno(stdin), _O_BINARY); _setmode(_fileno(stdout), _O_BINARY);
    const HRESULT initialized = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    std::vector<std::string> arguments;
    for (int idx = 1; idx < count; idx++) arguments.push_back(Steinberg::Vst::StringConvert::convert(reinterpret_cast<const char16_t*>(values[idx])));
    int result = 1;
    try { result = RachanaAudio::run(arguments); } catch (const std::exception& error) { std::cerr << error.what() << '\n'; }
    if (SUCCEEDED(initialized)) CoUninitialize();
    return result;
}
#else
int main(int count, char* values[]) {
    try { return RachanaAudio::run(std::vector<std::string>(values + 1, values + count)); }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
#endif
