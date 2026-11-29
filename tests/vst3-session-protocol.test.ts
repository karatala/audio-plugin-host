import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Vst3Session } from "../client/vst3-session";
import { decodeVst3Render, encodeVst3Samples } from "../client/vst3-audio";
import type { Vst3AudioInputBus } from "../client/vst3-buses";
import { decodeVst3ParameterConversionRequest, Vst3ParameterConversionError } from "../client/vst3-parameter-conversion";
import { decodeVst3ParameterGesture, Vst3ParameterRecordingError, type Vst3RecordingSnapshot } from "../client/vst3-parameter-recording";

const inputBuses = (): Vst3AudioInputBus[] => [{ index: 0, name: "Main", channels: 2, kind: "main" }, { index: 3, name: "Внешний вход", channels: 1, kind: "aux" }];
function pipeFixture() {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough(), writes: Uint8Array[] = [];
  let kills = 0;
  stdin.on("data", bytes => writes.push(Uint8Array.from(bytes)));
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill() { kills++; return true; } }) as childProcess.ChildProcessWithoutNullStreams;
  const spawn = spyOn(childProcess, "spawn").mockImplementation(() => child);
  const session = new Vst3Session("controlled-host", "controlled-plugin", "1".repeat(32), 48000);
  return {
    session, stdout, writes,
    get kills() { return kills; },
    status(prefix: "READY" | "OK", buses: Vst3AudioInputBus[], latency = 17) {
      const bytes = new TextEncoder().encode(JSON.stringify(buses)); stdout.write(`${prefix} ${latency} 48000 ${bytes.length}\n`); return bytes;
    },
    async waitWrites(count: number) { for (let idx = 0; idx < 20 && writes.length < count; idx++) await Promise.resolve(); expect(writes.length).toBe(count); },
    dispose() { session.dispose(); spawn.mockRestore(); },
  };
}

test("pipe session consumes fragmented UTF-8 bus metadata and refreshes it on same-instance reset and load", async () => {
  const fixture = pipeFixture();
  try {
    const bytes = fixture.status("READY", inputBuses()); fixture.stdout.write(bytes.subarray(0, 7)); await Promise.resolve(); fixture.stdout.write(bytes.subarray(7));
    expect(await fixture.session.ready).toBe(17); expect(fixture.session.audioInputBuses).toEqual(inputBuses());
    const snapshot = fixture.session.audioInputBuses; snapshot[1].name = "Changed"; expect(fixture.session.audioInputBuses[1].name).toBe("Внешний вход");
    const resetting = fixture.session.reset(); await fixture.waitWrites(1); expect(new TextDecoder().decode(fixture.writes[0])).toBe("reset\n");
    const resetBuses = [{ ...inputBuses()[0] }, { ...inputBuses()[1], index: 5, channels: 2 }]; fixture.stdout.write(fixture.status("OK", resetBuses, 23)); await resetting;
    expect(fixture.session.audioInputBuses).toEqual(resetBuses); expect(fixture.session.latencySamples).toBe(23);
    const loading = fixture.session.load({ component: Uint8Array.of(1, 2), controller: Uint8Array.of(3) }); await fixture.waitWrites(4);
    expect(new TextDecoder().decode(fixture.writes[1])).toBe("load 2 1\n"); expect(fixture.writes[2]).toEqual(Uint8Array.of(1, 2)); expect(fixture.writes[3]).toEqual(Uint8Array.of(3));
    fixture.stdout.write(fixture.status("OK", [], 0)); fixture.stdout.write("PITCH 1 0\n"); await loading;
    expect(fixture.session.audioInputBuses).toEqual([]); expect(await fixture.session.pitchCapabilities()).toEqual({ noteTuning: true, channelPitch: false });
    expect(fixture.kills).toBe(0);
  } finally { fixture.dispose(); }
});

