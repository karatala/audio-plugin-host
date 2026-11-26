import { encodeVst3Render, decodeVst3Samples, type Vst3AudioBlock } from "./vst3-audio";

export interface Vst3RemoteSessionInfo { endpoint: string; sessionId: string; latencySamples: number; }

export class Vst3RemoteSession {
  private closed = false;
  private pending: AbortController | null = null;
  private closing: Promise<void> | null = null;
  readonly latencySamples: number;
  constructor(private readonly info: Vst3RemoteSessionInfo, private readonly request: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.latencySamples = info.latencySamples;
  }
  async render(block: Vst3AudioBlock) {
    if (this.closed) throw new Error("The plugin was closed. Reopen it before sending more audio.");
    if (this.pending) throw new Error("The previous plugin audio block is still pending. Wait for its response before sending the next block.");
    const bytes = encodeVst3Render(block), controller = new AbortController();
    this.pending = controller;
    const timeout = setTimeout(() => controller.abort(new Error("The VST3 plugin did not respond within 30 seconds. Reopen it or select another plugin.")), 30000);
    try {
      const response = await this.request(this.info.endpoint, { method: "POST", headers: { Authorization: `Bearer ${this.info.sessionId}`, "Content-Type": "application/octet-stream" }, body: bytes, signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error("Cannot process audio with this VST3 plugin. Reopen it or select another plugin.");
      const output = decodeVst3Samples(new Uint8Array(await response.arrayBuffer()), block.samples.length);
      if (this.closed) throw new Error("The plugin was closed. Reopen it before sending more audio.");
      return output;
    } catch (error) {
      const failure = controller.signal.aborted ? controller.signal.reason : error;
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
