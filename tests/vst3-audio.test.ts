import { expect, test } from "bun:test";
import { decodeVst3Render, decodeVst3Samples, encodeVst3Render, encodeVst3Samples, parseVst3Latency, parseVst3Tail, vst3MaxRenderBytes, type Vst3AudioBlock } from "../client/vst3-audio";
import { Vst3RemoteSession } from "../client/vst3-remote-session";
import { encodeVst3State, decodeVst3State, type Vst3State } from "../client/vst3-state";
import { Vst3ProcessError } from "../client/vst3-errors";
import { encodeVst3AudioInputBusesHeader, Vst3AudioInputError, type Vst3AudioInputBus } from "../client/vst3-buses";

const block = (): Vst3AudioBlock => ({ samples: Float32Array.of(-0.5, 0.5, -0, 1, 0.25, -1, 0, 0), samplePosition: 12000, quarterPosition: 3.5, tempo: 93.5, playing: true, notes: [{ on: false, offset: 3, channel: 0, pitch: 69, noteId: 7, velocity: 0 }, { on: true, offset: 1, channel: 0, pitch: 69, noteId: 7, velocity: 0.5 }, { on: true, offset: 1, channel: 1, pitch: 72, noteId: 8, velocity: 0.25 }], parameters: [{ id: 17, offset: 2, value: 0.75 }] });
const info = { endpoint: "/audio", sessionId: "1".repeat(64), latencySamples: 23, tailSamples: 0, pitchCapabilities: { noteTuning: true, channelPitch: false }, audioInputBuses: [] };
const inputBuses = (): Vst3AudioInputBus[] => [{ index: 0, name: "Main", channels: 2, kind: "main" }, { index: 3, name: "Внешний вход", channels: 1, kind: "aux" }, { index: 7, name: "Stereo detector", channels: 2, kind: "aux" }];

test("remote parameter metadata uses the same serialized capability without replacing preset state", async () => {
  const parameters = [{ id: 7, title: "Filter", units: "Hz", stepCount: 0, defaultValue: 0.5, value: 0.25, display: "1200", flags: 1 }], state = { component: Uint8Array.of(3), controller: Uint8Array.of(8) };
  const methods: string[] = [];
  const session = new Vst3RemoteSession(info, (async (_input, options) => {
    const headers = new Headers(options?.headers); expect(headers.get("Authorization")).toBe(`Bearer ${info.sessionId}`); methods.push(`${options?.method}:${headers.get("X-VST3-Operation") ?? "state"}`);
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    return headers.get("X-VST3-Operation") === "parameters" ? Response.json(parameters) : new Response(encodeVst3State(state));
  }) as typeof fetch);
  try { expect(await session.parameters()).toEqual(parameters); expect(await session.save()).toEqual(state); }
  finally { await session.close(); }
  expect(methods).toEqual(["GET:parameters", "GET:state", "DELETE:state"]);
});

test("auxiliary framing keeps each stereo buffer separate from main audio and note/control records", () => {
  const source: Vst3AudioBlock = { ...block(), inputs: [{ busIndex: 7, samples: Float32Array.of(0, -0, 1, -1, 0.25, 0.5, -0.75, 0.125) }, { busIndex: 3, samples: Float32Array.of(0.125, -0.25, 0.5, 0.75, 1, -1, -0, 0) }], controls: [{ kind: "midi", offset: 3, channel: 0, target: 1, value: 0.5 }] };
  const original = structuredClone(source), bytes = encodeVst3Render(source), padded = new Uint8Array(bytes.length + 5); padded.set(bytes, 2);
  const decoded = decodeVst3Render(padded.subarray(2, bytes.length + 2));
  expect(decoded).toEqual({ ...source, notes: [source.notes![1], source.notes![2], source.notes![0]] });
  expect(Object.is(decoded.inputs![0].samples[1], -0)).toBe(true);
  expect(source).toEqual(original);
  decoded.inputs![0].samples[0] = 0.75; expect(source.inputs![0].samples[0]).toBe(0);
});