test("pipe session sends indexed auxiliary PCM once and retains the live process after invalid destinations", async () => {
  const fixture = pipeFixture();
  try {
    fixture.stdout.write(fixture.status("READY", inputBuses())); await fixture.session.ready;
    const block = { samples: Float32Array.of(0.25, -0.25), samplePosition: 0, quarterPosition: 0, tempo: 120, playing: true, inputs: [{ busIndex: 3, samples: Float32Array.of(1, -1) }] };
    await expect(fixture.session.render({ ...block, inputs: [{ ...block.inputs[0], busIndex: 7 }] })).rejects.toThrow('input "7"');
    expect(fixture.writes).toEqual([]); expect(fixture.kills).toBe(0);
    const rendering = fixture.session.render(block); await fixture.waitWrites(1); expect(decodeVst3Render(fixture.writes[0])).toEqual({ ...block, notes: [], parameters: [], controls: [] });
    fixture.stdout.write("AUDIO 8\n"); fixture.stdout.write(encodeVst3Samples(block.samples)); expect(await rendering).toEqual(block.samples); expect(fixture.kills).toBe(0);
  } finally { fixture.dispose(); }
});

test("pipe MIDI mappings follow exact state load and a fragmented full controller list before queued audio", async () => {
  const fixture = pipeFixture();
  try {
    fixture.stdout.write(fixture.status("READY", [])); await fixture.session.ready;
    const loading = fixture.session.load({ component: Uint8Array.of(7, 8), controller: Uint8Array.of(9) });
    await fixture.waitWrites(3); expect(new TextDecoder().decode(fixture.writes[0])).toBe("load 2 1\n");
    fixture.stdout.write(fixture.status("OK", [], 23)); await loading;
    const reading = fixture.session.midiControllers();
    const samples = Float32Array.of(-0, 1.25), rendering = fixture.session.render({ samples, samplePosition: 0, quarterPosition: 0, tempo: 120, playing: true });
    await fixture.waitWrites(4); expect(new TextDecoder().decode(fixture.writes[3])).toBe("midi-controllers\n");
    const controllers = Array.from({ length: 128 }, (_unused, idx) => idx), reply = `MIDI-CONTROLLERS ${JSON.stringify(controllers)}\n`;
    expect(reply.length).toBeGreaterThan(256);
    fixture.stdout.write(reply.slice(0, 300)); await Promise.resolve(); fixture.stdout.write(reply.slice(300));
    expect(await reading).toEqual(controllers);
    await fixture.waitWrites(5); expect(decodeVst3Render(fixture.writes[4]).samples).toEqual(samples);
    fixture.stdout.write("AUDIO 8\n"); fixture.stdout.write(encodeVst3Samples(samples)); expect(await rendering).toEqual(samples);
    expect(fixture.kills).toBe(0);
  } finally { fixture.dispose(); }
});

test("pipe MIDI mappings reject malformed lists or oversized replies without changing ordinary header limits", async () => {
  for (const reply of ["MIDI-CONTROLLERS [4,4]\n", "MIDI-CONTROLLERS " + " ".repeat(1025), "MIDI-CONTROLLERS [128]\n", "MIDI-CONTROLLER []\n"]) {
    const fixture = pipeFixture();
    try {
      fixture.stdout.write(fixture.status("READY", [])); await fixture.session.ready;
      const reading = fixture.session.midiControllers(); await fixture.waitWrites(1); fixture.stdout.write(reply);
      await expect(reading).rejects.toThrow(); expect(fixture.kills).toBe(1);
    } finally { fixture.dispose(); }
  }
  const fixture = pipeFixture();
  try {
    fixture.stdout.write(fixture.status("READY", [])); await fixture.session.ready;
    const reading = fixture.session.editor("status"); await fixture.waitWrites(1); fixture.stdout.write("EDITOR " + "1".repeat(257));
    await expect(reading).rejects.toThrow("plugin response"); expect(fixture.kills).toBe(1);
  } finally { fixture.dispose(); }
});

