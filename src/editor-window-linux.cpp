#include "plugin-editor.h"
#include "editor-run-loop-linux.h"
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <algorithm>
#include <cstdint>
#include <iostream>

namespace RachanaAudio {
using namespace Steinberg;

class LinuxEditorWindow final : public EditorWindow {
public:
    explicit LinuxEditorWindow(IPlugView* view) : view(view) {
        if (this->view->isPlatformTypeSupported(kPlatformTypeX11EmbedWindowID) != kResultTrue) return;
        ViewRect requested {};
        if (this->view->getSize(&requested) != kResultOk || !validSize(requested)) return;
        this->display = XOpenDisplay(nullptr);
        if (!this->display) {
            std::cerr << "Cannot open this VST3 editor on the Linux display. Use an X11 desktop or enable XWayland, then reopen the editor. Audio remains available.\n";
            return;
        }
        this->bounds = ViewRect(0, 0, requested.getWidth(), requested.getHeight());
        const int screen = DefaultScreen(this->display);
        this->root = RootWindow(this->display, screen);
        this->window = XCreateSimpleWindow(this->display, this->root, 0, 0, this->bounds.getWidth(), this->bounds.getHeight(), 0, BlackPixel(this->display, screen), BlackPixel(this->display, screen));
        if (!this->window) { this->close(); return; }
        this->parent = XCreateSimpleWindow(this->display, this->window, 0, 0, this->bounds.getWidth(), this->bounds.getHeight(), 0, BlackPixel(this->display, screen), BlackPixel(this->display, screen));
        if (!this->parent) { this->close(); return; }
        this->deleteWindow = XInternAtom(this->display, "WM_DELETE_WINDOW", False);
        this->protocols = XInternAtom(this->display, "WM_PROTOCOLS", False);
        this->xembed = XInternAtom(this->display, "_XEMBED", False);
        this->xembedInfo = XInternAtom(this->display, "_XEMBED_INFO", False);
        XSetWMProtocols(this->display, this->window, &this->deleteWindow, 1);
        XStoreName(this->display, this->window, "VST3");
        char className[] = "RachanaVST3";
        XClassHint classHint { className, className };
        XSetClassHint(this->display, this->window, &classHint);
        XSelectInput(this->display, this->window, StructureNotifyMask | FocusChangeMask);
        XSelectInput(this->display, this->parent, SubstructureNotifyMask | StructureNotifyMask | FocusChangeMask);
        this->updateSizeHints();
        XMapWindow(this->display, this->parent);
        if (!registerLinuxEditorEventSource(this, ConnectionNumber(this->display), [this] { return this->pump(); })) this->close();
    }
    ~LinuxEditorWindow() override { this->close(); }
    bool isOpen() const override { return this->display && this->window; }
    bool attach(IPlugFrame* frame) override {
        if (!this->isOpen() || !frame) return false;
        this->frameSet = true;
        this->view->setFrame(frame);
        if (this->view->attached(reinterpret_cast<void*>(static_cast<uintptr_t>(this->parent)), kPlatformTypeX11EmbedWindowID) != kResultOk) { this->close(); return false; }
        this->attached = true;
        this->view->onSize(&this->bounds);
        this->show();
        return true;
    }
    void show() override {
        if (!this->isOpen()) return;
        XMapRaised(this->display, this->window);
        const Atom active = XInternAtom(this->display, "_NET_ACTIVE_WINDOW", False);
        XEvent request {};
        request.xclient.type = ClientMessage; request.xclient.window = this->window; request.xclient.message_type = active; request.xclient.format = 32;
        request.xclient.data.l[0] = 1; request.xclient.data.l[1] = CurrentTime;
        XSendEvent(this->display, this->root, False, SubstructureRedirectMask | SubstructureNotifyMask, &request);
        XWindowAttributes attributes {};
        if (XGetWindowAttributes(this->display, this->window, &attributes) && attributes.map_state == IsViewable) {
            ::Window focusWindow = this->parent;
            if (this->child && XGetWindowAttributes(this->display, this->child, &attributes) && attributes.map_state == IsViewable) focusWindow = this->child;
            XSetInputFocus(this->display, focusWindow, RevertToParent, CurrentTime);
        }
        XFlush(this->display);
    }
    void close() override {
        if (!this->display || this->closing) return;
        this->closing = true;
        unregisterLinuxEditorEventSource(this);
        auto* display = this->display;
        const auto window = this->window;
        this->display = nullptr; this->window = 0; this->parent = 0; this->child = 0;
        if (this->attached) { this->attached = false; this->view->removed(); }
        if (this->frameSet) { this->frameSet = false; this->view->setFrame(nullptr); }
        if (window) XDestroyWindow(display, window);
        XCloseDisplay(display);
        this->closing = false;
    }
    bool resize(ViewRect& requested) override {
        if (!this->isOpen() || this->resizing || !validSize(requested)) return false;
        requested = ViewRect(0, 0, requested.getWidth(), requested.getHeight());
        this->applySize(requested, true);
        return true;
    }

private:
    static bool validSize(const ViewRect& size) { return size.right > size.left && size.bottom > size.top && int64(size.right) - size.left <= 16384 && int64(size.bottom) - size.top <= 16384; }
    void updateSizeHints() {
        XSizeHints hints {};
        hints.flags = PMinSize | PMaxSize;
        const bool resizable = this->view->canResize() == kResultTrue;
        hints.min_width = resizable ? 1 : this->bounds.getWidth(); hints.min_height = resizable ? 1 : this->bounds.getHeight();
        hints.max_width = resizable ? 16384 : this->bounds.getWidth(); hints.max_height = resizable ? 16384 : this->bounds.getHeight();
        XSetWMNormalHints(this->display, this->window, &hints);
    }
    void applySize(ViewRect size, bool resizeWindow) {
        this->resizing = true;
        this->bounds = size;
        if (resizeWindow) XResizeWindow(this->display, this->window, size.getWidth(), size.getHeight());
        XResizeWindow(this->display, this->parent, size.getWidth(), size.getHeight());
        if (this->child) XResizeWindow(this->display, this->child, size.getWidth(), size.getHeight());
        this->updateSizeHints();
        if (this->attached || this->frameSet) this->view->onSize(&this->bounds);
        this->resizing = false;
        if (this->display) XFlush(this->display);
    }
    void sendEmbed(long message, long detail = 0, long first = 0, long second = 0) {
        if (!this->display || !this->child) return;
        XEvent event {};
        event.xclient.type = ClientMessage; event.xclient.window = this->child; event.xclient.message_type = this->xembed; event.xclient.format = 32;
        event.xclient.data.l[0] = CurrentTime; event.xclient.data.l[1] = message; event.xclient.data.l[2] = detail; event.xclient.data.l[3] = first; event.xclient.data.l[4] = second;
        XSendEvent(this->display, this->child, False, NoEventMask, &event);
    }
    void updateChildMapping() {
        if (!this->display || !this->child) return;
        Atom actual = None;
        int format = 0;
        unsigned long count = 0, remaining = 0;
        unsigned char* bytes = nullptr;
        bool mapped = true;
        const int status = XGetWindowProperty(this->display, this->child, this->xembedInfo, 0, 2, False, this->xembedInfo, &actual, &format, &count, &remaining, &bytes);
        if (status == Success && bytes && actual == this->xembedInfo && format == 32 && count >= 2) mapped = reinterpret_cast<unsigned long*>(bytes)[1] & 1;
        if (bytes) XFree(bytes);
        if (mapped) XMapWindow(this->display, this->child); else XUnmapWindow(this->display, this->child);
        if (mapped && this->focused) this->focus(true);
    }
    void embedChild(::Window child) {
        if (!child || this->child || !this->display) return;
        XWindowAttributes attributes {};
        if (!XGetWindowAttributes(this->display, child, &attributes) || attributes.c_class != InputOutput) return;
        this->child = child;
        XSelectInput(this->display, this->child, PropertyChangeMask | StructureNotifyMask);
        this->sendEmbed(0, 0, static_cast<long>(this->parent), 0);
        this->updateChildMapping();
        XResizeWindow(this->display, this->child, this->bounds.getWidth(), this->bounds.getHeight());
        this->sendEmbed(this->focused ? 1 : 2);
    }
    void focus(bool active) {
        this->focused = active;
        if (this->attached) this->view->onFocus(active);
        this->sendEmbed(active ? 1 : 2);
        this->sendEmbed(active ? 4 : 5);
        if (active && this->display && this->child) {
            XWindowAttributes attributes {};
            if (XGetWindowAttributes(this->display, this->child, &attributes) && attributes.map_state == IsViewable) XSetInputFocus(this->display, this->child, RevertToParent, CurrentTime);
        }
    }
    void handle(const XEvent& event) {
        if (event.type == ClientMessage && event.xclient.format == 32 && event.xclient.window == this->window && event.xclient.message_type == this->protocols && static_cast<Atom>(event.xclient.data.l[0]) == this->deleteWindow) { this->close(); return; }
        if (event.type == DestroyNotify) {
            if (event.xdestroywindow.window == this->window) { this->window = 0; this->close(); }
            else if (event.xdestroywindow.window == this->child) this->child = 0;
            return;
        }
        if (event.type == CreateNotify && event.xcreatewindow.parent == this->parent) this->embedChild(event.xcreatewindow.window);
        if (event.type == ReparentNotify && event.xreparent.parent == this->parent) this->embedChild(event.xreparent.window);
        if (event.type == PropertyNotify && event.xproperty.window == this->child && event.xproperty.atom == this->xembedInfo) this->updateChildMapping();
        if (event.type == ClientMessage && event.xclient.format == 32 && event.xclient.message_type == this->xembed && event.xclient.data.l[1] == 3 && this->child) {
            XSetInputFocus(this->display, this->child, RevertToParent, CurrentTime); this->focus(true);
        }
        if ((event.type == FocusIn || event.type == FocusOut) && event.xfocus.detail != NotifyInferior && (event.xfocus.window == this->window || event.xfocus.window == this->parent)) this->focus(event.type == FocusIn);
        if (event.type == ConfigureNotify && event.xconfigure.window == this->window && this->attached && !this->resizing) {
            ViewRect requested(0, 0, event.xconfigure.width, event.xconfigure.height);
            if (!validSize(requested)) return;
            ViewRect accepted = requested;
            if (this->view->canResize() != kResultTrue) accepted = this->bounds;
            else {
                if (this->view->checkSizeConstraint(&accepted) != kResultOk) accepted = requested;
                if (!validSize(accepted)) accepted = this->bounds;
            }
            const bool corrected = accepted.getWidth() != requested.getWidth() || accepted.getHeight() != requested.getHeight();
            if (corrected || accepted.getWidth() != this->bounds.getWidth() || accepted.getHeight() != this->bounds.getHeight()) this->applySize(accepted, corrected);
        }
    }
    bool pump() {
        for (int idx = 0; this->display && idx < 256 && XPending(this->display); idx++) {
            XEvent event {};
            XNextEvent(this->display, &event);
            this->handle(event);
        }
        if (this->display) XFlush(this->display);
        return this->display && XPending(this->display);
    }
    IPtr<IPlugView> view;
    Display* display = nullptr;
    ::Window root = 0, window = 0, parent = 0, child = 0;
    Atom deleteWindow = None, protocols = None, xembed = None, xembedInfo = None;
    ViewRect bounds {};
    bool attached = false, frameSet = false, resizing = false, closing = false, focused = false;
};

void prepareLinuxEditorWindowPlatform() {
    XInitThreads();
    linuxEditorRunLoop();
}

std::unique_ptr<EditorWindow> createLinuxEditorWindow(IPlugView* view) {
    auto window = std::make_unique<LinuxEditorWindow>(view);
    if (window->isOpen()) return window;
    return nullptr;
}
}