test("auxiliary framing rejects altered bus identities, counts and incomplete PCM", () => {
  const source = { ...block(), inputs: [{ busIndex: 3, samples: block().samples }, { busIndex: 7, samples: block().samples }] };
  const original = encodeVst3Render(source), firstInput = original.indexOf(10) + 1 + source.samples.byteLength, secondInput = firstInput + 4 + source.samples.byteLength;
  for (const [position, value] of [[firstInput, 0], [secondInput, 3]]) {
    const bytes = original.slice(); new DataView(bytes.buffer).setUint32(position, value, true);
    expect(() => decodeVst3Render(bytes)).toThrow(Vst3AudioInputError);
  }
  const nonfinite = original.slice(); new DataView(nonfinite.buffer).setFloat32(firstInput + 4, Infinity, true);
  expect(() => decodeVst3Render(nonfinite)).toThrow("invalid audio");
  expect(() => decodeVst3Render(original.subarray(0, original.length - 1))).toThrow("complete block");
  const overcount = new TextEncoder().encode("render 1 0 120 0 1 0 0 0 17\n"); expect(() => decodeVst3Render(overcount)).toThrow("complete block");
  const maximum = { ...block(), samples: new Float32Array(8192), notes: [], parameters: [], inputs: Array.from({ length: 16 }, (_, idx) => ({ busIndex: idx + 1, samples: new Float32Array(8192).fill((idx + 1) / 16) })) };
  const maximumBytes = encodeVst3Render(maximum); expect(maximumBytes.length).toBeLessThanOrEqual(vst3MaxRenderBytes);
  expect(decodeVst3Render(maximumBytes).inputs).toEqual(maximum.inputs);
});

test("remote auxiliary reports are detached and refreshed after state load and reset", async () => {
  const initial = inputBuses(), restored = [initial[0], { ...initial[1], index: 5, channels: 2 }], reset = [initial[0]];
  const session = new Vst3RemoteSession({ ...info, audioInputBuses: initial }, (async (_input, options) => {
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    return new Response(null, { status: 204, headers: { "X-VST3-Latency-Samples": "23", "X-VST3-Tail-Samples": "0", "X-VST3-Pitch-Capabilities": "1 0", "X-VST3-Audio-Input-Buses": encodeVst3AudioInputBusesHeader(options?.method === "PUT" ? restored : reset) } });
  }) as typeof fetch);
  try {
    initial[1].name = "Changed source"; expect(session.audioInputBuses[1].name).toBe("Внешний вход");
    const snapshot = session.audioInputBuses; snapshot[0].name = "Changed snapshot"; expect(session.audioInputBuses[0].name).toBe("Main");
    await session.load({ component: new Uint8Array(), controller: new Uint8Array() }); expect(session.audioInputBuses).toEqual(restored);
    await session.reset(); expect(session.audioInputBuses).toEqual(reset);
  } finally { await session.close(); }
});

test("remote missing or invalid input reports reject the incompatible session", async () => {
  expect(() => new Vst3RemoteSession({ ...info, audioInputBuses: undefined as never })).toThrow("audio inputs");
  for (const method of ["PUT", "PATCH"]) for (const report of [null, "%ZZ", encodeURIComponent(JSON.stringify([{ ...inputBuses()[1], index: 0 }]))]) {
    let closed = false;
    const session = new Vst3RemoteSession(info, (async (_input, options) => {
      if (options?.method === "DELETE") { closed = true; return new Response(null, { status: 204 }); }
      const headers = new Headers({ "X-VST3-Latency-Samples": "23", "X-VST3-Tail-Samples": "0", "X-VST3-Pitch-Capabilities": "1 0" });
      if (report !== null) headers.set("X-VST3-Audio-Input-Buses", report);
      return new Response(null, { status: 204, headers });
    }) as typeof fetch);
    await expect(method === "PUT" ? session.load({ component: new Uint8Array(), controller: new Uint8Array() }) : session.reset()).rejects.toThrow("audio input report");
    expect(closed).toBe(true);
  }
});

