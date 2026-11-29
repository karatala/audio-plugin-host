#include "plugin-editor.h"
#if defined(_WIN32)
#include <windows.h>
#endif

namespace RachanaAudio {
using namespace Steinberg;
#if defined(_WIN32)
class WindowsEditorWindow final : public EditorWindow {
public:
    explicit WindowsEditorWindow(IPlugView* view) : view(view) {
        if (this->view->isPlatformTypeSupported(kPlatformTypeHWND) != kResultTrue) return;
        ViewRect size {};
        if (this->view->getSize(&size) != kResultOk || !validSize(size)) return;
        const auto instance = GetModuleHandleW(nullptr);
        WNDCLASSW definition {}; definition.lpfnWndProc = windowProcedure; definition.hInstance = instance; definition.lpszClassName = L"RachanaVst3Editor"; definition.hCursor = LoadCursor(nullptr, IDC_ARROW);
        RegisterClassW(&definition);
        const DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | (this->view->canResize() == kResultTrue ? WS_THICKFRAME | WS_MAXIMIZEBOX : 0);
        RECT bounds { 0, 0, size.right - size.left, size.bottom - size.top }; AdjustWindowRect(&bounds, style, FALSE);
        this->handle = CreateWindowExW(0, definition.lpszClassName, L"VST3", style, CW_USEDEFAULT, CW_USEDEFAULT, bounds.right - bounds.left, bounds.bottom - bounds.top, nullptr, nullptr, instance, this);
    }
    bool attach(IPlugFrame* frame) override {
        if (!this->handle) return false;
        ViewRect size {}; this->view->getSize(&size);
        this->view->setFrame(frame);
        if (this->view->attached(this->handle, kPlatformTypeHWND) != kResultOk) { this->close(); return false; }
        this->attached = true; this->view->onSize(&size); this->show(); return true;
    }
    ~WindowsEditorWindow() override { this->close(); }
    bool isOpen() const override { return this->handle != nullptr; }
    void show() override { if (this->handle) { ShowWindow(this->handle, SW_RESTORE); SetForegroundWindow(this->handle); } }
    void close() override { if (this->handle) DestroyWindow(this->handle); }
    bool resize(ViewRect& rect) override {
        if (!this->handle || !validSize(rect)) return false;
        RECT bounds { 0, 0, rect.right - rect.left, rect.bottom - rect.top }; AdjustWindowRect(&bounds, static_cast<DWORD>(GetWindowLongPtrW(this->handle, GWL_STYLE)), FALSE);
        this->resizing = true;
        SetWindowPos(this->handle, nullptr, 0, 0, bounds.right - bounds.left, bounds.bottom - bounds.top, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
        this->resizing = false; this->view->onSize(&rect); return true;
    }
private:
    static bool validSize(const ViewRect& rect) { return rect.right > rect.left && rect.bottom > rect.top && int64(rect.right) - rect.left <= 16384 && int64(rect.bottom) - rect.top <= 16384; }
    static LRESULT CALLBACK windowProcedure(HWND handle, UINT message, WPARAM first, LPARAM second) {
        auto* owner = reinterpret_cast<WindowsEditorWindow*>(GetWindowLongPtrW(handle, GWLP_USERDATA));
        if (message == WM_NCCREATE) { owner = static_cast<WindowsEditorWindow*>(reinterpret_cast<CREATESTRUCTW*>(second)->lpCreateParams); SetWindowLongPtrW(handle, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(owner)); }
        if (owner) {
            if (message == WM_CLOSE) { owner->close(); return 0; }
            if (message == WM_DESTROY) {
                if (owner->attached) { owner->view->removed(); owner->attached = false; }
                owner->view->setFrame(nullptr); owner->handle = nullptr; return 0;
            }
            if (message == WM_SIZE && owner->attached && !owner->resizing && first != SIZE_MINIMIZED) { ViewRect size(0, 0, LOWORD(second), HIWORD(second)); owner->view->onSize(&size); return 0; }
            if (message == WM_SIZING && owner->attached) {
                auto* requested = reinterpret_cast<RECT*>(second); RECT bounds {}; RECT client {}; GetWindowRect(handle, &bounds); GetClientRect(handle, &client);
                const int horizontal = bounds.right - bounds.left - client.right, vertical = bounds.bottom - bounds.top - client.bottom;
                ViewRect size(0, 0, requested->right - requested->left - horizontal, requested->bottom - requested->top - vertical);
                if (owner->view->checkSizeConstraint(&size) == kResultOk && validSize(size)) {
                    if (first == WMSZ_LEFT || first == WMSZ_TOPLEFT || first == WMSZ_BOTTOMLEFT) requested->left = requested->right - size.getWidth() - horizontal; else requested->right = requested->left + size.getWidth() + horizontal;
                    if (first == WMSZ_TOP || first == WMSZ_TOPLEFT || first == WMSZ_TOPRIGHT) requested->top = requested->bottom - size.getHeight() - vertical; else requested->bottom = requested->top + size.getHeight() + vertical;
                    return TRUE;
                }
            }
        }
        return DefWindowProcW(handle, message, first, second);
    }
    IPtr<IPlugView> view;
    HWND handle = nullptr;
    bool attached = false;
    bool resizing = false;
};
#endif

void prepareEditorWindowPlatform() {
#if defined(__APPLE__)
    prepareMacEditorWindowPlatform();
#elif defined(__linux__)
    prepareLinuxEditorWindowPlatform();
#endif
}
std::unique_ptr<EditorWindow> createEditorWindow(IPlugView* view) {
#if defined(_WIN32)
    auto window = std::make_unique<WindowsEditorWindow>(view);
    if (window->isOpen()) return window;
#elif defined(__APPLE__)
    return createMacEditorWindow(view);
#elif defined(__linux__)
    return createLinuxEditorWindow(view);
#endif
    return nullptr;
}
}
