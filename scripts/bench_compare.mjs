#!/usr/bin/env node
/**
 * Throughput of the tests/compare kernels: Indy against Clang -O3, both as
 * Wasm in this Node. Each result is checked against the reference first.
 *
 *   node scripts/bench_compare.mjs                 all cases
 *   node scripts/bench_compare.mjs sha256 chacha20 only these
 *   node scripts/bench_compare.mjs --size 65536    bytes per call (default 1 MiB)
 *   node scripts/bench_compare.mjs --write docs/PERFORMANCE.md   refresh its section
 *   node scripts/bench_compare.mjs --tiered       keep V8's baseline tier
 *   node scripts/bench_compare.mjs --small        Indy's build for small code
 *                                                 against Clang -Os
 *
 * By default every module compiles straight to V8's optimizing tier, so the
 * timings do not depend on when a function happens to tier up.
 */
import { writeDocSection } from "./doc_section.mjs";
import v8 from "node:v8";
import { CASES, C_FLAGS, INPUT_MAX, hex, loadC, loadIndy, testBytes, testKey } from "./compare/cases.mjs";

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? null : args.splice(i, 2)[1];
};
const writePath = option("--write");
const tiered = args.includes("--tiered");
const small = args.includes("--small");
const cFlags = small ? ["-Os", ...C_FLAGS.filter((f) => !/^-O/.test(f))] : C_FLAGS;
if (!tiered) v8.setFlagsFromString("--no-liftoff");
const size = Number(option("--size") ?? INPUT_MAX);
const only = args.filter((a) => !a.startsWith("-"));
const cases = only.length ? CASES.filter((c) => only.includes(c.name)) : CASES;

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
 * Alternate the implementations so both see the same machine load, and keep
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
  const indy = await loadIndy(c, small ? { optimize: "size" } : {});
  const cm = loadC(c, cFlags);
  for (const mod of [indy, cm]) {
    if (mod && hex(mod.digest(data, key)) !== want) {
      console.error(`${c.name}: ${mod.kind} result does not match the reference`);
      process.exit(1);
    }
    mod?.setInput(data);
  }
  const [indyMs, cMs = null] = measure(cm ? [indy, cm] : [indy], size);
  const mbps = (ms) => size / 1e6 / (ms / 1e3);
  const row = { c, indyMs, cMs, indySize: indy.size, cSize: cm?.size };
  rows.push(row);
  console.log(
    `${c.name.padEnd(10)} Indy ${mbps(indyMs).toFixed(0).padStart(5)} MB/s` +
      (cm ? `   C ${mbps(cMs).toFixed(0).padStart(5)} MB/s   Indy/C time ${(indyMs / cMs).toFixed(2)}×` : "   C skipped") +
      `   bytes Indy ${String(indy.size).padStart(5)}${cm ? `  C ${String(cm.size).padStart(5)}` : ""}`,
  );
}