test("invalid authored auxiliary inputs retain the remote session for a corrected block", async () => {
  const methods: string[] = [], valid = { ...block(), inputs: [{ busIndex: 3, samples: block().samples }] };
  let rejectInput = true;
  const session = new Vst3RemoteSession({ ...info, audioInputBuses: inputBuses() }, (async (_input, options) => {
    methods.push(options!.method!);
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    if (rejectInput) return Response.json({ invalidInputs: true, error: 'Cannot use sidechain input "3". Select an available auxiliary input.' }, { status: 422 });
    const received = decodeVst3Render(options!.body as Uint8Array); expect(received.inputs).toEqual(valid.inputs);
    return new Response(encodeVst3Samples(received.samples));
  }) as typeof fetch);
  try {
    await expect(session.render({ ...valid, inputs: [{ busIndex: 5, samples: block().samples }] })).rejects.toThrow('input "5"'); expect(methods).toEqual([]);
    await expect(session.render(valid)).rejects.toThrow(Vst3AudioInputError); expect(methods).toEqual(["POST"]);
    rejectInput = false; expect(await session.render(valid)).toEqual(valid.samples); expect(methods).toEqual(["POST", "POST"]);
  } finally { await session.close(); }
});

test("remote errors preserve only explicit process recovery classification", async () => {
  for (const retryable of [true, false, "true", undefined]) {
    const session = new Vst3RemoteSession(info, (async (_input, options) => options?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ error: "Host correction", retryable }, { status: 502 })) as typeof fetch);
    const failure = await session.render(block()).catch(error => error);
    expect(failure).toBeInstanceOf(Error); expect(failure.message).toBe("Host correction");
    expect(failure instanceof Vst3ProcessError).toBe(retryable === true);
  }
});

test("remote network loss is recoverable but malformed audio and rejected presets are not", async () => {
  for (const failureKind of ["network", "audio", "preset"] as const) {
    const session = new Vst3RemoteSession(info, (async (_input, options) => {
      if (options?.method === "DELETE") return new Response(null, { status: 204 });
      if (failureKind === "network") throw new TypeError("fetch failed");
      if (failureKind === "preset") return new Response(null, { status: 400 });
      return new Response(Uint8Array.of(1));
    }) as typeof fetch);
    const failure = await (failureKind === "preset" ? session.load({ component: new Uint8Array(), controller: new Uint8Array() }) : session.render(block())).catch(error => error);
    expect(failure).toBeInstanceOf(Error); expect(failure instanceof Vst3ProcessError).toBe(failureKind === "network");
  }
});

test("remote response timeout is typed for recovery while explicit close remains cancellation", async () => {
  const originalTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler, delay, ...parameters) => originalTimeout(handler, delay === 30000 ? 0 : delay, ...parameters)) as typeof setTimeout;
  try {
    const session = new Vst3RemoteSession(info, (async (_input, options) => {
      if (options?.method === "DELETE") return new Response(null, { status: 204 });
      return new Promise<Response>((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true }));
    }) as typeof fetch);
    const failure = await session.render(block()).catch(error => error);
    expect(failure).toBeInstanceOf(Vst3ProcessError); expect(failure.message).toContain("30 seconds");
  } finally { globalThis.setTimeout = originalTimeout; }
});

test("VST3 decay reports retain finite and infinite tails and reject invalid values", () => {
  expect(parseVst3Tail("48000")).toBe(48000); expect(parseVst3Tail("4294967295")).toBe(0xffffffff);
  for (const value of [null, "-1", "1.5", "4294967296", "NaN"]) expect(() => parseVst3Tail(value)).toThrow("invalid decay time");
});

test("portable VST3 framing preserves stereo, transport and stable event offsets", () => {
  const source = block(), bytes = encodeVst3Render(source);
  const padded = new Uint8Array(bytes.length + 7); padded.set(bytes, 3);
  const decoded = decodeVst3Render(padded.subarray(3, 3 + bytes.length));
  expect(decoded).toEqual({ ...source, notes: [source.notes![1], source.notes![2], source.notes![0]], controls: [] });
  expect(source.notes![0].offset).toBe(3);
  expect(Object.is(decoded.samples[2], -0)).toBe(true);
  expect(decodeVst3Samples(encodeVst3Samples(source.samples), source.samples.length)).toEqual(source.samples);
});

