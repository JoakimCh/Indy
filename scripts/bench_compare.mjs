#!/usr/bin/env node
/**
 * Throughput and size of the tests/compare kernels in four builds: Indy's
 * fast and small builds, and Clang -O3 and -Os, all as Wasm in this Node.
 * Each result is checked against the reference first.
 *
 *   node scripts/bench_compare.mjs                 all cases
 *   node scripts/bench_compare.mjs sha256 chacha20 only these
 *   node scripts/bench_compare.mjs --size 65536    bytes per call (default 1 MiB)
 *   node scripts/bench_compare.mjs --write docs/PERFORMANCE.md   refresh its section
 *   node scripts/bench_compare.mjs --tiered       keep V8's baseline tier
 *
 * By default every module compiles straight to V8's optimizing tier, so the
 * timings do not depend on when a function happens to tier up.
 */
import { writeDocSection } from "./doc_section.mjs";
import { spawnSync } from "node:child_process";
import {
  CASES,
  C_FLAGS,
  INPUT_MAX,
  hex,
  loadC,
  loadIndy,
  testBytes,
  testKey,
} from "./compare/cases.mjs";

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? null : args.splice(i, 2)[1];
};
const writePath = option("--write");
const tiered = args.includes("--tiered");
const OS_FLAGS = ["-Os", ...C_FLAGS.filter((f) => !/^-O/.test(f))];
const BUILDS = [
  { id: "fast", label: "Indy fast", indy: true, options: {} },
  {
    id: "small",
    label: "Indy small",
    indy: true,
    options: { optimize: "size" },
  },
  { id: "O3", label: "C -O3", flags: C_FLAGS },
  { id: "Os", label: "C -Os", flags: OS_FLAGS },
];
// The flag is given as Node starts. V8 14.6 crashes when it is set later, with
// some of the compiler, a Wasm module too, already in the baseline tier.
if (!tiered && !process.execArgv.includes("--no-liftoff")) {
  process.exit(spawnSync(process.execPath, ["--no-liftoff", ...process.argv.slice(1)], { stdio: "inherit" }).status ?? 1);
}
const size = Number(option("--size") ?? INPUT_MAX);
const only = args.filter((a) => !a.startsWith("-"));
const cases = only.length ? CASES.filter((c) => only.includes(c.name)) : CASES;
const mbps = (ms) => size / 1e6 / (ms / 1e3);

function warm(mod, len) {
  // Run long enough for V8 to finish compiling, and size one sample.
  const t0 = performance.now();
  let calls = 0;
  while (performance.now() - t0 < 100 || calls < 3) {
    mod.run(len);
    calls++;
  }
  return Math.max(1, Math.ceil(calls / 4));
}

function sample(mod, len, calls) {
  const t0 = performance.now();
  for (let i = 0; i < calls; i++) mod.run(len);
  return (performance.now() - t0) / calls;
}

/**
 * Alternate the implementations so all see the same machine load, and keep
 * each one's fastest sample: the kernels are deterministic, so slower samples
 * are interference.
 */
function measure(mods, len) {
  const calls = mods.map((m) => warm(m, len));
  const best = mods.map(() => Infinity);
  for (let round = 0; round < 15; round++) {
    mods.forEach((m, i) => {
      best[i] = Math.min(best[i], sample(m, len, calls[i]));
    });
  }
  return best;
}