if (writePath && small) {
  const mb = (ms) => (size / 1e6 / (ms / 1e3)).toFixed(0);
  let md = `## Small builds against C

The same kernels and method as above, with Indy's build for small code (\`indy compile --small\`, or \`optimize: "size"\`) against Clang \`${cFlags.join(" ")}\`. Node ${process.version}, ${new Date().toISOString().slice(0, 10)}.

| Kernel | Indy MB/s | C MB/s | Indy / C | Indy bytes | C bytes |
|---|---:|---:|---:|---:|---:|
`;
  for (const r of rows) {
    md += `| ${r.c.title} | ${mb(r.indyMs)} | ${r.cMs ? mb(r.cMs) : "—"} | ${r.cMs ? (r.indyMs / r.cMs).toFixed(2) + "×" : "—"} | ${r.indySize.toLocaleString("en-US")} | ${r.cSize ? r.cSize.toLocaleString("en-US") : "—"} |\n`;
  }
  md += `
A small build unrolls no loops, and copies a function into its callers only where that makes the module smaller, or where the function is small and the call sits in a loop: there a call costs more time than the copy costs bytes. Where Indy is slower, on SHA-256 and SHA-512, each round reads its constant from a GC array with a bounds check, while C loads it from linear memory. Re-run with \`node scripts/bench_compare.mjs --small --write docs/PERFORMANCE.md\`.\n`;
  writeDocSection(writePath, "bench_compare_small", md);
  console.log(`wrote ${writePath}`);
} else if (writePath) {
  const mb = (ms) => (size / 1e6 / (ms / 1e3)).toFixed(0);
  let md = `## Hashes and ciphers against C

Node ${process.version} on ${process.platform} ${process.arch}, ${new Date().toISOString().slice(0, 10)}.${tiered ? "" : " Both sides compile straight to V8's optimizing tier (\`--no-liftoff\`)."} Each kernel processes ${size.toLocaleString("en-US")} bytes per call. Throughput is the fastest of fifteen samples taken after a warmup, alternating Indy and C so both see the same machine load. C is Clang \`${C_FLAGS.join(" ")}\` for \`wasm32\`, run in the same Node. “Indy / C” divides Indy's time by C's, so 1.00× is a tie and 2.00× means Indy takes twice as long.

Before timing, both results must match the reference: \`node:crypto\`, \`zlib\`, or a JavaScript version checked against published vectors. \`node scripts/test_compare.mjs\` checks many more lengths.

| Kernel | Indy MB/s | C MB/s | Indy / C | Indy bytes | C bytes |
|---|---:|---:|---:|---:|---:|
`;
  for (const r of rows) {
    md += `| ${r.c.title} | ${mb(r.indyMs)} | ${r.cMs ? mb(r.cMs) : "—"} | ${r.cMs ? (r.indyMs / r.cMs).toFixed(2) + "×" : "—"} | ${r.indySize.toLocaleString("en-US")} | ${r.cSize ? r.cSize.toLocaleString("en-US") : "—"} |\n`;
  }
  md += `
### What lets Indy keep up

Each Indy kernel is written in plain Indy, and the C twin in plain portable C. No intrinsics or SIMD are used on either side. These language features and optimizations close most of the gap:

- **Integer builtins.** \`rotl\`, \`rotr\`, \`bswap\`, \`>>>\`, and the unsigned operations are single instructions or short sequences, not calls.
- **Wide memory access.** \`load_i64\`, \`store_i64\`, \`view_u16\`, and \`view_i64\` read a whole word at once.
- **\`const\` arrays.** Round constants and S-boxes are immutable tables. When the index is known, the entry is folded into a literal.
- **\`mut\` parameters.** A quarter round or mixing step can update the caller's locals directly. An optimized build copies a small one into the call site, so 16 cipher words stay in Wasm locals instead of an array.
- **Full unrolling.** A \`for\` loop with constant bounds is copied once per step when the counter selects a table entry, a view slot, or an address. Then table reads become literals and addresses become fixed instruction offsets.
- **Address folding.** A constant part of an address, such as \`base + 16\`, moves into the load or store instruction's offset.
- **Rotated loops.** \`while\` and \`for\` test the condition at the bottom, which saves a branch per iteration.
- **Cleanup after inlining and unrolling.** A counter that unrolling made constant folds into the code around it, so \`if i & 3 == 0\` in an unrolled loop disappears where it is false. Values nobody reads, code that cannot run, blocks nothing branches to, and unused locals are dropped. Locals whose values are never live at the same time share one slot, so an unrolled SHA-256 needs 14 locals rather than hundreds.
- **Inlining.** Small functions are copied into their callers. A function called from one place moves there and is dropped, unless it is large and that place is a loop, where V8 runs the call faster.

Before these changes, SHA-3 took 3.7× as long as C, BLAKE2s 2.5×, and ChaCha20 4.5×. Where Indy now runs ahead, as on SHA-256 and BLAKE2s, it has unrolled round loops that Clang keeps rolled. The cost is size: compare the byte columns. Both sides run on the same V8 backend, so the differences come from the Wasm each compiler hands it.

The sources are in [tests/compare](../tests/compare). Re-run with \`node scripts/bench_compare.mjs\`, or add \`--write docs/PERFORMANCE.md\` to refresh this section. To see why one side is faster, \`node scripts/compare_wat.mjs\` writes both modules as WAT to \`dist/wat\` and counts their instructions, locals, loads, stores, branches, and calls.\n`;
  writeDocSection(writePath, "bench_compare", md);
  console.log(`wrote ${writePath}`);
}
