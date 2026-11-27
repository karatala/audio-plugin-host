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

nativeTest("native VST3 maps MIDI and applies expressions to independent notes at their offsets", async () => {
  const session = new Vst3Session(host, plugin, instrumentId, 48000), first = new Vst3Session(host, plugin, instrumentId, 48000), second = new Vst3Session(host, plugin, instrumentId, 48000);
  try {
    await Promise.all([session.ready, first.ready, second.ready]);
    const firstReference = await first.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 72, noteId: 1, velocity: 1, tuning: 25 }] });
    const secondReference = await second.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 65, noteId: 1, velocity: 1 }] });
    const samples = await session.render({ ...block(new Float32Array(256)), notes: [{ on: true, offset: 0, channel: 0, pitch: 69, noteId: 7, velocity: 1, tuning: 25 }, { on: true, offset: 0, channel: 0, pitch: 64, noteId: 8, velocity: 1 }, { on: false, offset: 96, channel: 0, pitch: 64, noteId: 8, velocity: 0 }], controls: [{ kind: "midi", offset: 0, channel: 0, target: 1, value: 0.5 }, { kind: "midi", offset: 0, channel: 0, target: 129, value: 0.75 }, { kind: "tuning", offset: 0, channel: 0, target: 7, value: 0.5 + 2 / 240 }, { kind: "volume", offset: 32, channel: 0, target: 7, value: 0 }] });
    for (let idx = 0; idx < samples.length; idx++) expect(samples[idx]).toBeCloseTo(2 * ((idx < 64 ? firstReference[idx] : 0) + (idx < 192 ? secondReference[idx] : 0)), 6);
  } finally { session.dispose(); first.dispose(); second.dispose(); }
});

nativeTest("native VST3 reports unsupported expression instead of processing it silently", async () => {
  const session = new Vst3Session(host, plugin, instrumentId, 48000);
  try {
    await session.ready;
    await expect(session.render({ ...block(new Float32Array(128)), controls: [{ kind: "volume", offset: 0, channel: 1, target: 7, value: 0 }] })).rejects.toThrow("Note Expression volume support");
  } finally { session.dispose(); }
});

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
    const changed = new Uint8Array(8); new DataView(changed.buffer).setFloat32(0, 0.5, true);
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

nativeTest("native VST3 state reports its actual restored latency and detects a later change", async () => {
  const session = new Vst3Session(host, plugin, effectId, 48000);
  try {
    expect(await session.ready).toBe(0);
    const changed = new Uint8Array(8), view = new DataView(changed.buffer);
    view.setFloat32(0, 0.5, true); view.setUint32(4, 64, true);
    await session.load({ component: changed, controller: new Uint8Array() });
    expect(session.latencySamples).toBe(64);
    const samples = Float32Array.from({ length: 256 }, (_, idx) => idx / 512);
    const rendered = await session.render(block(samples));
    expect(rendered.subarray(0, 128).every(value => value === 0)).toBe(true);
    expect(rendered.subarray(128)).toEqual(samples.subarray(0, 128).map(value => value * 0.5));
    view.setUint32(4, 0, true); await session.load({ component: changed, controller: new Uint8Array() });
    expect(session.latencySamples).toBe(0);
    await expect(session.render({ ...block(samples), parameters: [{ id: 19, offset: 0, value: 0.5 }] })).rejects.toThrow("changed its audio delay");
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

nativeTest("native parameter edits reach the same processor and save without advancing audio", async () => {
  const session = new Vst3Session(host, plugin, effectId, 48000);
  try {
    await session.ready;
    const parameters = await session.parameters();
    expect(parameters.find(parameter => parameter.id === 17)).toMatchObject({ title: "Gain", value: 0.25, defaultValue: 0.25, stepCount: 0 });
    expect(parameters.find(parameter => parameter.id === 20)!.flags & 2).toBe(2);
    await session.setParameter(17, 0.5);
    const saved = await session.save();
    expect(new DataView(saved.component.buffer).getFloat32(0, true)).toBe(0.5);
    const samples = new Float32Array(128).fill(1);
    const [rendered, details] = await Promise.all([session.render(block(samples)), session.parameters()]);
    expect(rendered).toEqual(samples.map(value => value * 0.5));
    expect(details.find(parameter => parameter.id === 17)!.value).toBe(0.5);
    await expect(session.setParameter(17, 2)).rejects.toThrow("0 to 1");
    expect((await session.parameters()).find(parameter => parameter.id === 17)!.value).toBe(0.5);
  } finally { session.dispose(); }
});

nativeTest("native plugin window pumps idle events, forwards edits, resizes and detaches without closing audio", async () => {
  const session = new Vst3Session(host, plugin, effectId, 48000);
  try {
    await session.ready;
    expect((await session.editor("open")).open).toBe(true);
    await Bun.sleep(100);
    const status = await session.editor("status");
    expect(status.open).toBe(true); expect(status.revision).toBeGreaterThan(0);
    const parameters = await session.parameters();
    expect(parameters.find(parameter => parameter.id === 17)!.value).toBe(0.75);
    expect(parameters.find(parameter => parameter.id === 20)!.value).toBe(1);
    expect(await session.render(block(new Float32Array(64).fill(1)))).toEqual(new Float32Array(64).fill(0.75));
    expect((await session.editor("open")).revision).toBe(status.revision);
    expect((await session.editor("close")).open).toBe(false);
    expect((await session.parameters()).find(parameter => parameter.id === 20)!.value).toBe(0);
    const saved = await session.save();
    expect(new DataView(saved.component.buffer).getFloat32(0, true)).toBe(0.75);
    expect(await session.render(block(new Float32Array(64).fill(1)))).toEqual(new Float32Array(64).fill(0.75));
  } finally { session.dispose(); }
});
