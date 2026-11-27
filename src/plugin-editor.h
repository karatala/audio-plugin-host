#pragma once
#include "base/source/fobject.h"
#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include <map>
#include <memory>

namespace RachanaAudio {
class EditorWindow {
public:
    virtual ~EditorWindow() = default;
    virtual bool isOpen() const = 0;
    virtual bool attach(Steinberg::IPlugFrame* frame) = 0;
    virtual void show() = 0;
    virtual void close() = 0;
    virtual bool resize(Steinberg::ViewRect& rect) = 0;
};
std::unique_ptr<EditorWindow> createEditorWindow(Steinberg::IPlugView* view);

class PluginEditor final : public Steinberg::FObject, public Steinberg::Vst::IComponentHandler, public Steinberg::IPlugFrame {
public:
    explicit PluginEditor(Steinberg::Vst::IEditController* controller);
    ~PluginEditor() override;
    bool open();
    void close();
    bool isOpen() const;
    bool hasPendingChanges() const;
    void feed(Steinberg::Vst::ParameterChanges& changes);
    void update(Steinberg::Vst::ParameterChanges& changes);
    bool setParameter(Steinberg::Vst::ParamID id, Steinberg::Vst::ParamValue value);
    uint64_t revision() const;
    Steinberg::tresult PLUGIN_API beginEdit(Steinberg::Vst::ParamID id) override;
    Steinberg::tresult PLUGIN_API performEdit(Steinberg::Vst::ParamID id, Steinberg::Vst::ParamValue value) override;
    Steinberg::tresult PLUGIN_API endEdit(Steinberg::Vst::ParamID id) override;
    Steinberg::tresult PLUGIN_API restartComponent(Steinberg::int32 flags) override;
    Steinberg::tresult PLUGIN_API resizeView(Steinberg::IPlugView* view, Steinberg::ViewRect* size) override;
    OBJ_METHODS(PluginEditor, FObject)
    DEFINE_INTERFACES
        DEF_INTERFACE(Steinberg::Vst::IComponentHandler)
        DEF_INTERFACE(Steinberg::IPlugFrame)
    END_DEFINE_INTERFACES(FObject)
    REFCOUNT_METHODS(FObject)
private:
    Steinberg::IPtr<Steinberg::Vst::IEditController> controller;
    Steinberg::IPtr<Steinberg::IPlugView> view;
    std::unique_ptr<EditorWindow> window;
    std::map<Steinberg::Vst::ParamID, Steinberg::Vst::ParamValue> pending;
    uint64_t editRevision = 0;
};
}
