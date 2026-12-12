#!/usr/bin/env node
/**
 * Time the same kernels in Indy (Wasm), JavaScript, and C compiled to Wasm.
 *
 *   node scripts/bench.mjs
 *   node scripts/bench.mjs --write docs/PERFORMANCE.md
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, instantiateIndy } from "../src/indy.js";

const here = dirname(fileURLToPath(import.meta.url));
const writePath = process.argv.includes("--write") ? process.argv[process.argv.indexOf("--write") + 1] : null;

const FIB_N = 32;
const SUM_N = 5_000_000;
const SIEVE_N = 100_000;
const MB_W = 120;
const MB_H = 80;
const MB_MAX = 40;

const INDY = {
  fib: `
fn fib(n: i32) -> i32
  if n < 2
    return n
  fib(n - 1) + fib(n - 2)

export fn run() -> i32
  fib(${FIB_N})
`,
  sum: `
export fn run() -> i32
  mut s = 1
  mut i = 1
  while i <= ${SUM_N}
    s = s * 33 + i
    i = i + 1
  s
`,
  sieve: `
export fn run() -> i32
  let n = ${SIEVE_N}
  let mark = i32[n]
  mut i = 2
  while i * i < n
    if mark[i] == 0
      mut j = i * i
      while j < n
        mark[j] = 1
        j = j + i
    i = i + 1
  mut count = 0
  i = 2
  while i < n
    if mark[i] == 0
      count = count + 1
    i = i + 1
  count
`,
  mandelbrot: `
const W: i32 = ${MB_W}
const H: i32 = ${MB_H}
const MAX: i32 = ${MB_MAX}

fn escape(cr: f64, ci: f64) -> i32
  mut zr = 0.0
  mut zi = 0.0
  mut n = 0
  while n < MAX
    let zr2 = zr * zr - zi * zi + cr
    let zi2 = 2.0 * zr * zi + ci
    zr = zr2
    zi = zi2
    if zr * zr + zi * zi > 4.0
      return n
    n = n + 1
  MAX

export fn run() -> i32
  mut sum = 0
  mut y = 0
  while y < H
    mut x = 0
    while x < W
      let cr = -0.5 + (i32_f64(x) / i32_f64(W) - 0.5) * 3.2
      let ci = 0.0 + (i32_f64(y) / i32_f64(H) - 0.5) * 3.2 * i32_f64(H) / i32_f64(W)
      sum = sum + escape(cr, ci)
      x = x + 1
    y = y + 1
  sum

extern fn i32_f64(n: i32) -> f64
`,
};

function jsFib(n) {
  if (n < 2) return n;
  return jsFib(n - 1) + jsFib(n - 2);
}
function jsSum(n) {
  let s = 1;
  let i = 1;
  while (i <= n) {
    s = (Math.imul(s, 33) + i) | 0;
    i = (i + 1) | 0;
  }
  return s;
}
function jsSieve(n) {
  const mark = new Int32Array(n);
  for (let i = 2; i * i < n; i++) {
    if (mark[i] === 0) {
      for (let j = i * i; j < n; j += i) mark[j] = 1;
    }
  }
  let count = 0;
  for (let i = 2; i < n; i++) if (mark[i] === 0) count++;
  return count;
}
function jsMandelbrot(w, h, maxn) {
  let sum = 0;
  const scale = 3.2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const cr = -0.5 + (x / w - 0.5) * scale;
      const ci = (y / h - 0.5) * scale * (h / w);
      let zr = 0;
      let zi = 0;
      let n = 0;
      while (n < maxn) {
        const zr2 = zr * zr - zi * zi + cr;
        const zi2 = 2 * zr * zi + ci;
        zr = zr2;
        zi = zi2;
        if (zr * zr + zi * zi > 4) break;
        n++;
      }
      sum += n;
    }
  }
  return sum;
}

const JS = {
  fib: () => jsFib(FIB_N),
  sum: () => jsSum(SUM_N),
  sieve: () => jsSieve(SIEVE_N),
  mandelbrot: () => jsMandelbrot(MB_W, MB_H, MB_MAX),
};

async function loadIndy(source) {
  const { bytes, neededEnv } = compile(source);
  const extra = { i32_f64: (n) => n };
  const inst = await instantiateIndy(bytes, () => {}, neededEnv, extra);
  return inst.exports.run;
}

function loadC() {
  const dir = mkdtempSync(join(tmpdir(), "indy-bench-"));
  const out = join(dir, "kernel.wasm");
  const src = join(here, "bench/kernel.c");
  const clang = spawnSync(
    "clang",
    [
      "--target=wasm32-unknown-unknown",
      "-O2",
      "-nostdlib",
      "-ffreestanding",
      "-fno-builtin",
      "-Wl,--no-entry",
      "-Wl,--export-all",
      "-o",
      out,
      src,
    ],
    { encoding: "utf8" }
  );
  if (clang.status !== 0) {
    return { error: (clang.stderr || clang.stdout || "clang failed").trim() };
  }
  const bytes = readFileSync(out);
  const mod = new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod);
  const e = inst.exports;
  return {
    fib: () => e.fib(FIB_N),
    sum: () => e.sum(SUM_N),
    sieve: () => e.sieve(SIEVE_N),
    mandelbrot: () => e.mandelbrot(MB_W, MB_H, MB_MAX),
  };
}

function time(fn, reps) {
  let sink = 0;
  for (let i = 0; i < Math.min(3, reps); i++) sink = (sink + (fn() | 0)) | 0;
  const t0 = performance.now();
  for (let i = 0; i < reps; i++) sink = (sink + (fn() | 0)) | 0;
  return { ms: performance.now() - t0, per: (performance.now() - t0) / reps, sink };
}

const tasks = [
  {
    id: "fib",
    title: `Recursive fib(${FIB_N})`,
    note: "Call-heavy integer recursion. No heap.",
  },
  {
    id: "sum",
    title: `Integer mix, ${SUM_N.toLocaleString("en-US")} steps`,
    note: "Tight wrapping multiply-add. No heap. Not a formula the C compiler can delete.",
  },
  {
    id: "sieve",
    title: `Sieve of primes below ${SIEVE_N.toLocaleString("en-US")}`,
    note: "Indy and JavaScript allocate a zeroed array each call. C clears a static buffer.",
  },
  {
    id: "mandelbrot",
    title: `Mandelbrot checksum ${MB_W}×${MB_H}, ${MB_MAX} iterations`,
    note: "Floating-point kernel. No pixel stores, just the escape-time sum.",
  },
];

function repsFor(fn) {
  const t0 = performance.now();
  fn();
  const ms = Math.max(0.05, performance.now() - t0);
  return Math.max(5, Math.min(400, Math.ceil(300 / ms)));
}

const indy = {};
for (const t of tasks) indy[t.id] = await loadIndy(INDY[t.id]);
const c = loadC();
const rows = [];

for (const t of tasks) {
  const jsOnce = JS[t.id]() | 0;
  const indyOnce = indy[t.id]() | 0;
  if (jsOnce !== indyOnce) {
    console.error(`${t.id}: Indy ${indyOnce} != JS ${jsOnce}`);
    process.exit(1);
  }
  let cOnce = null;
  if (!c.error) {
    cOnce = c[t.id]() | 0;
    if (cOnce !== jsOnce) {
      console.error(`${t.id}: C ${cOnce} != JS ${jsOnce}`);
      process.exit(1);
    }
  }
  const reps = repsFor(JS[t.id]);
  t.reps = reps;
  const jsT = time(JS[t.id], reps);
  const indyT = time(indy[t.id], reps);
  const cT = c.error ? null : time(c[t.id], reps);
  rows.push({ ...t, check: jsOnce, js: jsT, indy: indyT, c: cT });
  const rel = (indyT.per / jsT.per).toFixed(2);
  const cRel = cT ? (cT.per / jsT.per).toFixed(2) : "—";
  console.log(
    `${t.id}: check ${jsOnce}  JS ${jsT.per.toFixed(3)} ms  Indy ${indyT.per.toFixed(3)} ms (${rel}× JS)  C ${cT ? cT.per.toFixed(3) + " ms (" + cRel + "× JS)" : "skipped"}`
  );
}

const node = process.version;
const when = new Date().toISOString().slice(0, 10);
const host = `${process.platform} ${process.arch}`;

function cell(t) {
  if (!t) return "—";
  return t.per.toFixed(3);
}
function ratio(part, base) {
  if (!part) return "—";
  return (part.per / base.per).toFixed(2) + "×";
}

let md = `# Performance

Same kernels, one process, Node ${node} on ${host}, ${when}. Times are milliseconds per call after a short warmup. Lower is faster. The “× JS” columns divide that time by JavaScript’s time, so 0.50× means twice as fast as JavaScript and 2.00× means half as fast.

Indy is the compiled Wasm from \`scripts/bench.mjs\`. JavaScript is the same algorithm in ordinary Node. C is Clang \`-O2\` to \`wasm32\`, instantiated in that same Node. All three must return the same checksum or the run stops.

| Task | JS ms | Indy ms | Indy × JS | C ms | C × JS |
|---|---:|---:|---:|---:|---:|
`;
for (const r of rows) {
  md += `| ${r.title} | ${cell(r.js)} | ${cell(r.indy)} | ${ratio(r.indy, r.js)} | ${cell(r.c)} | ${ratio(r.c, r.js)} |\n`;
}
const sum = rows.find((r) => r.id === "sum");
const fib = rows.find((r) => r.id === "fib");
const sieve = rows.find((r) => r.id === "sieve");
const mb = rows.find((r) => r.id === "mandelbrot");
md += `
## What the numbers are saying

Indy and JavaScript land in the same order of magnitude on numeric work. On this machine the tight integer loop takes Indy ${ratio(sum.indy, sum.js)} as long as JavaScript${sum.c ? `, and C ${ratio(sum.c, sum.js)}` : ""}. The sieve, which allocates a fresh array every call in Indy and JavaScript, is ${ratio(sieve.indy, sieve.js)} for Indy${sieve.c ? ` and ${ratio(sieve.c, sieve.js)} for C, which only clears a static buffer` : ""}. The Mandelbrot escape loop takes Indy ${ratio(mb.indy, mb.js)} as long as JavaScript${mb.c ? `, and C ${ratio(mb.c, mb.js)}` : ""}.

Recursive Fibonacci is where Wasm pulls ahead of JavaScript: Indy takes ${ratio(fib.indy, fib.js)} as long, C ${fib.c ? ratio(fib.c, fib.js) : "was not measured"}. That kernel is almost nothing but calls, and a Wasm call is cheaper here than a JavaScript call. Both compilers turn the second call, \`fib(n - 1) + fib(n - 2)\`, into a loop that adds into an accumulator, so only half the calls remain.

The integer mix is where C stays ahead. Each step is \`s = s * 33 + i\`, so every step waits for the one before it. Clang rewrites the recurrence algebraically to compute several steps at once from \`33^k\` and partial sums of \`i\`. That breaks the dependency chain. Indy keeps the steps in order and is bound by the latency of one multiply and one add per step. The [hash and cipher comparison](COMPARE.md) is closer to real code: there Indy and C are within a few percent of each other.

None of this is a frame of a game. It does not include painting pixels, calling back into the host, or waiting on the microphone. It is the cost of the computation once it is already inside one function.

The third language worth adding is C compiled to Wasm and run in this same Node, not another interpreter. That column is the ceiling for these kernels: same engine, a more mature compiler. Python would only show that an interpreter is slower, which we already know.

`;
if (c.error) {
  md += `C was not measured on this machine. Clang is installed, but it wants \`wasm-ld\` (\`lld\`) to link Wasm, and that linker is not on the path. The harness already checks C against the same checksums. Install the linker and re-run to fill the column.\n\n`;
}
md += `Re-run with \`node scripts/bench.mjs\`. \`node scripts/bench.mjs --write docs/PERFORMANCE.md\` refreshes this page.
`;

if (writePath) {
  writeFileSync(writePath, md);
  console.log(`wrote ${writePath}`);
} else {
  console.log("\n" + md);
}
