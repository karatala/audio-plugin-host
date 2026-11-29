import { isVst3ParameterValue } from "./vst3-editor";

export type Vst3RecordingMode = "read" | "touch" | "latch" | "write";
export type Vst3ParameterGestureKind = "begin" | "change" | "end" | "cancel";
export interface Vst3RecordingConfig { generation: number; mode: Vst3RecordingMode; parameterIds: number[]; readParameterIds: number[]; }
export interface Vst3ParameterGesture { generation?: number; kind: Vst3ParameterGestureKind; values: { id: number; value: number }[]; }
export interface Vst3RecordedParameterGesture { generation: number; sequence: number; kind: Vst3ParameterGestureKind; id: number; value: number; samplePosition: number; quarterPosition: number; }
export interface Vst3RecordingSnapshot { generation: number; events: Vst3RecordedParameterGesture[]; error: string | null; }
export const vst3MaxRecordingEvents = 32768;
export const vst3MaxRecordingBytes = 8 * 1024 * 1024;
export const vst3MaxRecordingRequestBytes = 1024 * 1024;
export class Vst3ParameterRecordingError extends Error {}

function validGeneration(value: number) { return Number.isSafeInteger(value) && value > 0; }
function validIdentifiers(values: number[]) { return Array.isArray(values) && values.length <= 65536 && values.every(id => isVst3ParameterValue(id, 0)) && new Set(values).size === values.length; }
export function validateVst3RecordingConfig(config: Vst3RecordingConfig) {
  if (!config || !validGeneration(config.generation) || !["read", "touch", "latch", "write"].includes(config.mode) || !validIdentifiers(config.parameterIds) || !validIdentifiers(config.readParameterIds)) throw new Vst3ParameterRecordingError("Cannot arm plugin recording. Use Read, Touch, Latch or Write with distinct existing parameter IDs, then try again.");
  const ids = new Set(config.parameterIds);
  if (config.readParameterIds.some(id => !ids.has(id))) throw new Vst3ParameterRecordingError("Cannot arm Write for an unavailable parameter. Refresh the plugin parameter list, then try again.");
}
export function validateVst3ParameterGesture(gesture: Vst3ParameterGesture) {
  if (!gesture || gesture.generation !== undefined && !validGeneration(gesture.generation) || !["begin", "change", "end", "cancel"].includes(gesture.kind) || !Array.isArray(gesture.values) || !gesture.values.length || gesture.values.length > 65536 || gesture.values.some(value => !value || !isVst3ParameterValue(value.id, value.value)) || new Set(gesture.values.map(value => value.id)).size !== gesture.values.length) throw new Vst3ParameterRecordingError("Cannot change these plugin controls. Use distinct editable parameters with values from 0 to 1, for example 0.5, then try again.");
}
export function encodeVst3RecordingConfig(config: Vst3RecordingConfig): Uint8Array<ArrayBuffer> {
  validateVst3RecordingConfig(config);
  const header = new TextEncoder().encode(`recording-config ${config.generation} ${config.mode} ${config.parameterIds.length} ${config.readParameterIds.length}\n`), bytes = new Uint8Array(header.length + (config.parameterIds.length + config.readParameterIds.length) * 4), view = new DataView(bytes.buffer);
  bytes.set(header); let offset = header.length;
  for (const id of [...config.parameterIds, ...config.readParameterIds]) { view.setUint32(offset, id, true); offset += 4; }
  return bytes;
}
export function encodeVst3ParameterGesture(gesture: Vst3ParameterGesture): Uint8Array<ArrayBuffer> {
  validateVst3ParameterGesture(gesture);
  const header = new TextEncoder().encode(`recording-gesture ${gesture.generation ?? 0} ${gesture.kind} ${gesture.values.length}\n`), bytes = new Uint8Array(header.length + gesture.values.length * 12), view = new DataView(bytes.buffer);
  bytes.set(header); let offset = header.length;
  for (const value of gesture.values) { view.setUint32(offset, value.id, true); view.setFloat64(offset + 4, value.value, true); offset += 12; }
  return bytes;
}
function requestHeader(bytes: Uint8Array, pattern: RegExp) {
  const invalid = () => new Vst3ParameterRecordingError("Cannot read these plugin recording settings. Refresh the controls and start recording again.");
  if (bytes.length > vst3MaxRecordingRequestBytes) throw invalid();
  const end = bytes.indexOf(10);
  if (end < 0 || end > 256) throw invalid();
  let header: string;
  try { header = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end)); } catch { throw invalid(); }
  const matched = pattern.exec(header);
  if (!matched) throw invalid();
  return { matched, offset: end + 1, view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), invalid };
}
export function decodeVst3RecordingConfig(bytes: Uint8Array): Vst3RecordingConfig {
  const { matched, offset, view, invalid } = requestHeader(bytes, /^recording-config (\d+) (read|touch|latch|write) (\d+) (\d+)$/);
  const count = Number(matched[3]), readCount = Number(matched[4]);
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(readCount) || count > 65536 || readCount > 65536 || offset + (count + readCount) * 4 !== bytes.length) throw invalid();
  const config: Vst3RecordingConfig = { generation: Number(matched[1]), mode: matched[2] as Vst3RecordingMode, parameterIds: [], readParameterIds: [] };
  for (let idx = 0; idx < count; idx++) config.parameterIds.push(view.getUint32(offset + idx * 4, true));
  for (let idx = 0; idx < readCount; idx++) config.readParameterIds.push(view.getUint32(offset + (count + idx) * 4, true));
  validateVst3RecordingConfig(config); return config;
}
export function decodeVst3ParameterGesture(bytes: Uint8Array): Vst3ParameterGesture {
  const { matched, offset, view, invalid } = requestHeader(bytes, /^recording-gesture (\d+) (begin|change|end|cancel) (\d+)$/);
  const count = Number(matched[3]), generation = Number(matched[1]);
  if (!Number.isSafeInteger(count) || count < 1 || count > 65536 || offset + count * 12 !== bytes.length || !Number.isSafeInteger(generation)) throw invalid();
  const gesture: Vst3ParameterGesture = { kind: matched[2] as Vst3ParameterGestureKind, values: [], ...generation ? { generation } : {} };
  for (let idx = 0; idx < count; idx++) gesture.values.push({ id: view.getUint32(offset + idx * 12, true), value: view.getFloat64(offset + idx * 12 + 4, true) });
  validateVst3ParameterGesture(gesture); return gesture;
}
export function decodeVst3RecordingSnapshot(bytes: Uint8Array): Vst3RecordingSnapshot {
  const invalid = () => new Error("Cannot read this plugin recording. Keep the project open and restart recording.");
  if (bytes.length > vst3MaxRecordingBytes) throw invalid();
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { throw invalid(); }
  if (!value || typeof value !== "object") throw invalid();
  if ("error" in value && !("events" in value)) {
    if (typeof value.error !== "string" || !value.error.length || value.error.length > 1024) throw invalid();
    throw new Vst3ParameterRecordingError(value.error);
  }
  const snapshot = value as Vst3RecordingSnapshot;
  if (!Number.isSafeInteger(snapshot.generation) || snapshot.generation < 0 || !Array.isArray(snapshot.events) || snapshot.events.length > vst3MaxRecordingEvents || snapshot.generation === 0 && snapshot.events.length || snapshot.error !== null && (typeof snapshot.error !== "string" || !snapshot.error.length || snapshot.error.length > 1024)) throw invalid();
  let previousSequence = -1;
  const events = snapshot.events.map(event => {
    if (!event || event.generation !== snapshot.generation || !Number.isSafeInteger(event.sequence) || event.sequence < 0 || event.sequence <= previousSequence || !["begin", "change", "end", "cancel"].includes(event.kind) || !isVst3ParameterValue(event.id, event.value) || !Number.isSafeInteger(event.samplePosition) || event.samplePosition < 0 || !Number.isFinite(event.quarterPosition)) throw invalid();
    previousSequence = event.sequence;
    return { generation: event.generation, sequence: event.sequence, kind: event.kind, id: event.id, value: event.value, samplePosition: event.samplePosition, quarterPosition: event.quarterPosition };
  });
  return { generation: snapshot.generation, events, error: snapshot.error };
}
