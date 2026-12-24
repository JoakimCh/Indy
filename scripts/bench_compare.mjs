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
import { C_FLAGS, CASES, INPUT_MAX, PROGRAMS, hex, jobOf, loadC, loadIndy, testKey } from "./compare/cases.mjs";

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
const ALL = [...CASES, ...PROGRAMS];
const cases = only.length ? ALL.filter((c) => only.includes(c.name)) : ALL;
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

const rows = [];
for (const c of cases) {
  const key = testKey(c);
  const { input, arg, want: right } = jobOf(c, c.bench ?? size, key);
  const want = hex(right);
  const mods = [];
  for (const b of BUILDS) {
    const mod = b.indy ? await loadIndy(c, b.options) : loadC(c, b.flags);
    if (!mod) continue;
    if (hex(mod.digest(input, key, arg)) !== want) {
      console.error(
        `${c.name}: ${b.label} result does not match the reference`,
      );
      process.exit(1);
    }
    mod.setInput(input);
    mods.push({ build: b, mod });
  }
  const times = measure(
    mods.map((m) => m.mod),
    arg,
  );
  const row = { c, ms: {}, bytes: {} };
  mods.forEach((m, i) => {
    row.ms[m.build.id] = times[i];
    row.bytes[m.build.id] = m.mod.size;
  });
  rows.push(row);
  console.log(
    c.name.padEnd(13) +
      BUILDS.map((b) => {
        if (!(b.id in row.ms)) return `  ${b.label} skipped`;
        const speed = c.job ? `${row.ms[b.id].toFixed(3).padStart(7)} ms` : `${mbps(row.ms[b.id]).toFixed(0).padStart(5)} MB/s`;
        return `  ${b.label} ${speed} ${String(row.bytes[b.id]).padStart(5)} B`;
      }).join(""),
  );
}

/** Geometric mean of Indy's time (or bytes) over C's, for one pair of builds. */
function ratio(rows, field, indy, c) {
  const pairs = rows.filter((r) => indy in r[field] && c in r[field]);
  if (!pairs.length) return null;
  return Math.exp(
    pairs.reduce((s, r) => s + Math.log(r[field][indy] / r[field][c]), 0) /
      pairs.length,
  );
}
const times = (x) => (x == null ? "—" : x.toFixed(2) + "×");
const hashes = rows.filter((r) => !r.c.job);
const programs = rows.filter((r) => r.c.job);
for (const [title, group] of [["hashes and ciphers", hashes], ["programs", programs]]) {
  if (!group.length) continue;
  console.log(`\n${title}`);
  for (const indy of ["fast", "small"]) {
    console.log(
      `Indy ${indy.padEnd(5)}` +
        ["O3", "Os"]
          .map(
            (c) =>
              `  time vs C -${c} ${times(ratio(group, "ms", indy, c))}  bytes vs C -${c} ${times(ratio(group, "bytes", indy, c))}`,
          )
          .join(""),
    );
  }
}