test("parameter restore uses the existing float64 record with an exact -1 sentinel and stable offsets", () => {
  const source: Vst3AudioBlock = { ...block(), notes: [], parameters: [{ id: 17, offset: 2, value: 0.75 }, { id: 0xffffffff, offset: 0, value: 0, restore: true }, { id: 9, offset: 2, value: -0 }] }, original = structuredClone(source), bytes = encodeVst3Render(source);
  const first = bytes.indexOf(10) + 1 + source.samples.byteLength, view = new DataView(bytes.buffer);
  expect(view.getUint32(first, true)).toBe(0xffffffff); expect(view.getFloat64(first + 8, true)).toBe(-1); expect(view.getFloat64(first + 24, true)).toBe(0.75); expect(Object.is(view.getFloat64(first + 40, true), -0)).toBe(true);
  expect(bytes.length).toBe(first + 3 * 16);
  const padded = new Uint8Array(bytes.length + 5); padded.set(bytes, 3);
  const decoded = decodeVst3Render(padded.subarray(3, bytes.length + 3)); expect(decoded.parameters).toEqual([source.parameters![1], source.parameters![0], source.parameters![2]]); expect(source).toEqual(original);
});

test("parameter restore rejects noncanonical API flags and all other out-of-range wire values", () => {
  for (const parameter of [{ id: 17, offset: 0, value: -1 }, { id: 17, offset: 0, value: 0, restore: false }, { id: 17, offset: 0, value: 0, restore: null }, { id: 17, offset: 0, value: 0.5, restore: true }]) expect(() => encodeVst3Render({ ...block(), parameters: [parameter as never] })).toThrow();
  const source = { ...block(), notes: [], parameters: [{ id: 17, offset: 0, value: 0 }] }, encoded = encodeVst3Render(source), position = encoded.indexOf(10) + 1 + source.samples.byteLength + 8;
  for (const value of [-2, -0.5, 1.1, NaN, Infinity]) { const bytes = encoded.slice(); new DataView(bytes.buffer).setFloat64(position, value, true); expect(() => decodeVst3Render(bytes)).toThrow("normalized values"); }
});

test("a corrected restore request reuses the remote capability after local validation rejection", async () => {
  const requests: Vst3AudioBlock[] = []; let closed = false;
  const session = new Vst3RemoteSession(info, (async (_input, options) => { if (options?.method === "DELETE") { closed = true; return new Response(null, { status: 204 }); } const request = decodeVst3Render(options!.body as Uint8Array); requests.push(request); return new Response(encodeVst3Samples(request.samples)); }) as typeof fetch);
  try {
    await expect(session.render({ ...block(), parameters: [{ id: 17, offset: 0, value: 1, restore: true }] })).rejects.toThrow("restore: true with value: 0"); expect(requests).toEqual([]); expect(closed).toBe(false);
    const valid: Vst3AudioBlock = { ...block(), parameters: [{ id: 17, offset: 3, value: 0, restore: true }] }; expect(await session.render(valid)).toEqual(valid.samples); expect(requests[0].parameters).toEqual(valid.parameters); expect(closed).toBe(false);
  } finally { await session.close(); }
});

test("portable expression framing preserves tuning, CC and note identity and rejects invalid values", () => {
  const source: Vst3AudioBlock = { ...block(), notes: [{ ...block().notes![1], tuning: -12.5 }], controls: [{ kind: "midi", offset: 3, channel: 1, target: 129, value: 0.75 }, { kind: "tuning", offset: 1, channel: 0, target: 7, value: 0.6 }, { kind: "volume", offset: 1, channel: 0, target: 7, value: 0.125 }] };
  const decoded = decodeVst3Render(encodeVst3Render(source));
  expect(decoded).toEqual({ ...source, controls: [source.controls![1], source.controls![2], source.controls![0]] });
  for (const control of [{ ...source.controls![0], value: NaN }, { ...source.controls![0], target: 130 }, { ...source.controls![1], offset: 4 }, { ...source.controls![1], channel: 16 }, { ...source.controls![2], value: 1.1 }]) expect(() => encodeVst3Render({ ...source, controls: [control] })).toThrow("plugin expression");
  expect(() => encodeVst3Render({ ...source, notes: [{ ...source.notes![0], tuning: Infinity }] })).toThrow("plugin tuning");
});

