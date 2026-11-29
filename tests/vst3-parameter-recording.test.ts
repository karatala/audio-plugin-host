import { expect, test } from "bun:test";
import { decodeVst3RecordingConfig, decodeVst3ParameterGesture, decodeVst3RecordingSnapshot, encodeVst3RecordingConfig, encodeVst3ParameterGesture, validateVst3RecordingConfig, validateVst3ParameterGesture, Vst3ParameterRecordingError, vst3MaxRecordingEvents, type Vst3RecordingSnapshot } from "../client/vst3-parameter-recording";
import { Vst3RemoteSession } from "../client/vst3-remote-session";
import { encodeVst3Samples } from "../client/vst3-audio";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const config = { generation: 7, mode: "touch" as const, parameterIds: [17, 0xffffffff], readParameterIds: [17] };
const event = { generation: 7, sequence: 23, kind: "change" as const, id: 17, value: 0.375, samplePosition: 4096, quarterPosition: 2.125 };

test("recording config and batch gestures retain exact generation, order, native IDs and normalized values", () => {
  const bytes = encodeVst3RecordingConfig(config), end = bytes.indexOf(10) + 1, view = new DataView(bytes.buffer);
  expect(decodeVst3RecordingConfig(bytes)).toEqual(config);
  const padded = new Uint8Array(bytes.length + 7); padded.set(bytes, 3); expect(decodeVst3RecordingConfig(padded.subarray(3, bytes.length + 3))).toEqual(config);
  expect(new TextDecoder().decode(bytes.subarray(0, end))).toBe("recording-config 7 touch 2 1\n");
  expect([view.getUint32(end, true), view.getUint32(end + 4, true), view.getUint32(end + 8, true)]).toEqual([17, 0xffffffff, 17]);
  for (const kind of ["begin", "change", "end", "cancel"] as const) {
    const packet = encodeVst3ParameterGesture({ generation: 7, kind, values: [{ id: 0xffffffff, value: 0.371 }, { id: 17, value: 0.125 }] }), offset = packet.indexOf(10) + 1, fields = new DataView(packet.buffer);
    expect(decodeVst3ParameterGesture(packet)).toEqual({ generation: 7, kind, values: [{ id: 0xffffffff, value: 0.371 }, { id: 17, value: 0.125 }] });
    expect(new TextDecoder().decode(packet.subarray(0, offset))).toBe(`recording-gesture 7 ${kind} 2\n`);
    expect([fields.getUint32(offset, true), fields.getFloat64(offset + 4, true), fields.getUint32(offset + 12, true), fields.getFloat64(offset + 16, true)]).toEqual([0xffffffff, 0.371, 17, 0.125]);
  }
  expect(new TextDecoder().decode(encodeVst3ParameterGesture({ kind: "change", values: [{ id: 17, value: 0.5 }] }).subarray(0, 31))).toStartWith("recording-gesture 0 change 1\n");
  expect(decodeVst3ParameterGesture(encodeVst3ParameterGesture({ kind: "change", values: [{ id: 17, value: 0.5 }] }))).toEqual({ kind: "change", values: [{ id: 17, value: 0.5 }] });
});

test("recording rejects ambiguous ID sets, invalid modes, stale-form generations and nonfinite gesture values", () => {
  for (const value of [{ ...config, generation: 0 }, { ...config, generation: 1.5 }, { ...config, generation: Number.MAX_SAFE_INTEGER + 1 }, { ...config, mode: "replace" }, { ...config, parameterIds: [17, 17] }, { ...config, parameterIds: [-1] }, { ...config, readParameterIds: [19] }, { ...config, readParameterIds: [17, 17] }]) expect(() => validateVst3RecordingConfig(value as never)).toThrow(Vst3ParameterRecordingError);
  for (const value of [{ kind: "other", values: [{ id: 17, value: 0.5 }] }, { kind: "begin", generation: 0, values: [{ id: 17, value: 0.5 }] }, { kind: "change", values: [] }, { kind: "change", values: [{ id: 17, value: NaN }] }, { kind: "end", values: [{ id: 17, value: 2 }] }, { kind: "cancel", values: [{ id: 17, value: 0.5 }, { id: 17, value: 0.6 }] }]) expect(() => validateVst3ParameterGesture(value as never)).toThrow(Vst3ParameterRecordingError);
  const configBytes = encodeVst3RecordingConfig(config), gestureBytes = encodeVst3ParameterGesture({ generation: 7, kind: "change", values: [{ id: 17, value: 0.5 }] });
  expect(() => decodeVst3RecordingConfig(configBytes.subarray(0, configBytes.length - 1))).toThrow(Vst3ParameterRecordingError);
  expect(() => decodeVst3ParameterGesture(gestureBytes.subarray(0, gestureBytes.length - 1))).toThrow(Vst3ParameterRecordingError);
  new DataView(gestureBytes.buffer).setFloat64(gestureBytes.length - 8, Infinity, true); expect(() => decodeVst3ParameterGesture(gestureBytes)).toThrow(Vst3ParameterRecordingError);
});

