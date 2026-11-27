import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Vst3EffectChain, type Vst3EffectConnection } from "../client/vst3-effect-chain";
import { Vst3Session } from "../client/vst3-session";
import type { Vst3State } from "../client/vst3-state";

const host = resolve(import.meta.dir, "../tmp/native/Release/audio-plugin-host.exe");
const plugin = resolve(import.meta.dir, "../tmp/native/Release/audio-plugin-host-fixture.vst3");
const effectId = "52414348414E41544553544546464543";
const nativeTest = process.platform === "win32" ? test : test.skip;

function state(gain: number, latency: number): Vst3State {
  const component = new Uint8Array(8), view = new DataView(component.buffer);
  view.setFloat32(0, gain, true); view.setUint32(4, latency, true);
  return { component, controller: new Uint8Array() };
}
async function open(saved: Vst3State): Promise<Vst3EffectConnection> {
  const session = new Vst3Session(host, plugin, effectId, 48000);
  try {
    await session.ready; await session.load(saved);
    return { get latencySamples() { return session.latencySamples; }, get tailSamples() { return session.tailSamples; }, render: block => session.render(block), save: () => session.save(), reset: () => session.reset(), close: async () => { session.dispose(); } };
  } catch (error) { session.dispose(); throw error; }
}

nativeTest("native effect chain preserves serial latency, automation offsets, drain PCM and saved order", async () => {
  const chain = await Vst3EffectChain.create([() => open(state(0.5, 31)), () => open(state(0.25, 129))]);
  const input = Float32Array.from({ length: 384 * 2 }, (_, idx) => idx < 224 * 2 ? ((idx % 17) - 8) / 32 : 0);
  const rendered = new Float32Array(input.length);
  let saved: Vst3State[];
  try {
    expect(chain.latencySamples).toBe(160);
    let position = 0;
    for (const frames of [64, 31, 129, 32, 128]) {
      const parameters = position <= 80 && position + frames > 80 ? [[], [{ id: 17, offset: 80 - position, value: 0.75 }]] : [];
      const samples = input.slice(position * 2, (position + frames) * 2);
      rendered.set(await chain.render({ samples, samplePosition: position, quarterPosition: position / 24000, tempo: 120, playing: true }, parameters), position * 2);
      position += frames;
    }
    const expected = Float32Array.from({ length: input.length }, (_, idx) => {
      const frame = Math.floor(idx / 2);
      return frame < 160 ? 0 : input[idx - 320] * 0.5 * (frame - 129 < 80 ? 0.25 : 0.75);
    });
    expect(rendered).toEqual(expected);
    saved = await chain.save();
    expect(saved).toEqual([state(0.5, 31), state(0.75, 129)]);
  } finally { await chain.close(); }
  const restored = await Vst3EffectChain.create(saved!.map(savedState => () => open(savedState)));
  try {
    expect(restored.latencySamples).toBe(160);
    expect(await restored.save()).toEqual(saved!);
    const samples = await restored.render({ samples: new Float32Array(192 * 2).fill(1), samplePosition: 0, quarterPosition: 0, tempo: 120, playing: false });
    expect(samples.subarray(0, 320).every(value => value === 0)).toBe(true);
    expect(samples.subarray(320).every(value => value === 0.375)).toBe(true);
  } finally { await restored.close(); }
});

nativeTest("native chain reset retains ordered state and clears all accumulated delay", async () => {
  const chain = await Vst3EffectChain.create([() => open(state(0.5, 31)), () => open(state(0.25, 129))]);
  try {
    await chain.render({ samples: new Float32Array(256).fill(1), samplePosition: 0, quarterPosition: 0, tempo: 120, playing: true });
    const saved = await chain.save();
    await chain.reset();
    expect(await chain.save()).toEqual(saved); expect(chain.latencySamples).toBe(160);
    expect(await chain.render({ samples: new Float32Array(384), samplePosition: 0, quarterPosition: 0, tempo: 120, playing: false })).toEqual(new Float32Array(384));
  } finally { await chain.close(); }
});