test("channel pitch framing retains fixed semitone units and a separate requested cent range", () => {
  const controls = [{ kind: "pitch" as const, offset: 2, channel: 15, target: 1600, value: 0.5 + 3 / 240 }, { kind: "pitch" as const, offset: 0, channel: 0, target: 0, value: 0.5 }, { kind: "pitch" as const, offset: 3, channel: 0, target: 12000, value: 0 }];
  const source = { ...block(), controls }, bytes = encodeVst3Render(source);
  expect(decodeVst3Render(bytes).controls).toEqual([controls[1], controls[0], controls[2]]);
  for (const target of [-1, 0.5, 12001]) expect(() => encodeVst3Render({ ...source, controls: [{ ...controls[0], target }] })).toThrow("plugin expression");
  const firstControl = bytes.indexOf(10) + 1 + source.samples.byteLength + source.notes!.length * 28 + source.parameters!.length * 16;
  expect(new DataView(bytes.buffer).getUint32(firstControl, true)).toBe(3);
  new DataView(bytes.buffer).setUint32(firstControl, 4, true);
  expect(() => decodeVst3Render(bytes)).toThrow("plugin expression");
});

test("remote expression rejection retains the host correction message and closes its session", async () => {
  const message = "This VST3 plugin cannot play per-note fades. Select a plugin with Note Expression volume support or use a sample instrument.";
  let closed = false;
  const session = new Vst3RemoteSession(info, (async (_input, options) => { if (options?.method === "DELETE") { closed = true; return new Response(null, { status: 204 }); } return Response.json({ error: message }, { status: 502 }); }) as typeof fetch);
  await expect(session.render(block())).rejects.toThrow(message);
  expect(closed).toBe(true);
});

test("portable VST3 framing rejects malformed counts, audio and incomplete payloads", () => {
  const bytes = encodeVst3Render(block());
  expect(() => decodeVst3Render(bytes.subarray(0, bytes.length - 1))).toThrow("complete block");
  expect(() => decodeVst3Render(new TextEncoder().encode("render 4097 0 120 0 1 0 0\n"))).toThrow("complete block");
  expect(() => decodeVst3Render(new Uint8Array(vst3MaxRenderBytes + 1))).toThrow("complete block");
  expect(() => encodeVst3Render({ ...block(), samplePosition: -1 })).toThrow("stereo frames");
  expect(() => encodeVst3Render({ ...block(), notes: [{ ...block().notes![0], offset: 4 }] })).toThrow("valid MIDI");
  expect(() => decodeVst3Samples(encodeVst3Samples(block().samples), 1)).toThrow("incomplete");
  const invalid = new Uint8Array(8); new DataView(invalid.buffer).setFloat32(0, NaN, true);
  expect(() => decodeVst3Samples(invalid, 2)).toThrow("invalid audio");
});

test("remote VST3 session allows one pending block and rejects a late reply after close", async () => {
  let finish: ((response: Response) => void) | undefined;
  const requests: RequestInit[] = [];
  const request: typeof fetch = (async (_input: RequestInfo | URL, options?: RequestInit) => {
    requests.push(options!);
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    return new Promise<Response>(resolve => { finish = resolve; });
  }) as typeof fetch;
  const session = new Vst3RemoteSession(info, request);
  const pending = session.render(block());
  await expect(session.render(block())).rejects.toThrow("still pending");
  await session.close();
  finish!(new Response(encodeVst3Samples(block().samples)));
  await expect(pending).rejects.toThrow("closed");
  expect(requests.map(options => options.method)).toEqual(["POST", "DELETE"]);
  expect(requests[0].signal!.aborted).toBe(true);
  expect(requests[0].headers).toMatchObject({ Authorization: `Bearer ${info.sessionId}` });
  await session.close();
  expect(requests.length).toBe(2);
});

