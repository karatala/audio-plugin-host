import { expect, test } from "bun:test";
import { parseVst3PitchCapabilities, parseVst3PitchCapabilitiesHeader, parseVst3PitchCapabilitiesLine } from "../client/vst3-pitch";

test("pitch capabilities preserve independent note tuning and channel pitch support", () => {
  for (const noteTuning of [false, true]) for (const channelPitch of [false, true]) {
    const capabilities = { noteTuning, channelPitch }, fields = `${noteTuning ? 1 : 0} ${channelPitch ? 1 : 0}`;
    expect(parseVst3PitchCapabilities(capabilities)).toEqual(capabilities);
    expect(parseVst3PitchCapabilitiesHeader(fields)).toEqual(capabilities);
    expect(parseVst3PitchCapabilitiesLine(`PITCH ${fields}`)).toEqual(capabilities);
  }
});

test("pitch capability parsing rejects missing, ambiguous and malformed reports", () => {
  for (const value of [null, undefined, [], {}, { noteTuning: true }, { noteTuning: 1, channelPitch: false }, { noteTuning: true, channelPitch: "false" }, { noteTuning: true, channelPitch: false, extra: 0 }]) expect(() => parseVst3PitchCapabilities(value)).toThrow("invalid pitch support");
  for (const value of [null, "", "0", "0 2", "true false", "0  1", " 0 1", "0 1 ", "0 1\n"]) expect(() => parseVst3PitchCapabilitiesHeader(value)).toThrow("invalid pitch support");
  for (const value of ["0 1", "PITCH 0", "PITCH 0 1 extra", "READY 0 1", "PITCH 0 1\n"]) expect(() => parseVst3PitchCapabilitiesLine(value)).toThrow("invalid pitch support");
});
