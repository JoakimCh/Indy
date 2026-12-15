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

  // References of a local stay in its function.
  const refs = await request("textDocument/references", { textDocument: { uri }, position: { line: 12, character: 6 } });
  assert.deepEqual(refs.map((r) => r.range.start.line), [12, 13]);

  // Rename a field: where it is declared and after each dot, not the lambda's x.
  const field = await request("textDocument/rename", { textDocument: { uri }, position: { line: 9, character: 11 }, newName: "left" });
  assert.deepEqual(field.changes[uri].map((e) => [e.range.start.line, e.range.start.character]).sort(), [[4, 2], [9, 11]]);

  // Rename a struct: its declaration, its method's owner, and where it is made.
  const struct2 = await request("textDocument/rename", { textDocument: { uri }, position: { line: 3, character: 8 }, newName: "Spot" });
  assert.deepEqual(struct2.changes[uri].map((e) => e.range.start.line).sort((a, b) => a - b), [3, 8, 12]);

  // Rename a function from an import: here, and in its own file.
  const area = await request("textDocument/rename", { textDocument: { uri }, position: { line: 14, character: 16 }, newName: "surface" });
  assert.equal(area.changes[uri].length, 1);
  assert.equal(area.changes[pathToFileURL(shapes).href][0].range.start.line, 1);

  // A library method is not this file's to rename.
  const refused = await new Promise((resolve) => {
    const id = nextId++;
    waiting.push({ id, resolve });
    send({ id, method: "textDocument/rename", params: { textDocument: { uri }, position: { line: 16, character: 12 }, newName: "fmap" } });
  });
  assert.match(refused.error.message, /not declared in this file/);

  // Two structs with a field x: a rename changes only the one the cursor is on,
  // with its labeled arguments, and the references follow the type.
  const twoUri = pathToFileURL(join(dir, "two.indy")).href;
  const two = [
    "struct A",
    "  x: i32",
    "",
    "struct B",
    "  x: f64",
    "",
    "fn main()",
    "  let a = A(x: 1)",
    "  let b = B(x: 2.0)",
    "  print(a.x)",
    "  print(b.x)",
    "  print(a.get() + b.get())",
    "",
    "fn A.get(self) -> i32",
    "  self.x",
    "",
    "fn B.get(self) -> i32",
    "  1",
    "",
  ].join("\n");
  const twoReady = nextNote("textDocument/publishDiagnostics", twoUri);
  send({ method: "textDocument/didOpen", params: { textDocument: { uri: twoUri, languageId: "indy", version: 1, text: two } } });
  assert.deepEqual((await twoReady).diagnostics, []);
  const spots = (edits) => edits.map((e) => [e.range.start.line, e.range.start.character]).sort((p, q) => p[0] - q[0]);
  const ax = await request("textDocument/rename", { textDocument: { uri: twoUri }, position: { line: 9, character: 10 }, newName: "first" });
  assert.deepEqual(spots(ax.changes[twoUri]), [[1, 2], [7, 12], [9, 10], [14, 7]]);
  const bx = await request("textDocument/references", { textDocument: { uri: twoUri }, position: { line: 4, character: 2 } });
  assert.deepEqual(bx.map((r) => r.range.start.line).sort((p, q) => p - q), [4, 8, 10]);
  const labeled = await request("textDocument/references", { textDocument: { uri: twoUri }, position: { line: 8, character: 12 } });
  assert.deepEqual(labeled.map((r) => r.range.start.line).sort((p, q) => p - q), [4, 8, 10]);
  // A method: at its name, not at fn, and only the calls on its own type.
  const bget = await request("textDocument/rename", { textDocument: { uri: twoUri }, position: { line: 16, character: 5 }, newName: "value" });
  assert.deepEqual(spots(bget.changes[twoUri]), [[11, 20], [16, 5]]);

  // A named memory: its methods after the dot, and hover on a call.
  const memUri = twoUri.replace(/\.indy$/, "_memory.indy");
  const mem = ["memory 1", "memory64 big 1..8", "", "export fn f(p: i64) -> f64", "  big.load_f64(p)", ""].join("\n");
  const memReady = nextNote("textDocument/publishDiagnostics", memUri);
  send({ method: "textDocument/didOpen", params: { textDocument: { uri: memUri, languageId: "indy", version: 1, text: mem } } });
  assert.deepEqual((await memReady).diagnostics, []);
  const memItems = await request("textDocument/completion", { textDocument: { uri: memUri }, position: { line: 4, character: 6 } });
  assert(["load_f64", "store_u8", "copy_in", "grow"].every((m) => memItems.some((i) => i.label === m)));
  assert(!memItems.some((i) => i.label === "filter"), "only the memory's methods");
  assert(!memItems.some((i) => i.label === "view_f32"), "a memory64 memory has no views");
  const memHover = await request("textDocument/hover", { textDocument: { uri: memUri }, position: { line: 4, character: 8 } });
  assert.match(memHover?.contents.value ?? "", /load_f64/);

  // Signature help: the parameters of the call being typed.
  const sig = await request("textDocument/signatureHelp", { textDocument: { uri }, position: { line: 14, character: 20 } });
  assert.equal(sig.signatures[0].label, "fn area(side: i32) -> i32");
  assert.equal(sig.activeParameter, 0);
  const make = await request("textDocument/signatureHelp", { textDocument: { uri }, position: { line: 12, character: 19 } });
  assert.equal(make.signatures[0].label, "Point(x: i32, y: i32)");
  assert.equal(make.activeParameter, 1);
  const method = await request("textDocument/signatureHelp", { textDocument: { uri }, position: { line: 16, character: 15 } });
  assert.match(method.signatures[0].label, /map/);
  assert.equal(method.signatures[0].parameters.length, 1, "self is not an argument");

  // Inlay hints: the type of a let that does not say it.
  const hints = await request("textDocument/inlayHint", { textDocument: { uri }, range: { start: { line: 0, character: 0 }, end: { line: 20, character: 0 } } });
  assert(hints.some((h) => h.label === ": Point" && h.position.line === 12 && h.position.character === 7));
  assert(!hints.some((h) => h.position.line === 15), "xs says its type");

  // Outline, and formatting.
  const outline = await request("textDocument/documentSymbol", { textDocument: { uri } });
  assert.deepEqual(outline.map((s) => s.name), ["Point.size", "main", "Point"]);
  const messy = "fn main()\n    print(1)   \n\n\n    let x=[1,-2]\n";
  send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 4 }, contentChanges: [{ text: messy }] } });
  const [edit] = await request("textDocument/formatting", { textDocument: { uri }, options: { tabSize: 2, insertSpaces: true } });
  assert.equal(edit.newText, "fn main()\n  print(1)\n\n  let x = [1, -2]\n");

  await request("shutdown", null);
  console.log("all language server checks passed");
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
