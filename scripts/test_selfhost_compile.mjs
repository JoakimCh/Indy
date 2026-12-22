#!/usr/bin/env node
/**
 * The compiler ported to Indy (selfhost/compile_main.indy) must make the
 * same module bytes as src/compiler/compile.js. Each test, example and selfhost file
 * is compiled by both and the bytes compared. A program the port cannot
 * compile yet ("not yet: ...") is counted as skipped. The programs written
 * inside the host and JSPI tests come too: they pass function values
 * across the JavaScript boundary and wait for promises.
 *
 *   node scripts/test_selfhost_compile.mjs [--strict] [--unoptimized | --size | --all] [files...]
 *
 * --all compares the three builds: optimized, unoptimized, and optimized
 * for size. --quick leaves out the selfhost files, the slowest to
 * compile; test_selfhost_build.mjs still compiles the compiler's whole
 * source. --fuzz N compares N programs of the differential fuzzer
 * (scripts/fuzz_program.mjs) instead, from seed 1 or --start S, and
 * --mutants N the crash fuzzer's changed programs (scripts/fuzz_mutate.mjs),
 * most of which stop with an error that both compilers must give alike.
 * --focus a,b weights the fuzzer's areas as test_fuzz.mjs does. --jobs N
 * splits the files between N processes; a run over every file uses up to 4.
 *
 * Besides the bytes, a build compares the source map's lines, the env
 * imports, the exports and the WAT text; a failed one, every error, with
 * its file.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { instantiateIndy } from "../src/indy.js";
import { indyEnv } from "../src/indy-runtime.js";
import { compile } from "../src/compiler/compile.js";
import { buildSourceMap } from "../src/compiler/source-map.js";
import { STD_SOURCE } from "../src/compiler/std.js";
import { ARENA_SOURCE } from "../src/compiler/arena.js";
import { memoryModuleSource } from "../src/compiler/memories.js";
import { compileSelfhost, indyFiles } from "./test_selfhost.mjs";
import { describeDifference } from "./wasm_diff.mjs";
import { Program, setFocus } from "./fuzz_program.mjs";
import { mutant } from "./fuzz_mutate.mjs";

const root = new URL("..", import.meta.url).pathname;
const libDir = join(root, "lib");

const readOrNull = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

const librarySource = (name) =>
  name === "$std" ? STD_SOURCE : name === "$arena" ? ARENA_SOURCE : memoryModuleSource(name.slice("$mem_".length));

// The stacks of the panics: a panic caught and raised again loses its own.
const panicStacks = new Map();
if (process.env.INDY_STACK) {
  const panic = indyEnv.__indy_panic;
  indyEnv.__indy_panic = (message) => {
    if (!panicStacks.has(message)) panicStacks.set(message, new Error(message).stack);
    return panic(message);
  };
}

export async function loadIndyCompiler() {
  // INDY_STACK=1 prints where the port stopped, with function names.
  const result = process.env.INDY_STACK
    ? compile(readFileSync(join(root, "selfhost/compile_main.indy"), "utf8"), { file: join(root, "selfhost/compile_main.indy"), debug: true, optimize: false, readFile: (p) => readFileSync(p, "utf8") })
    : compileSelfhost("compile_main.indy");
  return instantiateCompiler(result.bytes, result.neededEnv);
}

/** The Indy compiler's exports, from its module's bytes. */
export async function instantiateCompiler(bytes, neededEnv) {
  const { exports } = await instantiateIndy(bytes, process.env.INDY_PRINT ? (s) => console.log(s) : () => {}, neededEnv, { read_file: readOrNull, library_source: librarySource });
  return exports;
}

// What a module says besides its bytes, as text to compare: its source
// map's sources and mappings, its env imports, its exports and its WAT.
const extrasText = (map, env, exports, wat) => JSON.stringify([map.sources, map.mappings, env, exports, wat]);

// Every error of a failed compile, one per line, with its file.
const errorLine = (file, line, col, detail) => `${file ?? ""}:${line}:${col}: ${detail}`;

/**
 * The JS compiler's bytes and extras, or the text of its first error and
 * the list of them all.
 */
