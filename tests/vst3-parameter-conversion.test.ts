import { expect, test } from "bun:test";
import { decodeVst3ParameterConversion, decodeVst3ParameterConversionRequest, encodeVst3ParameterConversionRequest, Vst3ParameterConversionError, vst3MaxParameterConversionBytes } from "../client/vst3-parameter-conversion";
import { Vst3RemoteSession } from "../client/vst3-remote-session";
import { encodeVst3Samples } from "../client/vst3-audio";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const converted = { id: 17, normalized: 0.371, plain: 440, display: "440 Hz", units: "Hz" };
const info = { endpoint: "/controlled-vst3", sessionId: "controlled-capability", latencySamples: 17, tailSamples: 0, pitchCapabilities: { noteTuning: false, channelPitch: false }, audioInputBuses: [] };

test("parameter conversions preserve exact numeric scales and bounded Unicode text framing", () => {
  const requests = [{ id: 17, kind: "normalized", value: 0.371 }, { id: 0xffffffff, kind: "plain", value: -6.125 }, { id: 17, kind: "plain", value: 1e-23 }, { id: 17, kind: "text", text: '440 Hz\n"Гц 🎹"' }] as const;
  for (const request of requests) expect(decodeVst3ParameterConversionRequest(encodeVst3ParameterConversionRequest(request))).toEqual(request);
  expect(new TextDecoder().decode(encodeVst3ParameterConversionRequest(requests[1]))).toBe("parameter-conversion 4294967295 plain -6.125\n");
  expect(decodeVst3ParameterConversion(encode(converted), 17)).toEqual(converted);
  expect(decodeVst3ParameterConversion(encode({ ...converted, normalized: 0, plain: null, display: "-inf", units: "dB" }), 17)).toEqual({ ...converted, normalized: 0, plain: null, display: "-inf", units: "dB" });
});

test("invalid conversions fail before transport and malformed replies are not treated as capabilities", () => {
  for (const request of [{ id: -1, kind: "normalized", value: 0.5 }, { id: 17, kind: "normalized", value: 1.1 }, { id: 17, kind: "plain", value: Infinity }, { id: 17, kind: "text", text: "" }, { id: 17, kind: "text", text: "a".repeat(128) }, { id: 17, kind: "text", text: "a\0b" }, { id: 17, kind: "text", text: "\ud800" }, { id: 17, kind: "other", value: 0 }]) expect(() => encodeVst3ParameterConversionRequest(request as never)).toThrow(Vst3ParameterConversionError);
  for (const text of ["parameter-conversion 17 plain NaN\n", "parameter-conversion 17 normalized 0.5\nextra", "parameter-conversion 17 text 2\na", "parameter-conversion 17 text 1\n" + String.fromCharCode(255)]) expect(() => decodeVst3ParameterConversionRequest(new TextEncoder().encode(text))).toThrow(Vst3ParameterConversionError);
  for (const value of [{ ...converted, id: 18 }, { ...converted, normalized: 2 }, { ...converted, plain: "440" }, { ...converted, units: "x".repeat(129) }, { error: null }]) expect(() => decodeVst3ParameterConversion(encode(value), 17)).toThrow();
  expect(() => decodeVst3ParameterConversion(new Uint8Array(vst3MaxParameterConversionBytes + 1), 17)).toThrow("converted plugin value");
  expect(() => decodeVst3ParameterConversion(encode({ error: 'The plugin does not accept "wrong". Use a displayed value such as 440 Hz.' }), 17)).toThrow(Vst3ParameterConversionError);
});

test("remote conversion retains exact capability, keeps rejected text nonfatal and does not capture or write state", async () => {
  const calls: string[] = [], requests: unknown[] = [];
  const session = new Vst3RemoteSession(info, (async (_input, options) => {
    const headers = new Headers(options?.headers); expect(headers.get("Authorization")).toBe("Bearer controlled-capability");
    calls.push(`${options?.method}:${headers.get("X-VST3-Operation") ?? "audio"}`);
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    if (headers.get("X-VST3-Operation") === "parameter-conversion") {
      const request = decodeVst3ParameterConversionRequest(options!.body as Uint8Array); requests.push(request);
      return request.kind === "text" && request.text === "wrong" ? Response.json({ invalidParameterConversion: true, error: 'Cannot convert "wrong". Use a displayed value such as 440 Hz.' }, { status: 422 }) : Response.json(converted);
    }
    return new Response(encodeVst3Samples(Float32Array.of(0.25, -0.25)));
  }) as typeof fetch);
  try {
    await expect(session.convertParameter({ id: 17, kind: "normalized", value: 2 })).rejects.toThrow(Vst3ParameterConversionError); expect(calls).toEqual([]);
    await expect(session.convertParameter({ id: 17, kind: "text", text: "wrong" })).rejects.toThrow('"wrong"');
    expect(await session.convertParameter({ id: 17, kind: "plain", value: 440 })).toEqual(converted);
    expect(await session.render({ samples: Float32Array.of(0, 0), samplePosition: 64, quarterPosition: 1, tempo: 120, playing: true })).toEqual(Float32Array.of(0.25, -0.25));
    expect(requests).toEqual([{ id: 17, kind: "text", text: "wrong" }, { id: 17, kind: "plain", value: 440 }]);
    expect(calls).toEqual(["POST:parameter-conversion", "POST:parameter-conversion", "POST:audio"]); expect(session.latencySamples).toBe(17);
  } finally { await session.close(); }
});
