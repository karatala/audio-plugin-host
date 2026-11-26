import { execFile } from "node:child_process";
import { isVst3PluginClass, type Vst3PluginClass } from "./vst3-plugin";

export function probeVst3Plugin(host: string, path: string): Promise<Vst3PluginClass[]> {
  return new Promise((resolve, reject) => {
    execFile(host, ["--scan", path], { encoding: "utf8", timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) { reject(error); return; }
      try { const classes = JSON.parse(stdout); if (!Array.isArray(classes) || !classes.every(isVst3PluginClass)) throw new Error("Invalid plugin information"); resolve(classes); }
      catch (failure) { reject(failure); }
    });
  });
}
