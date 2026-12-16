import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { encodeVst3Render, decodeVst3RenderedAudio, parseVst3Latency, parseVst3Tail, type Vst3AudioBlock, type Vst3RenderedAudio } from "./vst3-audio";
export type { Vst3AudioBlock, Vst3NoteEvent, Vst3ParameterEvent } from "./vst3-audio";
import type { Vst3State } from "./vst3-state";
import { decodeVst3Parameters, isVst3ParameterValue, parseVst3EditorStatus, vst3MaxParameterBytes, type Vst3EditorStatus } from "./vst3-editor";
import { Vst3ProcessError } from "./vst3-errors";
import { parseVst3PitchCapabilitiesLine, type Vst3PitchCapabilities } from "./vst3-pitch";
import { decodeVst3MidiControllers, vst3MaxMidiControllerBytes } from "./vst3-midi-mapping";
import { decodeVst3AudioInputBuses, validateVst3AudioInputs, vst3AuxiliaryOutputIndices, vst3MaxAudioInputBusBytes, type Vst3AudioInputBus } from "./vst3-buses";
import { decodeVst3ParameterConversion, encodeVst3ParameterConversionRequest, Vst3ParameterConversionError, vst3MaxParameterConversionBytes, type Vst3ParameterConversionRequest } from "./vst3-parameter-conversion";
import { decodeVst3RecordingSnapshot, encodeVst3RecordingConfig, encodeVst3ParameterGesture, Vst3ParameterRecordingError, vst3MaxRecordingBytes, type Vst3RecordingConfig, type Vst3ParameterGesture } from "./vst3-parameter-recording";
export type { Vst3State } from "./vst3-state";

export class Vst3RenderError extends Error {}

