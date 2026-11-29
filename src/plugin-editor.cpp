#include "plugin-editor.h"
#include <cmath>

namespace RachanaAudio {
using namespace Steinberg;
using namespace Steinberg::Vst;

PluginEditor::PluginEditor(IEditController* controller) : controller(controller) { if (this->controller) this->controller->setComponentHandler(this); }
PluginEditor::~PluginEditor() { this->close(); }
bool PluginEditor::open() {
    if (!this->controller) return false;
    if (this->window && this->window->isOpen()) { this->window->show(); return true; }
    this->window.reset();
    prepareEditorWindowPlatform();
    this->view = owned(this->controller->createView(ViewType::kEditor));
    if (!this->view) return false;
    this->window = createEditorWindow(this->view);
    if (!this->window || !this->window->attach(this)) { this->close(); return false; }
    return true;
}
void PluginEditor::close() { if (this->window) this->window->close(); this->window.reset(); this->view.reset(); }
bool PluginEditor::isOpen() const { return this->window && this->window->isOpen(); }
bool PluginEditor::hasPendingChanges() const { return !this->pending.empty(); }
uint64_t PluginEditor::revision() const { return this->editRevision; }
PluginRecording& PluginEditor::recording() { return this->parameterRecording; }
tresult PLUGIN_API PluginEditor::beginEdit(ParamID id) {
    if (this->controller && !this->hostEditDepth) this->parameterGesture("begin", id, 0);
    return kResultOk;
}
tresult PLUGIN_API PluginEditor::endEdit(ParamID id) {
    if (this->controller && !this->hostEditDepth) this->parameterGesture("end", id, 0);
    return kResultOk;
}
tresult PLUGIN_API PluginEditor::performEdit(ParamID id, ParamValue value) {
    if (!std::isfinite(value) || value < 0 || value > 1) return kInvalidArgument;
    if (this->hostEditDepth) return kResultOk;
    this->pending[id] = value; this->editRevision++; this->parameterRecording.gesture("change", id, value); return kResultOk;
}
tresult PLUGIN_API PluginEditor::restartComponent(int32 flags) {
    if (flags & (kReloadComponent | kIoChanged | kLatencyChanged)) return kNotImplemented;
    if (this->hostEditDepth) return kResultOk;
    if (flags & kParamValuesChanged) {
        const int32 count = this->controller->getParameterCount();
        for (int32 idx = 0; idx < count; idx++) {
            ParameterInfo info {};
            if (this->controller->getParameterInfo(idx, info) != kResultOk || info.flags & ParameterInfo::kIsReadOnly) continue;
            const auto value = this->controller->getParamNormalized(info.id);
            if (std::isfinite(value) && value >= 0 && value <= 1) { this->pending[info.id] = value; this->editRevision++; }
        }
    }
    return kResultOk;
}
tresult PLUGIN_API PluginEditor::resizeView(IPlugView* view, ViewRect* size) { return view == this->view.get() && size && this->window && this->window->resize(*size) ? kResultOk : kResultFalse; }
void PluginEditor::feed(ParameterChanges& changes) {
    for (const auto& parameter : this->pending) { int32 queueIndex = 0, pointIndex = 0; changes.addParameterData(parameter.first, queueIndex)->addPoint(0, parameter.second, pointIndex); }
    this->pending.clear();
}
void PluginEditor::update(ParameterChanges& changes) {
    if (!this->controller) return;
    for (int32 idx = 0; idx < changes.getParameterCount(); idx++) {
        auto* queue = changes.getParameterData(idx); int32 offset = 0; ParamValue value = 0;
        if (queue && queue->getPointCount() && queue->getPoint(queue->getPointCount() - 1, offset, value) == kResultOk && std::isfinite(value) && value >= 0 && value <= 1) this->setControllerParameter(queue->getParameterId(), value);
    }
}
bool PluginEditor::setParameter(ParamID id, ParamValue value) {
    return std::isfinite(value) && value >= 0 && value <= 1 && this->canChangeParameter(id, false) && this->setValidatedParameter(id, value);
}
bool PluginEditor::canChangeParameter(ParamID id, bool automatable) const {
    if (!this->controller) return false;
    const auto count = this->controller->getParameterCount();
    if (count < 0 || count > 65536) return false;
    for (int32 idx = 0; idx < count; idx++) {
        ParameterInfo info {};
        if (this->controller->getParameterInfo(idx, info) != kResultOk || info.id != id) continue;
        return !(info.flags & ParameterInfo::kIsReadOnly) && (!automatable || (info.flags & ParameterInfo::kCanAutomate) && !(info.flags & ParameterInfo::kIsHidden));
    }
    return false;
}
bool PluginEditor::setValidatedParameter(ParamID id, ParamValue value) {
    if (!this->controller || !std::isfinite(value) || value < 0 || value > 1 || this->setControllerParameter(id, value) != kResultOk) return false;
    const auto current = this->controller->getParamNormalized(id);
    if (!std::isfinite(current) || current < 0 || current > 1) return false;
    this->pending[id] = current; this->editRevision++; return true;
}
void PluginEditor::rememberGestureStart(ParamID id, ParamValue value) { if (std::isfinite(value) && value >= 0 && value <= 1) this->gestureStarts.emplace(id, value); }
void PluginEditor::clearParameterGestures() { this->gestureStarts.clear(); }
bool PluginEditor::parameterGesture(const std::string& kind, ParamID id, ParamValue value) {
    if (kind == "end" || kind == "cancel") {
        const auto start = this->gestureStarts.find(id), pending = this->pending.find(id);
        const auto held = this->parameterRecording.held().find(id), baseline = this->parameterRecording.baselines().find(id);
        const auto retained = pending != this->pending.end() ? pending->second : held != this->parameterRecording.held().end() ? held->second : start != this->gestureStarts.end() ? start->second : baseline != this->parameterRecording.baselines().end() ? baseline->second : 0;
        if (kind == "cancel" && start != this->gestureStarts.end() && !this->parameterRecording.protectsManual(id)) this->setParameter(id, start->second);
        if (!this->canChangeParameter(id, true)) this->parameterRecording.forceRelease(kind, id);
        else if (kind == "end" || start != this->gestureStarts.end()) this->parameterRecording.gesture(kind, id, kind == "cancel" ? start->second : retained);
        this->gestureStarts.erase(id);
        return true;
    }
    if (!this->controller) return false;
    const auto current = this->controller->getParamNormalized(id);
    if (!std::isfinite(current) || current < 0 || current > 1) return false;
    if (kind == "begin" || kind == "change") this->rememberGestureStart(id, current);
    if (kind == "change") {
        if (!this->setValidatedParameter(id, value)) return false;
        this->parameterRecording.gesture(kind, id, this->controller->getParamNormalized(id));
    } else if (kind == "begin") this->parameterRecording.gesture(kind, id, current);
    else return false;
    return true;
}
tresult PluginEditor::setControllerParameter(ParamID id, ParamValue value) {
    if (!this->controller) return kResultFalse;
    this->hostEditDepth++;
    try { const auto result = this->controller->setParamNormalized(id, value); this->hostEditDepth--; return result; }
    catch (...) { this->hostEditDepth--; throw; }
}
}
