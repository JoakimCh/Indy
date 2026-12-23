#!/usr/bin/env node
/**
 * Crash fuzzing: real Indy programs, each changed in small ways (a line
 * dropped, an operator or type swapped, a name changed), compiled with and
 * without the optimizer. A mistake in the program must give a compile
 * error with a line and column. Anything else is a compiler bug: a
 * JavaScript exception from inside the compiler, or a module that Wasm
 * refuses to load.
 *
 *   node scripts/test_crash_fuzz.mjs                 (the fixed seeds CI runs)
 *   node scripts/test_crash_fuzz.mjs --seeds 20000   (more, from seed 1)
 *   node scripts/test_crash_fuzz.mjs --seed 1234     (one, printing its program)
 *   node scripts/test_crash_fuzz.mjs --jobs 2        (on 2 threads; the default
 *                                                    is one per core but one)
 *
 * One program in four comes from the differential fuzzer's generator
 * (scripts/fuzz_program.mjs) instead, so the changes also land in
 * generated code: long expressions, pipelines, matches and vectors.
 *
 * Each distinct crash is printed once, with the seed of its smallest
 * program, and that program is written to crash-<seed>.indy.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fork } from "node:child_process";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compile, IndyError } from "../src/compiler/index.js";
import { compileOptions } from "../src/indy-runtime.js";
import { mutant as mutateSeed } from "./fuzz_mutate.mjs";
import { inWorker, jobsFrom, runSeeds, serveSeeds } from "./fuzz_pool.mjs";

const { values } = parseArgs({
  options: {
    seeds: { type: "string" },
    start: { type: "string" },
    seed: { type: "string" },
    runner: { type: "boolean" },
    jobs: { type: "string" },
  },
});

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// An error without the call that asked for that copy of a generic function:
// a build that stops earlier in the caller has not seen the call.
const verdict = (message) => message.replace(/ \(in .*, used at line \d+:\d+\)$/, "");

const userError = (e) => e instanceof IndyError;

// How the changed programs fared, to see that many get past the parser.
const tally = { compiled: 0, ran: 0, errors: 0 };

/**
 * The program's two builds when it compiles to valid modules; null when it
 * gives a compile error; or a problem: what went wrong.
 */
function check(source, path) {
  const builds = [];
  let refused = null;
  for (const optimize of [true, false]) {
    let bytes;
    try {
      ({ bytes } = compile(source, {
        optimize,
        file: path,
        readFile: (p) => readFileSync(p, "utf8"),
      }));
    } catch (e) {
      if (userError(e)) {
        if (optimize) tally.errors++;
        if (!/^\S*\d+:\d+: /.test(e.message) && !e.span) return { problem: { kind: "no location", message: e.message, frame: "", optimize } };
        // Without the optimizer the same program gets the same verdict.
        if (optimize) {
          refused = e.message;
          continue;
        }
        if (refused !== null && verdict(refused) === verdict(e.message)) return null;
        return { problem: { kind: "another verdict", message: `${e.message}, but optimized ${refused ?? "it compiles"}`, frame: "", optimize } };
      }
      // A program that imports a missing file is not a compiler bug. One that
      // overflows the stack is: the parser limits nesting so that none can.
      if (e?.code === "ENOENT") return null;
      if (e instanceof RangeError && /call stack/.test(e.message)) return { problem: { kind: "stack overflow", message: e.message, frame: "", optimize } };
      const frame = (e?.stack ?? "").split("\n").find((l) => l.includes("/src/"))?.trim() ?? "";
      return { problem: { kind: "crash", message: `${e?.constructor?.name}: ${e?.message}`, frame, optimize } };
    }
    if (refused !== null) return { problem: { kind: "another verdict", message: `it compiles, but optimized ${refused}`, frame: "", optimize } };
    if (!WebAssembly.validate(bytes, compileOptions)) {
      let message = "invalid module";
      try {
        new WebAssembly.Module(bytes, compileOptions);
      } catch (e) {
        message = e.message;
      }
      return { problem: { kind: "invalid wasm", message: message.replace(/@\+\d+/g, "@+N"), frame: "", optimize } };
    }
    builds.push(bytes);
  }
  tally.compiled++;
  return { builds };
}

// --- running what compiled ---------------------------------------------------

// Traps a correct compiler never causes: Indy has no casts or null
// references of its own, so a failed cast or a null dereference is the
// compiler's, as is a branch it thought could not be reached.
const COMPILER_TRAPS = /illegal cast|null|unreachable|function signature mismatch|table index/i;

// Programs that read the clock, random numbers or JavaScript can print
// different lines from run to run; they are compiled but not run.
const UNSTEADY = /\brandom\(|now_ms|\bextern\b|\bExtern\b|memory\s*\w*\s*1\.\.\d+\s+shared|startThreads|async/;

const RUN_TIMEOUT_MS = 2000;

let worker = null;
const pending = new Map();
let nextId = 1;

// A process, not a thread: V8 cannot stop a thread in an endless tail call.
function startWorker() {
  worker = fork(fileURLToPath(import.meta.url), ["--runner"], { serialization: "advanced" });
  worker.on("message", ({ id, result }) => {
    pending.get(id)?.(result);
    pending.delete(id);
  });
  worker.unref();
  worker.channel.unref();
}

/** What a build prints, and how it ends: { lines, end }, or null when it cannot be run here. */
function runBuild(bytes) {
  if (!worker) startWorker();
  const id = nextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // Too slow, or a loop that never ends: neither build is judged.
      pending.delete(id);
      worker.kill("SIGKILL");
      worker = null;
      resolve({ timeout: true });
    }, RUN_TIMEOUT_MS);
    pending.set(id, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
    worker.send({ id, bytes });
  });
}

