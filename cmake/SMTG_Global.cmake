include_guard(GLOBAL)

# Command Line Tools provide the compiler and macOS SDK for this host.
# Keep the upstream target creators without their unrelated Xcode check.
include(SMTG_DetectPlatform)
include(SMTG_ConfigureCmakeGenerator)
include(SMTG_ExportedSymbols)

if(CMAKE_SOURCE_DIR STREQUAL CMAKE_BINARY_DIR OR EXISTS "${CMAKE_BINARY_DIR}/CMakeLists.txt")
    message(FATAL_ERROR "Build the audio host in a separate folder, for example cmake -S . -B tmp/native.")
endif()

smtg_detect_platform()
smtg_configure_cmake_generator()
