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
tresult PLUGIN_API PluginEditor::beginEdit(ParamID) { return kResultOk; }
tresult PLUGIN_API PluginEditor::endEdit(ParamID) { return kResultOk; }
tresult PLUGIN_API PluginEditor::performEdit(ParamID id, ParamValue value) {
    if (!std::isfinite(value) || value < 0 || value > 1) return kInvalidArgument;
    this->pending[id] = value; this->editRevision++; return kResultOk;
}
tresult PLUGIN_API PluginEditor::restartComponent(int32 flags) {
    if (flags & (kReloadComponent | kIoChanged | kLatencyChanged)) return kNotImplemented;
    if (flags & kParamValuesChanged) {
        const int32 count = this->controller->getParameterCount();
        for (int32 idx = 0; idx < count; idx++) { ParameterInfo info {}; if (this->controller->getParameterInfo(idx, info) == kResultOk && !(info.flags & ParameterInfo::kIsReadOnly)) this->performEdit(info.id, this->controller->getParamNormalized(info.id)); }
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
        if (queue && queue->getPointCount() && queue->getPoint(queue->getPointCount() - 1, offset, value) == kResultOk && std::isfinite(value) && value >= 0 && value <= 1) this->controller->setParamNormalized(queue->getParameterId(), value);
    }
}
bool PluginEditor::setParameter(ParamID id, ParamValue value) {
    if (!this->controller || !std::isfinite(value) || value < 0 || value > 1) return false;
    for (int32 idx = 0; idx < this->controller->getParameterCount(); idx++) {
        ParameterInfo info {};
        if (this->controller->getParameterInfo(idx, info) != kResultOk || info.id != id) continue;
        if (info.flags & ParameterInfo::kIsReadOnly || this->controller->setParamNormalized(id, value) != kResultOk) return false;
        return this->performEdit(id, this->controller->getParamNormalized(id)) == kResultOk;
    }
    return false;
}
}