test("remote VST3 session returns exact PCM and closes after invalid audio", async () => {
  let invalid = false;
  const methods: string[] = [];
  const request: typeof fetch = (async (_input: RequestInfo | URL, options?: RequestInit) => {
    methods.push(options!.method!);
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    const decoded = decodeVst3Render(new Uint8Array(await new Response(options!.body).arrayBuffer()));
    const bytes = encodeVst3Samples(decoded.samples);
    if (invalid) new DataView(bytes.buffer).setFloat32(0, Infinity, true);
    return new Response(bytes);
  }) as typeof fetch;
  const session = new Vst3RemoteSession(info, request);
  expect(session.latencySamples).toBe(23);
  expect(await session.render(block())).toEqual(block().samples);
  invalid = true;
  await expect(session.render(block())).rejects.toThrow("invalid audio");
  expect(methods).toEqual(["POST", "POST", "DELETE"]);
});

test("remote VST3 state preserves opaque bytes and rejects incomplete envelopes", async () => {
  let state: Vst3State = { component: Uint8Array.of(0, 255, 17), controller: Uint8Array.of(128) };
  const original = structuredClone(state);
  const request: typeof fetch = (async (_input: RequestInfo | URL, options?: RequestInit) => {
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    if (options?.method === "PUT") { state = decodeVst3State(new Uint8Array(await new Response(options.body).arrayBuffer())); return new Response(null, { status: 204, headers: { "X-VST3-Latency-Samples": "64", "X-VST3-Tail-Samples": "48000", "X-VST3-Audio-Input-Buses": "%5B%5D", "X-VST3-Pitch-Capabilities": "0 1" } }); }
    return new Response(encodeVst3State(state));
  }) as typeof fetch;
  const session = new Vst3RemoteSession(info, request);
  expect(await session.save()).toEqual(original);
  await session.load({ component: Uint8Array.of(17, 128), controller: new Uint8Array() });
  expect(session.latencySamples).toBe(64);
  expect(session.pitchCapabilities).toEqual({ noteTuning: false, channelPitch: true });
  expect(await session.save()).toEqual(state);
  await session.load(original);
  expect(await session.save()).toEqual(original);
  const encoded = encodeVst3State(state), padded = new Uint8Array(encoded.length + 4); padded.set(encoded, 2);
  expect(decodeVst3State(padded.subarray(2, 2 + encoded.length))).toEqual(state);
  expect(() => decodeVst3State(encoded.subarray(0, encoded.length - 1))).toThrow("complete state");
  const corrupt = encoded.slice(); new DataView(corrupt.buffer).setUint32(0, 0xffffffff, true);
  expect(() => decodeVst3State(corrupt)).toThrow("complete state");
  await session.close();
});

test("remote reset uses the same capability and retains opaque state without loading a preset", async () => {
  const methods: string[] = [], saved = { component: Uint8Array.of(7, 0, 255), controller: Uint8Array.of(3) };
  const session = new Vst3RemoteSession(info, (async (input, options) => {
    expect(input).toBe(info.endpoint); expect(options?.headers).toMatchObject({ Authorization: `Bearer ${info.sessionId}` });
    methods.push(options!.method!);
    if (options?.method === "GET") return new Response(encodeVst3State(saved));
    if (options?.method === "PATCH") { expect(options.body).toBeUndefined(); return new Response(null, { status: 204, headers: { "X-VST3-Latency-Samples": "64", "X-VST3-Tail-Samples": "48000", "X-VST3-Audio-Input-Buses": "%5B%5D", "X-VST3-Pitch-Capabilities": "0 1" } }); }
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    return new Response(encodeVst3Samples(block().samples));
  }) as typeof fetch);
  try {
    expect(await session.save()).toEqual(saved);
    await session.reset(); expect(session.latencySamples).toBe(64); expect(session.tailSamples).toBe(48000);
    expect(session.pitchCapabilities).toEqual({ noteTuning: false, channelPitch: true });
    expect(await session.save()).toEqual(saved); expect(await session.render(block())).toEqual(block().samples);
    expect(methods).toEqual(["GET", "PATCH", "GET", "POST"]);
  } finally { await session.close(); }
});