const data = testBytes(size);
const rows = [];
for (const c of cases) {
  const key = testKey(c);
  const want = hex(c.ref(data, key));
  const mods = [];
  for (const b of BUILDS) {
    const mod = b.indy ? await loadIndy(c, b.options) : loadC(c, b.flags);
    if (!mod) continue;
    if (hex(mod.digest(data, key)) !== want) {
      console.error(
        `${c.name}: ${b.label} result does not match the reference`,
      );
      process.exit(1);
    }
    mod.setInput(data);
    mods.push({ build: b, mod });
  }
  const times = measure(
    mods.map((m) => m.mod),
    size,
  );
  const row = { c, ms: {}, bytes: {} };
  mods.forEach((m, i) => {
    row.ms[m.build.id] = times[i];
    row.bytes[m.build.id] = m.mod.size;
  });
  rows.push(row);
  console.log(
    c.name.padEnd(10) +
      BUILDS.map(
        (b) =>
          `  ${b.label} ${b.id in row.ms ? `${mbps(row.ms[b.id]).toFixed(0).padStart(5)} MB/s ${String(row.bytes[b.id]).padStart(5)} B` : "skipped"}`,
      ).join(""),
  );
}

/** Geometric mean of Indy's time (or bytes) over C's, for one pair of builds. */
function ratio(field, indy, c) {
  const pairs = rows.filter((r) => indy in r[field] && c in r[field]);
  if (!pairs.length) return null;
  return Math.exp(
    pairs.reduce((s, r) => s + Math.log(r[field][indy] / r[field][c]), 0) /
      pairs.length,
  );
}
const times = (x) => (x == null ? "—" : x.toFixed(2) + "×");
console.log();
for (const indy of ["fast", "small"]) {
  console.log(
    `Indy ${indy.padEnd(5)}` +
      ["O3", "Os"]
        .map(
          (c) =>
            `  time vs C -${c} ${times(ratio("ms", indy, c))}  bytes vs C -${c} ${times(ratio("bytes", indy, c))}`,
        )
        .join(""),
  );
}

