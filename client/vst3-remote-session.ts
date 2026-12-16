import { encodeVst3Render, decodeVst3RenderedAudio, parseVst3Latency, parseVst3Tail, type Vst3AudioBlock } from "./vst3-audio";
import { encodeVst3State, decodeVst3State, type Vst3State } from "./vst3-state";
import { Vst3ProcessError } from "./vst3-errors";
import { parseVst3PitchCapabilities, parseVst3PitchCapabilitiesHeader, type Vst3PitchCapabilities } from "./vst3-pitch";
import { parseVst3AudioInputBuses, parseVst3AudioInputBusesHeader, validateVst3AudioInputs, vst3AuxiliaryOutputIndices, Vst3AudioInputError, type Vst3AudioInputBus } from "./vst3-buses";
import { decodeVst3Parameters } from "./vst3-editor";
import { decodeVst3MidiControllers } from "./vst3-midi-mapping";
import { decodeVst3ParameterConversion, encodeVst3ParameterConversionRequest, Vst3ParameterConversionError, type Vst3ParameterConversionRequest } from "./vst3-parameter-conversion";
import { decodeVst3RecordingSnapshot, encodeVst3RecordingConfig, encodeVst3ParameterGesture, Vst3ParameterRecordingError, type Vst3RecordingConfig, type Vst3ParameterGesture } from "./vst3-parameter-recording";

export interface Vst3RemoteSessionInfo { endpoint: string; sessionId: string; latencySamples: number; tailSamples: number; pitchCapabilities: Vst3PitchCapabilities; audioInputBuses: Vst3AudioInputBus[]; retriesUsed?: number; }