test("pipe parameter restore retains the same process and original sample offset after corrected validation", async () => {
  const fixture = pipeFixture();
  try {
    fixture.stdout.write(fixture.status("READY", [])); await fixture.session.ready;
    const block = { samples: Float32Array.of(0.25, -0.25, 0.5, -0.5), samplePosition: 128, quarterPosition: 1, tempo: 120, playing: true, parameters: [{ id: 17, offset: 1, value: 0, restore: true as const }] };
    await expect(fixture.session.render({ ...block, parameters: [{ ...block.parameters[0], value: 0.25 }] })).rejects.toThrow("restore: true with value: 0"); expect(fixture.writes).toEqual([]); expect(fixture.kills).toBe(0);
    const rendering = fixture.session.render(block); await fixture.waitWrites(1); expect(decodeVst3Render(fixture.writes[0]).parameters).toEqual(block.parameters);
    fixture.stdout.write("AUDIO 16\n"); fixture.stdout.write(encodeVst3Samples(block.samples)); expect(await rendering).toEqual(block.samples); expect(fixture.kills).toBe(0);
  } finally { fixture.dispose(); }
});

test("pipe session rejects missing, oversized and malformed bus descriptions before readiness", async () => {
  for (const response of ["READY 0 0\n", "READY 0 0 65537\n", "READY 0 0 2\n{}", "READY 0 0 2\n" + String.fromCharCode(255, 255)]) {
    const fixture = pipeFixture();
    try { fixture.stdout.write(Buffer.from(response, "latin1")); await expect(fixture.session.ready).rejects.toThrow(); expect(fixture.kills).toBe(1); }
    finally { fixture.dispose(); }
  }
});

test("pipe conversions retain exact plugin values and keep the same process after a rejected text conversion", async () => {
  const fixture = pipeFixture();
  const reply = (value: unknown) => { const bytes = new TextEncoder().encode(JSON.stringify(value)); fixture.stdout.write(`PARAMETER_CONVERSION ${bytes.length}\n`); fixture.stdout.write(bytes.subarray(0, 3)); fixture.stdout.write(bytes.subarray(3)); };
  try {
    fixture.stdout.write(fixture.status("READY", [])); await fixture.session.ready;
    await expect(fixture.session.convertParameter({ id: 17, kind: "plain", value: NaN })).rejects.toThrow(Vst3ParameterConversionError); expect(fixture.writes).toEqual([]);
    const rejected = fixture.session.convertParameter({ id: 17, kind: "text", text: "wrong 🎹" }); await fixture.waitWrites(1);
    expect(decodeVst3ParameterConversionRequest(fixture.writes[0])).toEqual({ id: 17, kind: "text", text: "wrong 🎹" });
    reply({ error: 'Cannot convert "wrong 🎹". Use a displayed value such as 440 Hz.' }); await expect(rejected).rejects.toThrow(Vst3ParameterConversionError); expect(fixture.kills).toBe(0);
    const converting = fixture.session.convertParameter({ id: 17, kind: "plain", value: 440 }); await fixture.waitWrites(2);
    const value = { id: 17, normalized: 0.371, plain: 440, display: "440 Гц", units: "Гц" }; reply(value); expect(await converting).toEqual(value);
    const reading = fixture.session.editor("status"); await fixture.waitWrites(3); fixture.stdout.write("EDITOR 1 7\n"); expect(await reading).toEqual({ open: true, revision: 7 });
    expect(fixture.writes.map(bytes => new TextDecoder().decode(bytes))).toEqual(["parameter-conversion 17 text 10\nwrong 🎹", "parameter-conversion 17 plain 440\n", "editor status\n"]); expect(fixture.kills).toBe(0);
  } finally { fixture.dispose(); }
});

