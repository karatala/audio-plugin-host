import { expect, test } from "bun:test";
import { Vst3EffectChain, type Vst3EffectBlock, type Vst3EffectConnection } from "../client/vst3-effect-chain";
import type { Vst3AudioBlock } from "../client/vst3-audio";
import type { Vst3State } from "../client/vst3-state";

const block = (): Vst3EffectBlock => ({ samples: Float32Array.of(0.25, -0.5, 0.5, -0.25), samplePosition: 127, quarterPosition: 1.75, tempo: 93.5, playing: true });
function effect(latencySamples: number, process: (block: Vst3AudioBlock) => Float32Array | Promise<Float32Array> = request => request.samples) {
  const requests: Vst3AudioBlock[] = [];
  let closed = 0, saved = 0, resets = 0;
  const state: Vst3State = { component: Uint8Array.of(latencySamples, 255), controller: Uint8Array.of(128) };
  const connection: Vst3EffectConnection = {
    get latencySamples() { return latencySamples; }, tailSamples: 0,
    async render(request) { requests.push(structuredClone(request)); return process(request); },
    async save() { saved++; return state; },
    async reset() { resets++; },
    async close() { closed++; },
  };
  return { connection, requests, state, setLatency(frames: number) { latencySamples = frames; }, get closed() { return closed; }, get saved() { return saved; }, get resets() { return resets; } };
}

test("effect chains preserve order, transport, input PCM and per-effect parameter offsets", async () => {
  const first = effect(31, request => request.samples.map(value => value * 2));
  const second = effect(129, request => request.samples.map(value => value + 0.125));
  const chain = await Vst3EffectChain.create([async () => first.connection, async () => second.connection]);
  try {
    const source = block(), original = source.samples.slice();
    const parameters = [[{ id: 17, offset: 1, value: 0.5 }], [{ id: 18, offset: 0, value: 0.75 }]];
    const rendered = await chain.render(source, parameters);
    expect(rendered).toEqual(original.map(value => value * 2 + 0.125));
    expect(source.samples).toEqual(original);
    expect(chain.latencySamples).toBe(160);
    expect(first.requests[0]).toEqual({ ...source, parameters: parameters[0] });
    expect(second.requests[0]).toEqual({ ...source, samples: original.map(value => value * 2), parameters: parameters[1] });
  } finally { await chain.close(); }
  expect(first.closed).toBe(1); expect(second.closed).toBe(1);
});

test("empty effect chains return an independent exact PCM block and no saved states", async () => {
  const chain = await Vst3EffectChain.create([]), source = block();
  expect(chain.latencySamples).toBe(0);
  const rendered = await chain.render(source);
  expect(rendered).toEqual(source.samples); expect(rendered).not.toBe(source.samples);
  expect(await chain.save()).toEqual([]);
  await chain.close();
  await expect(chain.render(source)).rejects.toThrow("chain was closed");
});

test("serial tails add finite decay and retain the infinite SDK marker", async () => {
  const first = effect(31), second = effect(129);
  const chain = await Vst3EffectChain.create([async () => ({ ...first.connection, tailSamples: 48000 }), async () => ({ ...second.connection, tailSamples: 96000 })]);
  try { expect(chain.tailSamples).toBe(144000); }
  finally { await chain.close(); }
  const endless = await Vst3EffectChain.create([async () => ({ ...effect(0).connection, tailSamples: 0xffffffff })]);
  try { expect(endless.tailSamples).toBe(Infinity); }
  finally { await endless.close(); }
  await expect(Vst3EffectChain.create([async () => ({ ...effect(0).connection, tailSamples: -1 })])).rejects.toThrow("invalid decay time");
});

test("effect state keeps chain order and owns its bytes independently from sessions", async () => {
  const first = effect(31), second = effect(129);
  const chain = await Vst3EffectChain.create([async () => first.connection, async () => second.connection]);
  try {
    const states = await chain.save();
    expect(states).toEqual([first.state, second.state]);
    first.state.component.fill(0); second.state.controller.fill(0);
    expect(states[0].component).toEqual(Uint8Array.of(31, 255));
    expect(states[1].controller).toEqual(Uint8Array.of(128));
  } finally { await chain.close(); }
});

test("effect preparation closes earlier instances if a later plugin is unavailable", async () => {
  const first = effect(0);
  const failure = new Error("Plugin not installed. Install it and scan again.");
  let openedThird = false;
  await expect(Vst3EffectChain.create([async () => first.connection, async () => { throw failure; }, async () => { openedThird = true; return effect(0).connection; }])).rejects.toBe(failure);
  expect(first.closed).toBe(1); expect(openedThird).toBe(false);
  const invalid = effect(-1);
  await expect(Vst3EffectChain.create([async () => invalid.connection])).rejects.toThrow("invalid audio delay");
  expect(invalid.closed).toBe(1);
});

test("effect chain reset keeps its sessions and state while resetting each processor in order", async () => {
  const first = effect(31), second = effect(129), order: number[] = [];
  let opened = 0;
  first.connection.reset = async () => { order.push(1); }; second.connection.reset = async () => { order.push(2); };
  const chain = await Vst3EffectChain.create([async () => { opened++; return first.connection; }, async () => { opened++; return second.connection; }]);
  try {
    const before = await chain.save();
    await chain.reset();
    expect(order).toEqual([1, 2]); expect(opened).toBe(2); expect([first.closed, second.closed]).toEqual([0, 0]);
    expect(await chain.save()).toEqual(before); expect(chain.latencySamples).toBe(160);
    expect(await chain.render(block())).toEqual(block().samples);
  } finally { await chain.close(); }
});

