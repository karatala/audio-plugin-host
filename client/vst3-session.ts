import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface Vst3NoteEvent { on: boolean; offset: number; channel: number; pitch: number; noteId: number; velocity: number; }
export interface Vst3ParameterEvent { id: number; offset: number; value: number; }
export interface Vst3AudioBlock { samples: Float32Array; samplePosition: number; quarterPosition: number; tempo: number; playing: boolean; notes?: Vst3NoteEvent[]; parameters?: Vst3ParameterEvent[]; }
export interface Vst3State { component: Uint8Array; controller: Uint8Array; }

export class Vst3Session {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private wake: (() => void) | null = null;
  private failure: Error | null = null;
  private errors = "";
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  readonly ready: Promise<number>;
  constructor(host: string, path: string, classId: string, sampleRate: number) {
    if (!/^[a-f0-9]{32}$/i.test(classId) || !Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) throw new Error("Cannot start the plugin. Select an existing VST3 class and a sample rate such as 48000 Hz.");
    this.child = spawn(host, ["--process", path, classId, String(sampleRate)], { stdio: "pipe", windowsHide: true });
    this.child.stdout.on("data", (data: Buffer) => {
      if (this.buffer.length + data.length > 64 * 1024 * 1024 + 1024) { this.fail(new Error("The plugin returned too much data. Reopen it or select another plugin.")); return; }
      this.buffer = Buffer.concat([this.buffer, data]); this.wake?.();
    });
    this.child.stderr.on("data", (data: Buffer) => { this.errors = (this.errors + data.toString("utf8")).slice(-4096); });
    this.child.on("error", () => this.fail(new Error("Cannot start the VST3 host. Build or install audio-plugin-host, then try again.")));
    this.child.on("exit", () => this.fail(new Error(this.errors.trim() || "The VST3 plugin stopped. Reopen it or select another plugin.")));
    this.child.stdin.on("error", () => this.fail(new Error("Cannot send audio to the plugin. Reopen it and try again.")));
    this.ready = this.operation(async () => {
      const line = await this.line();
      const matched = /^READY (\d+)$/.exec(line);
      if (!matched) throw new Error("The VST3 host could not start this plugin. Reopen it or select another plugin.");
      return Number(matched[1]);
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
  private async line() {
    while (true) {
      const end = this.buffer.indexOf(10);
      if (end > 256 || end < 0 && this.buffer.length > 256) throw new Error("Cannot read the plugin response. Reopen the plugin and try again.");
      if (end >= 0) { const result = this.buffer.toString("utf8", 0, end); this.buffer = this.buffer.subarray(end + 1); return result; }
      await this.wait();
    }
  }
  private async bytes(length: number) {
    if (!Number.isSafeInteger(length) || length < 0 || length > 64 * 1024 * 1024) throw new Error("Cannot read the plugin state. Select a complete state smaller than 64 MiB and try again.");
    while (this.buffer.length < length) await this.wait();
    const result = Uint8Array.from(this.buffer.subarray(0, length)); this.buffer = this.buffer.subarray(length); return result;
  }
  private operation<Result>(action: () => Promise<Result>): Promise<Result> {
    const operation = this.queue.then(async () => {
      if (this.failure) throw this.failure;
      const timeout = setTimeout(() => this.fail(new Error("The VST3 plugin did not respond within 30 seconds. Reopen it or select another plugin.")), 30000);
      try { return await action(); }
      catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); throw error; }
      finally { clearTimeout(timeout); }
    });
    this.queue = operation;
    return operation;
  }
  render(block: Vst3AudioBlock): Promise<Float32Array> {
    const frames = block.samples.length / 2, notes = block.notes ?? [], parameters = block.parameters ?? [];
    if (!Number.isInteger(frames) || frames < 1 || frames > 4096 || !Number.isSafeInteger(block.samplePosition) || block.samplePosition < 0 || !Number.isFinite(block.quarterPosition) || !Number.isFinite(block.tempo) || block.tempo <= 0 || notes.length > 4096 || parameters.length > 4096 || block.samples.some(value => !Number.isFinite(value))) return Promise.reject(new Error("Cannot send this audio block. Use 1 to 4096 stereo frames and a positive tempo, for example 120 BPM."));
    if (notes.some(note => !Number.isInteger(note.offset) || note.offset < 0 || note.offset >= frames || !Number.isInteger(note.channel) || note.channel < 0 || note.channel > 15 || !Number.isInteger(note.pitch) || note.pitch < 0 || note.pitch > 127 || !Number.isInteger(note.noteId) || note.noteId < 0 || note.noteId > 0x7fffffff || !Number.isFinite(note.velocity) || note.velocity < 0 || note.velocity > 1) || parameters.some(parameter => !Number.isInteger(parameter.id) || parameter.id < 0 || parameter.id > 0xffffffff || !Number.isInteger(parameter.offset) || parameter.offset < 0 || parameter.offset >= frames || !Number.isFinite(parameter.value) || parameter.value < 0 || parameter.value > 1)) return Promise.reject(new Error("Cannot send plugin notes or parameters. Use valid MIDI notes and normalized values from 0 to 1, for example 0.5."));
    const data = Buffer.alloc(block.samples.byteLength + notes.length * 24 + parameters.length * 16);
    let position = 0;
    for (const sample of block.samples) { data.writeFloatLE(sample, position); position += 4; }
    for (const note of [...notes].sort((left, right) => left.offset - right.offset)) {
      for (const value of [note.on ? 1 : 0, note.offset, note.channel, note.pitch, note.noteId]) { data.writeUInt32LE(value, position); position += 4; }
      data.writeFloatLE(note.velocity, position); position += 4;
    }
    for (const parameter of [...parameters].sort((left, right) => left.offset - right.offset)) { data.writeUInt32LE(parameter.id, position); data.writeUInt32LE(parameter.offset, position + 4); data.writeDoubleLE(parameter.value, position + 8); position += 16; }
    return this.operation(async () => {
      this.child.stdin.write(`render ${frames} ${block.samplePosition} ${block.tempo} ${block.quarterPosition} ${block.playing ? 1 : 0} ${notes.length} ${parameters.length}\n`);
      this.child.stdin.write(data);
      if (await this.line() !== `AUDIO ${block.samples.byteLength}`) throw new Error("The plugin returned an incomplete audio block. Reopen it and try again.");
      const bytes = await this.bytes(block.samples.byteLength), view = new DataView(bytes.buffer);
      const output = new Float32Array(block.samples.length);
      for (let idx = 0; idx < output.length; idx++) { output[idx] = view.getFloat32(idx * 4, true); if (!Number.isFinite(output[idx])) throw new Error("The plugin returned invalid audio. Stop playback and select another plugin."); }
      return output;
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
      if (await this.line() !== "OK") throw new Error("The plugin rejected its state. Install its matching version and try again.");
    });
  }
  dispose() { if (this.closed) return; this.closed = true; this.failure = new Error("The plugin was closed. Reopen it before sending more audio."); this.wake?.(); this.child.kill(); }
}