test("recording config drains the prior generation and preserves exact applied events after reset on the same process", async () => {
  const fixture = pipeFixture();
  const respond = (prefix: "RECORDING" | "RECORDING_ERROR", value: unknown) => { const bytes = new TextEncoder().encode(JSON.stringify(value)); fixture.stdout.write(`${prefix} ${bytes.length}\n`); fixture.stdout.write(bytes); };
  try {
    fixture.stdout.write(fixture.status("READY", [])); await fixture.session.ready;
    const config = { generation: 7, mode: "latch" as const, parameterIds: [17, 18], readParameterIds: [17] };
    await expect(fixture.session.configureRecording({ ...config, readParameterIds: [99] })).rejects.toThrow(Vst3ParameterRecordingError); expect(fixture.writes).toEqual([]);
    const configuring = fixture.session.configureRecording(config); await fixture.waitWrites(1);
    expect(new TextDecoder().decode(fixture.writes[0].subarray(0, fixture.writes[0].indexOf(10) + 1))).toBe("recording-config 7 latch 2 1\n");
    const previous: Vst3RecordingSnapshot = { generation: 6, events: [{ generation: 6, sequence: 12, kind: "end", id: 17, value: 0.25, samplePosition: 512, quarterPosition: 1 }], error: null };
    respond("RECORDING", previous); expect(await configuring).toEqual(previous);
    const gesture = fixture.session.gestureParameters({ generation: 7, kind: "change", values: [{ id: 17, value: 0.3 }, { id: 18, value: 0.7 }] }); await fixture.waitWrites(2); fixture.stdout.write("RECORDING_OK\n"); await gesture;
    const resetting = fixture.session.reset(); await fixture.waitWrites(3); fixture.stdout.write(fixture.status("OK", [])); await resetting;
    const draining = fixture.session.drainRecording(); await fixture.waitWrites(4); expect(new TextDecoder().decode(fixture.writes[3])).toBe("recording-drain\n");
    const snapshot: Vst3RecordingSnapshot = { generation: 7, events: [{ generation: 7, sequence: 13, kind: "begin", id: 17, value: 0.3, samplePosition: 512, quarterPosition: 1 }, { generation: 7, sequence: 14, kind: "change", id: 17, value: 0.7, samplePosition: 512, quarterPosition: 1 }, { generation: 7, sequence: 15, kind: "end", id: 17, value: 0.7, samplePosition: 1024, quarterPosition: 2 }], error: null };
    respond("RECORDING", snapshot); expect(await draining).toEqual(snapshot); expect(fixture.kills).toBe(0);
    const stale = fixture.session.gestureParameters({ generation: 6, kind: "end", values: [{ id: 17, value: 0.7 }] }); await fixture.waitWrites(5); respond("RECORDING_ERROR", { error: "Recording changed. Start this gesture again." }); await expect(stale).rejects.toThrow(Vst3ParameterRecordingError);
    const next = fixture.session.drainRecording(); await fixture.waitWrites(6); respond("RECORDING", { generation: 7, events: [], error: "The recording buffer is full. Restart recording." }); expect((await next).error).toContain("buffer is full"); expect(fixture.kills).toBe(0);
    const audio = { samples: Float32Array.of(0.25, -0.25), samplePosition: 1024, quarterPosition: 2, tempo: 120, playing: true };
    const rendering = fixture.session.render(audio); await fixture.waitWrites(7); fixture.stdout.write("AUDIO 8\n"); fixture.stdout.write(encodeVst3Samples(audio.samples)); expect(await rendering).toEqual(audio.samples); expect(fixture.kills).toBe(0);
  } finally { fixture.dispose(); }
});

test("pipe release phases retain fixed targets after empty metadata without another parameter lookup or ordinary write", async () => {
  const fixture = pipeFixture();
  try {
    fixture.stdout.write(fixture.status("READY", [])); await fixture.session.ready;
    const reading = fixture.session.parameters(); await fixture.waitWrites(1); fixture.stdout.write("PARAMETERS 2\n[]"); expect(await reading).toEqual([]);
    for (const [idx, kind] of (["end", "cancel"] as const).entries()) {
      const release = fixture.session.gestureParameters({ kind, values: [{ id: 17, value: 0.5 }, { id: 18, value: 0.5 }] }); await fixture.waitWrites(idx + 2);
      expect(decodeVst3ParameterGesture(fixture.writes[idx + 1])).toEqual({ kind, values: [{ id: 17, value: 0.5 }, { id: 18, value: 0.5 }] }); fixture.stdout.write("RECORDING_OK\n"); await release;
    }
    expect(fixture.writes).toHaveLength(3); expect(fixture.kills).toBe(0);
    const packet = { samples: Float32Array.of(0.25, -0.25), samplePosition: 0, quarterPosition: 0, tempo: 120, playing: true };
    const audio = fixture.session.render(packet); await fixture.waitWrites(4); fixture.stdout.write("AUDIO 8\n"); fixture.stdout.write(encodeVst3Samples(packet.samples)); expect(await audio).toEqual(packet.samples); expect(fixture.kills).toBe(0);
  } finally { fixture.dispose(); }
});
