import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { probeVst3Plugin } from "../client/vst3-probe";
import { Vst3Session } from "../client/vst3-session";

const host = resolve(import.meta.dir, "../tmp/native/Release/audio-plugin-host.exe");
const plugin = resolve(import.meta.dir, "../tmp/native/Release/audio-plugin-host-fixture.vst3");
const nativeTest = process.platform === "win32" ? test : test.skip;
const instrumentId = "52414348414E4154455354494E535452";
const effectId = "52414348414E41544553544546464543";
const block = (samples: Float32Array) => ({ samples, samplePosition: 0, quarterPosition: 0, tempo: 120, playing: true });

nativeTest("native VST3 host discovers instrument and effect classes without starting audio", async () => {
  const classes = await probeVst3Plugin(host, plugin);
  expect(classes.map(entry => entry.id)).toEqual([instrumentId, effectId]);
  expect(classes[0].category).toContain("Instrument");
});

nativeTest("native VST3 effect processes stereo and restores independent instance state", async () => {
  const session = new Vst3Session(host, plugin, effectId, 48000);
  try {
    expect(await session.ready).toBe(0);
    const samples = Float32Array.from({ length: 512 }, (_, idx) => (idx % 31 - 15) / 16);
    expect(await session.render(block(samples))).toEqual(samples.map(value => value * 0.25));
    const saved = await session.save();
    expect(new DataView(saved.component.buffer).getFloat32(0, true)).toBe(0.25);
    const changed = new Uint8Array(4); new DataView(changed.buffer).setFloat32(0, 0.5, true);
    await session.load({ component: changed, controller: new Uint8Array() });
    expect(await session.render(block(samples))).toEqual(samples.map(value => value * 0.5));
    await session.load(saved);
    expect(await session.render(block(samples))).toEqual(samples.map(value => value * 0.25));
    await expect(session.render(block(new Float32Array(1)))).rejects.toThrow("stereo frames");
    expect(await session.render(block(samples))).toEqual(samples.map(value => value * 0.25));
    const automated = await session.render({ ...block(new Float32Array(512).fill(1)), parameters: [{ id: 17, offset: 32, value: 0.75 }] });
    expect(automated.subarray(0, 64).every(value => value === 0.25)).toBe(true);
    expect(automated.subarray(64).every(value => value === 0.75)).toBe(true);
  } finally { session.dispose(); }
});

nativeTest("native VST3 instrument retains sample offsets and rejects an unavailable class", async () => {
  const session = new Vst3Session(host, plugin, instrumentId, 44100);
  try {
    await session.ready;
    const samples = await session.render({ ...block(new Float32Array(512)), notes: [{ on: true, offset: 32, channel: 0, pitch: 69, noteId: 7, velocity: 0.8 }, { on: false, offset: 96, channel: 0, pitch: 69, noteId: 7, velocity: 0 }] });
    expect(samples.subarray(0, 64).every(value => value === 0)).toBe(true);
    expect(samples.subarray(66, 192).some(value => Math.abs(value) > 0.01)).toBe(true);
    expect(samples.subarray(192).every(value => value === 0)).toBe(true);
  } finally { session.dispose(); }
  const missing = new Vst3Session(host, plugin, "0".repeat(32), 44100);
  try { await expect(missing.ready).rejects.toThrow("Cannot start"); }
  finally { missing.dispose(); }
});
