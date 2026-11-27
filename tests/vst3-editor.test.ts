import { expect, test } from "bun:test";
import { decodeVst3Parameters, isVst3ParameterValue, parseVst3EditorStatus, vst3MaxParameterBytes } from "../client/vst3-editor";

const parameter = { id: 17, title: "Gain", units: "dB", stepCount: 0, defaultValue: 0.25, value: 0.5, display: "-6", flags: 1 };
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

test("native editor status validates open state and safe edit revisions", () => {
  expect(parseVst3EditorStatus("EDITOR 1 42")).toEqual({ open: true, revision: 42 });
  expect(parseVst3EditorStatus("EDITOR 0 0")).toEqual({ open: false, revision: 0 });
  for (const line of ["EDITOR 2 1", "EDITOR 1 -1", "EDITOR 1 9007199254740992", "EDITOR 1 2 extra", "EDITOR 1"]) expect(() => parseVst3EditorStatus(line)).toThrow("window status");
});

test("parameter details preserve readable values and reject duplicate IDs, invalid ranges and malformed payloads", () => {
  expect(decodeVst3Parameters(encode([parameter]))).toEqual([parameter]);
  expect(decodeVst3Parameters(encode([]))).toEqual([]);
  for (const value of [[parameter, parameter], [{ ...parameter, id: -1 }], [{ ...parameter, value: 2 }], [{ ...parameter, defaultValue: -1 }], [{ ...parameter, stepCount: 0.5 }], [{ ...parameter, title: "x".repeat(129) }], [{ ...parameter, flags: null }], {}]) expect(() => decodeVst3Parameters(encode(value))).toThrow("parameters");
  expect(() => decodeVst3Parameters(new Uint8Array([255]))).toThrow("parameters");
  expect(() => decodeVst3Parameters(new Uint8Array(vst3MaxParameterBytes + 1))).toThrow("parameters");
});

test("parameter edits accept uint32 identities and normalized values only", () => {
  expect(isVst3ParameterValue(0xffffffff, 1)).toBe(true);
  for (const [id, value] of [[-1, 0.5], [0x100000000, 0.5], [1.2, 0.5], [17, -0.1], [17, Infinity], [17, NaN]]) expect(isVst3ParameterValue(id, value)).toBe(false);
});
