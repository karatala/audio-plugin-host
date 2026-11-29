# Audio Plugin Host

A native VST3 process with a TypeScript client. The consumer supplies audio blocks, musical events and transport positions. The host owns plugin instances, native editor windows and their platform resources. It has no score model, application clock, output device, application UI or user-folder policy.

The repository uses its existing GPL-3.0 license. The upstream Git submodule at `vendor/vst3-sdk` pins `v3.8.1_build_84` (`3cdf9ca5d1f5b1b21e0a86832aa4abe55607bd96`) and has its own MIT notice. Initialize the SDK and its upstream dependencies recursively. Third-party plugins retain their own licenses. Develop on `dev`. Consumers pin a commit.

## Focused Windows component check

Use CMake 3.25 or later, a C++17 compiler and Bun. Run from this repository's root:

```powershell
cmake -S . -B tmp/native -G "Visual Studio 17 2022" -A x64
cmake --build tmp/native --config Release --target audio-plugin-host audio-plugin-host-fixture --parallel 4
bun test tests/vst3-host.test.ts
```

The test fixture is Windows-only. macOS x64 host compilation with Command Line Tools is verified; Linux and other macOS architectures need separate build checks. Editor checks briefly open a native fixture window; no consumer application or audio device is started. Keep all generated output in ignored tmp/.

## macOS component build

Use CMake 3.25 or later and Apple's Command Line Tools or Xcode. A non-Xcode generator uses the installed compiler and macOS SDK without requiring the full Xcode application. The pinned SDK remains unchanged.

```sh
cmake -S . -B tmp/native -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_DEPLOYMENT_TARGET=13.0
cmake --build tmp/native --config Release --target audio-plugin-host --parallel 4
```

This builds the host for the current architecture. Native macOS window source uses NSView with the same plugin instance. Its Cocoa command loop retains audio requests during ordinary tracking and keeps destructive commands outside active view callbacks. Rebuild the host to use this source; syntax checks alone do not verify installed plugin windows or device audio. The native fixture remains Windows-only.

An installed SonoBus 1.7.2 effect passed macOS x64 discovery, finite nonzero stereo processing, reset, 2118 parameter descriptions, an editable gain change and opaque-state restoration in the same and a new host process. These offline checks use no plugin window or audio device and do not establish application playback timing or load limits.

## Linux editor prerequisites

Linux builds require X11 development headers and libX11, for example `libx11-dev` on Debian/Ubuntu. Native plugin windows use X11 embedding and the VST3 Linux IRunLoop for descriptors and timers. They work with an X11 desktop or XWayland; native Wayland-only embedding is not implemented. No display is opened for audio-only startup. Without an X11 display, keep the same audio instance and use the consumer's generic parameter editor.

The Linux window source has not been compiled or run in the current macOS environment because X11 headers are not installed. Check attachment, resize, focus, close and plugin state on Linux with a matching rebuilt host.

## Client and process

- `client/vst3-plugin.ts` defines module-class metadata and validation.
- `client/vst3-probe.ts` inspects one module in a bounded separate process. Folder selection, recursion, caching and duplicate policy belong to the consumer.
- `client/vst3-session.ts` owns one audio process, binary requests, response limits and disposal.
- `client/vst3-audio.ts` provides browser-safe binary render framing shared with the pipe client.
- `client/vst3-remote-session.ts` sends those packets to a consumer-owned HTTP endpoint. The consumer supplies an opaque session capability and reported latency. Only one block may be pending. Close cancels pending audio and sends DELETE; page/application cleanup also belongs to the consumer. The connection has no score clock or output device.
- `client/vst3-effect-chain.ts` processes a serial chain of caller-opened effect connections. It preserves stereo and transport, accepts separate parameter lists in effect order, reports the sum of restored effect latencies and saves opaque states in that same order. The caller keeps plugin identity, routing and persistence.

Run `bun test tests/vst3-audio.test.ts` for portable framing and controlled HTTP lifecycle checks without a native build. The HTTP adapter uses POST with `application/octet-stream` and `Authorization: Bearer <sessionId>`, receives raw little-endian stereo float32, and uses the same endpoint and capability with DELETE to close. The consumer chooses the endpoint and authorizes session creation.