async function runnerProcess() {
  const { instantiateIndy, runMain } = await import("../src/host.js");
  process.on("message", async ({ id, bytes }) => {
    const lines = [];
    let instance;
    try {
      instance = await instantiateIndy(bytes, (s) => {
        if (lines.length < 2000) lines.push(String(s));
      });
    } catch {
      // A module that needs imports this host does not give.
      process.send({ id, result: null });
      return;
    }
    if (typeof instance.exports?.main !== "function") {
      process.send({ id, result: null });
      return;
    }
    let end = "returned";
    try {
      await runMain(instance);
    } catch (e) {
      end = `${e?.constructor?.name}: ${e?.message}`;
    }
    process.send({ id, result: { lines, end } });
  });
}

/** A problem when the builds disagree or one ends in a trap only a compiler bug gives. */
async function runBoth(builds, source) {
  if (UNSTEADY.test(source)) return null;
  const [opt, plain] = [await runBuild(builds[0]), await runBuild(builds[1])];
  if (!opt || !plain || opt.timeout || plain.timeout) return null;
  tally.ran++;
  for (const [r, optimize] of [[opt, true], [plain, false]]) {
    if (r.end.startsWith("RuntimeError") && COMPILER_TRAPS.test(r.end)) {
      return { kind: "trap", message: r.end, frame: "", optimize };
    }
  }
  // Stack overflow comes at a depth that depends on frame sizes.
  if (/call stack|too much recursion/i.test(opt.end + plain.end)) return null;
  const same = opt.end === plain.end && opt.lines.length === plain.lines.length && opt.lines.every((l, i) => l === plain.lines[i]);
  if (same) return null;
  const at = opt.lines.findIndex((l, i) => l !== plain.lines[i]);
  const where = at >= 0 && at < Math.max(opt.lines.length, plain.lines.length)
    ? `line ${at + 1}: optimized ${JSON.stringify(opt.lines[at])}, unoptimized ${JSON.stringify(plain.lines[at])}`
    : `optimized ended ${opt.end}, unoptimized ${plain.end}`;
  return { kind: "builds disagree", message: where, frame: "", optimize: true };
}

async function run(seed, print) {
  const { path, mutant } = mutateSeed(seed);
  if (print) console.log(mutant);
  const checked = check(mutant, path);
  if (!checked) return { path, mutant, problem: null };
  if (checked.problem) return { path, mutant, problem: checked.problem };
  return { path, mutant, problem: await runBoth(checked.builds, mutant) };
}

async function mainThread() {
  if (values.seed) {
    const { path, problem } = await run(Number(values.seed), true);
    console.log(`(from ${relative(root, path)})`);
    console.log(problem ? `${problem.kind}: ${problem.message}\n  ${problem.frame ?? ""}` : "no problem");
    worker?.kill("SIGKILL");
    process.exit(problem ? 1 : 0);
  }

  const start = Number(values.start ?? 1);
  const count = Number(values.seeds ?? 1500);
  const found = new Map();
  const seeds = Array.from({ length: count }, (_, k) => start + k);
  await runSeeds(import.meta.url, seeds, jobsFrom(values.jobs), checkSeed, (seed, { path, mutant, problem, counted }) => {
    for (const [key, n] of Object.entries(counted)) tally[key] += n;
    if (!problem) return;
    const message = problem.kind === "builds disagree" ? "" : problem.message.split("\n")[0].replace(/\d+/g, "N");
    const key = `${problem.kind}|${message}|${problem.frame}`;
    const prev = found.get(key);
    if (!prev || mutant.length < prev.mutant.length) found.set(key, { seed, path, mutant, problem, count: (prev?.count ?? 0) + 1 });
    else prev.count++;
  });
  worker?.kill("SIGKILL");
  for (const { seed, path, mutant, problem, count: n } of found.values()) {
    writeFileSync(`crash-${seed}.indy`, mutant);
    console.log(`FAIL seed ${seed} (${n}×, from ${relative(root, path)}, ${problem.optimize ? "optimized" : "unoptimized"}): ${problem.kind}: ${problem.message.split("\n")[0]}`);
    if (problem.frame) console.log(`  ${problem.frame}`);
  }
  console.log(`compiled ${tally.compiled}, ran ${tally.ran} in both builds; ${tally.errors} gave an error`);
  if (found.size) {
    console.log(`\n${found.size} distinct compiler problems in ${count} programs`);
    process.exit(1);
  }
  console.log(`all ${count} changed programs compile or give a located error, and the builds agree`);
}

/** One seed, with what it added to the tally; the program only when it has a problem. */
async function checkSeed(seed) {
  const before = { ...tally };
  const { path, mutant, problem } = await run(seed, false);
  const counted = Object.fromEntries(Object.keys(tally).map((key) => [key, tally[key] - before[key]]));
  Object.assign(tally, before);
  return { path, mutant: problem ? mutant : "", problem, counted };
}

if (inWorker) serveSeeds(checkSeed);
else if (values.runner) await runnerProcess();
else await mainThread();
