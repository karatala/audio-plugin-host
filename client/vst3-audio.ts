export interface Vst3NoteEvent { on: boolean; offset: number; channel: number; pitch: number; noteId: number; velocity: number; tuning?: number; }
export interface Vst3ParameterEvent { id: number; offset: number; value: number; restore?: true; }
export interface Vst3ControlEvent { kind: "midi" | "volume" | "tuning" | "pitch"; offset: number; channel: number; target: number; value: number; }
export interface Vst3AudioBlock { samples: Float32Array; samplePosition: number; quarterPosition: number; tempo: number; playing: boolean; notes?: Vst3NoteEvent[]; parameters?: Vst3ParameterEvent[]; controls?: Vst3ControlEvent[]; inputs?: Vst3AudioInput[]; }
export const vst3MaxRenderBytes = 256 + 4096 * 8 + vst3MaxAuxiliaryInputs * (4 + 4096 * 8) + 4096 * 28 + 4096 * 16 + 4096 * 24;
export const vst3InfiniteTail = 0xffffffff;

export function parseVst3Tail(value: string | null) {
  const frames = value !== null && /^[0-9]+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(frames) || frames < 0 || frames > vst3InfiniteTail) throw new Error("The VST3 plugin reported an invalid decay time. Update it or select another plugin.");
  return frames;
}

export function parseVst3Latency(value: string | null) {
  const frames = value !== null && /^[0-9]+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(frames) || frames < 0 || frames > 0xffffffff) throw new Error("The VST3 plugin reported an invalid audio delay. Update it or select another plugin.");
  return frames;
}

function validateBlock(block: Vst3AudioBlock) {
  const frames = block.samples.length / 2, notes = block.notes ?? [], parameters = block.parameters ?? [], controls = block.controls ?? [], inputs = block.inputs ?? [];
  if (!Number.isInteger(frames) || frames < 1 || frames > 4096 || !Number.isSafeInteger(block.samplePosition) || block.samplePosition < 0 || !Number.isFinite(block.quarterPosition) || !Number.isFinite(block.tempo) || block.tempo <= 0 || typeof block.playing !== "boolean" || notes.length > 4096 || parameters.length > 4096 || block.samples.some(value => !Number.isFinite(value))) throw new Error("Cannot send this audio block. Use 1 to 4096 stereo frames and a positive tempo, for example 120 BPM.");
  if (notes.some(note => typeof note.on !== "boolean" || !Number.isInteger(note.offset) || note.offset < 0 || note.offset >= frames || !Number.isInteger(note.channel) || note.channel < 0 || note.channel > 15 || !Number.isInteger(note.pitch) || note.pitch < 0 || note.pitch > 127 || !Number.isInteger(note.noteId) || note.noteId < 0 || note.noteId > 0x7fffffff || !Number.isFinite(note.velocity) || note.velocity < 0 || note.velocity > 1) || parameters.some(parameter => !Number.isInteger(parameter.id) || parameter.id < 0 || parameter.id > 0xffffffff || !Number.isInteger(parameter.offset) || parameter.offset < 0 || parameter.offset >= frames || !Number.isFinite(parameter.value) || parameter.value < 0 || parameter.value > 1)) throw new Error("Cannot send plugin notes or parameters. Use valid MIDI notes and normalized values from 0 to 1, for example 0.5.");
  if (notes.some(note => !Number.isFinite(note.tuning ?? 0) || Math.abs(note.tuning ?? 0) > 12000)) throw new Error("Cannot send plugin tuning. Use a cent value from -12000 to 12000, for example 25.");
  if (parameters.some(parameter => parameter.restore !== undefined && (parameter.restore !== true || parameter.value !== 0))) throw new Error("Cannot restore this plugin parameter. Omit restore for an ordinary value, or use restore: true with value: 0, then try again.");
  if (controls.length > 4096 || controls.some(control => !["midi", "volume", "tuning", "pitch"].includes(control.kind) || !Number.isInteger(control.offset) || control.offset < 0 || control.offset >= frames || !Number.isInteger(control.channel) || control.channel < 0 || control.channel > 15 || !Number.isInteger(control.target) || control.target < 0 || control.target > (control.kind === "midi" ? 129 : control.kind === "pitch" ? 12000 : 0x7fffffff) || !Number.isFinite(control.value) || control.value < 0 || control.value > 1)) throw new Error("Cannot send plugin expression. Use MIDI controllers 0 to 129, pitch ranges from 0 to 12000 cents and expression values from 0 to 1, for example 0.5.");
  validateVst3AudioInputs(inputs, frames);
  return { frames, notes, parameters, controls, inputs };
}