test("remote reset shares the pending-operation guard and close cancels a late reset response", async () => {
  let finish!: (response: Response) => void;
  const requests: RequestInit[] = [];
  const session = new Vst3RemoteSession(info, (async (_input, options) => {
    requests.push(options!);
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    return new Promise<Response>(resolve => { finish = resolve; });
  }) as typeof fetch);
  const pending = session.reset();
  await expect(session.render(block())).rejects.toThrow("still pending");
  await expect(session.save()).rejects.toThrow("still pending");
  await expect(session.reset()).rejects.toThrow("still pending");
  await session.close();
  finish(new Response(null, { status: 204, headers: { "X-VST3-Latency-Samples": "23", "X-VST3-Tail-Samples": "0", "X-VST3-Audio-Input-Buses": "%5B%5D", "X-VST3-Pitch-Capabilities": "1 0" } }));
  await expect(pending).rejects.toThrow("closed");
  expect(requests.map(options => options.method)).toEqual(["PATCH", "DELETE"]); expect(requests[0].signal!.aborted).toBe(true);
});

test("remote reset rejects missing reports and retains the isolated host correction", async () => {
  for (const failure of ["reports", "host"] as const) {
    let closed = false;
    const correction = "Cannot reset this plugin's sound. Stop playback and reopen the plugin.";
    const session = new Vst3RemoteSession(info, (async (_input, options) => {
      if (options?.method === "DELETE") { closed = true; return new Response(null, { status: 204 }); }
      return failure === "reports" ? new Response(null, { status: 204 }) : Response.json({ error: correction }, { status: 502 });
    }) as typeof fetch);
    await expect(session.reset()).rejects.toThrow(failure === "reports" ? "invalid audio delay" : correction);
    expect(closed).toBe(true);
  }
});

test("VST3 latency rejects missing or malformed reports and closes a failed restore", async () => {
  for (const value of [null, "", "-1", "1.5", "NaN", "4294967296"]) expect(() => parseVst3Latency(value)).toThrow("invalid audio delay");
  expect(parseVst3Latency("0")).toBe(0); expect(parseVst3Latency("4294967295")).toBe(4294967295);
  let closed = false;
  const session = new Vst3RemoteSession(info, (async (_input, options) => { if (options?.method === "DELETE") closed = true; return new Response(null, { status: 204 }); }) as typeof fetch);
  await expect(session.load({ component: new Uint8Array(), controller: new Uint8Array() })).rejects.toThrow("invalid audio delay");
  expect(closed).toBe(true);
});

test("remote pitch capabilities require valid initial info and valid refreshed reports", async () => {
  expect(new Vst3RemoteSession(info).pitchCapabilities).toEqual(info.pitchCapabilities);
  expect(() => new Vst3RemoteSession({ ...info, pitchCapabilities: undefined as never })).toThrow("invalid pitch support");
  for (const method of ["PUT", "PATCH"]) for (const report of [null, "1", "1 2", "true false"]) {
    let closed = false;
    const session = new Vst3RemoteSession(info, (async (_input, options) => {
      if (options?.method === "DELETE") { closed = true; return new Response(null, { status: 204 }); }
      const headers = new Headers({ "X-VST3-Latency-Samples": "0", "X-VST3-Tail-Samples": "0" });
      if (report !== null) headers.set("X-VST3-Pitch-Capabilities", report);
      return new Response(null, { status: 204, headers });
    }) as typeof fetch);
    await expect(method === "PUT" ? session.load({ component: new Uint8Array(), controller: new Uint8Array() }) : session.reset()).rejects.toThrow("invalid pitch support");
    expect(closed).toBe(true);
  }
});

test("remote state capture refreshes pitch support changed in the native editor", async () => {
  const state = { component: Uint8Array.of(17), controller: Uint8Array.of(3) };
  const session = new Vst3RemoteSession(info, (async (_input, options) => options?.method === "DELETE" ? new Response(null, { status: 204 }) : new Response(encodeVst3State(state), { headers: { "X-VST3-Audio-Input-Buses": "%5B%5D", "X-VST3-Pitch-Capabilities": "0 1" } })) as typeof fetch);
  try {
    expect(session.pitchCapabilities).toEqual(info.pitchCapabilities);
    expect(await session.save()).toEqual(state);
    expect(session.pitchCapabilities).toEqual({ noteTuning: false, channelPitch: true });
  } finally { await session.close(); }
});
