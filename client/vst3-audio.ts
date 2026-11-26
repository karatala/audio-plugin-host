export interface Vst3NoteEvent { on: boolean; offset: number; channel: number; pitch: number; noteId: number; velocity: number; }
export interface Vst3ParameterEvent { id: number; offset: number; value: number; }
export interface Vst3AudioBlock { samples: Float32Array; samplePosition: number; quarterPosition: number; tempo: number; playing: boolean; notes?: Vst3NoteEvent[]; parameters?: Vst3ParameterEvent[]; }
export const vst3MaxRenderBytes = 256 + 4096 * 8 + 4096 * 24 + 4096 * 16;

function validateBlock(block: Vst3AudioBlock) {
  const frames = block.samples.length / 2, notes = block.notes ?? [], parameters = block.parameters ?? [];
  if (!Number.isInteger(frames) || frames < 1 || frames > 4096 || !Number.isSafeInteger(block.samplePosition) || block.samplePosition < 0 || !Number.isFinite(block.quarterPosition) || !Number.isFinite(block.tempo) || block.tempo <= 0 || typeof block.playing !== "boolean" || notes.length > 4096 || parameters.length > 4096 || block.samples.some(value => !Number.isFinite(value))) throw new Error("Cannot send this audio block. Use 1 to 4096 stereo frames and a positive tempo, for example 120 BPM.");
  if (notes.some(note => typeof note.on !== "boolean" || !Number.isInteger(note.offset) || note.offset < 0 || note.offset >= frames || !Number.isInteger(note.channel) || note.channel < 0 || note.channel > 15 || !Number.isInteger(note.pitch) || note.pitch < 0 || note.pitch > 127 || !Number.isInteger(note.noteId) || note.noteId < 0 || note.noteId > 0x7fffffff || !Number.isFinite(note.velocity) || note.velocity < 0 || note.velocity > 1) || parameters.some(parameter => !Number.isInteger(parameter.id) || parameter.id < 0 || parameter.id > 0xffffffff || !Number.isInteger(parameter.offset) || parameter.offset < 0 || parameter.offset >= frames || !Number.isFinite(parameter.value) || parameter.value < 0 || parameter.value > 1)) throw new Error("Cannot send plugin notes or parameters. Use valid MIDI notes and normalized values from 0 to 1, for example 0.5.");
  return { frames, notes, parameters };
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

export function encodeVst3Render(block: Vst3AudioBlock) {
  const { frames, notes, parameters } = validateBlock(block);
  const header = new TextEncoder().encode(`render ${frames} ${block.samplePosition} ${block.tempo} ${block.quarterPosition} ${block.playing ? 1 : 0} ${notes.length} ${parameters.length}\n`);
  const bytes = new Uint8Array(header.length + block.samples.byteLength + notes.length * 24 + parameters.length * 16);
  bytes.set(header);
  const view = new DataView(bytes.buffer);
  let position = header.length;
  for (const sample of block.samples) { view.setFloat32(position, sample, true); position += 4; }
  for (const note of [...notes].sort((left, right) => left.offset - right.offset)) {
    for (const value of [note.on ? 1 : 0, note.offset, note.channel, note.pitch, note.noteId]) { view.setUint32(position, value, true); position += 4; }
    view.setFloat32(position, note.velocity, true); position += 4;
  }
  for (const parameter of [...parameters].sort((left, right) => left.offset - right.offset)) { view.setUint32(position, parameter.id, true); view.setUint32(position + 4, parameter.offset, true); view.setFloat64(position + 8, parameter.value, true); position += 16; }
  return bytes;
}

export function decodeVst3Render(bytes: Uint8Array): Vst3AudioBlock {
  const end = bytes.indexOf(10);
  const invalid = () => new Error("Cannot read this plugin audio request. Send a complete block of 1 to 4096 stereo frames, for example 64.");
  if (end < 0 || end > 255 || bytes.length > vst3MaxRenderBytes) throw invalid();
  const fields = new TextDecoder().decode(bytes.subarray(0, end)).split(" ");
  if (fields.length !== 8 || fields[0] !== "render" || fields.slice(1).some(value => !value.trim() || !Number.isFinite(Number(value)))) throw invalid();
  const [frames, samplePosition, tempo, quarterPosition, playing, noteCount, parameterCount] = fields.slice(1).map(Number);
  if (!Number.isInteger(frames) || frames < 1 || frames > 4096 || ![0, 1].includes(playing) || !Number.isInteger(noteCount) || noteCount < 0 || noteCount > 4096 || !Number.isInteger(parameterCount) || parameterCount < 0 || parameterCount > 4096 || bytes.length !== end + 1 + frames * 8 + noteCount * 24 + parameterCount * 16) throw invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = decodeVst3Samples(bytes.subarray(end + 1, end + 1 + frames * 8), frames * 2);
  const notes: Vst3NoteEvent[] = [], parameters: Vst3ParameterEvent[] = [];
  let position = end + 1 + frames * 8;
  for (let idx = 0; idx < noteCount; idx++) {
    const on = view.getUint32(position, true);
    if (on > 1) throw invalid();
    notes.push({ on: on === 1, offset: view.getUint32(position + 4, true), channel: view.getUint32(position + 8, true), pitch: view.getUint32(position + 12, true), noteId: view.getUint32(position + 16, true), velocity: view.getFloat32(position + 20, true) }); position += 24;
  }
  for (let idx = 0; idx < parameterCount; idx++) { parameters.push({ id: view.getUint32(position, true), offset: view.getUint32(position + 4, true), value: view.getFloat64(position + 8, true) }); position += 16; }
  const block = { samples, samplePosition, tempo, quarterPosition, playing: playing === 1, notes, parameters };
  validateBlock(block);
  return block;
}
