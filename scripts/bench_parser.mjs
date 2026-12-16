#!/usr/bin/env node
/**
 * Times the parser ported to Indy (selfhost/parser.indy, with its lexer)
 * against src/compiler/parser.js, on every .indy file in the repository
 * that parses, joined into one source. Both lex and parse.
 *
 *   cold: a new Node process loads the parser (parser.js, or a prebuilt
 *         parser.wasm with the runtime) and parses the source once.
 *   warm: the best of many runs in one process.
 *
 *   node scripts/bench_parser.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const [mode, kind, input, wasm] = process.argv.slice(2);

if (mode === "--child") {
  // One timed run in a fresh process: loading, then parsing.
  const source = readFileSync(input, "utf8");
  const t0 = performance.now();
  let count;
  if (kind === "js") {
    const { parseSource } = await import(join(root, "src/compiler/parser.js"));
    const t1 = performance.now();
    const program = parseSource(source);
    count = program.funcs.length + program.structs.length;
    const t2 = performance.now();
    console.log(JSON.stringify({ load: t1 - t0, parse: t2 - t1, count }));
  } else {
    const { instantiateIndy } = await import(join(root, "src/host.js"));
    const bytes = readFileSync(wasm);
    const { exports } = await instantiateIndy(bytes, () => {}, JSON.parse(readFileSync(wasm + ".env", "utf8")));
    const t1 = performance.now();
    count = exports.parse_count(source);
    const t2 = performance.now();
    console.log(JSON.stringify({ load: t1 - t0, parse: t2 - t1, count }));
  }
  process.exit(0);
}

const { instantiateIndy } = await import("../src/indy.js");
const { parseSource } = await import("../src/compiler/parser.js");
const { indyFiles, compileSelfhost } = await import("./test_selfhost.mjs");

const dir = mkdtempSync(join(tmpdir(), "indy-parser-"));
// The files that parse: some tests are meant not to.
const parses = (text) => {
  try {
    parseSource(text);
    return true;
  } catch {
    return false;
  }
};
// A program has one main memory, so the memory lines are left out.
const source = indyFiles()
  .map((f) => readFileSync(join(root, f), "utf8"))
  .filter(parses)
  .map((text) => text.replace(/^memory(64)? .*$/gm, ""))
  .join("\n");
const sourceFile = join(dir, "all.indy");
writeFileSync(sourceFile, source);
const built = compileSelfhost("parse_main.indy");
const wasmFile = join(dir, "parser.wasm");
writeFileSync(wasmFile, built.bytes);
writeFileSync(wasmFile + ".env", JSON.stringify(built.neededEnv));
const program = parseSource(source);
console.log(`source: ${(source.length / 1024).toFixed(0)} KB, ${program.funcs.length} functions; parser.wasm: ${(built.bytes.length / 1024).toFixed(1)} KB`);

const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
const cold = (k) => {
  const runs = [];
  for (let r = 0; r < 7; r++) runs.push(JSON.parse(execFileSync(process.execPath, [new URL(import.meta.url).pathname, "--child", k, sourceFile, wasmFile], { encoding: "utf8" })));
  return { load: median(runs.map((r) => r.load)), parse: median(runs.map((r) => r.parse)), count: runs[0].count };
};
const js = cold("js");
const indy = cold("indy");
if (js.count !== indy.count) throw new Error(`item counts differ: ${js.count} and ${indy.count}`);
const row = (name, c) => console.log(`${name.padEnd(12)} load ${c.load.toFixed(1).padStart(6)} ms   first parse ${c.parse.toFixed(1).padStart(6)} ms   together ${(c.load + c.parse).toFixed(1).padStart(6)} ms`);
console.log("cold, median of 7 processes:");
row("parser.js", js);
row("parser.indy", indy);

const { exports } = await instantiateIndy(built.bytes, () => {}, built.neededEnv);
const best = (f) => {
  let min = Infinity;
  for (let r = 0; r < 20; r++) {
    const t = performance.now();
    f();
    min = Math.min(min, performance.now() - t);
  }
  return min;
};
const warmJs = best(() => parseSource(source));
const warmIndy = best(() => exports.parse_count(source));
console.log("warm, best of 20 runs:");
console.log(`${"parser.js".padEnd(12)} ${warmJs.toFixed(1).padStart(6)} ms`);
console.log(`${"parser.indy".padEnd(12)} ${warmIndy.toFixed(1).padStart(6)} ms`);
