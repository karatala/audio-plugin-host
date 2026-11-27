export interface Vst3EditorStatus { open: boolean; revision: number; }
export interface Vst3ParameterInfo { id: number; title: string; units: string; stepCount: number; defaultValue: number; value: number; display: string; flags: number; }
export const vst3MaxParameterBytes = 8 * 1024 * 1024;

export function isVst3ParameterValue(id: number, value: number) {
  return Number.isInteger(id) && id >= 0 && id <= 0xffffffff && Number.isFinite(value) && value >= 0 && value <= 1;
}
export function parseVst3EditorStatus(line: string): Vst3EditorStatus {
  const matched = /^EDITOR ([01]) (\d+)$/.exec(line);
  if (!matched || !Number.isSafeInteger(Number(matched[2]))) throw new Error("Cannot read the plugin window status. Reopen the plugin and try again.");
  return { open: matched[1] === "1", revision: Number(matched[2]) };
}
export function decodeVst3Parameters(bytes: Uint8Array): Vst3ParameterInfo[] {
  const invalid = () => new Error("Cannot read the plugin parameters. Reopen the plugin or select another one.");
  if (bytes.length > vst3MaxParameterBytes) throw invalid();
  let values: unknown;
  try { values = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { throw invalid(); }
  if (!Array.isArray(values) || values.length > 65536) throw invalid();
  const identifiers = new Set<number>();
  return values.map((value: unknown) => {
    if (!value || typeof value !== "object") throw invalid();
    const parameter = value as Vst3ParameterInfo;
    if (!isVst3ParameterValue(parameter.id, parameter.value) || !isVst3ParameterValue(parameter.id, parameter.defaultValue) || identifiers.has(parameter.id) || !Number.isInteger(parameter.stepCount) || parameter.stepCount < 0 || parameter.stepCount > 0x7fffffff || !Number.isInteger(parameter.flags) || parameter.flags < -0x80000000 || parameter.flags > 0x7fffffff || ![parameter.title, parameter.units, parameter.display].every(text => typeof text === "string" && text.length <= 128)) throw invalid();
    identifiers.add(parameter.id);
    return { id: parameter.id, title: parameter.title, units: parameter.units, stepCount: parameter.stepCount, defaultValue: parameter.defaultValue, value: parameter.value, display: parameter.display, flags: parameter.flags };
  });
}
