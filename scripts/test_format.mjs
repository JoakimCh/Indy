#!/usr/bin/env node
/**
 * Every Indy file in the repository is as indy fmt writes it, except the
 * compile_fail tests, which are wrong on purpose, and files that start with
 * "# fmt: off".
 *
 *   node scripts/test_format.mjs
 *   node scripts/indy.mjs fmt -w <file>    (to fix one it names)
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "../src/compiler/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// bootstrap/ holds a library kept as it was.
const skip = new Set(["node_modules", ".git", "compile_fail", "dist", "bootstrap"]);

function* indyFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* indyFiles(path);
    else if (entry.name.endsWith(".indy")) yield path;
  }
}

let count = 0;
const unformatted = [];
for (const path of indyFiles(root)) {
  count++;
  const source = readFileSync(path, "utf8");
  const formatted = format(source);
  if (formatted !== source) unformatted.push(relative(root, path));
  else if (format(formatted) !== formatted) unformatted.push(`${relative(root, path)} (formatting it twice differs)`);
}
if (unformatted.length) {
  console.error(`not formatted (run node scripts/indy.mjs fmt -w on them):\n  ${unformatted.join("\n  ")}`);
  process.exit(1);
}
// The ) after a block may stand anywhere before the block's lines; the
// formatter puts it under the line that opened the block.
const loose = "fn main()\n  each(fn(x)\n      print(x)\n    )\n";
if (format(loose) !== "fn main()\n  each(fn(x)\n    print(x)\n  )\n") {
  console.error(`a ) indented after a block is not put in its place:\n${format(loose)}`);
  process.exit(1);
}
console.log(`all ${count} Indy files are formatted`);
