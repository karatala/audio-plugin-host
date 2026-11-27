# Pipe protocol

One process serves one instance. Start with `--process PATH CLASS_ID SAMPLE_RATE`. The class ID is 32 hexadecimal characters. Supported sample rates are 8000-192000 Hz. A successful start returns `READY latencySamples tailSamples\n`.

Headers use ASCII with LF. Binary fields use little-endian order. The caller serializes requests and consumes the complete reply before the next request. Plugin failure writes a diagnostic to stderr and closes the process. There is no successful reply after failure. The caller owns transport and event time.

| Request | Payload | Reply |
| --- | --- | --- |
| `render frames samplePosition tempo quarterPosition playing noteCount parameterCount controlCount\n` | Stereo float32 input, then notes, parameters and controls | `AUDIO byteCount\n` and interleaved stereo float32 output |
| `save\n` | None | `STATE componentLength controllerLength\n`, then the two opaque byte arrays |
| `load componentLength controllerLength\n` | Component bytes followed by controller bytes | `OK latencySamples tailSamples\n` |
| `reset\n` | None | `OK latencySamples tailSamples\n` |
| `editor open\n`, `editor close\n`, `editor status\n` | None | `EDITOR open revision\n` |
| `parameters\n` | None | `PARAMETERS byteLength\n`, then UTF-8 JSON |
| `parameter id value\n` | None | `EDITOR open revision\n` |
| `close\n` | None | Process exits |

Frames are 1-4096. Positions are caller-owned; sample position is a nonnegative integer, quarter position is finite and tempo is positive. Playing is 0 or 1. Each event count is at most 4096. Event offsets are integers within the current block. Sort each list by offset and retain order at equal offsets. The native host merges notes and expressions in offset order. At equal offsets, Note On precedes expressions and Note Off follows them, so the final gain reaches a releasing voice. Retain order within each of these groups. A failed render returns `ERROR "message"\n`, then the process exits; stderr retains developer diagnostics.

Each 28-byte note record has five uint32 values: on (0 or 1), frame offset, MIDI channel (0-15), pitch (0-127), and note ID (0-2147483647), followed by float32 velocity (0-1) and float32 tuning in cents (-12000 to 12000). Each 16-byte parameter record has uint32 parameter ID, uint32 frame offset and float64 normalized value (0-1).

Each 24-byte control record has four uint32 fields: kind (0 = MIDI, 1 = note volume, 2 = note tuning), frame offset, channel (0-15), and target, then a float64 normalized value (0-1). MIDI targets are controller numbers 0-129, including channel pressure 128 and pitch bend 129. The host resolves their parameter IDs through the plugin's IMidiMapping on event input bus 0. Unassigned ordinary controllers are ignored, as with MIDI. A noncentral pitch bend without a mapping fails explicitly. For note controls, target is a note ID. Standard VST3 volume uses 0.25 for unity gain; tuning uses 0.5 for no change and 1/240 per semitone, in addition to Note On tuning. The host checks INoteExpressionController for the requested channel, continuous support and value range. Unsupported expression fails with a correction message. A plugin's own range governs mapped MIDI pitch bend; note-expression units are fixed by VST3.

Audio values must be finite. The host returns its reported latency without adding a separate clock or applying consumer compensation. The caller supplies only the current framing; there is no legacy reader.

Latency is an unsigned 32-bit frame count. READY reports startup latency; each successful load reports latency after both component and controller state are restored. Use that current value for playback preparation. The host checks latency before and after each render. A later change returns an ERROR correction and closes the process without publishing that audio block; the caller must reopen and prepare the instance before continuing.

Tail is the unsigned 32-bit getTailSamples report after setup or state restoration: 0 means no decay and 4294967295 means infinite decay. Serial chains sum finite decay times and expose Infinity if any effect reports infinite decay. The consumer owns silence input, end detection and Stop. Tail reports do not advance time or apply compensation. Rebuild the host with clients that use this framing; old READY/OK replies are not accepted.

State lengths are byte counts and their sum is at most 64 MiB. The TypeScript client enforces a 30-second response timeout. Module scan uses `--scan PATH` and returns one JSON array of `{id,name,vendor,version,category}`. Scan has no audio protocol or musical instance lifecycle.

Reset clears sound-processing state while retaining the same component, controller and attached native view. Pending editor parameters first reach the processor through a zero-sample flush. The host calls setProcessing(false), setActive(false), setActive(true), then setProcessing(true), and clears its audio/event/parameter buffers and process context. It does not call setState, reload the preset, close the editor or produce hidden audio frames. The returned latency and tail are the current plugin reports. Reset failure returns an ERROR correction and exits only this instance's host process. The caller owns Stop/seek/loop and must clear its own PCM queues and alignment state. Actual third-party plugins must be checked for correct activation-reset behavior.

The remote client sends PATCH without a body to the same caller-supplied authenticated endpoint and requires X-VST3-Latency-Samples and X-VST3-Tail-Samples on success, as for PUT. Reset shares the render/state pending-operation guard, response timeout and close cancellation. The portable serial chain resets each existing connection in order; it opens no replacement instances and applies no clock or compensation.

Editor open is 0 or 1; revision is a nonnegative safe integer in the client. Opening an already open window brings it forward. An unavailable native view returns open 0 without closing audio. Closing detaches the view and frame while keeping the same processor and state. The consumer owns target selection, window-close observation, capture, project history and playback reset policy. Revision counts parameter notifications; it is not proof that opaque state stayed unchanged.

Parameter JSON is at most 8 MiB and contains at most 65536 objects: `{id,title,units,stepCount,defaultValue,value,display,flags}`. IDs are distinct uint32 values. Default and current values are normalized finite numbers from 0 to 1. Step count is an int32 from 0 upward; zero means continuous. Flags retain the signed VST3 int32 bit field. Text fields contain at most 128 UTF-16 code units. Display is the plugin's formatted current value. A value request accepts an existing editable ID and normalized value; invalid requests fail rather than selecting another parameter.

Window and external parameter edits reach the next requested audio block at offset zero. Saving pending edits flushes them with zero samples before component/controller capture; it adds no musical time or audio output. Processor output parameter changes refresh the controller. Windows pumps its window messages on the plugin main thread while a separate bounded reader waits for pipe bytes. Native windows for macOS/Linux are not implemented. Audio/state and metadata APIs remain portable; consumers own later platform integration and verification.