if (writePath) {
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

`;
  const table = (group, field, show, slack) =>
    head + group.map((r) => `| ${r.c.title} | ${cells(r, field, show, slack)} |\n`).join("");
  const sizes = (group) => `
Module size in bytes, lower is better; the smallest build of each is in bold.

${table(group, "bytes", (n) => n.toLocaleString("en-US"), 0)}`;
  const averages = (group) => {
    if (!group.some((r) => "O3" in r.ms)) return "";
    const line = (indy) =>
      `| Indy ${indy} | ${["ms", "bytes"].flatMap((field) => ["O3", "Os"].map((c) => times(ratio(group, field, indy, c)))).join(" | ")} |\n`;
    return `
Each Indy build against each C build, as the geometric mean of Indy's time, or bytes, divided by C's. 1.00× is a tie, and below 1.00× Indy is faster, or smaller.

| | Time vs C -O3 | Time vs C -Os | Bytes vs C -O3 | Bytes vs C -Os |
|---|---:|---:|---:|---:|
${line("fast")}${line("small")}`;
  };
  md += table(hashes, "ms", (ms) => mbps(ms).toFixed(0), 0.01) + sizes(hashes) + averages(hashes);
  md += `
### Programs against C

The same four builds of programs of other kinds: copying bytes, reading bits, arithmetic with \`f64\` and with whole numbers, comparing and swapping, looking up keys, calling itself. Milliseconds per run, lower is better.

${table(programs, "ms", (ms) => ms.toFixed(ms < 1 ? 3 : 2), 0.01)}${sizes(programs)}${averages(programs)}
N-body is there twice. The first keeps the bodies in linear memory, as the C does; the second has an Indy struct for each, against the same C.
`;
  md += `
### What lets Indy keep up

Each Indy kernel is written in plain Indy, and the C twin in plain portable C. No intrinsics or SIMD are used on either side. These language features and optimizations close most of the gap:

- **Integer builtins.** \`rotl\`, \`rotr\`, \`bswap\`, \`>>>\`, and the unsigned operations are single instructions or short sequences, not calls.
- **Wide memory access.** \`load_i64\`, \`store_i64\`, \`view_u16\`, and \`view_i64\` read a whole word at once.
- **\`const\` arrays.** Round constants and S-boxes are immutable tables, stored in linear memory in the narrowest width that holds every entry, as C stores them. When the index is known, the entry is folded into a literal. When the compiler can prove the index in range, as with a loop counter, a masked value, or a test such as \`if i >= 30\` that has returned, the read is a single load; otherwise one compare guards it.
- **\`mut\` parameters.** A quarter round or mixing step can update the caller's locals directly. An optimized build copies a small one into the call site, so 16 cipher words stay in Wasm locals instead of an array.
- **Full unrolling.** A \`for\` loop with constant bounds is copied once per step when the counter selects a table entry, a view slot, or an address. Then table reads become literals and addresses become fixed instruction offsets.
- **Unrolling as far as the variables rotate.** The rounds of a hash hand their variables on: \`h = g\`, \`g = f\` and so on. After as many rounds as there are variables, each is back in its place, so the body is copied that many times, the moves go away, and the loop stays. SHA-256 is as fast this way as unrolled in full, at half the size.
- **Two passes at a time.** A loop with bounds known only at run time does two passes per turn when they do not wait for each other, as in the inner loop of a matrix multiply. A last one over is done after it.
- **Recurrences in chunks.** In \`h = h * 31 + x\`, as in a polynomial hash, every pass waits for the multiplication of the one before. The fast build works four passes out on their own, from zero, and then does \`h = h * 31⁴ + part\`, so the chunks overlap in the processor. Such a loop runs two to three times as fast.
- **Moving work out of loops.** In \`c[i * n + j]\`, a loop over \`j\` never changes \`i * n * 8\`, so that goes in a local before the loop. It took a quarter off the matrix multiply.
- **Working values out where they are used.** \`let d = c ^ rotl(e, 1)\` runs right before the first use of \`d\`, not where it is written, when nothing in between can tell. Fewer values wait at one time, so more of them stay in registers. It made SHA-3 a third faster and BLAKE2s a fifth smaller.
- **Neighbors share an address.** \`a[q]\`, \`a[q + 1]\` and \`a[p + half]\`, where that is \`q\`, work their address out once, and the rest is in the instructions. What was just read and cannot have changed is not read again. It made the FFT a tenth faster and N-body a sixth smaller.
- **Address folding.** A constant part of an address, such as \`base + 16\`, moves into the load or store instruction's offset. An index cut from a word, \`te[(x >> 16) & 255]\`, takes the entry size into its shift and mask, \`(x >> 14) & 1020\`, as Clang does.
- **Bit algebra.** \`(a & b) ^ (a & c)\` reads \`a\` once, as \`a & (b ^ c)\`, which takes an operation out of every SHA-2 round and SHA-1's middle twenty.
- **Rotated loops.** \`while\` and \`for\` test the condition at the bottom, which saves a branch per iteration.
- **Tests asked once.** A search loop ends because it found something or ran out, and the code after it asks which. Where the way out already says, it goes straight to the right branch.
- **Cleanup after inlining and unrolling.** A counter that unrolling made constant folds into the code around it, so \`if i & 3 == 0\` in an unrolled loop disappears where it is false. Values nobody reads, code that cannot run, blocks nothing branches to, and unused locals are dropped. Locals whose values are never live at the same time share one slot, so an unrolled SHA-256 needs 14 locals rather than hundreds.
- **Inlining.** Small functions are copied into their callers. A function called from one place moves there and is dropped, unless it is large and that place is a loop, where V8 runs the call faster.

Clang can prove that two arrays in linear memory never overlap, which Indy cannot, as a view is only an address. Where it matters, read the value into a variable before the loop.

Before these changes, SHA-3 took 3.7× as long as C, BLAKE2s 2.5×, and ChaCha20 4.5×. Where the fast build runs ahead, as on SHA-1, SHA-256 and BLAKE2s, it has unrolled round loops that Clang keeps rolled; the cost is size. The small build unrolls no loops, and copies a function into its callers only where that makes the module smaller, or where the function is small and the call sits in a loop: there a call costs more time than the copy costs bytes. All four builds run on the same V8 backend, so the differences come from the Wasm each compiler hands it.

The sources are in [tests/compare](../tests/compare). Re-run with \`node scripts/bench_compare.mjs\`, or add \`--write docs/PERFORMANCE.md\` to refresh this section. To see why one side is faster, \`node scripts/compare_wat.mjs\` writes both modules as WAT to \`dist/wat\` and counts their instructions, locals, loads, stores, branches, and calls.\n`;
  writeDocSection(writePath, "bench_compare", md);
  console.log(`wrote ${writePath}`);
}
