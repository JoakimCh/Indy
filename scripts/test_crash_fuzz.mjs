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
import { readdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { compile } from "../src/compiler/compile.js";
import { LexError } from "../src/compiler/lexer.js";
import { ParseError } from "../src/compiler/parser.js";
import { TypeError as IndyTypeError } from "../src/compiler/types.js";
import { compileOptions } from "../src/indy-runtime.js";
import { Program } from "./fuzz_program.mjs";
import { inWorker, jobsFrom, runSeeds, serveSeeds } from "./fuzz_pool.mjs";

const { values } = parseArgs({
  options: {
    seeds: { type: "string" },
    start: { type: "string" },
    seed: { type: "string" },
    jobs: { type: "string" },
  },
});

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function indyFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...indyFiles(path));
    else if (name.endsWith(".indy")) out.push(path);
  }
  return out;
}

// The corpus: every program in the tests and examples, in a fixed order.
const corpus = [...indyFiles(join(root, "tests")), ...indyFiles(join(root, "examples"))]
  .sort()
  .map((path) => ({ path, source: readFileSync(path, "utf8") }));

function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOKEN = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z_]\w*|\d[\w.]*|\.\.=?|->|=>|[=!<>]=|<<=?|>>>?=?|[-+*/%&|^]=|\?\?|\+\+|--|\s+|./g;
const OPERATORS = ["+", "-", "*", "/", "%", "==", "!=", "<", "<=", ">", ">=", "&", "|", "^", "<<", ">>", ">>>", "and", "or", "??", "..", "..="];
const TYPES = ["i32", "i64", "u32", "u64", "f32", "f64", "bool", "string", "Extern", "i32[]", "List[i32]", "Map[string, i32]", "Option[i32]", "i32?", "f32x4", "(i32, i32)", "fn(i32) -> i32"];
const TYPE_NAMES = /^(i32|i64|u32|u64|f32|f64|bool|string|Extern|List|Map|Set|Option|Result|[fi]\d+x\d+|slice_\w+|view_\w+)$/;
const VALUES = ["0", "1", "-1", "2147483647", "-2147483648", "0.5", "true", "false", "null", "None", "Some(1)", '""', '"x"', "[]", "[1, 2]", "'a'", "(1, 2)", "x", "self", "fn(x) => x"];
const KEYWORDS = ["mut", "let", "pub", "return", "break", "continue", "not", "if", "else", "match", "for", "while", "fn", "struct", "enum", "global", "memory 1", "?", "!", "@", "\\"];

class Mutator {
  constructor(seed) {
    this.random = mulberry32(seed);
  }
  below(n) {
    return Math.floor(this.random() * n);
  }
  pick(xs) {
    return xs[this.below(xs.length)];
  }

  /** Another token of the same kind: an operator, a type, a literal, or a name from the program. */
  sameKind(t, literal, lines) {
    if (OPERATORS.includes(t)) return this.pick(OPERATORS);
    if (TYPE_NAMES.test(t)) return this.pick(TYPES);
    if (literal) return this.pick(VALUES);
    if (/^[A-Za-z_]/.test(t)) return this.pick(lines.join("\n").match(/[A-Za-z_]\w*/g) ?? [t]);
    return this.pick(["(", ")", "[", "]", ",", ".", ":", "=", "?", "=>", "->"]);
  }

  mutate(source) {
    let lines = source.split("\n");
    for (let n = this.below(3) ? 1 : 2 + this.below(2); n > 0; n--) lines = this.once(lines);
    return lines.join("\n");
  }

