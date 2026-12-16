// kind "output" is an additional (auxiliary) output bus of the plugin. Its index is the native output bus index, always 1 or more.
export interface Vst3AudioInputBus { index: number; name: string; channels: number; kind: "main" | "aux" | "output"; }
export interface Vst3AudioInput { busIndex: number; samples: Float32Array; }
export const vst3MaxAudioInputBuses = 64;
export const vst3MaxAuxiliaryInputs = 16;
export const vst3MaxAuxiliaryOutputs = 16;
export const vst3MaxAudioInputBusBytes = 64 * 1024;
export class Vst3AudioInputError extends Error {}

export function parseVst3AudioInputBuses(value: unknown): Vst3AudioInputBus[] {
  const invalid = () => new Error("Cannot read this plugin's audio inputs. Reopen the plugin with the matching audio host, then select an available sidechain input.");
  if (!Array.isArray(value) || value.length > vst3MaxAudioInputBuses + vst3MaxAuxiliaryOutputs) throw invalid();
  const indices = new Set<string>();
  const buses = value.map(entry => {
    if (!entry || typeof entry !== "object") throw invalid();
    const bus = entry as Vst3AudioInputBus, key = `${bus.kind === "output" ? "output" : "input"}:${bus.index}`;
    if (!Number.isInteger(bus.index) || bus.index < 0 || bus.index >= vst3MaxAudioInputBuses || indices.has(key) || typeof bus.name !== "string" || bus.name.length > 128 || bus.channels !== 1 && bus.channels !== 2 || bus.kind !== "main" && bus.kind !== "aux" && bus.kind !== "output" || bus.kind !== "main" && bus.index === 0) throw invalid();
    indices.add(key); return { index: bus.index, name: bus.name, channels: bus.channels, kind: bus.kind };
  });
  if (buses.filter(bus => bus.kind === "output").length > vst3MaxAuxiliaryOutputs || buses.filter(bus => bus.kind !== "output").length > vst3MaxAudioInputBuses) throw invalid();
  return buses;
}
/** Native indices of the additional output buses, in the order of their audio after the main output in a render reply. */
export function vst3AuxiliaryOutputIndices(buses: readonly Vst3AudioInputBus[]) { return buses.filter(bus => bus.kind === "output").map(bus => bus.index); }
export function decodeVst3AudioInputBuses(bytes: Uint8Array) {
  let value: unknown;
  try { if (bytes.byteLength > vst3MaxAudioInputBusBytes) throw new Error(); value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("Cannot read this plugin's audio input description. Reopen the plugin with the matching audio host and try again."); }
  return parseVst3AudioInputBuses(value);
}
export function encodeVst3AudioInputBusesHeader(value: unknown) { return encodeURIComponent(JSON.stringify(parseVst3AudioInputBuses(value))); }
export function parseVst3AudioInputBusesHeader(value: string | null) {
  try { if (value === null || value.length > vst3MaxAudioInputBusBytes * 3) throw new Error(); return decodeVst3AudioInputBuses(new TextEncoder().encode(decodeURIComponent(value))); }
  catch { throw new Error("Cannot read this plugin's audio input report. Use the matching audio host, then reopen the plugin."); }
}
export function validateVst3AudioInputs(inputs: readonly Vst3AudioInput[], frames: number, buses?: readonly Vst3AudioInputBus[]) {
  if (!Array.isArray(inputs) || inputs.length > vst3MaxAuxiliaryInputs) throw new Vst3AudioInputError("Cannot send these sidechain inputs. Use up to 16 separate auxiliary inputs in one audio block.");
  const used = new Set<number>();
  for (const input of inputs) {
    if (!input || !Number.isInteger(input.busIndex) || input.busIndex < 1 || input.busIndex >= vst3MaxAudioInputBuses || used.has(input.busIndex)) throw new Vst3AudioInputError("Cannot send this sidechain input. Select each available auxiliary input once; the main input is not a sidechain destination.");
    if (!(input.samples instanceof Float32Array) || input.samples.length !== frames * 2 || input.samples.some((value: number) => !Number.isFinite(value))) throw new Vst3AudioInputError("Cannot send this sidechain audio. Use finite stereo samples with the same frame count as the main audio block, for example 64 stereo frames.");
    if (buses && !buses.some(bus => bus.index === input.busIndex && bus.kind === "aux" && (bus.channels === 1 || bus.channels === 2))) throw new Vst3AudioInputError(`Cannot use sidechain input "${input.busIndex}". Select an available mono or stereo auxiliary input on this plugin, or remove that connection.`);
    used.add(input.busIndex);
  }
}
