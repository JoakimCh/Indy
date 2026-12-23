#!/usr/bin/env node
/**
 * Checks what the compiler tells an editor of a file's local names: every
 * local, label and type parameter of each test, example and compiler file is
 * given a new name everywhere it is written, all at once, and the file must
 * still compile to the same bytes.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { compile, locals, callBefore, parameterRanges } from "../src/compiler/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The text with each edit's { line, col, from, to } made. */
function replaced(text, edits) {
  const lines = text.split("\n");
  edits.sort((a, b) => b.line - a.line || b.col - a.col);
  for (const { line, col, from, to } of edits) {
    const l = lines[line - 1];
    assert.equal(l.slice(col - 1, col - 1 + from.length), from, `${line}:${col} is ${from}`);
    lines[line - 1] = l.slice(0, col - 1) + to + l.slice(col - 1 + from.length);
  }
  return lines.join("\n");
}

function files(dir) {
  return readdirSync(join(root, dir), { recursive: true }).filter((f) => f.endsWith(".indy") && !f.includes("files_")).map((f) => join(root, dir, f));
}

const build = (text, file) => compile(text, { file, readFile: (p) => readFileSync(p, "utf8"), tests: true, optimize: false }).bytes;
let renamed = 0;
let checked = 0;
const wrong = [];
for (const file of [...files("tests/lang"), ...files("examples"), join(root, "selfhost/parser.indy"), join(root, "selfhost/optimize.indy"), join(root, "selfhost/check_expr.indy"), join(root, "selfhost/scopes.indy")]) {
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  let before;
  try {
    before = build(text, file);
  } catch {
    continue;
  }
  const { complete, bindings } = locals(text);
  assert(complete, file);
  // Two bindings never claim one place.
  const places = bindings.flatMap((b) => b.at.map(String));
  if (new Set(places).size !== places.length) wrong.push(`${file}: a name with two bindings`);
  const edits = bindings.flatMap((b, i) => (b.name === "self" ? [] : b.at.map(([line, col]) => ({ line, col, from: b.name, to: `${b.kind === "type" ? "Zz" : "zz"}${i}q` }))));
  renamed += edits.length;
  checked++;
  try {
    const after = build(replaced(text, edits), file);
    // There the variables share names on purpose, and a name that a lambda uses
    // puts all of that name in boxes.
    if (!file.endsWith("inline_names.indy") && Buffer.compare(Buffer.from(before), Buffer.from(after))) wrong.push(`${file}: other bytes`);
  } catch (e) {
    wrong.push(`${file}: ${e.message.split("\n").slice(0, 3).join(" | ")}`);
  }
}
if (wrong.length) {
  console.error(wrong.join("\n"));
  process.exit(1);
}

// Two variables of one name in one function are two.
const two = locals("fn main()\n  for i in 0..3\n    print(i)\n  for i in 0..2\n    print(\"\\{i}\")\n");
assert.deepEqual(two.bindings.map((b) => [b.at, b.until]), [[[[2, 7], [3, 11]], 3], [[[4, 7], [5, 14]], two.bindings[1].until]]);

// The call before the cursor.
const call = (text) => {
  const c = callBefore(text);
  return c && [c.qualifier, c.name, c.argument, c.label];
};
assert.deepEqual(call("fn main()\n  f(1, g(2), "), [null, "f", 2, ""]);
assert.deepEqual(call("fn main()\n  let x = xs.map[i32]("), ["xs", "map", 0, ""]);
assert.deepEqual(call("fn main()\n  f([1, 2, "), [null, "f", 0, ""]);
assert.deepEqual(call("fn main()\n  f(1, size: "), [null, "f", 1, "size"]);
assert.deepEqual(call("fn main()\n  print(\"\\{area(3, "), [null, "area", 1, ""]);
assert.deepEqual(call("fn main()\n  f(\"a, b"), [null, "f", 0, ""]);
assert.equal(call("fn f(a: i32, "), null);
assert.equal(call("fn main()\n  f(1)\n  "), null);
assert.equal(call("fn main()\n  xs.each(fn(x)\n    "), null);
const sig = "fn f(a: i32, g: fn(i32, i32) -> i32, c: List[(i32, i32)]) -> bool";
assert.deepEqual(parameterRanges(sig).map(([a, b]) => sig.slice(a, b)), ["a: i32", "g: fn(i32, i32) -> i32", "c: List[(i32, i32)]"]);

console.log(`${renamed} places of local names renamed in ${checked} files: the same bytes`);
