#!/usr/bin/env node
/** Drives the language server over stdio, as an editor would. */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { locals, names as namesIn } from "../src/compiler/index.js";
import { IndyLanguageServer } from "../src/lsp/server.js";
import { diskFiles } from "../src/lsp/stdio.js";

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

  // What compiles but is likely a mistake is a warning.
  diagnostics = nextNote("textDocument/publishDiagnostics", uri);
  send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: source.replace("  print(p.size())", "  p.x == 3") }] } });
  assert.deepEqual((await diagnostics).diagnostics.map((d) => [d.severity, d.range.start]), [[2, { line: 13, character: 6 }]]);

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
  // The library's functions are methods to a program: i32_eq is not offered, and i32 is.
  const names = (await request("textDocument/completion", { textDocument: { uri }, position: { line: 0, character: 0 } })).map((i) => i.label);
  for (const name of ["i32", "string", "List", "print", "match"]) assert(names.includes(name), name);
  assert.deepEqual(names.filter((n) => /^(i32|f64|bool|strings?|hash|parse)_/.test(n)), ["f64_from_bits"]);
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

  // Names bound by patterns, loop labels, and variants written bare in a pattern.
  const patUri = twoUri.replace(/\.indy$/, "_patterns.indy");
  const pat = [
    "struct P",
    "  x: i32",
    "  y: i32",
    "",
    "enum E",
    "  A(n: i32)",
    "  B",
    "",
    "enum F",
    "  A(s: string)",
    "",
    "fn main()",
    "  let ((a, b), c) = ((1, 2), 3)",
    "  let P(px, py) = P(4, 5)",
    "  for (k, v) in [(1, 2)].to_list()",
    "    print(a + b + c + px + py + k + v)",
    "  outer: for i in 0..3",
    "    for j in 0..3",
    "      if j == i",
    "        continue outer",
    "  let e = E.A(1)",
    "  let f = F.A(\"x\")",
    "  let m = if let A(got) = e and let A(more) = e and more == got then got + more else 0",
    "  match f",
    "    A(s) => print(s)",
    "  print(m + P(..P(1, 2), x: 3).x)",
    "  match [1, 2, 3]",
    "    [first, ..rest] => print(first + rest.len)",
    "    [] => pass",
    "  print([(1, 2)].map(fn((left, right)) => left + right))",
    "  match P(8, 9)",
    "    P(0, down) => print(down)",
    "    P(_, down) => print(down)",
    "",
    "pub fn there(k: i32, p: P?) -> i32",
    "  if k > 0 and p != null",
    "    return k + p.x",
    "  0",
    "",
  ].join("\n");
  const patReady = nextNote("textDocument/publishDiagnostics", patUri);
  send({ method: "textDocument/didOpen", params: { textDocument: { uri: patUri, languageId: "indy", version: 1, text: pat } } });
  assert.deepEqual((await patReady).diagnostics, []);
  const hoverText = async (line, character) => (await request("textDocument/hover", { textDocument: { uri: patUri }, position: { line, character } }))?.contents.value ?? "";
  const refLines = async (line, character) => (await request("textDocument/references", { textDocument: { uri: patUri }, position: { line, character } })).map((r) => [r.range.start.line, r.range.start.character]).sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  // Where a pattern binds a name, hover gives its type and references find its uses.
  assert.match(await hoverText(12, 8), /a: i32/);
  assert.match(await hoverText(12, 15), /c: i32/);
  assert.match(await hoverText(13, 8), /px: i32/);
  assert.match(await hoverText(14, 7), /k: i32/);
  assert.match(await hoverText(22, 20), /got: i32/);
  assert.deepEqual(await refLines(12, 8), [[12, 8], [15, 10]]);
  assert.deepEqual(await refLines(14, 7), [[14, 7], [15, 32]]);
  assert.deepEqual(await refLines(22, 20), [[22, 19], [22, 60], [22, 69]]);
  assert.deepEqual(await refLines(22, 76), [[22, 38], [22, 52], [22, 75]]);
  assert.match(await hoverText(27, 5), /first: i32/);
  assert.match(await hoverText(27, 40), /rest: i32\[\]/);
  assert.deepEqual(await refLines(27, 14), [[27, 14], [27, 37]]);
  assert.match(await hoverText(29, 26), /left: i32/);
  assert.deepEqual(await refLines(29, 32), [[29, 31], [29, 49]]);
  // Past a test for null, a T? is a T, and after the dot come its fields.
  assert.match(await hoverText(36, 15), /p: P\n/);
  // A struct in a pattern is the struct, and the names of its fields are locals.
  assert.match(await hoverText(31, 4), /struct P/);
  assert.match(await hoverText(31, 9), /down: i32/);
  assert.deepEqual(await refLines(31, 9), [[31, 9], [31, 24]]);
  const point = await request("textDocument/rename", { textDocument: { uri: patUri }, position: { line: 0, character: 7 }, newName: "Spot" });
  assert.deepEqual(spots(point.changes[patUri]), [[0, 7], [13, 6], [13, 18], [25, 12], [25, 16], [30, 8], [31, 4], [32, 4], [34, 24]]);
  // A loop label: hover shows its loop, and rename changes it and its continue.
  assert.match(await hoverText(19, 18), /outer: for i in 0\.\.3/);
  const outer = await request("textDocument/rename", { textDocument: { uri: patUri }, position: { line: 19, character: 18 }, newName: "rows" });
  assert.deepEqual(spots(outer.changes[patUri]), [[16, 2], [19, 17]]);
  // A variant in a pattern is the one of the enum matched; E.A and F.A stay apart.
  assert.match(await hoverText(22, 17), /E\.A\(n: i32\)/);
  assert.match(await hoverText(24, 4), /F\.A\(s: string\)/);
  assert.deepEqual(await refLines(5, 2), [[5, 2], [20, 12], [22, 17], [22, 36]]);
  assert.deepEqual(await refLines(24, 4), [[9, 2], [21, 12], [24, 4]]);
  // ..p is no member access; .to_list() on an array is the array's.
  assert.match(await hoverText(25, 16), /struct P/);
  assert.match(await hoverText(14, 26), /to_list\(self\) -> List\[\(i32, i32\)\]/);

  // A method an interface has is one name for all its types, defaults
  // included, and a default's body has names like any other.
  const faceUri = twoUri.replace(/\.indy$/, "_interface.indy");
  const face = [
    "interface Animal",
    "  fn name(self) -> string",
    "  # What it says.",
    "  fn speak(self, times: i32) -> string",
    "    let one = self.name()",
    "    one.repeat(times)",
    "",
    "struct Dog",
    "fn Dog.name(self) -> string => \"Dog\"",
    "",
    "fn all[T: Animal](x: T) -> string => x.speak(2)",
    "",
    "fn main()",
    "  let a: Animal = Dog()",
    "  print(a.speak(1))",
    "  print(Dog().speak(1))",
    "  print(all(Dog()))",
    "  let d = Dog()",
    "  print(d.name())",
    "",
  ].join("\n");
  const faceReady = nextNote("textDocument/publishDiagnostics", faceUri);
  send({ method: "textDocument/didOpen", params: { textDocument: { uri: faceUri, languageId: "indy", version: 1, text: face } } });
  assert.deepEqual((await faceReady).diagnostics, []);
  const inFace = (what, line, character, more = {}) => request(`textDocument/${what}`, { textDocument: { uri: faceUri }, position: { line, character }, ...more });
  const faceRefs = async (line, character) => (await inFace("references", line, character)).map((r) => [r.range.start.line, r.range.start.character]).sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  assert.match((await inFace("hover", 4, 9)).contents.value, /one: string/);
  assert.match((await inFace("hover", 14, 11)).contents.value, /Animal\.speak\(self, times: i32\) -> string[^]*What it says/);
  assert.deepEqual(await faceRefs(5, 15), [[3, 17], [5, 15]]);
  assert.deepEqual(await faceRefs(15, 15), [[3, 5], [10, 39], [14, 10], [15, 14]]);
  assert.deepEqual(await faceRefs(1, 6), [[1, 5], [4, 19], [8, 7], [18, 10]]);

  // Two variables of one name are two, a parameter is renamed with its
  // labeled arguments, and a name from an import is found where it is declared.
  const scopeUri = twoUri.replace(/\.indy$/, "_scopes.indy");
  const scopeText = [
    "from shapes import area",
    "",
    "struct Box",
    "  size: i32",
    "",
    "fn grow(b: Box, size: i32 = 1) -> i32",
    "  b.size + size",
    "",
    "fn main()",
    "  for i in 0..3",
    "    print(i)",
    "  for i in 0..2",
    "    let size = area(i)",
    "    print(size)",
    "  print(grow(Box(size: 2), size: 5))",
    "",
  ].join("\n");
  const change = async (text) => {
    const done = nextNote("textDocument/publishDiagnostics", scopeUri);
    send({ method: "textDocument/didChange", params: { textDocument: { uri: scopeUri, version: 2 }, contentChanges: [{ text }] } });
    return (await done).diagnostics;
  };
  const scopeReady = nextNote("textDocument/publishDiagnostics", scopeUri);
  send({ method: "textDocument/didOpen", params: { textDocument: { uri: scopeUri, languageId: "indy", version: 1, text: scopeText } } });
  assert.deepEqual((await scopeReady).diagnostics, []);
  const inScope = (method, line, character, more) => request(`textDocument/${method}`, { textDocument: { uri: scopeUri }, position: { line, character }, ...more });
  const renamed = async (line, character, newName) => spots((await inScope("rename", line, character, { newName })).changes[scopeUri]);
  assert.deepEqual(await renamed(9, 6, "k"), [[9, 6], [10, 10]]);
  assert.deepEqual(await renamed(12, 8, "n"), [[12, 8], [13, 10]]);
  assert.deepEqual(await renamed(5, 16, "step"), [[5, 16], [6, 11], [14, 27]]);
  assert.equal(await inScope("rename", 12, 8, { newName: "i" }), undefined, "i is taken there");
  const both = await inScope("rename", 12, 16, { newName: "square" });
  assert.deepEqual(spots(both.changes[scopeUri]), [[0, 19], [12, 15]]);
  assert.deepEqual(spots(both.changes[pathToFileURL(shapes).href]), [[1, 7]]);
  const [declared] = await inScope("definition", 12, 16);
  assert.equal(declared.uri, pathToFileURL(shapes).href);
  const named = await inScope("signatureHelp", 14, 32);
  assert.equal(named.activeParameter, 1);
  // Completion offers the locals in scope, and still does on a broken line.
  const offered = async (line, character) => new Map((await inScope("completion", line, character)).map((i) => [i.label, i.detail]));
  assert.equal((await offered(13, 4)).get("size"), "i32");
  assert(!(await offered(10, 4)).has("size"));
  // With `import *` the names are found too; .size is Box's field.
  const all = await change(scopeText.replace("import area", "import *").replace("    print(i)", "    print([Box(size: i)].map(.size))"));
  assert.deepEqual(all, []);
  assert.equal((await inScope("definition", 12, 16))[0].uri, pathToFileURL(shapes).href);
  assert.match((await inScope("hover", 10, 31)).contents.value, /size: i32/);
  assert.deepEqual((await inScope("references", 3, 3)).filter((r) => r.uri === scopeUri).map((r) => [r.range.start.line, r.range.start.character]).sort((a, b) => a[0] - b[0] || a[1] - b[1]), [[3, 2], [6, 4], [10, 15], [10, 30], [14, 17]]);
  const errors = await change(scopeText.replace("    print(size)", "    print(size +"));
  assert.equal(errors.length, 1);
  assert.equal((await offered(13, 17)).get("size"), "i32");
  assert.equal(await inScope("rename", 9, 6, { newName: "k" }), undefined, "not with a syntax error");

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

  // What is built in is known too: functions, types, and an array's, a
  // slice's and an Option's members.
  const more = `import game
module shapes
  pub fn side(n: i32) -> i32 => n
  pub fn area(n: i32) -> i32 => side(n) * n
enum Shape
  # Round.
  Circle(radius: f64)
  Dot
memory 1
memory scratch 1
struct A
  n: i32
fn A.scale(self, by: i32) -> i32 => self.n * by
struct B
  n: i32
fn B.scale(self, by: f64) -> f64 => by
fn show(s: Shape) -> f64
  match s
    Circle(r) => r
    Dot => 0.0
fn main()
  let xs = [3, 1]
  let part = arena_f32(4)
  let some = Some(1)
  let b = B(1)
  for i in 0..min(2, xs.len)
    print(xs.map(fn(x) => x + i))
  print(part.len + scratch.load_i32(0))
  print(some.unwrap_or(0) + i32(game.clamp(1.0, 0.0, 1.0)))
  print(b.scale(2.0))
`;
  const moreUri = pathToFileURL(join(dir, "more.indy")).href;
  send({ method: "textDocument/didOpen", params: { textDocument: { uri: moreUri, languageId: "indy", version: 1, text: more } } });
  const lines = more.split("\n");
  // Where a part of a line is written, a number of characters into it.
  const spotOf = (code, plus = 0) => {
    const line = lines.findIndex((l) => l.includes(code));
    return { line, character: lines[line].indexOf(code) + plus };
  };
  const askMore = (method, code, plus) => request(`textDocument/${method}`, { textDocument: { uri: moreUri }, position: spotOf(code, plus) });
  const hoverMore = async (code, plus) => (await askMore("hover", code, plus))?.contents.value ?? "";
  // A program's own names come before the built-in ones, and hide them.
  {
    const uri = pathToFileURL(join(dir, "own.indy")).href;
    const text = "fn area_of(r: f64) -> f64 => r\n\nfn clamp(x: i32) -> i32 => x\n\nfn main()\n  ar";
    send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "indy", version: 1, text } } });
    const own = await request("textDocument/completion", { textDocument: { uri }, position: { line: 5, character: 4 } });
    const at = (name) => own.find((i) => i.label === name);
    assert.ok(at("area_of").sortText < at("arena_i32").sortText, "own names first");
    assert.match(at("clamp").detail, /x: i32/);
  }
  // The parameters of a function kept in a local, in the lambda and after it.
  {
    const uri = pathToFileURL(join(dir, "kept.indy")).href;
    const text = "fn go(f: fn(i32, bool) -> i32) -> i32 => f(1, true)\n\nfn main()\n  let visit = fn(at: i32, deep: bool) -> i32\n    if deep then visit(at, false) else at\n  print(go(visit) + visit(3, true))\n";
    send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "indy", version: 1, text } } });
    const sig = async (line, character) => (await request("textDocument/signatureHelp", { textDocument: { uri }, position: { line, character } })).signatures[0].label;
    assert.equal(await sig(4, 27), "visit(at: i32, deep: bool) -> i32");
    assert.equal(await sig(5, 26), "visit(at: i32, deep: bool) -> i32");
    assert.equal(await sig(0, 45), "f(i32, bool) -> i32");
  }
  // A module's own function in a call, its struct's members after a dot, a
  // rename the language would misread, and names after the text has changed.
  {
    const uri = pathToFileURL(join(dir, "inside.indy")).href;
    const text = (local) => `module geo\n  pub struct Dot\n    x: i32\n  pub fn Dot.grow(self, by: i32) -> i32 => self.x + by\n  pub fn make(at: i32) -> Dot => Dot(at)\n\nstruct Other\n  size: i32\n\nfn main()\n  let ${local} = geo.make(3)\n  print(${local}.grow(1))\n`;
    send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "indy", version: 1, text: text("one") } } });
    const at = (method, line, character, more = {}) => request(`textDocument/${method}`, { textDocument: { uri }, position: { line, character }, ...more });
    const call = await at("signatureHelp", 10, 21);
    assert.match(call.signatures[0].label, /make\(at: i32\)/);
    const members = (await at("completion", 11, 12)).map((i) => i.label);
    assert.ok(members.includes("grow") && members.includes("x") && !members.includes("size"), members.join());
    assert.equal(await at("rename", 3, 14, { newName: "add" }), undefined, "add is what + calls");
    assert.notEqual(await at("rename", 3, 14, { newName: "rise" }), undefined);
    assert.equal(Object.values((await at("rename", 10, 7, { newName: "dot" })).changes)[0].length, 2);
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: text("another") }] } });
    assert.equal(Object.values((await at("rename", 10, 7, { newName: "dot" })).changes)[0][0].range.end.character, 13);
  }
  const given = async (code, plus) => (await askMore("completion", code, plus)).map((i) => i.label);
  assert.match(await hoverMore("min(2", 1), /fn min/, "a name after .. is no member");
  assert.match(await hoverMore("i32) -> i32 => n", 1), /32 bits/);
  assert.match(await hoverMore("arena_f32", 1), /fn arena_f32\(length: i32\) -> slice_f32/);
  assert.match(await hoverMore("Circle(radius", 1), /Shape\.Circle\(radius: f64\)[^]*Round\./);
  assert.match(await hoverMore("side(n) *", 1), /fn side/);
  assert.match(await hoverMore("scratch.load", 1), /memory scratch 1/);
  assert.match(await hoverMore("import game", 8), /import game/);
  assert.match(await hoverMore("game.clamp", 6), /fn clamp/);
  const inArray = await given("xs.map", 3);
  for (const name of ["len", "to_list", "map", "sort"]) assert(inArray.includes(name), `an array has ${name}`);
  assert(!inArray.includes("push") && !inArray.includes("scale"));
  assert.deepEqual((await given("part.len", 5)).sort(), ["len", "offset", "sub"]);
  assert((await given("some.unwrap", 5)).includes("unwrap_or"));
  const anywhere = await given("let part", 11);
  for (const name of ["arena_f32", "f32x4_add", "scratch", "Circle", "xs"]) assert(anywhere.includes(name), `${name} is offered`);
  assert((await given("side(n) *", 0)).includes("side"), "a module's own name, without it");
  assert.equal((await askMore("signatureHelp", "scale(2.0", 6)).signatures[0].label, "fn B.scale(self, by: f64) -> f64");
  assert.equal((await askMore("signatureHelp", "arena_f32(4", 10)).signatures[0].label, "fn arena_f32(length: i32) -> slice_f32");
  assert.match((await askMore("signatureHelp", "Circle(radius", 8)).signatures[0].label, /radius: f64/);
  // With the file broken, the method is found by the type of the value.
  const halfDone = more.replace("print(b.scale(2.0))", "print(b.scale(");
  send({ method: "textDocument/didChange", params: { textDocument: { uri: moreUri, version: 2 }, contentChanges: [{ text: halfDone }] } });
  assert.match((await askMore("signatureHelp", "scale(2.0", 6)).signatures[0].label, /by: f64/);
  assert.equal(await askMore("hover", "import game", 6), null, "nothing to say of a keyword");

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

  // A mistake in a function hides the types of nothing after it.
  const partUri = pathToFileURL(join(dir, "part.indy")).href;
  const part = "fn main()\n  let a = 1\n  print(a)\n  let b = [a].to_list()\n  print(b.len)\n";
  const typesAfter = async (method, text) => {
    const done = nextNote("textDocument/publishDiagnostics", partUri);
    send({ method: `textDocument/${method}`, params: { textDocument: { uri: partUri, languageId: "indy", version: 1, text }, contentChanges: [{ text }] } });
    const { diagnostics } = await done;
    const at = await request("textDocument/inlayHint", { textDocument: { uri: partUri }, range: { start: { line: 0, character: 0 }, end: { line: 20, character: 0 } } });
    return [diagnostics.length, ...at.map((h) => `${h.position.line}${h.label}`).sort()];
  };
  assert.deepEqual(await typesAfter("didOpen", part), [0, "1: i32", "3: List[i32]"]);
  assert.deepEqual(await typesAfter("didChange", part.replace("print(a)", "print(q)\n")), [1, "1: i32", "4: List[i32]"]);
  assert.deepEqual(await typesAfter("didChange", part.replace("print(a)", "print(a")), [1, "1: i32", "3: List[i32]"]);

  // A let in a generic function has a type for each it is used with.
  const several = "fn twice[T](x: T) -> T[]\n  let y = x\n  [y, y]\n\nfn main()\n  print(twice(1))\n  print(twice(\"a\"))\n";
  assert.deepEqual(await typesAfter("didChange", several), [0]);
  assert.match((await request("textDocument/hover", { textDocument: { uri: partUri }, position: { line: 1, character: 6 } })).contents.value, /y: (i32 or string|string or i32)/);
  assert.deepEqual(await typesAfter("didChange", several.replace('  print(twice("a"))\n', "  print(twice(2))\n")), [0, "1: i32"]);

  // What a value has: what its type parameter asks for, what an interface
  // gives it, and the fields that every variant of its enum has.
  const kinds = `interface Shape
  # How big it is.
  fn area(self) -> f64
  fn name(self) -> string => "shape"

struct Square
  # How wide it is.
  width: f64

fn Square.area(self) -> f64 => self.width * self.width

enum Item
  Book(pages: i32, label: string)
  Pen(label: string)

fn show[T: Shape](a, b: T) -> f64
  print(b.name())
  a.area()

fn main()
  let s = Square(2.0)
  print(s.width)
  let i = Item.Pen(label: "a")
  print(i.label)
  print(show(s, s))
`;
  const kindLines = kinds.split("\n");
  assert.deepEqual((await typesAfter("didChange", kinds))[0], 0);
  const askKinds = (method, text, more = {}) => {
    const line = kindLines.findIndex((l) => l.includes(text));
    return request(`textDocument/${method}`, { textDocument: { uri: partUri }, position: { line, character: kindLines[line].indexOf(text) + 2 }, ...more });
  };
  const offeredAt = async (text) => (await askKinds("completion", text)).map((c) => c.label).sort().join(" ");
  assert.equal(await offeredAt("b.name"), "area name");
  assert.equal(await offeredAt("s.width)"), "area name width");
  assert.equal(await offeredAt("i.label"), "label");
  assert.match((await askKinds("hover", "s.width)")).contents.value, /width: f64[^]*How wide it is/);
  assert.equal((await askKinds("definition", "i.label")).length, 2, "one for each variant");
  assert.equal((await askKinds("rename", "i.label", { newName: "title" })).changes[partUri].length, 4);

  // After a dot, whatever stands before it, and whatever is not written yet.
  const before = `module bank
  pub enum Coin
    Gold
    Tin
  pub struct Purse
    coins: List[Coin]
    _key: i32 = 0
  fn hidden() -> i32 => 1
type C = bank.Coin
struct P
  name: string
  age: i32
fn P.hi(self) -> string => self.name
fn wants(a: P, b: i32) -> i32 => a.age + b
fn main()
  let ps: List[P] = [P("a", 1)]
`;
  let members;
  const typing = new IndyLanguageServer((m) => (members = m.result), diskFiles);
  typing.scheduleCheck = () => {};
  const dotted = (typed) => {
    const doc = { uri: "file:///dotted.indy" };
    const text = `${before}  ${typed.replace("|", "")}\n  print(1)\n`;
    const upTo = `${before}  ${typed.slice(0, typed.indexOf("|"))}`.split("\n");
    typing.handle({ method: "textDocument/didOpen", params: { textDocument: { ...doc, text } } });
    typing.handle({ id: 1, method: "textDocument/completion", params: { textDocument: doc, position: { line: upTo.length - 1, character: upTo.at(-1).length } } });
    return members.map((c) => c.label).sort().join(" ");
  };
  for (const typed of ["ps[0].|", "let q = ps\n    .filter(fn(p) => p.age > 1)\n    .get(0)\n    .|", "if ps[0].|", "print(ps[0].na|", "wants(ps[0].|", "let q = ps.map(fn(p) => p.|", "ps.each(fn(p)\n    p.|\n  )", 'print("\\{ps[0].|', "for i in 0..ps[0].|", "match ps[0].|"]) {
    assert.equal(dotted(typed), "age hi name", typed);
  }
  assert.equal(dotted("let t = (1, ps).|"), "0 1");
  assert.equal(dotted("let c = bank.Coin.|"), "Gold Tin all");
  assert.equal(dotted("let c = C.|"), "Gold Tin all");
  assert.equal(dotted("let c = bank.|"), "Coin Purse", "what is not pub is not offered");
  assert.equal(dotted("bank.Purse([]).|"), "coins", "nor is a private field");
  assert.equal(dotted("let c = u32.|"), "MAX MIN");
  assert.match(dotted("let c = ps[0].name.|"), /\blen\b.*\bsplit\b/);
  assert.match(dotted("let c = ps.find(fn(p) => p.age > 1).|"), /\bunwrap\b/);

  // At every name the examples use, hover has an answer and completion
  // offers that name.
  const missing = [];
  const lab = join(root, "examples/lab");
  const contextual = new Set(["then", "by", "is", "self", "test", "inline", "async", "_"]);
  readdirSync(lab).filter((f) => f.endsWith(".indy")).forEach((file, nth) => {
    const text = readFileSync(join(lab, file), "utf8");
    const at = pathToFileURL(join(lab, file)).href;
    let answer;
    const inside = new IndyLanguageServer((m) => (answer = m.result), diskFiles);
    inside.handle({ method: "textDocument/didOpen", params: { textDocument: { uri: at, text } } });
    const declared = new Set([...locals(text).bindings.map((b) => String(b.at[0])), ...inside.index(at).filter((s) => s.uri === at).map((s) => `${s.line},${s.col}`)]);
    namesIn(text).forEach((t, i) => {
      // A third of them, others in each file: all take ten seconds.
      if ((i + nth) % 3 || contextual.has(t.name) || declared.has(`${t.line},${t.col}`) || / fn $/.test(text.split("\n")[t.line - 1].slice(0, t.col - 1))) return;
      const ask = (method, character) => {
        inside.handle({ id: 1, method: `textDocument/${method}`, params: { textDocument: { uri: at }, position: { line: t.line - 1, character } } });
        return answer;
      };
      if (!ask("hover", t.col)) missing.push(`${file}:${t.line}:${t.col} hover says nothing of ${t.name}`);
      if (!ask("completion", t.col - 1 + t.name.length).some((c) => c.label === t.name)) missing.push(`${file}:${t.line}:${t.col} ${t.name} is not offered`);
    });
  });
  assert.deepEqual(missing, []);

  await request("shutdown", null);
  console.log("all language server checks passed");
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