export function encodeVst3Samples(samples: Float32Array) {
  const bytes = new Uint8Array(samples.byteLength), view = new DataView(bytes.buffer);
  for (let idx = 0; idx < samples.length; idx++) {
    if (!Number.isFinite(samples[idx])) throw new Error("The plugin returned invalid audio. Stop playback and select another plugin.");
    view.setFloat32(idx * 4, samples[idx], true);
  }
  return bytes;
}

export function decodeVst3Samples(bytes: Uint8Array, sampleCount: number) {
  if (bytes.byteLength !== sampleCount * 4) throw new Error("The plugin returned an incomplete audio block. Reopen it and try again.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), samples = new Float32Array(sampleCount);
  for (let idx = 0; idx < samples.length; idx++) {
    samples[idx] = view.getFloat32(idx * 4, true);
    if (!Number.isFinite(samples[idx])) throw new Error("The plugin returned invalid audio. Stop playback and select another plugin.");
  }
  return samples;
}

/** Audio of one additional plugin output bus for the same frames as the main output. */
export interface Vst3AudioOutput { busIndex: number; samples: Float32Array; }
/** Main stereo output of a render. auxiliaryOutputs holds the additional output buses, when the plugin has them. */
export type Vst3RenderedAudio = Float32Array & { auxiliaryOutputs?: Vst3AudioOutput[] };
export function vst3AuxiliaryOutputs(samples: Float32Array): readonly Vst3AudioOutput[] { return (samples as Vst3RenderedAudio).auxiliaryOutputs ?? []; }

/** Reads a render reply: the main stereo block, then one stereo block for each additional output bus in report order. */
export function decodeVst3RenderedAudio(bytes: Uint8Array, sampleCount: number, outputIndices: readonly number[]): Vst3RenderedAudio {
  if (bytes.byteLength !== sampleCount * 4 * (1 + outputIndices.length)) throw new Error("The plugin returned an incomplete audio block. Reopen it and try again.");
  const main: Vst3RenderedAudio = decodeVst3Samples(bytes.subarray(0, sampleCount * 4), sampleCount);
  if (outputIndices.length) main.auxiliaryOutputs = outputIndices.map((busIndex, idx) => ({ busIndex, samples: decodeVst3Samples(bytes.subarray((idx + 1) * sampleCount * 4, (idx + 2) * sampleCount * 4), sampleCount) }));
  return main;
}

export function encodeVst3RenderedAudio(samples: Float32Array) {
  const outputs = vst3AuxiliaryOutputs(samples), bytes = new Uint8Array(samples.byteLength * (1 + outputs.length));
  bytes.set(encodeVst3Samples(samples));
  outputs.forEach((output, idx) => { if (output.samples.length !== samples.length) throw new Error("The plugin returned an incomplete audio block. Reopen it and try again."); bytes.set(encodeVst3Samples(output.samples), (idx + 1) * samples.byteLength); });
  return bytes;
}

export function encodeVst3Render(block: Vst3AudioBlock) {
  const { frames, notes, parameters, controls, inputs } = validateBlock(block);
  const header = new TextEncoder().encode(`render ${frames} ${block.samplePosition} ${block.tempo} ${block.quarterPosition} ${block.playing ? 1 : 0} ${notes.length} ${parameters.length} ${controls.length} ${inputs.length}\n`);
  const bytes = new Uint8Array(header.length + block.samples.byteLength + inputs.length * (4 + block.samples.byteLength) + notes.length * 28 + parameters.length * 16 + controls.length * 24);
  bytes.set(header);
  const view = new DataView(bytes.buffer);
  let position = header.length;
  for (const sample of block.samples) { view.setFloat32(position, sample, true); position += 4; }
  for (const input of inputs) {
    view.setUint32(position, input.busIndex, true); position += 4;
    for (const sample of input.samples) { view.setFloat32(position, sample, true); position += 4; }
  }
  for (const note of [...notes].sort((left, right) => left.offset - right.offset)) {
    for (const value of [note.on ? 1 : 0, note.offset, note.channel, note.pitch, note.noteId]) { view.setUint32(position, value, true); position += 4; }
    view.setFloat32(position, note.velocity, true); position += 4;
    view.setFloat32(position, note.tuning ?? 0, true); position += 4;
  }
  for (const parameter of [...parameters].sort((left, right) => left.offset - right.offset)) { view.setUint32(position, parameter.id, true); view.setUint32(position + 4, parameter.offset, true); view.setFloat64(position + 8, parameter.restore ? -1 : parameter.value, true); position += 16; }
  for (const control of [...controls].sort((left, right) => left.offset - right.offset)) {
    for (const value of [["midi", "volume", "tuning", "pitch"].indexOf(control.kind), control.offset, control.channel, control.target]) { view.setUint32(position, value, true); position += 4; }
    view.setFloat64(position, control.value, true); position += 8;
  }
  return bytes;
}

export function decodeVst3Render(bytes: Uint8Array): Vst3AudioBlock {
  const end = bytes.indexOf(10);
  const invalid = () => new Error("Cannot read this plugin audio request. Send a complete block of 1 to 4096 stereo frames, for example 64.");
  if (end < 0 || end > 255 || bytes.length > vst3MaxRenderBytes) throw invalid();
  const fields = new TextDecoder().decode(bytes.subarray(0, end)).split(" ");
  if (fields.length !== 10 || fields[0] !== "render" || fields.slice(1).some(value => !value.trim() || !Number.isFinite(Number(value)))) throw invalid();
  const [frames, samplePosition, tempo, quarterPosition, playing, noteCount, parameterCount, controlCount, inputCount] = fields.slice(1).map(Number);
  if (!Number.isInteger(frames) || frames < 1 || frames > 4096 || ![0, 1].includes(playing) || !Number.isInteger(noteCount) || noteCount < 0 || noteCount > 4096 || !Number.isInteger(parameterCount) || parameterCount < 0 || parameterCount > 4096 || !Number.isInteger(controlCount) || controlCount < 0 || controlCount > 4096 || !Number.isInteger(inputCount) || inputCount < 0 || inputCount > vst3MaxAuxiliaryInputs || bytes.length !== end + 1 + frames * 8 + inputCount * (4 + frames * 8) + noteCount * 28 + parameterCount * 16 + controlCount * 24) throw invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = decodeVst3Samples(bytes.subarray(end + 1, end + 1 + frames * 8), frames * 2);
  const notes: Vst3NoteEvent[] = [], parameters: Vst3ParameterEvent[] = [], inputs: Vst3AudioInput[] = [];
  const controls: Vst3ControlEvent[] = [];
  let position = end + 1 + frames * 8;
  for (let idx = 0; idx < inputCount; idx++) {
    const busIndex = view.getUint32(position, true); position += 4;
    inputs.push({ busIndex, samples: decodeVst3Samples(bytes.subarray(position, position + frames * 8), frames * 2) }); position += frames * 8;
  }
  for (let idx = 0; idx < noteCount; idx++) {
    const on = view.getUint32(position, true);
    if (on > 1) throw invalid();
    const tuning = view.getFloat32(position + 24, true);
    notes.push({ on: on === 1, offset: view.getUint32(position + 4, true), channel: view.getUint32(position + 8, true), pitch: view.getUint32(position + 12, true), noteId: view.getUint32(position + 16, true), velocity: view.getFloat32(position + 20, true), ...(tuning !== 0 ? { tuning } : {}) }); position += 28;
  }
  for (let idx = 0; idx < parameterCount; idx++) { const value = view.getFloat64(position + 8, true); parameters.push({ id: view.getUint32(position, true), offset: view.getUint32(position + 4, true), value: value === -1 ? 0 : value, ...(value === -1 ? { restore: true as const } : {}) }); position += 16; }
  for (let idx = 0; idx < controlCount; idx++) { controls.push({ kind: (["midi", "volume", "tuning", "pitch"] as const)[view.getUint32(position, true)], offset: view.getUint32(position + 4, true), channel: view.getUint32(position + 8, true), target: view.getUint32(position + 12, true), value: view.getFloat64(position + 16, true) }); position += 24; }
  const block = { samples, samplePosition, tempo, quarterPosition, playing: playing === 1, notes, parameters, controls, ...(inputs.length ? { inputs } : {}) };
  validateBlock(block);
  return block;
}
import { validateVst3AudioInputs, vst3MaxAuxiliaryInputs, type Vst3AudioInput } from "./vst3-buses";
export type { Vst3AudioInput, Vst3AudioInputBus } from "./vst3-buses";
export { vst3AuxiliaryOutputIndices } from "./vst3-buses";
