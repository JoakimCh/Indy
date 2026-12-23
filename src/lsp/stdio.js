/**
 * The language server over stdio, as an editor starts it:
 *
 *   node scripts/indy.mjs lsp
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IndyLanguageServer } from "./server.js";

// Where an import that is not beside the file is: game, buffers.
const LIBRARY = fileURLToPath(new URL("../../lib", import.meta.url));

/** The files of this computer. A document that is not saved has no path. */
export const diskFiles = {
  pathOf: (uri) => (uri.startsWith("file:") ? fileURLToPath(uri) : null),
  uriOf: (path) => pathToFileURL(path).href,
  beside(path, name) {
    const near = join(dirname(path), name);
    return !existsSync(near) && existsSync(join(LIBRARY, name)) ? join(LIBRARY, name) : near;
  },
  inLibrary: (uri) => uri.startsWith(`${pathToFileURL(LIBRARY).href}/`),
  siblings: (path) => readdirSync(dirname(path)).filter((f) => f.endsWith(".indy")).map((f) => join(dirname(path), f)),
  exists: existsSync,
  read: (path) => readFileSync(path, "utf8"),
};

/** Runs the server on a pair of streams, as an editor starts it. */
export function startServer(input = process.stdin, output = process.stdout) {
  const server = new IndyLanguageServer((message) => {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    output.write(`Content-Length: ${body.length}\r\n\r\n`);
    output.write(body);
  }, diskFiles);
  let buffer = Buffer.alloc(0);
  input.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const length = Number(/Content-Length: *(\d+)/i.exec(header)?.[1]);
      if (buffer.length < headerEnd + 4 + length) return;
      const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8");
      buffer = buffer.subarray(headerEnd + 4 + length);
      let message = null;
      try {
        message = JSON.parse(body);
        if (message.method === "exit") process.exit(0);
        server.handle(message);
      } catch (error) {
        process.stderr.write(`indy-lsp: ${error.stack ?? error}\n`);
        // An editor waits for every answer it asked for.
        if (message?.id !== undefined) server.send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: String(error.message ?? error) } });
      }
    }
  });
  return server;
}
