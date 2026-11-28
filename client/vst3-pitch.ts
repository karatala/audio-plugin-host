export interface Vst3PitchCapabilities { readonly noteTuning: boolean; readonly channelPitch: boolean; }

const invalidCapabilities = () => new Error("The VST3 plugin reported invalid pitch support. Reopen it or select another plugin.");

export function parseVst3PitchCapabilities(value: unknown): Vst3PitchCapabilities {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "channelPitch,noteTuning" || !("noteTuning" in value) || typeof value.noteTuning !== "boolean" || !("channelPitch" in value) || typeof value.channelPitch !== "boolean") throw invalidCapabilities();
  return Object.freeze({ noteTuning: value.noteTuning, channelPitch: value.channelPitch });
}

export function parseVst3PitchCapabilitiesHeader(value: string | null): Vst3PitchCapabilities {
  const matched = value !== null ? /^([01]) ([01])$/.exec(value) : null;
  if (!matched || matched[0] !== value) throw invalidCapabilities();
  return Object.freeze({ noteTuning: matched[1] === "1", channelPitch: matched[2] === "1" });
}

export function parseVst3PitchCapabilitiesLine(value: string): Vst3PitchCapabilities {
  if (!value.startsWith("PITCH ")) throw invalidCapabilities();
  return parseVst3PitchCapabilitiesHeader(value.slice(6));
}
