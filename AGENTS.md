# Audio Plugin Host

## Purpose

- Provides a native process that loads audio plugins and returns audio to a caller.

## Ownership

- `src/vst3-host.cpp` owns native VST3 modules, instances and the pipe protocol.
- `client/` owns the TypeScript process client, module probe, portable audio framing, browser HTTP connection and plugin class types. It has no application dependencies. Only the process client and probe import Node modules.
- `tests/` owns the native instrument/effect fixture and focused process checks.
- `vendor/` owns pinned third-party source and license records.

## Local Contracts

- Work on branch `dev`. Consumers pin a commit through their Git submodule. Do not push without an explicit user request.
- Preserve the existing repository LICENSE. Keep upstream notices and licenses separate and unchanged.
- The caller owns transport, event timing, routes, project data and output devices. The host advances only by the requested frames.
- `vst3-audio.ts` shares the exact render framing between the pipe and browser connection. `vst3-remote-session.ts` takes a caller-supplied endpoint/session capability, allows one pending audio block and cancels it on close. The consumer owns endpoint authorization, class lookup and process disposal on page/application changes. Report latency without applying compensation in the client.
- `vst3-state.ts` owns the browser-safe opaque component/controller state type and framing: two uint32 little-endian lengths, then exact bytes, with a combined 64 MiB limit. The remote session uses GET to save and PUT to load on the same authenticated endpoint. State and rendering share one pending-operation guard; no score or preset-file schema belongs here.
- Keep OS/user folder policy, settings storage and UI in the consumer.
- Keep compiler output, caches, local settings and diagnostics in ignored `tmp/`. Do not distribute the test fixture as a sound.
- Before removing uncommitted work, preserve it in a named Git stash. Move obsolete files into `.deleted/`; do not delete them.
- Use C++17, meaningful variable names and `this` for class members. Do not add unnamed namespaces in the middle of a file. Keep changes focused and use simple English.
- Do not build, test, install or package without user authorization. Component checks do not authorize building or publishing a consumer application.

## Verification

- README.md lists the focused CMake and Bun commands. The current native fixture is Windows-only; other platforms need their own build and device checks.
- Pipe checks cover actual loading, stereo PCM, note/parameter offsets, state restore and failed requests. They do not measure device audio or latency.
- `tests/vst3-audio.test.ts` checks portable packet validation, stable offsets, exact float32 stereo, concurrent-request rejection and late-reply cancellation with controlled HTTP responses. These checks need no native build.

## Child DOX Index

- `vendor/AGENTS.md` - Pinned upstream SDK source and notices.