test("remote recording uses one authenticated capability and retains corrected gestures, overflow data and subsequent audio", async () => {
  const calls: string[] = [], received: unknown[] = [], prior: Vst3RecordingSnapshot = { generation: 6, events: [{ ...event, generation: 6, kind: "end" }], error: null };
  const info = { endpoint: "/controlled-vst3", sessionId: "same-capability", latencySamples: 0, tailSamples: 0, pitchCapabilities: { noteTuning: false, channelPitch: false }, audioInputBuses: [] };
  const session = new Vst3RemoteSession(info, (async (_input, options) => {
    const headers = new Headers(options?.headers), operation = headers.get("X-VST3-Operation"); expect(headers.get("Authorization")).toBe("Bearer same-capability"); calls.push(`${options?.method}:${operation ?? "audio"}`);
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    if (operation === "recording-config") { received.push(decodeVst3RecordingConfig(options!.body as Uint8Array)); return Response.json(prior); }
    if (operation === "recording-drain") return Response.json({ generation: 7, events: [event], error: "Recording buffer full. Restart recording." });
    if (operation === "recording-gesture") {
      const gesture = decodeVst3ParameterGesture(options!.body as Uint8Array); received.push(gesture);
      return gesture.generation === 6 ? Response.json({ invalidParameterRecording: true, error: "Recording changed. Start this gesture again." }, { status: 422 }) : new Response(null, { status: 204 });
    }
    return new Response(encodeVst3Samples(Float32Array.of(0.5, -0.5)));
  }) as typeof fetch);
  try {
    await expect(session.configureRecording({ ...config, generation: 0 })).rejects.toThrow(Vst3ParameterRecordingError); expect(calls).toEqual([]);
    expect(await session.configureRecording(config)).toEqual(prior);
    await expect(session.gestureParameters({ generation: 6, kind: "end", values: [{ id: 17, value: 0.5 }] })).rejects.toThrow(Vst3ParameterRecordingError);
    await session.gestureParameters({ generation: 7, kind: "change", values: [{ id: 17, value: 0.375 }] });
    expect(await session.drainRecording()).toEqual({ generation: 7, events: [event], error: "Recording buffer full. Restart recording." });
    expect(await session.render({ samples: Float32Array.of(0, 0), samplePosition: 4096, quarterPosition: 2.125, tempo: 120, playing: true })).toEqual(Float32Array.of(0.5, -0.5));
    expect(received).toEqual([config, { generation: 6, kind: "end", values: [{ id: 17, value: 0.5 }] }, { generation: 7, kind: "change", values: [{ id: 17, value: 0.375 }] }]);
    expect(calls).toEqual(["POST:recording-config", "POST:recording-gesture", "POST:recording-gesture", "GET:recording-drain", "POST:audio"]);
  } finally { await session.close(); }
});

test("recording snapshots preserve all same-sample events and backward loop positions in native sequence order", () => {
  const snapshot: Vst3RecordingSnapshot = { generation: 7, events: [{ ...event, sequence: 20, kind: "begin" }, { ...event, sequence: 21, value: 0.25 }, { ...event, sequence: 22, value: 0.75 }, { ...event, sequence: 23, samplePosition: 1024, quarterPosition: 0.5 }, { ...event, sequence: 24, kind: "end", samplePosition: 1536, quarterPosition: 0.75 }], error: null };
  const restored = decodeVst3RecordingSnapshot(encode(snapshot)); expect(restored).toEqual(snapshot); expect(restored.events).not.toBe(snapshot.events);
  expect(decodeVst3RecordingSnapshot(encode({ ...snapshot, error: "Recording stopped because its buffer is full. Restart recording." }))).toEqual({ ...snapshot, error: "Recording stopped because its buffer is full. Restart recording." });
  for (const invalid of [{ ...snapshot, generation: 6 }, { ...snapshot, events: [event, event] }, { ...snapshot, events: [{ ...event, value: -1 }] }, { ...snapshot, events: [{ ...event, samplePosition: 0.5 }] }, { ...snapshot, events: [{ ...event, kind: "other" }] }, { ...snapshot, error: "" }, { ...snapshot, events: Array.from({ length: vst3MaxRecordingEvents + 1 }, (_, idx) => ({ ...event, sequence: idx })) }]) expect(() => decodeVst3RecordingSnapshot(encode(invalid))).toThrow();
  expect(() => decodeVst3RecordingSnapshot(encode({ error: "This parameter is not recordable. Refresh the parameter list." }))).toThrow(Vst3ParameterRecordingError);
});
