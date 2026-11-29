import { isVst3ParameterValue } from "./vst3-editor";

export type Vst3ParameterConversionRequest = { id: number; kind: "normalized" | "plain"; value: number } | { id: number; kind: "text"; text: string };
export interface Vst3ParameterConversion { id: number; normalized: number; plain: number | null; display: string; units: string; }
export const vst3MaxParameterConversionBytes = 4096;
export class Vst3ParameterConversionError extends Error {}

export function validateVst3ParameterConversionRequest(request: Vst3ParameterConversionRequest) {
  const invalid = () => new Vst3ParameterConversionError("Cannot convert this plugin value. Select a parameter and use a normalized value from 0 to 1, a finite plain value such as 440, or text such as 440 Hz.");
  if (!request || !isVst3ParameterValue(request.id, 0)) throw invalid();
  if (request.kind === "text") {
    if (typeof request.text !== "string" || !request.text.length || request.text.length > 127 || request.text.includes("\0") || new TextDecoder().decode(new TextEncoder().encode(request.text)) !== request.text) throw invalid();
  } else if (request.kind !== "plain" && request.kind !== "normalized" || !Number.isFinite(request.value) || request.kind === "normalized" && !isVst3ParameterValue(request.id, request.value)) throw invalid();
}

export function encodeVst3ParameterConversionRequest(request: Vst3ParameterConversionRequest): Uint8Array<ArrayBuffer> {
  validateVst3ParameterConversionRequest(request);
  const encoder = new TextEncoder();
  if (request.kind !== "text") return encoder.encode(`parameter-conversion ${request.id} ${request.kind} ${request.value}\n`);
  const text = encoder.encode(request.text), header = encoder.encode(`parameter-conversion ${request.id} text ${text.length}\n`), bytes = new Uint8Array(header.length + text.length);
  bytes.set(header); bytes.set(text, header.length); return bytes;
}

export function decodeVst3ParameterConversionRequest(bytes: Uint8Array): Vst3ParameterConversionRequest {
  const invalid = () => new Vst3ParameterConversionError("Cannot read this plugin value. Use a normalized value from 0 to 1, a finite plain value such as 440, or text such as 440 Hz.");
  if (bytes.length > vst3MaxParameterConversionBytes) throw invalid();
  const end = bytes.indexOf(10);
  if (end < 0 || end > 256) throw invalid();
  let header: string;
  try { header = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end)); } catch { throw invalid(); }
  const matched = /^parameter-conversion (\d+) (normalized|plain|text) (\S+)$/.exec(header);
  if (!matched) throw invalid();
  let request: Vst3ParameterConversionRequest;
  if (matched[2] === "text") {
    if (!/^\d+$/.test(matched[3]) || Number(matched[3]) !== bytes.length - end - 1) throw invalid();
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(end + 1)); } catch { throw invalid(); }
    request = { id: Number(matched[1]), kind: "text", text };
  } else {
    if (end + 1 !== bytes.length || !/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(matched[3])) throw invalid();
    request = { id: Number(matched[1]), kind: matched[2] as "normalized" | "plain", value: Number(matched[3]) };
  }
  validateVst3ParameterConversionRequest(request); return request;
}

export function decodeVst3ParameterConversion(bytes: Uint8Array, id: number): Vst3ParameterConversion {
  const invalid = () => new Error("Cannot read the converted plugin value. Reopen the plugin and try again.");
  if (bytes.length > vst3MaxParameterConversionBytes) throw invalid();
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { throw invalid(); }
  if (!value || typeof value !== "object") throw invalid();
  if ("error" in value) {
    if (typeof value.error !== "string" || !value.error.length || value.error.length > 1024) throw invalid();
    throw new Vst3ParameterConversionError(value.error);
  }
  const result = value as Vst3ParameterConversion;
  if (result.id !== id || !isVst3ParameterValue(result.id, result.normalized) || result.plain !== null && !Number.isFinite(result.plain) || ![result.display, result.units].every(text => typeof text === "string" && text.length <= 128)) throw invalid();
  return { id: result.id, normalized: result.normalized, plain: result.plain, display: result.display, units: result.units };
}
