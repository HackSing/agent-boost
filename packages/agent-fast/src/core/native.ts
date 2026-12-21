import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";

// Bundled into each native plugin. Never derive either identity from tool input.
export const nativeSession = new AsyncLocalStorage<string>();
export function nativeEntry(host: string) {
  if (host === "pi" || host === "dsh") return fileURLToPath(import.meta.url);
  return process.argv[1];
}
