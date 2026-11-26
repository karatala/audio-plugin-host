export interface Vst3State { component: Uint8Array; controller: Uint8Array; }
export const vst3MaxStateBytes = 64 * 1024 * 1024;

export function encodeVst3State(state: Vst3State) {
  const length = state.component.byteLength + state.controller.byteLength;
  if (length > vst3MaxStateBytes) throw new Error("Cannot save this plugin state. Use a complete state of 64 MiB or less and try again.");
  const bytes = new Uint8Array(8 + length), view = new DataView(bytes.buffer);
  view.setUint32(0, state.component.byteLength, true); view.setUint32(4, state.controller.byteLength, true);
  bytes.set(state.component, 8); bytes.set(state.controller, 8 + state.component.byteLength);
  return bytes;
}

export function decodeVst3State(bytes: Uint8Array): Vst3State {
  const invalid = () => new Error("Cannot read this plugin state. Restore a complete state of 64 MiB or less and try again.");
  if (bytes.length < 8 || bytes.length > vst3MaxStateBytes + 8) throw invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const component = view.getUint32(0, true), controller = view.getUint32(4, true);
  if (component + controller !== bytes.length - 8) throw invalid();
  return { component: bytes.slice(8, 8 + component), controller: bytes.slice(8 + component) };
}
