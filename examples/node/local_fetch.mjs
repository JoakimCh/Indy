/** Polyfill fetch() for local file paths (Node examples). */
import { readFileSync } from "node:fs";

const originalFetch = globalThis.fetch;

export function installLocalFetch() {
  globalThis.fetch = async (url) => {
    const path = String(url);
    if (path.startsWith("http")) return originalFetch(url);
    const buf = readFileSync(path);
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () =>
        buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  };
}
