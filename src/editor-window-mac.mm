#include "plugin-editor.h"
#import <Cocoa/Cocoa.h>
#include <cmath>
#include <stdexcept>

namespace RachanaAudio { class MacEditorWindow; }

@interface RachanaVst3WindowDelegate : NSObject <NSWindowDelegate>
@property(nonatomic, assign) RachanaAudio::MacEditorWindow* owner;
@end

namespace RachanaAudio {
using namespace Steinberg;

void prepareMacEditorWindowPlatform() {
    if (![NSThread isMainThread]) throw std::runtime_error("Cannot open the plugin window outside the main thread. Reopen the plugin and try again.");
    static bool prepared = false;
    if (prepared) return;
    @autoreleasepool {
        NSApplication* application = [NSApplication sharedApplication];
        [application setActivationPolicy:NSApplicationActivationPolicyAccessory];
        [application finishLaunching];
        prepared = true;
    }
}

class MacEditorWindow final : public EditorWindow {
public:
    explicit MacEditorWindow(IPlugView* view) : view(view) {
        if (this->view->isPlatformTypeSupported(kPlatformTypeNSView) != kResultTrue) return;
        ViewRect size {};
        if (this->view->getSize(&size) != kResultOk || !validSize(size)) return;
        const NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | (this->view->canResize() == kResultTrue ? NSWindowStyleMaskResizable : 0);
        this->handle = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, size.getWidth(), size.getHeight()) styleMask:style backing:NSBackingStoreBuffered defer:NO];
        if (!this->handle) return;
        this->delegate = [RachanaVst3WindowDelegate new]; this->delegate.owner = this;
        this->handle.delegate = this->delegate; this->handle.title = @"VST3"; this->handle.releasedWhenClosed = NO;
        [this->handle center];
    }
    ~MacEditorWindow() override { this->close(); this->delegate.owner = nullptr; }
    bool attach(IPlugFrame* frame) override {
        if (!this->handle) return false;
        this->view->setFrame(frame);
        if (this->view->attached((__bridge void*)this->handle.contentView, kPlatformTypeNSView) != kResultOk) { this->close(); return false; }
        this->attached = true;
        const NSSize size = this->handle.contentView.bounds.size;
        ViewRect rect(0, 0, static_cast<int32>(size.width), static_cast<int32>(size.height));
        this->view->onSize(&rect); this->show(); return true;
    }
    bool isOpen() const override { return this->handle != nil; }
    void show() override {
        if (!this->handle) return;
        [NSApp activateIgnoringOtherApps:YES]; [this->handle deminiaturize:nil]; [this->handle makeKeyAndOrderFront:nil];
    }
    void close() override {
        if (!this->handle) return;
        @autoreleasepool {
            NSWindow* closing = this->handle;
            [closing close];
        }
    }
    bool resize(ViewRect& rect) override {
        if (!this->handle || this->resizing || !validSize(rect)) return false;
        NSRect content = [this->handle contentRectForFrameRect:this->handle.frame];
        content.origin.y -= rect.getHeight() - content.size.height;
        content.size = NSMakeSize(rect.getWidth(), rect.getHeight());
        this->resizing = true;
        [this->handle setFrame:[this->handle frameRectForContentRect:content] display:this->handle.visible animate:NO];
        this->view->onSize(&rect); this->resizing = false; return true;
    }
    NSSize constrain(NSSize frameSize) {
        if (!this->handle || !this->attached || this->resizing) return frameSize;
        NSRect frame = NSMakeRect(0, 0, frameSize.width, frameSize.height);
        NSRect content = [this->handle contentRectForFrameRect:frame];
        if (!std::isfinite(content.size.width) || !std::isfinite(content.size.height) || content.size.width < 1 || content.size.height < 1 || content.size.width > 16384 || content.size.height > 16384) return this->handle.frame.size;
        ViewRect rect(0, 0, static_cast<int32>(content.size.width), static_cast<int32>(content.size.height));
        if (this->view->checkSizeConstraint(&rect) != kResultOk || !validSize(rect)) return this->handle.frame.size;
        content.size = NSMakeSize(rect.getWidth(), rect.getHeight()); return [this->handle frameRectForContentRect:content].size;
    }
    void resized() {
        if (!this->handle || !this->attached || this->resizing) return;
        const NSSize size = this->handle.contentView.bounds.size;
        ViewRect rect(0, 0, static_cast<int32>(size.width), static_cast<int32>(size.height)), previous {};
        if (!validSize(rect) || (this->view->getSize(&previous) == kResultOk && previous.left == rect.left && previous.top == rect.top && previous.right == rect.right && previous.bottom == rect.bottom)) return;
        this->resizing = true; this->view->onSize(&rect); this->resizing = false;
    }
    void focus(bool focused) { if (this->attached) this->view->onFocus(focused); }
    void closed() {
        if (!this->handle) return;
        if (this->attached) { this->attached = false; this->view->removed(); }
        this->view->setFrame(nullptr); this->handle.delegate = nil; this->handle = nil;
    }
private:
    static bool validSize(const ViewRect& rect) { return rect.right > rect.left && rect.bottom > rect.top && int64(rect.right) - rect.left <= 16384 && int64(rect.bottom) - rect.top <= 16384; }
    IPtr<IPlugView> view;
    NSWindow* handle = nil;
    RachanaVst3WindowDelegate* delegate = nil;
    bool attached = false;
    bool resizing = false;
};

std::unique_ptr<EditorWindow> createMacEditorWindow(IPlugView* view) {
    auto window = std::make_unique<MacEditorWindow>(view);
    if (window->isOpen()) return window;
    return nullptr;
}
}

@implementation RachanaVst3WindowDelegate
- (NSSize)windowWillResize:(NSWindow*)sender toSize:(NSSize)frameSize { return self.owner ? self.owner->constrain(frameSize) : frameSize; }
- (void)windowDidResize:(NSNotification*)notification { if (self.owner) self.owner->resized(); }
- (void)windowDidBecomeKey:(NSNotification*)notification { if (self.owner) self.owner->focus(true); }
- (void)windowDidResignKey:(NSNotification*)notification { if (self.owner) self.owner->focus(false); }
- (void)windowWillClose:(NSNotification*)notification { if (self.owner) self.owner->closed(); }
@end
