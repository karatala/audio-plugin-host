import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Vst3Session } from "../client/vst3-session";
import { decodeVst3Render, encodeVst3Samples } from "../client/vst3-audio";
import type { Vst3AudioInputBus } from "../client/vst3-buses";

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
