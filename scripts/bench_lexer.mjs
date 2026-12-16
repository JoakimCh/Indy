#!/usr/bin/env node
/**
 * Times the lexer ported to Indy (selfhost/lexer.indy) against
 * src/compiler/lexer.js, on every .indy file in the repository joined into
 * one source.
 *
 *   cold: a new Node process loads the lexer (lexer.js, or a prebuilt
 *         lexer.wasm with the runtime) and lexes the source once.
 *   warm: the best of many runs in one process.
 *
 *   node scripts/bench_lexer.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const [mode, kind, input, wasm] = process.argv.slice(2);

if (mode === "--child") {
  // One timed run in a fresh process: loading, then lexing.
  const source = readFileSync(input, "utf8");
  const t0 = performance.now();
  let count;
  if (kind === "js") {
    const { lex } = await import(join(root, "src/compiler/lexer.js"));
    const t1 = performance.now();
    count = lex(source).length;
    const t2 = performance.now();
    console.log(JSON.stringify({ load: t1 - t0, lex: t2 - t1, count }));
  } else {
    const { instantiateIndy } = await import(join(root, "src/host.js"));
    const bytes = readFileSync(wasm);
    const { exports } = await instantiateIndy(bytes, () => {}, JSON.parse(readFileSync(wasm + ".env", "utf8")));
    const t1 = performance.now();
    count = exports.lex_text(source);
    const t2 = performance.now();
    console.log(JSON.stringify({ load: t1 - t0, lex: t2 - t1, count }));
  }
  process.exit(0);
}

const { compile, instantiateIndy } = await import("../src/indy.js");
const { lex } = await import("../src/compiler/lexer.js");
const { indyFiles } = await import("./test_selfhost.mjs");

const dir = mkdtempSync(join(tmpdir(), "indy-lexer-"));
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
  .join("\n");
const sourceFile = join(dir, "all.indy");
writeFileSync(sourceFile, source);
const built = compile(readFileSync(join(root, "selfhost/lexer.indy"), "utf8"), { optimize: true });
const wasmFile = join(dir, "lexer.wasm");
writeFileSync(wasmFile, built.bytes);
writeFileSync(wasmFile + ".env", JSON.stringify(built.neededEnv));
console.log(`source: ${(source.length / 1024).toFixed(0)} KB, ${lex(source).length} tokens; lexer.wasm: ${(built.bytes.length / 1024).toFixed(1)} KB`);

const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
const cold = (k) => {
  const runs = [];
  for (let r = 0; r < 7; r++) runs.push(JSON.parse(execFileSync(process.execPath, [new URL(import.meta.url).pathname, "--child", k, sourceFile, wasmFile], { encoding: "utf8" })));
  return { load: median(runs.map((r) => r.load)), lex: median(runs.map((r) => r.lex)), count: runs[0].count };
};
const js = cold("js");
const indy = cold("indy");
if (js.count !== indy.count) throw new Error(`token counts differ: ${js.count} and ${indy.count}`);
const row = (name, c) => console.log(`${name.padEnd(12)} load ${c.load.toFixed(1).padStart(6)} ms   first lex ${c.lex.toFixed(1).padStart(6)} ms   together ${(c.load + c.lex).toFixed(1).padStart(6)} ms`);
console.log("cold, median of 7 processes:");
row("lexer.js", js);
row("lexer.indy", indy);

const { exports } = await instantiateIndy(built.bytes, () => {}, built.neededEnv);
const best = (f) => {
  let min = Infinity;
  for (let r = 0; r < 40; r++) {
    const t = performance.now();
    f();
    min = Math.min(min, performance.now() - t);
  }
  return min;
};
const warmJs = best(() => lex(source));
const warmIndy = best(() => exports.lex_text(source));
console.log("warm, best of 40 runs:");
console.log(`${"lexer.js".padEnd(12)} ${warmJs.toFixed(1).padStart(6)} ms`);
console.log(`${"lexer.indy".padEnd(12)} ${warmIndy.toFixed(1).padStart(6)} ms`);
