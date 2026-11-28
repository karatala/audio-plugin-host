import { expect, test } from "bun:test";
import { decodeVst3AudioInputBuses, encodeVst3AudioInputBusesHeader, parseVst3AudioInputBuses, parseVst3AudioInputBusesHeader, validateVst3AudioInputs, Vst3AudioInputError, vst3MaxAudioInputBusBytes, type Vst3AudioInputBus } from "../client/vst3-buses";

const buses = (): Vst3AudioInputBus[] => [{ index: 0, name: "Main", channels: 2, kind: "main" }, { index: 3, name: "Внешний вход 🎹", channels: 1, kind: "aux" }, { index: 7, name: "Stereo detector", channels: 2, kind: "aux" }];

test("audio input metadata retains native indices, channel counts and Unicode through pipe and HTTP", () => {
  const source = buses(), decoded = decodeVst3AudioInputBuses(new TextEncoder().encode(JSON.stringify(source)));
  expect(decoded).toEqual(source);
  expect(parseVst3AudioInputBusesHeader(encodeVst3AudioInputBusesHeader(source))).toEqual(source);
  source[1].name = "Changed source"; expect(decoded[1].name).toBe("Внешний вход 🎹");
  decoded[0].channels = 1; expect(source[0].channels).toBe(2);
  expect(parseVst3AudioInputBuses([])).toEqual([]);
});

test("audio input metadata rejects duplicate, unsupported, oversized and malformed reports", () => {
  const invalid = [null, {}, undefined, [buses()[0], buses()[0]], [{ ...buses()[1], index: 0 }], [{ ...buses()[1], index: 64 }], [{ ...buses()[1], index: 1.5 }], [{ ...buses()[1], channels: 0 }], [{ ...buses()[1], channels: 3 }], [{ ...buses()[1], kind: "sidechain" }], [{ ...buses()[1], name: "a".repeat(129) }], Array.from({ length: 65 }, (_, idx) => ({ ...buses()[1], index: idx }))];
  for (const value of invalid) expect(() => parseVst3AudioInputBuses(value)).toThrow("audio inputs");
  for (const bytes of [Uint8Array.of(0xff), new TextEncoder().encode("["), new Uint8Array(vst3MaxAudioInputBusBytes + 1)]) expect(() => decodeVst3AudioInputBuses(bytes)).toThrow("audio input description");
  for (const header of [null, "", "%ZZ", encodeURIComponent("{}"), "a".repeat(vst3MaxAudioInputBusBytes * 3 + 1)]) expect(() => parseVst3AudioInputBusesHeader(header)).toThrow("audio input report");
});

test("auxiliary PCM requires distinct supported inputs and matching finite stereo frames", () => {
  const samples = Float32Array.of(0.25, -0.5, 1, -1);
  expect(() => validateVst3AudioInputs([{ busIndex: 3, samples }, { busIndex: 7, samples }], 2, buses())).not.toThrow();
  for (const busIndex of [0, -1, 64, 1.5]) expect(() => validateVst3AudioInputs([{ busIndex, samples }], 2, buses())).toThrow(Vst3AudioInputError);
  expect(() => validateVst3AudioInputs([{ busIndex: 5, samples }], 2, buses())).toThrow('input "5"');
  expect(() => validateVst3AudioInputs([{ busIndex: 3, samples }, { busIndex: 3, samples }], 2, buses())).toThrow("once");
  for (const invalid of [new Float32Array(2), Float32Array.of(NaN, 0, 0, 0), Float32Array.of(0, Infinity, 0, 0)]) expect(() => validateVst3AudioInputs([{ busIndex: 3, samples: invalid }], 2, buses())).toThrow("same frame count");
  expect(() => validateVst3AudioInputs(Array.from({ length: 17 }, (_, idx) => ({ busIndex: idx + 1, samples })), 2)).toThrow("up to 16");
});
