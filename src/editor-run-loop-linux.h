#pragma once
#include "pluginterfaces/gui/iplugview.h"
#include <cstddef>
#include <functional>

namespace RachanaAudio {
Steinberg::Linux::IRunLoop* linuxEditorRunLoop();
void clearLinuxEditorRunLoop();
bool registerLinuxEditorEventSource(void* owner, int descriptor, std::function<bool()> pump);
void unregisterLinuxEditorEventSource(void* owner);
size_t readLinuxHostInput(char* output, size_t size);
void pumpLinuxHostEvents();
}
