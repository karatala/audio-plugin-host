#pragma once
#include <cstddef>
#include <string>
#if defined(__APPLE__)
#include <functional>
#endif

namespace RachanaAudio {
bool readHostLine(std::string& line);
void readHostBytes(void* output, size_t size);
#if defined(__APPLE__)
size_t readMacHostInput(char* output, size_t size);
void pumpMacHostEvents();
void runMacHostCommands(const std::function<bool(const std::string&)>& handler);
#elif defined(__linux__)
size_t readLinuxHostInput(char* output, size_t size);
void pumpLinuxHostEvents();
#endif
}
