#!/usr/bin/env node
/**
 * How long the compiler takes: every language test, lab example, and
 * comparison program, compiled with optimization, three times after a warm-up.
 * Prints the time for one pass over all of them and the slowest files.
 *
 *   node scripts/bench_compile.mjs
 *   node --cpu-prof scripts/bench_compile.mjs    (to see where the time goes)
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "../src/compiler/compile.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = ["tests/lang", "examples/lab", "tests/compare"].flatMap((d) =>
  readdirSync(join(root, d)).filter((f) => f.endsWith(".indy")).map((f) => join(root, d, f)));
const options = (file) => ({ file, readFile: (p) => readFileSync(p, "utf8"), optimize: true });
const sources = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));
const once = (file) => {
  try {
    compile(sources.get(file), options(file));
  } catch {
    // A file that needs a host or does not compile alone is timed all the same.
  }
};
for (const file of files) once(file);

const rounds = 3;
const each = new Map();
const start = performance.now();
for (let round = 0; round < rounds; round++) {
  for (const file of files) {
    const t = performance.now();
    once(file);
    each.set(file, (each.get(file) ?? 0) + (performance.now() - t) / rounds);
  }
}
const pass = (performance.now() - start) / rounds;
console.log(`${files.length} files: ${pass.toFixed(0)} ms a pass, ${(pass / files.length).toFixed(1)} ms a file`);
for (const [file, ms] of [...each].sort((a, b) => b[1] - a[1]).slice(0, 5)) {
  console.log(`  ${ms.toFixed(1).padStart(6)} ms  ${relative(root, file)}`);
}