if (writePath) {
  const haveC = rows.some((r) => "O3" in r.ms);
  /** One table row; the lowest value, and any within `slack` of it, in bold. */
  const cells = (r, field, show, slack) => {
    const values = BUILDS.map((b) => r[field][b.id]);
    const low = Math.min(...values.filter((v) => v != null));
    return values
      .map((v) =>
        v == null ? "—" : v <= low * (1 + slack) ? `**${show(v)}**` : show(v),
      )
      .join(" | ");
  };
  const head = `| Kernel | ${BUILDS.map((b) => b.label).join(" | ")} |\n|---|${BUILDS.map(() => "---:").join("|")}|\n`;
  let md = `## Hashes and ciphers against C

Node ${process.version} on ${process.platform} ${process.arch}, ${new Date().toISOString().slice(0, 10)}.${tiered ? "" : " Every module compiles straight to V8's optimizing tier (\`--no-liftoff\`)."} Each kernel processes ${size.toLocaleString("en-US")} bytes per call. Four builds of each kernel run in turn, so all see the same machine load, and each keeps the fastest of fifteen samples taken after a warmup:

- **Indy fast** is the default optimized build (\`indy compile\`).
- **Indy small** is the build for small code (\`indy compile --small\`, or \`optimize: "size"\`).
- **C -O3** and **C -Os** are Clang \`${C_FLAGS.join(" ")}\` and \`${OS_FLAGS.join(" ")}\` for \`wasm32\`, run in the same Node.

Before timing, every result must match the reference: \`node:crypto\`, \`zlib\`, or a JavaScript version checked against published vectors. \`node scripts/test_compare.mjs\` checks many more lengths.

Throughput in MB/s, higher is better. The fastest build of each kernel is in bold, with any build within 1% of it, which is within the noise.

${head}`;
  for (const r of rows)
    md += `| ${r.c.title} | ${cells(
      r,
      "ms",
      (ms) => mbps(ms).toFixed(0),
      0.01,
    )} |\n`;
  md += `
Module size in bytes, lower is better; the smallest build of each kernel is in bold.

${head}`;
  for (const r of rows)
    md += `| ${r.c.title} | ${cells(
      r,
      "bytes",
      (n) => n.toLocaleString("en-US"),
      0,
    )} |\n`;
  if (haveC) {
    md += `
Each Indy build against each C build, as the geometric mean over the kernels of Indy's time, or bytes, divided by C's. 1.00× is a tie, and below 1.00× Indy is faster, or smaller.

| | Time vs C -O3 | Time vs C -Os | Bytes vs C -O3 | Bytes vs C -Os |
|---|---:|---:|---:|---:|
`;
    for (const indy of ["fast", "small"]) {
      md += `| Indy ${indy} | ${times(ratio("ms", indy, "O3"))} | ${times(ratio("ms", indy, "Os"))} | ${times(ratio("bytes", indy, "O3"))} | ${times(ratio("bytes", indy, "Os"))} |\n`;
    }
  }
  md += `
### What lets Indy keep up

Each Indy kernel is written in plain Indy, and the C twin in plain portable C. No intrinsics or SIMD are used on either side. These language features and optimizations close most of the gap:

- **Integer builtins.** \`rotl\`, \`rotr\`, \`bswap\`, \`>>>\`, and the unsigned operations are single instructions or short sequences, not calls.
- **Wide memory access.** \`load_i64\`, \`store_i64\`, \`view_u16\`, and \`view_i64\` read a whole word at once.
- **\`const\` arrays.** Round constants and S-boxes are immutable tables, stored in linear memory in the narrowest width that holds every entry, as C stores them. When the index is known, the entry is folded into a literal. When the compiler can prove the index in range, as with a loop counter or a masked value, the read is a single load; otherwise one compare guards it.
- **\`mut\` parameters.** A quarter round or mixing step can update the caller's locals directly. An optimized build copies a small one into the call site, so 16 cipher words stay in Wasm locals instead of an array.
- **Full unrolling.** A \`for\` loop with constant bounds is copied once per step when the counter selects a table entry, a view slot, or an address. Then table reads become literals and addresses become fixed instruction offsets.
- **Address folding.** A constant part of an address, such as \`base + 16\`, moves into the load or store instruction's offset. An index cut from a word, \`te[(x >> 16) & 255]\`, takes the entry size into its shift and mask, \`(x >> 14) & 1020\`, as Clang does.
- **Bit algebra.** \`(a & b) ^ (a & c)\` reads \`a\` once, as \`a & (b ^ c)\`, which takes an operation out of every SHA-2 round and SHA-1's middle twenty.
- **Rotated loops.** \`while\` and \`for\` test the condition at the bottom, which saves a branch per iteration.
- **Cleanup after inlining and unrolling.** A counter that unrolling made constant folds into the code around it, so \`if i & 3 == 0\` in an unrolled loop disappears where it is false. Values nobody reads, code that cannot run, blocks nothing branches to, and unused locals are dropped. Locals whose values are never live at the same time share one slot, so an unrolled SHA-256 needs 14 locals rather than hundreds.
- **Inlining.** Small functions are copied into their callers. A function called from one place moves there and is dropped, unless it is large and that place is a loop, where V8 runs the call faster.

Before these changes, SHA-3 took 3.7× as long as C, BLAKE2s 2.5×, and ChaCha20 4.5×. Where the fast build runs ahead, as on SHA-1, SHA-256 and BLAKE2s, it has unrolled round loops that Clang keeps rolled; the cost is size. The small build unrolls no loops, and copies a function into its callers only where that makes the module smaller, or where the function is small and the call sits in a loop: there a call costs more time than the copy costs bytes. All four builds run on the same V8 backend, so the differences come from the Wasm each compiler hands it.

The sources are in [tests/compare](../tests/compare). Re-run with \`node scripts/bench_compare.mjs\`, or add \`--write docs/PERFORMANCE.md\` to refresh this section. To see why one side is faster, \`node scripts/compare_wat.mjs\` writes both modules as WAT to \`dist/wat\` and counts their instructions, locals, loads, stores, branches, and calls.\n`;
  writeDocSection(writePath, "bench_compare", md);
  console.log(`wrote ${writePath}`);
}
