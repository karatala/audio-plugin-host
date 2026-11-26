# Pipe protocol

One process serves one instance. Start with `--process PATH CLASS_ID SAMPLE_RATE`. The class ID is 32 hexadecimal characters. Supported sample rates are 8000-192000 Hz. A successful start returns `READY latencySamples\n`.

Headers use ASCII with LF. Binary fields use little-endian order. The caller serializes requests and consumes the complete reply before the next request. Plugin failure writes a diagnostic to stderr and closes the process. There is no successful reply after failure. The caller owns transport and event time.

| Request | Payload | Reply |
| --- | --- | --- |
| `render frames samplePosition tempo quarterPosition playing noteCount parameterCount\n` | Stereo float32 input, then note records, then parameter records | `AUDIO byteCount\n` and interleaved stereo float32 output |
| `save\n` | None | `STATE componentLength controllerLength\n`, then the two opaque byte arrays |
| `load componentLength controllerLength\n` | Component bytes followed by controller bytes | `OK\n` |
| `close\n` | None | Process exits |

Frames are 1-4096. Positions are caller-owned; sample position is a nonnegative integer, quarter position is finite and tempo is positive. Playing is 0 or 1. Both event counts are at most 4096. Note/parameter offsets are integers within the current block. Sort each event list by offset and retain order at equal offsets.

Each 24-byte note record has five uint32 values: on (0 or 1), frame offset, MIDI channel (0-15), pitch (0-127), and note ID (0-2147483647), followed by float32 velocity (0-1). Each 16-byte parameter record has uint32 parameter ID, uint32 frame offset and float64 normalized value (0-1). Audio values must be finite. The host returns its reported latency without adding a separate clock or applying consumer compensation.

State lengths are byte counts and their sum is at most 64 MiB. The TypeScript client enforces a 30-second response timeout. Module scan uses `--scan PATH` and returns one JSON array of `{id,name,vendor,version,category}`. Scan has no audio protocol or musical instance lifecycle.
