export function parseVst3MidiControllers(value: unknown): number[] {
  if (!Array.isArray(value) || value.length > 128 || value.some((controller, idx) => !Number.isInteger(controller) || controller < 0 || controller > 127 || idx > 0 && controller <= value[idx - 1])) throw new Error("Cannot read this plugin's MIDI controller assignments. Reopen the plugin and try again.");
  return [...value];
}

export function decodeVst3MidiControllers(bytes: Uint8Array): number[] {
  if (bytes.length > vst3MaxMidiControllerBytes) throw new Error("Cannot read this plugin's MIDI controller assignments. Reopen the plugin and try again.");
  try { return parseVst3MidiControllers(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
  catch { throw new Error("Cannot read this plugin's MIDI controller assignments. Reopen the plugin and try again."); }
}
export const vst3MaxMidiControllerBytes = 1024;