GET on that endpoint saves opaque plugin state; PUT restores it and returns an empty successful response with X-VST3-Latency-Samples and X-VST3-Tail-Samples containing the current unsigned 32-bit frame counts. Both clients expose the latest latencySamples and tailSamples after loading. A missing or invalid report rejects restoration. Tail 0 means no decay; 4294967295 is the SDK infinite-tail marker. The native host rejects audio if latency changes during processing, so the consumer can reopen and prepare the instance instead of mixing misaligned audio. `client/vst3-state.ts` encodes two uint32 little-endian lengths followed by component and controller bytes. The combined state limit is 64 MiB. State operations and rendering use the same pending-operation guard and close cancellation. Project file layout and external plugin resources remain consumer concerns. Rebuild the native host after changes to READY/OK framing.

`reset()` keeps the same plugin instance, parameters and native window while clearing notes, delay buffers and other transient processing state through a processing/activation cycle. It flushes pending editor values first, loads no preset and generates no audio frames. The pipe command is `reset`; the remote client uses body-free PATCH on the same authenticated endpoint and reads the current latency/tail headers. Serial-chain reset uses the existing sessions in order. Stop/seek/loop timing and consumer PCM queues remain with the application. Installed plugins still need checks for correct activation-reset behavior.

`audio-plugin-host --scan PATH` returns audio classes as JSON without creating every audio instance. `--process PATH CLASS_ID SAMPLE_RATE` creates one instance, then accepts blocks over stdin and returns audio/state on stdout. SDK diagnostics go to stderr. The current adapter accepts float32 mono/stereo outputs, up to 4096 frames per block, sample-offset notes and normalized parameters, sample/quarter-note positions, tempo and playing state. Component/controller state uses opaque bytes. The client has a 30-second response bound and a 64 MiB combined state bound. See PROTOCOL.md for the exact framing.

## Serial effect chains

`Vst3EffectChain.create(openEffects)` takes one asynchronous factory per effect in processing order. Each factory opens an independent session and restores its state before returning it. If a factory fails, it must close its own incomplete session; the chain closes every session already returned. `Vst3RemoteSession` fits the connection type directly. For a pipe `Vst3Session`, adapt `close` to `dispose`, await `ready` and load its state in the factory.

`render(block, parameters)` sends each effect's PCM into the next effect. The block supplies stereo samples and the existing sample/quarter positions, tempo and playing state; `parameters[idx]` targets only effect `idx`. Source notes and note expressions are outside this audio-effect interface. Input samples and parameter lists are copied before asynchronous processing. `save()` returns copied component/controller states in chain order. Rendering and saving share one pending-operation guard.

`latencySamples` is the sum after factory preparation. `tailSamples` sums finite decay reports and is Infinity if any effect reports infinite decay. The chain applies no delay compensation and has no output device or musical clock. The consumer supplies silence to drain delay buffers and owns effect-tail policy. A processing failure or runtime latency change closes the entire chain and retains the original error, without bypassing an effect. `close()` cancels all sessions and rejects late results before they can reach another effect or the caller. It is safe to call it again.

Run `bun test tests/vst3-effect-chain.test.ts tests/vst3-audio.test.ts` for portable checks. With the host and fixture already built, run `bun test tests/vst3-effect-chain-native.test.ts tests/vst3-host.test.ts` for the native checks. These commands do not build a consumer application.

## Current scope

`Vst3Session.editor("open" | "close" | "status")` controls the view of the same audio instance and returns `{open,revision}`. Native window code supports Windows HWND, macOS NSView and Linux X11 embedding, with main-thread events, plugin-requested resizing and detach. Mac/Linux source support still needs real-window verification after rebuilding. `parameters()` returns verified IDs, names, units, step counts, flags, normalized values/defaults and plugin-formatted values. `setParameter(id,value)` queues one normalized edit. All these process requests share the existing queue with audio and opaque state. The consumer owns readable controls, automation timing, capture on close and Undo/Redo. Always save after close, including when the parameter revision did not change.

The native fixture checks module discovery, stereo processing, note and parameter offsets, state restore, invalid requests and native window edits. MIDI controls resolve through IMidiMapping. Note On tuning and per-note volume/tuning use the standard VST3 units; unsupported continuous expressions fail explicitly. Portable tests cover the framing and preserved HTTP error messages. Native checks require matching rebuilt host and fixture files. Consumers apply latency compensation. Other expression types remain open. Project integration belongs to consumers. Rachana keeps folder settings, track assignments and shared transport in its own repository.