test("effect chain reset refreshes the current finite or infinite decay report", async () => {
  const first = effect(0), second = effect(0);
  let tail = 0;
  Object.defineProperty(first.connection, "tailSamples", { get: () => tail });
  first.connection.reset = async () => { tail = tail === 0 ? 48000 : 0xffffffff; };
  const chain = await Vst3EffectChain.create([async () => first.connection, async () => second.connection]);
  try { expect(chain.tailSamples).toBe(0); await chain.reset(); expect(chain.tailSamples).toBe(48000); await chain.reset(); expect(chain.tailSamples).toBe(Infinity); }
  finally { await chain.close(); }
});

test("effect chain reset rejects concurrent audio and closes the chain on a failed reset", async () => {
  let finish!: (samples: Float32Array) => void;
  const first = effect(0, () => new Promise(resolve => { finish = resolve; })), second = effect(0);
  const chain = await Vst3EffectChain.create([async () => first.connection, async () => second.connection]);
  const pending = chain.render(block());
  await expect(chain.reset()).rejects.toThrow("still pending");
  finish(block().samples); await pending;
  first.connection.reset = async () => { throw new Error("Reset failed. Reopen the plugin."); };
  await expect(chain.reset()).rejects.toThrow("Reset failed");
  expect(second.resets).toBe(0); expect([first.closed, second.closed]).toEqual([1, 1]);
});

test("a failed effect closes the whole chain without bypass or a later effect render", async () => {
  const failure = new Error("Effect processing failed. Reopen it.");
  const first = effect(0), second = effect(0, () => { throw failure; }), third = effect(0);
  const chain = await Vst3EffectChain.create([async () => first.connection, async () => second.connection, async () => third.connection]);
  await expect(chain.render(block())).rejects.toBe(failure);
  expect(third.requests).toEqual([]);
  expect([first.closed, second.closed, third.closed]).toEqual([1, 1, 1]);
  await expect(chain.render(block())).rejects.toThrow("chain was closed");
  await chain.close();
  expect([first.closed, second.closed, third.closed]).toEqual([1, 1, 1]);
});

test("effect chains reject runtime latency changes and invalid effect PCM", async () => {
  const changed = effect(0, request => { changed.setLatency(64); return request.samples; });
  const next = effect(0), chain = await Vst3EffectChain.create([async () => changed.connection, async () => next.connection]);
  await expect(chain.render(block())).rejects.toThrow("changed its audio delay");
  expect(next.requests).toEqual([]);
  for (const samples of [Float32Array.of(0, 0), Float32Array.of(0, 0, NaN, 0)]) {
    const invalid = effect(0, () => samples), invalidChain = await Vst3EffectChain.create([async () => invalid.connection]);
    await expect(invalidChain.render(block())).rejects.toThrow("invalid audio");
    expect(invalid.closed).toBe(1);
  }
});

test("close rejects a late effect reply and never sends it into the next effect", async () => {
  let finish!: (samples: Float32Array) => void;
  const first = effect(0, () => new Promise<Float32Array>(resolve => { finish = resolve; })), second = effect(0);
  const chain = await Vst3EffectChain.create([async () => first.connection, async () => second.connection]);
  const source = block(), pending = chain.render(source);
  await expect(chain.render(block())).rejects.toThrow("still pending");
  await expect(chain.save()).rejects.toThrow("still pending");
  await chain.close(); finish(source.samples);
  await expect(pending).rejects.toThrow("chain was closed");
  expect(second.requests).toEqual([]); expect(second.saved).toBe(0);
});

test("effect parameters and input are captured before an asynchronous effect reply", async () => {
  let finish!: (samples: Float32Array) => void;
  const first = effect(0, () => new Promise<Float32Array>(resolve => { finish = resolve; })), second = effect(0);
  const chain = await Vst3EffectChain.create([async () => first.connection, async () => second.connection]);
  try {
    const source = block(), original = source.samples.slice(), parameters = [[], [{ id: 17, offset: 1, value: 0.5 }]];
    const pending = chain.render(source, parameters);
    source.samples.fill(0); parameters[1][0].value = 1;
    finish(first.requests[0].samples);
    expect(await pending).toEqual(original);
    expect(second.requests[0].parameters).toEqual([{ id: 17, offset: 1, value: 0.5 }]);
    await expect(chain.render(block(), [[], [], []])).rejects.toThrow("one parameter list per effect");
    expect(await chain.save()).toEqual([first.state, second.state]);
  } finally { await chain.close(); }
});

test("close cancels state collection before another plugin state can be captured", async () => {
  let finish!: (state: Vst3State) => void;
  const first = effect(0), second = effect(0);
  first.connection.save = () => new Promise(resolve => { finish = resolve; });
  const chain = await Vst3EffectChain.create([async () => first.connection, async () => second.connection]);
  const pending = chain.save();
  await chain.close(); finish(first.state);
  await expect(pending).rejects.toThrow("chain was closed");
  expect(second.saved).toBe(0);
});

test("effect cleanup attempts every close even if a session close fails", async () => {
  const first = effect(0), second = effect(0), failure = new Error("Close failed. Restart the host.");
  first.connection.close = () => { throw failure; };
  const chain = await Vst3EffectChain.create([async () => first.connection, async () => second.connection]);
  await expect(chain.close()).rejects.toBe(failure);
  expect(second.closed).toBe(1);
});
