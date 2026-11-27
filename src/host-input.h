#pragma once
#include <cstddef>
#include <string>

namespace RachanaAudio {
bool readHostLine(std::string& line);
void readHostBytes(void* output, size_t size);
}