export class Vst3Session {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private wake: (() => void) | null = null;
  private failure: Error | null = null;
  private errors = "";
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private started = false;
  private currentLatency = 0;
  private currentTail = 0;
  private currentAudioInputBuses: Vst3AudioInputBus[] = [];
  readonly ready: Promise<number>;
  get latencySamples() { return this.currentLatency; }
  get tailSamples() { return this.currentTail; }
  get audioInputBuses() { return this.currentAudioInputBuses.map(bus => ({ ...bus })); }
  constructor(host: string, path: string, classId: string, sampleRate: number, protectAutomationState = false) {
    if (!/^[a-f0-9]{32}$/i.test(classId) || !Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) throw new Error("Cannot start the plugin. Select an existing VST3 class and a sample rate such as 48000 Hz.");
    this.child = spawn(host, ["--process", path, classId, String(sampleRate), ...protectAutomationState ? ["--protect-automation-state"] : []], { stdio: "pipe", windowsHide: true });
    this.child.stdout.on("data", (data: Buffer) => {
      if (this.buffer.length + data.length > 64 * 1024 * 1024 + 1024) { this.fail(new Error("The plugin returned too much data. Reopen it or select another plugin.")); return; }
      this.buffer = Buffer.concat([this.buffer, data]); this.wake?.();
    });
    this.child.stderr.on("data", (data: Buffer) => { this.errors = (this.errors + data.toString("utf8")).slice(-4096); });
    this.child.on("error", () => this.fail(new Error("Cannot start the VST3 host. Build or install audio-plugin-host, then try again.")));
    this.child.on("exit", (code, signal) => { const detail = this.errors.trim() || "The VST3 plugin stopped. Reopen it or select another plugin."; this.fail(this.started || signal || code !== null && code !== 0 && code !== 1 ? new Vst3ProcessError(detail) : new Error(detail)); });
    this.child.stdin.on("error", () => this.fail(new Vst3ProcessError("Cannot send audio to the plugin. Reopen it and try again.")));
    this.ready = this.operation(async () => {
      const line = await this.line();
      const matched = /^READY (\d+) (\d+) (\d+)$/.exec(line);
      if (!matched) throw new Error("The VST3 host could not start this plugin. Reopen it or select another plugin.");
      this.currentLatency = parseVst3Latency(matched[1]);
      this.currentTail = parseVst3Tail(matched[2]);
      this.currentAudioInputBuses = await this.readAudioInputBuses(matched[3]);
      this.started = true;
      return this.currentLatency;
    });
    void this.ready.catch(() => {});
  }
  private fail(error: Error) { this.failure ??= error; this.wake?.(); if (!this.closed) { this.closed = true; this.child.kill(); } }
  private async wait() {
    if (this.failure) throw this.failure;
    await new Promise<void>(resolve => { this.wake = resolve; });
    this.wake = null;
    if (this.failure) throw this.failure;
  }
  private async line(maximum = 256) {
    while (true) {
      const end = this.buffer.indexOf(10);
      if (end > maximum || end < 0 && this.buffer.length > maximum) throw new Error("Cannot read the plugin response. Reopen the plugin and try again.");
      if (end >= 0) { const result = this.buffer.toString("utf8", 0, end); this.buffer = this.buffer.subarray(end + 1); return result; }
      await this.wait();
    }
  }
  private async bytes(length: number) {
    if (!Number.isSafeInteger(length) || length < 0 || length > 64 * 1024 * 1024) throw new Error("Cannot read the plugin state. Select a complete state smaller than 64 MiB and try again.");
    while (this.buffer.length < length) await this.wait();
    const result = Uint8Array.from(this.buffer.subarray(0, length)); this.buffer = this.buffer.subarray(length); return result;
  }
  private async readAudioInputBuses(size: string) {
    const length = Number(size);
    if (!Number.isSafeInteger(length) || length < 2 || length > vst3MaxAudioInputBusBytes) throw new Error("Cannot read this plugin's audio inputs. Reopen the plugin with the matching audio host and try again.");
    return decodeVst3AudioInputBuses(await this.bytes(length));
  }
  private operation<Result>(action: () => Promise<Result>): Promise<Result> {
    const operation = this.queue.then(async () => {
      if (this.failure) throw this.failure;
      const timeout = setTimeout(() => this.fail(new Vst3ProcessError("The VST3 plugin did not respond within 30 seconds. Reopen it or select another plugin.")), 30000);
      try { return await action(); }
      catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); throw error; }
      finally { clearTimeout(timeout); }
    });
    this.queue = operation;
    return operation;
  }
  render(block: Vst3AudioBlock): Promise<Vst3RenderedAudio> {
    let data: Uint8Array;
    try { validateVst3AudioInputs(block.inputs ?? [], block.samples.length / 2, this.currentAudioInputBuses); data = encodeVst3Render(block); } catch (error) { return Promise.reject(error); }
    return this.operation(async () => {
      this.child.stdin.write(data);
      const reply = await this.line();
      if (reply.startsWith("ERROR ")) { const detail: unknown = JSON.parse(reply.slice(6)); if (typeof detail === "string") throw new Vst3RenderError(detail); }
      const outputs = vst3AuxiliaryOutputIndices(this.currentAudioInputBuses), size = block.samples.byteLength * (1 + outputs.length);
      if (reply !== `AUDIO ${size}`) throw new Error("The plugin returned an incomplete audio block. Reopen it and try again.");
      return decodeVst3RenderedAudio(await this.bytes(size), block.samples.length, outputs);
    });
  }
  save(): Promise<Vst3State> {
    return this.operation(async () => {
      this.child.stdin.write("save\n");
      const matched = /^STATE (\d+) (\d+)$/.exec(await this.line());
      if (!matched || Number(matched[1]) + Number(matched[2]) > 64 * 1024 * 1024) throw new Error("The plugin could not save a complete state smaller than 64 MiB. Keep the project open and try again.");
      return { component: await this.bytes(Number(matched[1])), controller: await this.bytes(Number(matched[2])) };
    });
  }
  load(state: Vst3State): Promise<void> {
    if (state.component.length + state.controller.length > 64 * 1024 * 1024) return Promise.reject(new Error("Cannot load this plugin state. Select a state smaller than 64 MiB and try again."));
    return this.operation(async () => {
      this.child.stdin.write(`load ${state.component.length} ${state.controller.length}\n`); this.child.stdin.write(state.component); this.child.stdin.write(state.controller);
      const matched = /^OK (\d+) (\d+) (\d+)$/.exec(await this.line());
      if (!matched) throw new Error("The plugin rejected its state. Install its matching version and try again.");
      this.currentLatency = parseVst3Latency(matched[1]);
      this.currentTail = parseVst3Tail(matched[2]);
      this.currentAudioInputBuses = await this.readAudioInputBuses(matched[3]);
    });
  }
  reset(): Promise<void> {
    return this.operation(async () => {
      this.child.stdin.write("reset\n");
      const reply = await this.line();
      if (reply.startsWith("ERROR ")) { const detail: unknown = JSON.parse(reply.slice(6)); if (typeof detail === "string") throw new Vst3RenderError(detail); }
      const matched = /^OK (\d+) (\d+) (\d+)$/.exec(reply);
      if (!matched) throw new Error("The plugin could not reset its sound. Reopen it and try again.");
      this.currentLatency = parseVst3Latency(matched[1]); this.currentTail = parseVst3Tail(matched[2]);
      this.currentAudioInputBuses = await this.readAudioInputBuses(matched[3]);
    });
  }
  editor(action: "open" | "close" | "status"): Promise<Vst3EditorStatus> {
    if (!["open", "close", "status"].includes(action)) return Promise.reject(new Error("Cannot change the plugin window. Use open, close or status and try again."));
    return this.operation(async () => { this.child.stdin.write(`editor ${action}\n`); return parseVst3EditorStatus(await this.line()); });
  }
  pitchCapabilities(): Promise<Vst3PitchCapabilities> {
    return this.operation(async () => { this.child.stdin.write("pitch-capabilities\n"); return parseVst3PitchCapabilitiesLine(await this.line()); });
  }
  midiControllers(): Promise<number[]> {
    return this.operation(async () => {
      this.child.stdin.write("midi-controllers\n");
      const prefix = "MIDI-CONTROLLERS ", reply = await this.line(prefix.length + vst3MaxMidiControllerBytes);
      if (!reply.startsWith(prefix)) throw new Error("Cannot read this plugin's MIDI controller assignments. Reopen the plugin and try again.");
      return decodeVst3MidiControllers(new TextEncoder().encode(reply.slice(prefix.length)));
    });
  }
  parameters() {
    return this.operation(async () => {
      this.child.stdin.write("parameters\n");
      const matched = /^PARAMETERS (\d+)$/.exec(await this.line());
      if (!matched || Number(matched[1]) > vst3MaxParameterBytes) throw new Error("Cannot read the plugin parameters. Reopen the plugin or select another one.");
      return decodeVst3Parameters(await this.bytes(Number(matched[1])));
    });
  }
  setParameter(id: number, value: number): Promise<Vst3EditorStatus> {
    if (!isVst3ParameterValue(id, value)) return Promise.reject(new Error("Cannot change this plugin parameter. Select an editable parameter and a value from 0 to 1, for example 0.5."));
    return this.operation(async () => { this.child.stdin.write(`parameter ${id} ${value}\n`); return parseVst3EditorStatus(await this.line()); });
  }
  convertParameter(request: Vst3ParameterConversionRequest) {
    let data: Uint8Array;
    try { data = encodeVst3ParameterConversionRequest(request); } catch (error) { return Promise.reject(error); }
    const id = request.id;
    return this.operation(async () => {
      this.child.stdin.write(data);
      const matched = /^PARAMETER_CONVERSION (\d+)$/.exec(await this.line());
      if (!matched || Number(matched[1]) > vst3MaxParameterConversionBytes) throw new Error("Cannot read the converted plugin value. Reopen the plugin and try again.");
      return this.bytes(Number(matched[1]));
    }).then(bytes => {
      try { return decodeVst3ParameterConversion(bytes, id); }
      catch (error) { if (!(error instanceof Vst3ParameterConversionError)) this.fail(error instanceof Error ? error : new Error(String(error))); throw error; }
    });
  }
  configureRecording(config: Vst3RecordingConfig) {
    let data: Uint8Array;
    try { data = encodeVst3RecordingConfig(config); } catch (error) { return Promise.reject(error); }
    return this.recordingRequest(data, true).then(snapshot => snapshot!);
  }
  drainRecording() { return this.recordingRequest(new TextEncoder().encode("recording-drain\n"), true).then(snapshot => snapshot!); }
  gestureParameters(gesture: Vst3ParameterGesture): Promise<void> {
    let data: Uint8Array;
    try { data = encodeVst3ParameterGesture(gesture); } catch (error) { return Promise.reject(error); }
    return this.recordingRequest(data, false).then(() => {});
  }
  private recordingRequest(data: Uint8Array, snapshot: boolean) {
    return this.operation(async () => {
      this.child.stdin.write(data);
      const line = await this.line();
      if (line === "RECORDING_OK" && !snapshot) return null;
      const matched = /^(RECORDING|RECORDING_ERROR) (\d+)$/.exec(line);
      if (!matched || matched[1] === "RECORDING" && !snapshot || Number(matched[2]) > vst3MaxRecordingBytes) throw new Error("Cannot read this plugin recording. Keep the project open and restart recording.");
      return this.bytes(Number(matched[2]));
    }).then(bytes => {
      if (bytes === null) return null;
      try { return decodeVst3RecordingSnapshot(bytes); }
      catch (error) { if (!(error instanceof Vst3ParameterRecordingError)) this.fail(error instanceof Error ? error : new Error(String(error))); throw error; }
    });
  }
  dispose() { if (this.closed) return; this.closed = true; this.failure = new Error("The plugin was closed. Reopen it before sending more audio."); this.wake?.(); this.child.kill(); }
}