  once(lines) {
    if (!lines.length) return [""];
    const i = this.below(lines.length);
    const line = lines[i];
    const choice = this.below(10);
    if (choice === 0) return lines.filter((_, k) => k !== i);
    if (choice === 1) return [...lines.slice(0, i), line, ...lines.slice(i)];
    if (choice === 2) {
      // Copy another line here, at this line's indentation.
      const other = this.pick(lines).trimStart();
      const indent = line.match(/^\s*/)[0];
      return [...lines.slice(0, i), indent + other, ...lines.slice(i)];
    }
    if (choice === 3) {
      const delta = this.pick([-2, 2, -1]);
      const next = delta > 0 ? " ".repeat(delta) + line : line.replace(new RegExp(`^ {1,${-delta}}`), "");
      return lines.map((l, k) => (k === i ? next : l));
    }
    // The rest change one token of the line, mostly for one of its kind, so
    // that the program still parses and the later stages see it.
    const tokens = line.match(TOKEN) ?? [];
    const spots = tokens.map((t, k) => k).filter((k) => !/^\s+$/.test(tokens[k]) && !tokens[k].startsWith("#"));
    if (!spots.length) return lines;
    const k = this.pick(spots);
    const t = tokens[k];
    const literal = /^(\d|"|'|true$|false$|null$|None$)/.test(t);
    let replacement;
    if (choice === 4) replacement = this.below(4) ? this.sameKind(t, literal, lines) : "";
    else if (choice === 8) replacement = this.below(3) ? this.sameKind(t, literal, lines) : this.pick(KEYWORDS) + (this.below(2) ? " " : "") + t;
    else if (choice === 5 && !OPERATORS.includes(t)) replacement = this.pick(OPERATORS);
    else if (choice === 6 && !TYPE_NAMES.test(t)) replacement = this.pick(TYPES);
    else if (choice === 7 && !literal) replacement = this.pick(VALUES);
    else replacement = this.sameKind(t, literal, lines);
    tokens[k] = replacement;
    return lines.map((l, j) => (j === i ? tokens.join("") : l));
  }
}

const userError = (e) => e instanceof LexError || e instanceof ParseError || e instanceof IndyTypeError;

// How the changed programs fared, to see that many get past the parser.
const tally = { compiled: 0, ran: 0, LexError: 0, ParseError: 0, TypeError: 0 };

/**
 * The program's two builds when it compiles to valid modules; null when it
 * gives a compile error; or a problem: what went wrong.
 */
function check(source, path) {
  const builds = [];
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
        if (optimize) tally[e instanceof LexError ? "LexError" : e instanceof ParseError ? "ParseError" : "TypeError"]++;
        if (!/^\S*\d+:\d+: /.test(e.message) && !e.span) return { problem: { kind: "no location", message: e.message, frame: "", optimize } };
        // Without the optimizer the same program gives the same verdict.
        return null;
      }
      // A program that imports a missing file is not a compiler bug. One that
      // overflows the stack is: the parser limits nesting so that none can.
      if (e?.code === "ENOENT") return null;
      if (e instanceof RangeError && /call stack/.test(e.message)) return { problem: { kind: "stack overflow", message: e.message, frame: "", optimize } };
      const frame = (e?.stack ?? "").split("\n").find((l) => l.includes("/src/"))?.trim() ?? "";
      return { problem: { kind: "crash", message: `${e?.constructor?.name}: ${e?.message}`, frame, optimize } };
    }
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

function startWorker() {
  worker = new Worker(fileURLToPath(import.meta.url), { workerData: { runner: true } });
  worker.on("message", ({ id, result }) => {
    pending.get(id)?.(result);
    pending.delete(id);
  });
  worker.unref();
}

/** What a build prints, and how it ends: { lines, end }, or null when it cannot be run here. */
function runBuild(bytes) {
  if (!worker) startWorker();
  const id = nextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      // Too slow, or a loop that never ends: neither build is judged.
      pending.delete(id);
      worker.terminate();
      worker = null;
      resolve({ timeout: true });
    }, RUN_TIMEOUT_MS);
    pending.set(id, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
    worker.postMessage({ id, bytes });
  });
}

async function runnerThread() {
  const { instantiateIndy, runMain } = await import("../src/host.js");
  parentPort.on("message", async ({ id, bytes }) => {
    const lines = [];
    let instance;
    try {
      instance = await instantiateIndy(bytes, (s) => {
        if (lines.length < 2000) lines.push(String(s));
      });
    } catch {
      // A module that needs imports this host does not give.
      parentPort.postMessage({ id, result: null });
      return;
    }
    if (typeof instance.exports?.main !== "function") {
      parentPort.postMessage({ id, result: null });
      return;
    }
    let end = "returned";
    try {
      await runMain(instance);
    } catch (e) {
      end = `${e?.constructor?.name}: ${e?.message}`;
    }
    parentPort.postMessage({ id, result: { lines, end } });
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
  const m = new Mutator(seed);
  let { path, source } = corpus[m.below(corpus.length)];
  if (m.below(4) === 0) {
    const n = 1 + m.below(1000000);
    path = join(root, `generated-${n}.indy`);
    source = new Program(n).build().indy;
  }
  const mutant = m.mutate(source);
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
    worker?.terminate();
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
  worker?.terminate();
  for (const { seed, path, mutant, problem, count: n } of found.values()) {
    writeFileSync(`crash-${seed}.indy`, mutant);
    console.log(`FAIL seed ${seed} (${n}×, from ${relative(root, path)}, ${problem.optimize ? "optimized" : "unoptimized"}): ${problem.kind}: ${problem.message.split("\n")[0]}`);
    if (problem.frame) console.log(`  ${problem.frame}`);
  }
  console.log(`compiled ${tally.compiled}, ran ${tally.ran} in both builds; lex errors ${tally.LexError}, parse errors ${tally.ParseError}, type errors ${tally.TypeError}`);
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
else if (workerData?.runner) await runnerThread();
else await mainThread();
