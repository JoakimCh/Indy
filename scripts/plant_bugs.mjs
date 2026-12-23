#!/usr/bin/env node
/**
 * Tests the tests. It plants one small bug at a time in the compiler (drops a
 * condition, turns < into <=, leaves a statement out), builds that compiler in
 * memory, and compares what it makes of the fuzzers' programs and of tests/
 * with what the real one makes. A bug nothing notices is a place to look: it
 * may be harmless, as when it only makes code slower, or a check no test needs.
 *
 *   node scripts/plant_bugs.mjs                         (60 bugs, about 2 minutes)
 *   node scripts/plant_bugs.mjs --bugs 300 --seed 7     (more, and others)
 *   node scripts/plant_bugs.mjs --files unpack,narrow   (in some files of selfhost/)
 *   node scripts/plant_bugs.mjs --files std             (in the library)
 *   node scripts/plant_bugs.mjs --programs 300          (more fuzz programs for each)
 *
 * No file changes. For each bug nothing noticed it prints the line, and in how
 * many programs the code came out different but did the same.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { jobsFrom } from "./fuzz_pool.mjs";
import { compilerBytes } from "../src/compiler/build.js";
import { STD_SOURCE } from "../src/compiler/std.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const selfhost = join(root, "selfhost");
const read = (path) => readFileSync(path, "utf8");
// The library is a file too, by the name std.
const sourceOf = (file) => (file === "std" ? STD_SOURCE : read(join(selfhost, `${file}.indy`)));
const FILES = ["optimize", "cleanup", "unpack", "hoist", "share", "sink", "thread", "tail_calls", "const_fold", "lower", "fuse", "narrow", "emit_expr", "emit_stmt", "emit_loops", "emit_enums", "emit_memory", "emit_text", "check_match", "check_expr"];
const MODES = [true, false, "size"];
// A compiler with a bug may never finish.
const SILENCE_MS = 15000;

/** Every small bug a line of source could have: [what, the line with it]. */
function bugsIn(line) {
  const text = line.trim();
  if (!text || /^(#|from|import|(pub |export )*(fn|struct|enum|const|extern)\b)/.test(text) || /\b(err|fail|warn|panic)\(/.test(text)) return [];
  const bugs = [];
  const swap = (what, from, to) => from.test(line) && bugs.push([what, line.replace(from, to)]);
  if (/^(if|elif|return|while)\b/.test(text) && line.includes(" and ") && !line.includes(" and let ")) {
    const parts = line.split(" and ");
    parts.slice(1).forEach((_, k) => bugs.push(["a condition dropped", parts.filter((_, j) => j !== k + 1).join(" and ")]));
  }
  swap("not dropped", /\bnot (?!in)/, "");
  swap("== for !=", / != /, " == ");
  swap("!= for ==", / == /, " != ");
  swap("<= for <", / < /, " <= ");
  swap(">= for >", / > /, " >= ");
  swap("> for >=", / >= /, " > ");
  swap("true for false", /\breturn false$/, "return true");
  swap("false for true", /\breturn true$/, "return false");
  swap("one off", / [+-] 1\b/, "");
  if (/^[\w.[\]]+ = |^[\w.]+\(.*\)$/.test(text) && !/^(let|mut|return)\b/.test(text)) bugs.push(["a statement dropped", line.replace(text, "pass")]);
  return bugs;
}

if (isMainThread) {
  const { values } = parseArgs({ options: { bugs: { type: "string", default: "60" }, seed: { type: "string", default: "1" }, files: { type: "string" }, programs: { type: "string", default: "100" }, jobs: { type: "string" } } });
  let state = Number(values.seed);
  const below = (n) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return Math.floor(((state >>> 8) / 2 ** 24) * n);
  };
  // As many of each kind in each file as chance gives, however common it is.
  const groups = new Map();
  for (const file of values.files?.split(",") ?? FILES) {
    sourceOf(file).split("\n").forEach((line, at) => {
      for (const [what, changed] of bugsIn(line)) {
        const key = `${file} ${what}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ file, at, what, line, changed });
      }
    });
  }
  const bugs = [];
  while (bugs.length < Number(values.bugs) && groups.size) {
    const key = [...groups.keys()][below(groups.size)];
    const group = groups.get(key);
    bugs.push(group.splice(below(group.length), 1)[0]);
    if (!group.length) groups.delete(key);
  }
  const results = [];
  const queue = [...bugs];
  const lane = async () => {
    let worker;
    let heard;
    const start = () =>
      new Promise((ready) => {
        const own = (worker = new Worker(new URL(import.meta.url), { workerData: { programs: Number(values.programs) } }));
        heard = ready;
        own.on("message", (m) => own === worker && heard(m));
        own.on("error", (error) => own === worker && heard({ by: `crash: ${error.message}` }));
      });
    await start();
    for (let bug = queue.shift(); bug; bug = queue.shift()) {
      const result = await new Promise((done) => {
        let timer;
        const wait = () => {
          clearTimeout(timer);
          timer = setTimeout(() => done({ by: "it never finishes", restart: true }), SILENCE_MS);
        };
        heard = (m) => {
          if (m.busy) return wait();
          clearTimeout(timer);
          done({ ...m, restart: m.by?.startsWith("crash") });
        };
        wait();
        worker.postMessage(bug);
      });
      if (result.restart) {
        const old = worker;
        worker = null;
        await old.terminate();
        await start();
      }
      results.push({ ...bug, ...result });
    }
    const old = worker;
    worker = null;
    await old.terminate();
  };
  await Promise.all(Array.from({ length: Math.min(jobsFrom(values.jobs), bugs.length) }, lane));
  const built = results.filter((r) => !r.unbuilt);
  const missed = built.filter((r) => !r.by).sort((a, b) => b.changed - a.changed);
  for (const r of missed) console.log(`${r.file === "std" ? "the library" : `selfhost/${r.file}.indy`}:${r.at + 1}  ${r.what}; ${r.changed} programs came out different\n    ${r.line.trim()}`);
  console.log(`${built.length} bugs planted, ${built.length - missed.length} noticed, ${missed.length} not`);
} else {
  const { instantiateIndy, runMain } = await import("../src/indy.js");
  const real = await import("../src/compiler/index.js");
  const { loadCompiler } = await import("../src/compiler/compiler.js");
  const { Program } = await import("./fuzz_program.mjs");
  const { shortfall } = await import("./optimized_cases.mjs");
  const { structProgram } = await import("./fuzz_structs.mjs");
  const { loopProgram, loopResults } = await import("./fuzz_loops.mjs");
  const { disagreements } = await import("./fuzz_library.mjs");
  const { casesOf, programOf } = await import("./fuzz_wraps.mjs");
  const run = async ({ bytes, neededEnv }, loops) => {
    const lines = [];
    try {
      const print = (s) => {
        // Some struct programs would print for ever.
        if (lines.push(String(s)) > 3000) throw new Error("enough");
      };
      const instance = await instantiateIndy(bytes, print, neededEnv);
      if (loops) return loopResults(instance.exports).join("\n");
      runMain(instance);
    } catch (error) {
      lines.push(`stopped: ${error.message}`);
    }
    return lines.join("\n");
  };
  const sources = [];
  for (let seed = 1; seed <= workerData.programs; seed++) {
    sources.push({ name: `fuzz program ${seed}`, source: new Program(seed).build().indy, options: {} });
    sources.push({ name: `loop program ${seed}`, source: loopProgram(seed), options: {}, loops: true });
    if (seed % 2) sources.push({ name: `struct program ${seed}`, source: structProgram(seed), options: {} });
    if (seed % 4 === 1) sources.push({ name: `wrap program ${seed}`, source: programOf(casesOf(seed)), options: {} });
  }
  for (const dir of ["lang", "compile_fail"]) {
    for (const name of readdirSync(join(root, "tests", dir))) {
      // A program of several files is a folder with its main.indy.
      const file = join(root, "tests", dir, name, name.startsWith("files_") ? "main.indy" : "");
      if (file.endsWith(".indy")) sources.push({ name: `${dir}/${name}`, source: read(file), options: { file, readFile: read } });
    }
  }
  // What a compiler makes of a program: a module, or an error.
  const make = (compiler, p, optimize) => {
    try {
      const { bytes, neededEnv } = compiler.compile(p.source, { ...p.options, optimize });
      return { bytes: Buffer.from(bytes), neededEnv };
    } catch (error) {
      return { error: error.message };
    }
  };
  for (const p of sources) {
    p.wanted = [];
    for (const optimize of MODES) {
      const made = make(real, p, optimize);
      p.wanted.push({ ...made, output: made.error ? "" : await run(made, p.loops) });
    }
  }
  const main = join(selfhost, "compile_main.indy");
  parentPort.on("message", async (bug) => {
    const path = join(selfhost, `${bug.file}.indy`);
    const lines = sourceOf(bug.file).split("\n");
    lines[bug.at] = bug.changed;
    let compiler;
    try {
      const bytes = bug.file === "std" ? await compilerBytes() : real.compile(read(main), { file: main, readFile: (p) => (p === path ? lines.join("\n") : read(p)) }).bytes;
      compiler = await loadCompiler(bytes, bug.file === "std" ? lines.join("\n") : undefined);
      if (bug.file === "std") compiler.compile("fn main()\n  pass\n");
    } catch {
      parentPort.postMessage({ unbuilt: true });
      return;
    }
    try {
      if (shortfall(compiler.compile)) return parentPort.postMessage({ by: "optimized_cases" });
    } catch {
      return parentPort.postMessage({ by: "optimized_cases" });
    }
    try {
      if ((await disagreements(compiler.compile, { rounds: 300 })).length) return parentPort.postMessage({ by: "the library's functions" });
    } catch (error) {
      return parentPort.postMessage({ by: `the library's functions: ${error.message}` });
    }
    let changed = 0;
    for (const p of sources) {
      parentPort.postMessage({ busy: true });
      for (const [k, optimize] of MODES.entries()) {
        const wanted = p.wanted[k];
        const made = make(compiler, p, optimize);
        if (made.error !== wanted.error) {
          parentPort.postMessage({ by: p.name });
          return;
        }
        if (made.error || made.bytes.equals(wanted.bytes)) continue;
        changed++;
        if ((await run(made, p.loops)) !== wanted.output) {
          parentPort.postMessage({ by: p.name });
          return;
        }
      }
    }
    parentPort.postMessage({ changed });
  });
  parentPort.postMessage({ ready: true });
}
