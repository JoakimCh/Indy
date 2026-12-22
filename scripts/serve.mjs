#!/usr/bin/env node
/**
 * Serves the repository for a browser, cross-origin isolated: with the
 * COOP and COEP headers a page needs for SharedArrayBuffer, so modules
 * with `memory … shared` can run on several threads.
 *
 *   node scripts/serve.mjs            http://127.0.0.1:8877/
 *   node scripts/serve.mjs 9000
 */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.argv[2] ?? 8877);
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

createServer(async (request, response) => {
  const headers = {
    // Together these make the page cross-origin isolated.
    "Cross-Origin-Opener-Policy": "same-origin",
    // As GitHub Pages does: the playground runs shared pages in an origin of their own.
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Embedder-Policy": "require-corp",
    // Without this, that origin of their own could not load stage.css here.
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Cache-Control": "no-cache",
  };
  try {
    const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    let file = normalize(join(root, path));
    if (!file.startsWith(root)) throw new Error("outside the repository");
    if ((await stat(file)).isDirectory()) file = join(file, "index.html");
    const body = await readFile(file);
    response.writeHead(200, { ...headers, "Content-Type": TYPES[extname(file)] ?? "text/plain; charset=utf-8" });
    response.end(body);
  } catch {
    response.writeHead(404, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
    response.end("not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`serving ${root} at http://127.0.0.1:${port}/ (cross-origin isolated)`));
