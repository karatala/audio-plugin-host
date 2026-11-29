import { expect, test } from "bun:test";
import { decodeVst3MidiControllers, parseVst3MidiControllers, vst3MaxMidiControllerBytes } from "../client/vst3-midi-mapping";
import { Vst3RemoteSession } from "../client/vst3-remote-session";
import { decodeVst3Render, encodeVst3Samples } from "../client/vst3-audio";

test("MIDI controller metadata retains every mapped CC and returns a detached sorted list", () => {
  const all = Array.from({ length: 128 }, (_unused, idx) => idx);
  const parsed = parseVst3MidiControllers(all);
  expect(parsed).toEqual(all); parsed[0] = 99; expect(all[0]).toBe(0);
  expect(decodeVst3MidiControllers(new TextEncoder().encode(JSON.stringify(all)))).toEqual(all);
  expect(parseVst3MidiControllers([])).toEqual([]);
  for (const invalid of [null, {}, [1, 1], [4, 3], [-1], [128], [0.5], ["4"], Array(129).fill(0)]) expect(() => parseVst3MidiControllers(invalid)).toThrow("MIDI controller assignments");
  for (const invalid of [new TextEncoder().encode("[4,]"), new Uint8Array([0xff]), new Uint8Array(vst3MaxMidiControllerBytes + 1).fill(32)]) expect(() => decodeVst3MidiControllers(invalid)).toThrow("MIDI controller assignments");
});

test("remote controller queries use one capability and leave subsequent exact PCM unchanged", async () => {
  const info = { endpoint: "/controlled", sessionId: "1".repeat(64), latencySamples: 0, tailSamples: 0, pitchCapabilities: { noteTuning: false, channelPitch: false }, audioInputBuses: [] };
  const calls: string[] = [], mappings = [1, 4, 64, 127];
  const connection = new Vst3RemoteSession(info, (async (_input, options) => {
    const headers = new Headers(options?.headers); expect(headers.get("Authorization")).toBe(`Bearer ${info.sessionId}`);
    calls.push(`${options?.method}:${headers.get("X-VST3-Operation") ?? "audio"}`);
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    if (headers.get("X-VST3-Operation") === "midi-controllers") return Response.json(mappings);
    if (options?.method !== "POST") throw new Error("Controller query must not capture or reset state.");
    const block = decodeVst3Render(new Uint8Array(await new Response(options.body).arrayBuffer())); return new Response(encodeVst3Samples(block.samples));
  }) as typeof fetch);
  try {
    const first = await connection.midiControllers(); first[0] = 99;
    expect(await connection.midiControllers()).toEqual(mappings);
    const samples = Float32Array.of(-0, 1.25, -1.25, 0.5);
    expect(await connection.render({ samples, samplePosition: 0, quarterPosition: 0, tempo: 120, playing: true })).toEqual(samples);
  } finally { await connection.close(); }
  expect(calls).toEqual(["GET:midi-controllers", "GET:midi-controllers", "POST:audio", "DELETE:audio"]);
});

test("malformed remote controller metadata retires only that capability", async () => {
  const info = { endpoint: "/controlled", sessionId: "2".repeat(64), latencySamples: 0, tailSamples: 0, pitchCapabilities: { noteTuning: false, channelPitch: false }, audioInputBuses: [] };
  const calls: string[] = [];
  const connection = new Vst3RemoteSession(info, (async (_input, options) => { calls.push(String(options?.method)); return options?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json([4, 4]); }) as typeof fetch);
  await expect(connection.midiControllers()).rejects.toThrow("MIDI controller assignments");
  await connection.close();
  await expect(connection.midiControllers()).rejects.toThrow("closed");
  expect(calls).toEqual(["GET", "DELETE"]);
});