function jsCompile(source, file, optimize) {
  try {
    const result = compile(source, { file, optimize, readFile: (p) => readFileSync(p, "utf8") });
    return { bytes: result.bytes, funcs: result.ir.functions.map((f) => f.name), extras: extrasText(result.sourceMap, result.neededEnv, result.exports, result.wat) };
  } catch (e) {
    const first = e.errors?.[0] ?? e;
    if (first.detail === undefined) return { error: `crash ${e.message}` };
    const all = (e.errors ?? [e]).map((x) => (x.span ? errorLine(x.span.file, x.span.line, x.span.col, x.detail) : errorLine(x.file, x.line ?? 0, x.col ?? 0, x.detail))).join("\n");
    if (first.line !== undefined && !first.span) return { error: `error ${first.line}:${first.col}: ${first.detail}`, all };
    return { error: `error ${first.span?.line ?? 0}:${first.span?.col ?? 0}: ${first.detail}`, all };
  }
}

/** The Indy compiler's bytes for source, or the text of its first error. */
export function indyCompile(compiler, source, file, optimize) {
  let count;
  try {
    count = compiler.compile_program(source, file, false, libDir, optimize === "size" ? 2 : optimize ? 1 : 0, false, "");
  } catch (e) {
    if (process.env.INDY_STACK) console.log(panicStacks.get(e.message) ?? e.stack);
    return { error: `crash ${e.message}` };
  }
  if (count > 0) {
    const all = [];
    for (let i = 0; i < compiler.error_count(); i++) {
      all.push(errorLine(compiler.error_file(i) || undefined, compiler.error_line(i), compiler.error_col(i), compiler.error_message(i)));
    }
    return { error: `error ${compiler.error_line(0)}:${compiler.error_col(0)}: ${compiler.error_message(0)}`, all: all.join("\n") };
  }
  const n = compiler.byte_count();
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = compiler.byte_at(i);
  const lines = [];
  const names = [];
  for (let i = 0; i < compiler.mark_count(); i++) {
    const f = compiler.mark_file(i);
    lines.push({ offset: compiler.mark_offset(i), line: compiler.mark_line(i), col: compiler.mark_col(i), file: f < 0 ? undefined : (names[f] ??= compiler.mark_file_name(f)) });
  }
  const env = Array.from({ length: compiler.env_count() }, (_, i) => compiler.env_name(i));
  const exports = Array.from({ length: compiler.export_count() }, (_, i) => compiler.export_name(i));
  return { bytes, extras: extrasText(buildSourceMap(lines), env, exports, compiler.wat_text()) };
}

// The programs in a test script's template literals that declare an extern
// or exported function, as name#k entries.
function embeddedPrograms(script) {
  const text = readFileSync(join(root, script), "utf8");
  const out = [];
  for (const m of text.matchAll(/`([^`]*\b(?:extern|export) fn[^`]*)`/g)) {
    if (!m[1].includes("${")) out.push({ file: `${script}#${out.length}`, path: join(root, script), source: m[1].replace(/^\n/, "") + "\n" });
  }
  return out;
}