export class Vst3RemoteSession {
  private closed = false;
  private pending: AbortController | null = null;
  private closing: Promise<void> | null = null;
  private currentLatency: number;
  private currentTail: number;
  private currentPitchCapabilities: Vst3PitchCapabilities;
  private currentAudioInputBuses: Vst3AudioInputBus[];
  get latencySamples() { return this.currentLatency; }
  get tailSamples() { return this.currentTail; }
  get pitchCapabilities() { return this.currentPitchCapabilities; }
  get audioInputBuses() { return this.currentAudioInputBuses.map(bus => ({ ...bus })); }
  constructor(private readonly info: Vst3RemoteSessionInfo, private readonly request: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.currentLatency = info.latencySamples;
    this.currentTail = parseVst3Tail(String(info.tailSamples));
    this.currentPitchCapabilities = parseVst3PitchCapabilities(info.pitchCapabilities);
    this.currentAudioInputBuses = parseVst3AudioInputBuses(info.audioInputBuses);
  }
  async render(block: Vst3AudioBlock) {
    validateVst3AudioInputs(block.inputs ?? [], block.samples.length / 2, this.currentAudioInputBuses);
    const response = await this.operation("POST", encodeVst3Render(block));
    try { return decodeVst3RenderedAudio(response, block.samples.length, vst3AuxiliaryOutputIndices(this.currentAudioInputBuses)); }
    catch (error) { void this.close().catch(() => {}); throw error; }
  }
  async save() {
    const response = await this.operation("GET");
    try { return decodeVst3State(response); }
    catch (error) { void this.close().catch(() => {}); throw error; }
  }
  async load(state: Vst3State) { await this.operation("PUT", encodeVst3State(state)); }
  async reset() { await this.operation("PATCH"); }
  async parameters() { return decodeVst3Parameters(await this.operation("GET", undefined, "parameters")); }
  async midiControllers() {
    const response = await this.operation("GET", undefined, "midi-controllers");
    try { return decodeVst3MidiControllers(response); }
    catch (error) { void this.close().catch(() => {}); throw error; }
  }
  async convertParameter(request: Vst3ParameterConversionRequest) {
    const bytes = encodeVst3ParameterConversionRequest(request), id = request.id;
    const response = await this.operation("POST", bytes, "parameter-conversion");
    try { return decodeVst3ParameterConversion(response, id); }
    catch (error) { if (!(error instanceof Vst3ParameterConversionError)) void this.close().catch(() => {}); throw error; }
  }
  async configureRecording(config: Vst3RecordingConfig) { return this.recordingSnapshot(await this.operation("POST", encodeVst3RecordingConfig(config), "recording-config")); }
  async drainRecording() { return this.recordingSnapshot(await this.operation("GET", undefined, "recording-drain")); }
  async gestureParameters(gesture: Vst3ParameterGesture): Promise<void> {
    const bytes = await this.operation("POST", encodeVst3ParameterGesture(gesture), "recording-gesture");
    if (bytes.length) { void this.close().catch(() => {}); throw new Error("Cannot read the plugin gesture response. Reopen the plugin and restart recording."); }
  }
  private recordingSnapshot(bytes: Uint8Array) {
    try { return decodeVst3RecordingSnapshot(bytes); }
    catch (error) { if (!(error instanceof Vst3ParameterRecordingError)) void this.close().catch(() => {}); throw error; }
  }
  private async operation(method: string, bytes?: Uint8Array<ArrayBuffer>, operation?: "parameters" | "parameter-conversion" | "recording-config" | "recording-drain" | "recording-gesture" | "midi-controllers") {
    if (this.closed) throw new Error("The plugin was closed. Reopen it before sending more audio.");
    if (this.pending) throw new Error("The previous plugin audio block is still pending. Wait for its response before sending the next block.");
    const controller = new AbortController();
    this.pending = controller;
    const timeout = setTimeout(() => controller.abort(new Vst3ProcessError("The VST3 plugin did not respond within 30 seconds. Reopen it or select another plugin.")), 30000);
    try {
      const response = await this.request(this.info.endpoint, { method, headers: { Authorization: `Bearer ${this.info.sessionId}`, "Content-Type": "application/octet-stream", ...operation ? { "X-VST3-Operation": operation } : {} }, body: bytes, signal: controller.signal, cache: "no-store" });
      if (!response.ok) {
        if (response.status === 422 && response.headers.get("Content-Type")?.includes("application/json")) {
          const detail: unknown = await response.json();
          if (detail && typeof detail === "object" && "error" in detail && typeof detail.error === "string" && detail.error.length <= 1024) {
            if (operation?.startsWith("recording-") && "invalidParameterRecording" in detail && detail.invalidParameterRecording === true) throw new Vst3ParameterRecordingError(detail.error);
            if (operation === "parameter-conversion" && "invalidParameterConversion" in detail && detail.invalidParameterConversion === true) throw new Vst3ParameterConversionError(detail.error);
            if ("invalidInputs" in detail && detail.invalidInputs === true) throw new Vst3AudioInputError(detail.error);
          }
        }
        if (response.status === 502 && response.headers.get("Content-Type")?.includes("application/json")) { const detail: unknown = await response.json(); if (detail && typeof detail === "object" && "error" in detail && typeof detail.error === "string" && detail.error.length <= 1024) throw "retryable" in detail && detail.retryable === true ? new Vst3ProcessError(detail.error) : new Error(detail.error); }
        throw new Error(method === "PUT" ? "Cannot restore this VST3 preset. Install the matching plugin version or choose another preset." : method === "PATCH" ? "Cannot reset this VST3 plugin. Reopen it and try again." : method === "GET" ? "Cannot save this VST3 preset. Keep the project open, reopen the plugin and try again." : "Cannot process audio with this VST3 plugin. Reopen it or select another plugin.");
      }
      const output = new Uint8Array(await response.arrayBuffer());
      if (this.closed) throw new Error("The plugin was closed. Reopen it before sending more audio.");
      if (method === "PUT" || method === "PATCH") { this.currentLatency = parseVst3Latency(response.headers.get("X-VST3-Latency-Samples")); this.currentTail = parseVst3Tail(response.headers.get("X-VST3-Tail-Samples")); this.currentPitchCapabilities = parseVst3PitchCapabilitiesHeader(response.headers.get("X-VST3-Pitch-Capabilities")); this.currentAudioInputBuses = parseVst3AudioInputBusesHeader(response.headers.get("X-VST3-Audio-Input-Buses")); }
      else if (method === "GET" && response.headers.has("X-VST3-Pitch-Capabilities")) this.currentPitchCapabilities = parseVst3PitchCapabilitiesHeader(response.headers.get("X-VST3-Pitch-Capabilities"));
      return output;
    } catch (error) {
      if (error instanceof Vst3AudioInputError || error instanceof Vst3ParameterConversionError || error instanceof Vst3ParameterRecordingError) throw error;
      const failure = controller.signal.aborted ? controller.signal.reason : error instanceof TypeError ? new Vst3ProcessError("Cannot reach the VST3 audio process. Reopen the plugin in the desktop application and try again.") : error;
      void this.close().catch(() => {});
      throw failure;
    } finally { clearTimeout(timeout); this.pending = null; }
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.pending?.abort(new Error("The plugin was closed. Reopen it before sending more audio."));
    this.closing = this.request(this.info.endpoint, { method: "DELETE", headers: { Authorization: `Bearer ${this.info.sessionId}` }, cache: "no-store", signal: AbortSignal.timeout(30000) }).then(response => {
      if (!response.ok) throw new Error("Cannot close the VST3 plugin. Reopen the application to release its audio process.");
    });
    return this.closing;
  }
}
