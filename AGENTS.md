# Audio Plugin Host

## Purpose

- Provides a native process that loads audio plugins and returns audio to a caller.

## Ownership

- `src/vst3-host.cpp` owns native VST3 modules, instances and the pipe protocol. `plugin-editor.*` owns controller edit callbacks, pending normalized values and processor-to-controller updates. `editor-window.cpp` owns native window attachment, resize and removal; Windows is implemented, macOS/Linux windows remain open.
- `host-input.*` owns command/payload input. On Windows, a bounded reader thread wakes the main thread without polling audio input. Pump native messages while waiting and between commands. Keep all plugin/controller/view calls on the main thread; the reader calls no plugin API and advances no musical time.
- `client/` owns the TypeScript process client, module probe, portable audio framing, browser HTTP connection and plugin class types. It has no application dependencies. Only the process client and probe import Node modules.
- `client/vst3-effect-chain.ts` owns portable serial processing over caller-opened effect connections. Each factory returns an independent, state-restored session; the chain owns returned sessions and closes them together on failure or cancellation. Preserve effect order, per-effect parameter offsets, opaque state order and caller-owned PCM/transport. Report summed latency without compensation, a clock, tail scheduling, track IDs or project schemas.
- `tests/` owns the native instrument/effect fixture and focused process checks.
- `vendor/` owns pinned third-party source and license records.

## Local Contracts

- Work on branch `dev`. Consumers pin a commit through their Git submodule. Do not push without an explicit user request.
- Preserve the existing repository LICENSE. Keep upstream notices and licenses separate and unchanged.
- The caller owns transport, event timing, routes, project data and output devices. The host advances only by the requested frames.
- `reset` clears transient processing through a same-instance processing/activation cycle after flushing pending editor values. Retain component/controller/view identity and settings; never reload state or close the native window during reset. Clear host audio/events/parameter queues/context without generating frames. Return current latency/tail with the same OK framing as load. Errors remain isolated to this host process and use the existing bounded client operation.
- Render packets include Note On cent tuning and separate normalized MIDI/volume/tuning controls. IMidiMapping resolves current MIDI assignments on bus 0; ignore unmapped ordinary CC and reject a noncentral unmapped pitch bend. Validate continuous note expressions and ranges through INoteExpressionController. Preserve note IDs and merge event offsets stably; same-offset expressions follow Note On and precede Note Off to retain the final fade value. Keep the current framing only, without legacy parsing.
- Render failures return an ERROR JSON-string line before process exit. The pipe client and consumer HTTP adapter retain that correction message, separate from stderr diagnostics. PROTOCOL.md owns exact field sizes and VST3 value units.
- `vst3-audio.ts` shares the exact render framing between the pipe and browser connection. `vst3-remote-session.ts` takes a caller-supplied endpoint/session capability, allows one pending audio block and cancels it on close. The consumer owns endpoint authorization, class lookup and process disposal on page/application changes. Report latency without applying compensation in the client.
- `vst3-state.ts` owns the browser-safe opaque component/controller state type and framing: two uint32 little-endian lengths, then exact bytes, with a combined 64 MiB limit. The remote session uses GET to save, PUT to load and body-free PATCH to reset on the same authenticated endpoint. State, reset and rendering share one pending-operation guard; no score or preset-file schema belongs here.
- `vst3-editor.ts` validates native window status and bounded UTF-8 parameter metadata. Vst3Session queues editor/status/list/value requests with audio and state requests for the same process. Preserve normalized values, readable plugin labels, units, defaults, step counts and flags. Reject duplicate IDs and malformed responses. Native window open may return false when the plugin/system has no supported view; keep audio alive.
- Native UI edits enter the next audio block at offset zero. Before saving stopped edits, flush pending parameters through a zero-sample process call without advancing transport. Copy processor output parameters back to the controller. Close detaches the view and frame without disposing the processor. Revision counts parameter notifications, not every opaque change; consumers must capture state after window close even when revision is unchanged. Component reload, IO reconfiguration and runtime latency changes do not become approved automatic restarts.
- Refresh unsigned 32-bit latencySamples after both state blocks load: the pipe returns OK with the frame count; HTTP PUT returns X-VST3-Latency-Samples. Reject missing or malformed reports. Check native latency before and after processing; a change fails that render without publishing PCM and requires a reopened instance. The host and clients report latency; the consumer owns compensation policy.
- READY and OK also carry unsigned 32-bit tailSamples from getTailSamples after preparation. HTTP PUT uses X-VST3-Tail-Samples. Reject invalid or missing decay reports. Preserve 0 for no decay and 0xffffffff for infinite decay; the serial chain sums finite reports or exposes Infinity. The consumer owns silence input, end detection and Stop. Host and clients must use matching framing.
- Keep OS/user folder policy, settings storage and UI in the consumer.
- Keep compiler output, caches, local settings and diagnostics in ignored `tmp/`. Do not distribute the test fixture as a sound.
- Before removing uncommitted work, preserve it in a named Git stash. Move obsolete files into `.deleted/`; do not delete them.
- Use C++17, meaningful variable names and `this` for class members. Do not add unnamed namespaces in the middle of a file. Keep changes focused and use simple English.
- Do not build, test, install or package without user authorization. Component checks do not authorize building or publishing a consumer application.

## Verification

- README.md lists the focused CMake and Bun commands. The current native fixture is Windows-only; other platforms need their own build and device checks.
- Pipe checks cover actual loading, stereo PCM, note/parameter offsets, state restore and failed requests. They do not measure device audio or latency.
- Native expression cases compare mapped CC/pitch and independent note volume/tuning with separate reference renders and reject an unsupported expression. Rebuild the host and fixture together before those checks.
- Native editor cases open the fixture's real Windows view, process its idle timer, verify a requested client size and same-instance PCM edits, detach without closing audio and save stopped parameter changes. Portable editor checks validate status, metadata framing and value ranges. These are component checks, without an installed third-party plugin, application chain UI, project history or audio device.
- Reset cases cover exact retained settings, held-note and delay removal, continued rendering, and an attached view without another attachment. Remote checks cover the same capability, no preset load, required reports, pending-operation rejection, isolated errors and late-response cancellation. Chain reset preserves order/state and closes the chain on failure. Installed-plugin compliance with activation reset still requires separate checks.
- Host-client isolation checks terminate one actual fixture host and stall another host's pipe response with a shortened test deadline. Check the existing 30-second timeout request, failed-child cleanup and continued render/reset on a separate healthy process. These controlled faults do not establish every third-party crash or hang behavior.
- `tests/vst3-audio.test.ts` checks portable packet validation, stable offsets, exact float32 stereo, concurrent-request rejection and late-reply cancellation with controlled HTTP responses. These checks need no native build.
- `tests/vst3-effect-chain.test.ts` checks processing order, parameter isolation, copied input/state, summed latency, failed preparation, complete cleanup and rejected late replies. `tests/vst3-effect-chain-native.test.ts` uses two fixture effect processes with 31/129-frame delays, sample-offset automation, silence supplied by the caller and exact saved-state restoration. Chain tests do not verify a consumer's track routes, UI, project persistence, audio device or effect decay time.

## Child DOX Index

- `vendor/AGENTS.md` - Pinned upstream SDK source and notices.