function firstDifference(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/**
 * Runs this script once per share of the files, side by side, and adds up
 * what the shares report. Exits 1 if any share fails.
 */
async function runShares(args, jobs) {
  const totals = [0, 0, 0, 0, 0];
  let failed = false;
  await Promise.all(Array.from({ length: jobs }, (_, i) => new Promise((done) => {
    const child = spawn(process.execPath, [process.argv[1], ...args, "--share", `${i}/${jobs}`], { stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => {
      const summary = output.match(/(\d+) same, (\d+) differ, (\d+) skipped, of (\d+) builds of (\d+) files\n$/);
      if (code !== 0 || !summary) failed = true;
      summary?.slice(1).forEach((n, k) => (totals[k] += Number(n)));
      process.stdout.write(summary ? output.slice(0, summary.index) : output);
      done();
    });
  })));
  const [same, differ, skipped, builds, files] = totals;
  console.log(`${same} same, ${differ} differ, ${skipped} skipped, of ${builds} builds of ${files} files`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const args = process.argv.slice(2);
  const strict = args.includes("--strict");
  const builds = args.includes("--all") ? [true, false, "size"] : [args.includes("--size") ? "size" : !args.includes("--unoptimized")];
  const buildName = (optimize) => (optimize === "size" ? " (size)" : optimize ? "" : " (unoptimized)");
  const verbose = args.includes("--verbose");
  const show = args.includes("--show");
  const valueOf = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const fuzz = Number(valueOf("--fuzz") ?? 0);
  const mutants = Number(valueOf("--mutants") ?? 0);
  const fuzzStart = Number(valueOf("--start") ?? 1);
  setFocus((valueOf("--focus") ?? "").split(",").filter(Boolean));
  const named = args.filter((a, i) => !a.startsWith("--") && !["--fuzz", "--mutants", "--start", "--focus", "--jobs", "--share"].includes(args[i - 1]));
  // Only the run over every file, selfhost's included, is long enough to split.
  const jobs = Number(valueOf("--jobs") ?? (named.length || fuzz || mutants || args.includes("--quick") ? 1 : Math.min(4, availableParallelism())));
  if (jobs > 1 && !args.includes("--share")) await runShares(args, jobs);
  const compiler = await loadIndyCompiler();
  const files = (named.length ? named : indyFiles(args.includes("--quick") ? ["tests", "examples"] : ["tests", "examples", "selfhost"])).map((file) => {
    const path = file.startsWith("/") ? file : join(root, file);
    return { file, path, source: readFileSync(path, "utf8") };
  });
  if (fuzz || mutants) {
    files.length = 0;
    for (let seed = fuzzStart; seed < fuzzStart + fuzz; seed++) {
      files.push({ file: `fuzz seed ${seed}`, path: join(root, `fuzz-${seed}.indy`), source: new Program(seed).build().indy });
    }
    for (let seed = fuzzStart; seed < fuzzStart + mutants; seed++) {
      const m = mutant(seed);
      files.push({ file: `mutant seed ${seed}`, path: m.path, source: m.mutant });
    }
  } else if (!named.length) files.push(...embeddedPrograms("scripts/test_host.mjs"), ...embeddedPrograms("scripts/test_jspi.mjs"));
  const [share, shares] = (valueOf("--share") ?? "0/1").split("/").map(Number);
  const chosen = files.filter((_, i) => i % shares === share);
  files.splice(0, files.length, ...chosen);
  let same = 0;
  let skipped = 0;
  let failed = 0;
  const reasons = new Map();
  for (const optimize of builds) for (const { file, path, source } of files) {
    const js = jsCompile(source, path, optimize);
    const indy = indyCompile(compiler, source, path, optimize);
    if (indy.error?.includes("not yet")) {
      skipped++;
      const why = indy.error.replace(/^error \d+:\d+: /, "");
      reasons.set(why, (reasons.get(why) ?? 0) + 1);
      if (verbose) console.log(`SKIP ${file}${buildName(optimize)}: ${why}`);
      continue;
    }
    if (js.error !== undefined || indy.error !== undefined) {
      if (js.error === indy.error && js.all === indy.all) {
        same++;
        continue;
      }
      failed++;
      if (js.error === indy.error) console.log(`FAIL ${file}${buildName(optimize)}: the errors after the first differ\n  compile.js:\n${js.all}\n  compile.indy:\n${indy.all}`);
      else console.log(`FAIL ${file}${buildName(optimize)}\n  compile.js:   ${js.error ?? "ok"}\n  compile.indy: ${indy.error ?? "ok"}`);
      continue;
    }
    const a = js.bytes;
    const b = indy.bytes;
    if (a.length === b.length && firstDifference(a, b) === a.length) {
      if (js.extras === indy.extras) {
        same++;
        continue;
      }
      failed++;
      console.log(`FAIL ${file}${buildName(optimize)}: the same bytes, but the source map, env imports, exports or WAT differ\n  compile.js:   ${js.extras.slice(0, 400)}\n  compile.indy: ${indy.extras.slice(0, 400)}`);
      continue;
    }
    failed++;
    const i = firstDifference(a, b);
    console.log(`FAIL ${file}${buildName(optimize)}: ${a.length} vs ${b.length} bytes, first difference at ${i}`);
    if (show) console.log(describeDifference(a, b, (f) => js.funcs[f]));
  }
  if (skipped) {
    const top = [...reasons].sort((x, y) => y[1] - x[1]).slice(0, 12);
    console.log(`skipped ${skipped}:`);
    for (const [why, n] of top) console.log(`  ${n}  ${why}`);
  }
  console.log(`${same} same, ${failed} differ, ${skipped} skipped, of ${files.length * builds.length} builds of ${files.length} files`);
  if (failed || (strict && skipped)) process.exit(1);
}
