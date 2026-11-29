#pragma once
#include "base/source/fobject.h"
#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include "plugin-recording.h"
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
void prepareEditorWindowPlatform();
#if defined(__APPLE__)
void prepareMacEditorWindowPlatform();
std::unique_ptr<EditorWindow> createMacEditorWindow(Steinberg::IPlugView* view);
#elif defined(__linux__)
void prepareLinuxEditorWindowPlatform();
std::unique_ptr<EditorWindow> createLinuxEditorWindow(Steinberg::IPlugView* view);
Steinberg::Linux::IRunLoop* linuxEditorRunLoop();
#endif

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
    bool setValidatedParameter(Steinberg::Vst::ParamID id, Steinberg::Vst::ParamValue value);
    void rememberGestureStart(Steinberg::Vst::ParamID id, Steinberg::Vst::ParamValue value);
    bool parameterGesture(const std::string& kind, Steinberg::Vst::ParamID id, Steinberg::Vst::ParamValue value);
    void clearParameterGestures();
    Steinberg::tresult setControllerParameter(Steinberg::Vst::ParamID id, Steinberg::Vst::ParamValue value);
    PluginRecording& recording();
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
#if defined(__linux__)
        if (Steinberg::FUnknownPrivate::iidEqual(_iid, Steinberg::getTUID<Steinberg::Linux::IRunLoop>())) return linuxEditorRunLoop()->queryInterface(_iid, obj);
#endif
    END_DEFINE_INTERFACES(FObject)
    REFCOUNT_METHODS(FObject)
private:
    bool canChangeParameter(Steinberg::Vst::ParamID id, bool automatable) const;
    Steinberg::IPtr<Steinberg::Vst::IEditController> controller;
    Steinberg::IPtr<Steinberg::IPlugView> view;
    std::unique_ptr<EditorWindow> window;
    std::map<Steinberg::Vst::ParamID, Steinberg::Vst::ParamValue> pending;
    std::map<Steinberg::Vst::ParamID, Steinberg::Vst::ParamValue> gestureStarts;
    uint64_t editRevision = 0;
    PluginRecording parameterRecording;
    uint32_t hostEditDepth = 0;
};
}
