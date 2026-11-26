export interface Vst3PluginClass { id: string; name: string; vendor: string; version: string; category: string; }

export function isVst3PluginClass(value: unknown): value is Vst3PluginClass {
  if (!value || typeof value !== "object") return false;
  const entry = value as Vst3PluginClass;
  return typeof entry.id === "string" && /^[a-f0-9]{32}$/i.test(entry.id) && [entry.name, entry.vendor, entry.version, entry.category].every(field => typeof field === "string");
}
