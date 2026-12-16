#!/usr/bin/env node
/**
 * Times the formatter ported to Indy (selfhost/format.indy, with its lexer)
 * against src/compiler/format.js, on every .indy file in the repository
 * that lexes, joined into one source and written without the spaces after
 * commas and around operators, so there is something to put back.
 *
 *   cold: a new Node process loads the formatter (format.js, or a prebuilt
 *         format.wasm with the runtime) and formats the source once.
 *   warm: the best of many runs in one process.
 *
 *   node scripts/bench_format.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const [mode, kind, input, wasm] = process.argv.slice(2);

if (mode === "--child") {
  // One timed run in a fresh process: loading, then formatting.
  const source = readFileSync(input, "utf8");
  const t0 = performance.now();
  let text;
  let t1;
  if (kind === "js") {
    const { formatIndy } = await import(join(root, "src/compiler/format.js"));
    t1 = performance.now();
    text = formatIndy(source);
  } else {
    const { instantiateIndy } = await import(join(root, "src/host.js"));
    const bytes = readFileSync(wasm);
    const { exports } = await instantiateIndy(bytes, () => {}, JSON.parse(readFileSync(wasm + ".env", "utf8")));
    t1 = performance.now();
    text = exports.format_text(source);
  }
  const t2 = performance.now();
  console.log(JSON.stringify({ load: t1 - t0, parse: t2 - t1, count: text.length }));
  process.exit(0);
}

const { instantiateIndy } = await import("../src/indy.js");
const { lex } = await import("../src/compiler/lexer.js");
const { formatIndy } = await import("../src/compiler/format.js");
const { indyFiles, compileSelfhost } = await import("./test_selfhost.mjs");

const dir = mkdtempSync(join(tmpdir(), "indy-format-"));
// The files that lex: some tests are meant not to.
const lexes = (text) => {
  try {
    lex(text);
    return true;
  } catch {
    return false;
  }
};
const source = indyFiles()
  .map((f) => readFileSync(join(root, f), "utf8"))
  .filter(lexes)
  .join("\n")
  .replace(/, /g, ",")
  .replace(/ (\+|\*|==|=) /g, "$1");
const sourceFile = join(dir, "all.indy");
writeFileSync(sourceFile, source);
const built = compileSelfhost("fmt_main.indy");
const wasmFile = join(dir, "format.wasm");
writeFileSync(wasmFile, built.bytes);
writeFileSync(wasmFile + ".env", JSON.stringify(built.neededEnv));
console.log(`source: ${(source.length / 1024).toFixed(0)} KB, ${source.split("\n").length} lines; format.wasm: ${(built.bytes.length / 1024).toFixed(1)} KB`);

const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
const cold = (k) => {
  const runs = [];
  for (let r = 0; r < 7; r++) runs.push(JSON.parse(execFileSync(process.execPath, [new URL(import.meta.url).pathname, "--child", k, sourceFile, wasmFile], { encoding: "utf8" })));
  return { load: median(runs.map((r) => r.load)), parse: median(runs.map((r) => r.parse)), count: runs[0].count };
};
const js = cold("js");
const indy = cold("indy");
if (js.count !== indy.count) throw new Error(`the formatted texts differ: ${js.count} and ${indy.count} characters`);
const row = (name, c) => console.log(`${name.padEnd(12)} load ${c.load.toFixed(1).padStart(6)} ms   first format ${c.parse.toFixed(1).padStart(6)} ms   together ${(c.load + c.parse).toFixed(1).padStart(6)} ms`);
console.log("cold, median of 7 processes:");
row("format.js", js);
row("format.indy", indy);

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
if (exports.format_text(source) !== formatIndy(source)) throw new Error("the formatted texts differ");
const warmJs = best(() => formatIndy(source));
const warmIndy = best(() => exports.format_text(source));
console.log("warm, best of 20 runs:");
console.log(`${"format.js".padEnd(12)} ${warmJs.toFixed(1).padStart(6)} ms`);
console.log(`${"format.indy".padEnd(12)} ${warmIndy.toFixed(1).padStart(6)} ms`);
