import { parseVst3Latency, parseVst3Tail, vst3InfiniteTail, type Vst3AudioBlock, type Vst3ParameterEvent } from "./vst3-audio";
import type { Vst3State } from "./vst3-state";
import type { Vst3AudioInputBus } from "./vst3-buses";

export interface Vst3EffectConnection {
  readonly latencySamples: number;
  readonly tailSamples: number;
  readonly audioInputBuses?: readonly Vst3AudioInputBus[];
  render(block: Vst3AudioBlock): Promise<Float32Array>;
  save(): Promise<Vst3State>;
  reset(): Promise<void>;
  close(): Promise<void>;
}
export type Vst3EffectBlock = Pick<Vst3AudioBlock, "samples" | "samplePosition" | "quarterPosition" | "tempo" | "playing">;

export class Vst3EffectChain {
  private closed = false;
  private pending = false;
  private closing: Promise<void> | null = null;
  private readonly latencies: number[];
  readonly latencySamples: number;
  private currentTail: number;
  get tailSamples() { return this.currentTail; }

  static async create(openEffects: readonly (() => Promise<Vst3EffectConnection>)[]) {
    const effects: Vst3EffectConnection[] = [];
    try {
      for (const open of [...openEffects]) effects.push(await open());
      return new Vst3EffectChain(effects);
    } catch (error) {
      await Promise.allSettled(effects.map(async effect => { await effect.close(); }));
      throw error;
    }
  }

  private constructor(private readonly effects: readonly Vst3EffectConnection[]) {
    this.latencies = effects.map(effect => parseVst3Latency(String(effect.latencySamples)));
    this.latencySamples = this.latencies.reduce((total, frames) => total + frames, 0);
    const tails = effects.map(effect => parseVst3Tail(String(effect.tailSamples)));
    this.currentTail = tails.includes(vst3InfiniteTail) ? Infinity : tails.reduce((total, frames) => total + frames, 0);
    if (!Number.isSafeInteger(this.latencySamples)) throw new Error("Cannot align this VST3 effect chain. Remove an effect with a large audio delay and try again.");
  }

  private checkOpen() {
    if (this.closed) throw new Error("The VST3 effect chain was closed. Reopen it before sending more audio.");
  }
  private checkLatency() {
    if (this.effects.some((effect, idx) => effect.latencySamples !== this.latencies[idx])) throw new Error("The VST3 effect changed its audio delay. Stop playback and reopen the chain, then try again.");
  }
  private async operation<Result>(action: () => Promise<Result>) {
    this.checkOpen();
    if (this.pending) throw new Error("The previous VST3 effect chain operation is still pending. Wait for it before sending more audio or saving state.");
    this.pending = true;
    try {
      this.checkLatency();
      const result = await action();
      this.checkOpen(); this.checkLatency();
      return result;
    } catch (error) {
      void this.close().catch(() => {});
      throw error;
    } finally { this.pending = false; }
  }

  render(block: Vst3EffectBlock, parameters: readonly (readonly Vst3ParameterEvent[])[] = []) {
    if (parameters.length > this.effects.length) return Promise.reject(new Error("Cannot send these VST3 effect parameters. Supply one parameter list per effect, in chain order, and try again."));
    const { samplePosition, quarterPosition, tempo, playing } = block;
    const input = block.samples.slice(), events = parameters.map(entries => entries.map(parameter => ({ ...parameter })));
    return this.operation(async () => {
      let samples: Float32Array = input;
      for (const [idx, effect] of this.effects.entries()) {
        samples = await effect.render({ samples, samplePosition, quarterPosition, tempo, playing, parameters: events[idx] });
        this.checkOpen(); this.checkLatency();
        if (samples.length !== input.length || samples.some(value => !Number.isFinite(value))) throw new Error("The VST3 effect returned incomplete or invalid audio. Reopen the chain or select another effect.");
      }
      return samples;
    });
  }

  save(): Promise<Vst3State[]> {
    return this.operation(async () => {
      const states: Vst3State[] = [];
      for (const effect of this.effects) {
        const state = await effect.save();
        this.checkOpen();
        states.push({ component: state.component.slice(), controller: state.controller.slice() });
      }
      return states;
    });
  }

  reset(): Promise<void> {
    return this.operation(async () => {
      for (const effect of this.effects) { await effect.reset(); this.checkOpen(); }
      const tails = this.effects.map(effect => parseVst3Tail(String(effect.tailSamples)));
      this.currentTail = tails.includes(vst3InfiniteTail) ? Infinity : tails.reduce((total, frames) => total + frames, 0);
    });
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = Promise.allSettled(this.effects.map(async effect => { await effect.close(); })).then(results => {
      for (const result of results) if (result.status === "rejected") throw result.reason;
    });
    return this.closing;
  }
}
