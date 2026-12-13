#!/usr/bin/env node
/** Drives the language server over stdio, as an editor would. */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "indy-lsp-"));
const server = spawn(process.execPath, [join(root, "scripts/indy.mjs"), "lsp"], { stdio: ["pipe", "pipe", "inherit"] });

let buffer = Buffer.alloc(0);
const waiting = [];
const notes = [];
server.stdout.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
    buffer = buffer.subarray(end + 4 + length);
    if (message.id !== undefined) waiting.find((w) => w.id === message.id)?.resolve(message);
    else {
      notes.push(message);
      for (const w of waiting.filter((w) => w.method === message.method)) w.resolve(message);
    }
  }
});

let nextId = 1;
function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  server.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  server.stdin.write(body);
}
function request(method, params) {
  const id = nextId++;
  const reply = new Promise((resolve) => waiting.push({ id, resolve }));
  send({ id, method, params });
  return reply.then((m) => m.result);
}
function nextNote(method, uri) {
  return new Promise((resolve) => waiting.push({
    method,
    resolve: (m) => (!uri || m.params.uri === uri) && resolve(m.params),
  }));
}

try {
  const init = await request("initialize", { capabilities: {} });
  assert(init.capabilities.hoverProvider);
  send({ method: "initialized", params: {} });

  const shapes = join(dir, "shapes.indy");
  writeFileSync(shapes, "# How big a square is.\npub fn area(side: i32) -> i32\n  side * side\n");
  const main = join(dir, "main.indy");
  const uri = pathToFileURL(main).href;
  const source = [
    "import shapes",
    "",
    "# A point on the grid.",
    "struct Point",
    "  x: i32",
    "  y: i32",
    "",
    "# How far from the middle.",
    "fn Point.size(self) -> i32",
    "  abs(self.x) + abs(self.y)",
    "",
    "fn main()",
    "  let p = Point(1, -2)",
    "  print(p.size())",
    "  print(shapes.area(3))",
    "  let xs: List[i32] = [1]",
    "  print(xs.map(fn(x) => x + 1))",
    "",
  ].join("\n");

  // No errors.
  let diagnostics = nextNote("textDocument/publishDiagnostics", uri);
  send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "indy", version: 1, text: source } } });
  assert.deepEqual((await diagnostics).diagnostics, []);

  // An error appears where it is, with the compiler's words.
  diagnostics = nextNote("textDocument/publishDiagnostics", uri);
  const broken = source.replace("print(p.size())", "print(p.sise())");
  send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: broken }] } });
  const [error] = (await diagnostics).diagnostics;
  assert.equal(error.range.start.line, 13);
  assert.match(error.message, /sise/);

  // Mistakes in two functions: both are shown.
  diagnostics = nextNote("textDocument/publishDiagnostics", uri);
  const twice = broken.replace("abs(self.x) + abs(self.y)", "abs(self.x) + nope");
  send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: twice }] } });
  assert.deepEqual((await diagnostics).diagnostics.map((d) => d.range.start.line), [9, 13]);

  // Fixed again: the error goes away.
  diagnostics = nextNote("textDocument/publishDiagnostics", uri);
  send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 3 }, contentChanges: [{ text: source }] } });
  assert.deepEqual((await diagnostics).diagnostics, []);

  // Hover on a method: its signature and the comment above it.
  const hover = await request("textDocument/hover", { textDocument: { uri }, position: { line: 13, character: 11 } });
  assert.match(hover.contents.value, /fn Point\.size\(self\) -> i32/);
  assert.match(hover.contents.value, /How far from the middle/);

  // Hover on a struct, and on a List method from the standard library.
  const struct = await request("textDocument/hover", { textDocument: { uri }, position: { line: 12, character: 11 } });
  assert.match(struct.contents.value, /struct Point\n  x: i32\n  y: i32/);
  const map = await request("textDocument/hover", { textDocument: { uri }, position: { line: 16, character: 12 } });
  // The call as it is made here, with its types.
  assert.match(map.contents.value, /fn List\[i32\]\.map\[i32\]\(self, f: fn\(i32\) -> i32\) -> List\[i32\]/);

  // A variable's type, as the compiler worked it out.
  const variable = await request("textDocument/hover", { textDocument: { uri }, position: { line: 13, character: 8 } });
  assert.match(variable.contents.value, /p: Point/);
  const list = await request("textDocument/hover", { textDocument: { uri }, position: { line: 16, character: 9 } });
  assert.match(list.contents.value, /xs: List\[i32\]/);

  // Go to definition: in this file, and in an imported one.
  const [local] = await request("textDocument/definition", { textDocument: { uri }, position: { line: 12, character: 11 } });
  assert.equal(local.uri, uri);
  assert.equal(local.range.start.line, 3);
  const [imported] = await request("textDocument/definition", { textDocument: { uri }, position: { line: 14, character: 17 } });
  assert.equal(imported.uri, pathToFileURL(shapes).href);
  assert.equal(imported.range.start.line, 1);

  // Completion after a dot offers what that type has: a List's methods, not Point's.
  const items = await request("textDocument/completion", { textDocument: { uri }, position: { line: 16, character: 11 } });
  assert(items.some((i) => i.label === "filter"));
  assert(!items.some((i) => i.label === "size" || i.label === "x"));
  const pointItems = await request("textDocument/completion", { textDocument: { uri }, position: { line: 13, character: 10 } });
  assert.deepEqual(pointItems.map((i) => i.label).sort(), ["size", "x", "y"]);

  // Outline, and formatting.
  const outline = await request("textDocument/documentSymbol", { textDocument: { uri } });
  assert.deepEqual(outline.map((s) => s.name), ["Point.size", "main", "Point"]);
  const messy = "fn main()\n    print(1)   \n";
  send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 4 }, contentChanges: [{ text: messy }] } });
  const [edit] = await request("textDocument/formatting", { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } });
  assert.equal(edit.newText, "fn main()\n  print(1)\n");

  await request("shutdown", null);
  console.log("all language server checks passed");
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
