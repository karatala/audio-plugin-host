# Audio Plugin Host

A native VST3 process with a TypeScript client. The consumer supplies audio blocks, musical events and transport positions. The host owns plugin instances and native resources. It has no score model, application clock, output device, UI framework or user-folder policy.

The repository uses its existing GPL-3.0 license. The upstream Git submodule at `vendor/vst3-sdk` pins `v3.8.1_build_84` (`3cdf9ca5d1f5b1b21e0a86832aa4abe55607bd96`) and has its own MIT notice. Initialize the SDK and its upstream dependencies recursively. Third-party plugins retain their own licenses. Develop on `dev`. Consumers pin a commit.

## Focused Windows component check

Use CMake 3.25 or later, a C++17 compiler and Bun. Run from this repository's root:

```powershell
cmake -S . -B tmp/native -G "Visual Studio 17 2022" -A x64
cmake --build tmp/native --config Release --target audio-plugin-host audio-plugin-host-fixture --parallel 4
bun test tests/vst3-host.test.ts
```

The test fixture is Windows-only. macOS/Linux host sources are configured but need separate build checks. The test does not open an application window or audio device. Keep all generated output in ignored tmp/.

## Client and process

- `client/vst3-plugin.ts` defines module-class metadata and validation.
- `client/vst3-probe.ts` inspects one module in a bounded separate process. Folder selection, recursion, caching and duplicate policy belong to the consumer.
- `client/vst3-session.ts` owns one audio process, binary requests, response limits and disposal.
- `client/vst3-audio.ts` provides browser-safe binary render framing shared with the pipe client.
- `client/vst3-remote-session.ts` sends those packets to a consumer-owned HTTP endpoint. The consumer supplies an opaque session capability and reported latency. Only one block may be pending. Close cancels pending audio and sends DELETE; page/application cleanup also belongs to the consumer. The connection has no score clock or output device.

Run `bun test tests/vst3-audio.test.ts` for portable framing and controlled HTTP lifecycle checks without a native build. The HTTP adapter uses POST with `application/octet-stream` and `Authorization: Bearer <sessionId>`, receives raw little-endian stereo float32, and uses the same endpoint and capability with DELETE to close. The consumer chooses the endpoint and authorizes session creation.

GET on that endpoint saves opaque plugin state; PUT restores it and returns an empty successful response with X-VST3-Latency-Samples containing the current unsigned 32-bit frame count. Both clients expose the latest latencySamples after loading. A missing or invalid report rejects restoration. The native host rejects audio if latency changes during processing, so the consumer can reopen and prepare the instance instead of mixing misaligned audio. `client/vst3-state.ts` encodes two uint32 little-endian lengths followed by component and controller bytes. The combined state limit is 64 MiB. State operations and rendering use the same pending-operation guard and close cancellation. Project file layout and external plugin resources remain consumer concerns.

`audio-plugin-host --scan PATH` returns audio classes as JSON without creating every audio instance. `--process PATH CLASS_ID SAMPLE_RATE` creates one instance, then accepts blocks over stdin and returns audio/state on stdout. SDK diagnostics go to stderr. The current adapter accepts float32 mono/stereo outputs, up to 4096 frames per block, sample-offset notes and normalized parameters, sample/quarter-note positions, tempo and playing state. Component/controller state uses opaque bytes. The client has a 30-second response bound and a 64 MiB combined state bound. See PROTOCOL.md for the exact framing.

## Current scope

The native fixture checks module discovery, stereo processing, note and parameter offsets, state restore and invalid requests. MIDI controls resolve through IMidiMapping. Note On tuning and per-note volume/tuning use the standard VST3 units; unsupported continuous expressions fail explicitly. Portable tests cover the framing and preserved HTTP error messages. New native expression checks require rebuilding the host and fixture before running them. Consumers apply latency compensation. Native plugin windows and other expression types remain open. Project integration belongs to consumers. Rachana keeps folder settings, track assignments and shared transport in its own repository.
