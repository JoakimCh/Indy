#!/usr/bin/env node
/**
 * Every Indy file in the repository is as indy fmt writes it, except the
 * compile_fail tests, which are wrong on purpose, and files that start with
 * "# fmt: off".
 * The programs of tests/lang, indented otherwise, are the same programs once
 * formatted.
 *
 *   node scripts/test_format.mjs
 *   node scripts/indy.mjs fmt -w <file>    (to fix one it names)
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "../src/indy.js";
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
// What moves the lines: three times the indent, or lines that go on moved apart.
const ways = [(n) => n * 3, (n) => n && n * 2 + 1];
const program = (source) => {
  try {
    return Buffer.from(compile(source, { optimize: false }).bytes).toString("base64");
  } catch (error) {
    return error.message.replace(/^[\d:]+/, "");
  }
};
let moved = 0;
for (const path of indyFiles(join(root, "tests/lang"))) {
  const source = readFileSync(path, "utf8");
  if (source.includes('"""') || path.includes("files_")) continue;
  const wanted = program(source);
  for (const way of ways) {
    const other = source.replace(/^ +/gm, (s) => " ".repeat(way(s.length)));
    let got;
    try {
      got = format(other);
    } catch (error) {
      got = String(error.message);
    }
    if (program(got) !== wanted || format(got) !== got) {
      console.error(`${relative(root, path)}, indented otherwise, is another program once formatted:\n${got}`);
      process.exit(1);
    }
    moved++;
  }
}
// Not programs, but formatting them twice is formatting them once.
for (const odd of [". 0xf", ". .5", "- - 1", "a. 0b1", "x ? ?"]) {
  const once = format(odd);
  if (format(once) !== once) {
    console.error(`${JSON.stringify(odd)} formats to ${JSON.stringify(once)}, and that to ${JSON.stringify(format(once))}`);
    process.exit(1);
  }
}
console.log(`all ${count} Indy files are formatted, and ${moved} indented otherwise are the same programs once they are`);
