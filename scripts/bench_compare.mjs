#!/usr/bin/env node
/**
 * Throughput of the tests/compare kernels: Indy against Clang -O3, both as
 * Wasm in this Node. Each result is checked against the reference first.
 *
 *   node scripts/bench_compare.mjs                 all cases
 *   node scripts/bench_compare.mjs sha256 chacha20 only these
 *   node scripts/bench_compare.mjs --size 65536    bytes per call (default 1 MiB)
 *   node scripts/bench_compare.mjs --write docs/COMPARE.md
 *   node scripts/bench_compare.mjs --tiered       keep V8's baseline tier
 *
 * By default every module compiles straight to V8's optimizing tier, so the
 * timings do not depend on when a function happens to tier up.
 */
import { writeFileSync } from "node:fs";
import v8 from "node:v8";
import { CASES, C_FLAGS, INPUT_MAX, hex, loadC, loadIndy, testBytes, testKey } from "./compare/cases.mjs";

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? null : args.splice(i, 2)[1];
};
const writePath = option("--write");
const tiered = args.includes("--tiered");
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
  const indy = await loadIndy(c);
  const cm = loadC(c);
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
      (cm ? `   C ${mbps(cMs).toFixed(0).padStart(5)} MB/s   Indy/C time ${(indyMs / cMs).toFixed(2)}×` : "   C skipped"),
  );
}

if (writePath) {
  const mb = (ms) => (size / 1e6 / (ms / 1e3)).toFixed(0);
  let md = `# Indy and C on the same hashes and ciphers

Node ${process.version} on ${process.platform} ${process.arch}, ${new Date().toISOString().slice(0, 10)}.${tiered ? "" : " Both sides compile straight to V8's optimizing tier (\`--no-liftoff\`)."} Each kernel processes ${size.toLocaleString("en-US")} bytes per call. Throughput is the fastest of fifteen samples taken after a warmup, alternating Indy and C so both see the same machine load. C is Clang \`${C_FLAGS.join(" ")}\` for \`wasm32\`, run in the same Node. “Indy / C” divides Indy's time by C's, so 1.00× is a tie and 2.00× means Indy takes twice as long.

Before timing, both results must match the reference: \`node:crypto\`, \`zlib\`, or a JavaScript version checked against published vectors. \`node scripts/test_compare.mjs\` checks many more lengths.

| Kernel | Indy MB/s | C MB/s | Indy / C | Indy bytes | C bytes |
|---|---:|---:|---:|---:|---:|
`;
  for (const r of rows) {
    md += `| ${r.c.title} | ${mb(r.indyMs)} | ${r.cMs ? mb(r.cMs) : "—"} | ${r.cMs ? (r.indyMs / r.cMs).toFixed(2) + "×" : "—"} | ${r.indySize.toLocaleString("en-US")} | ${r.cSize ? r.cSize.toLocaleString("en-US") : "—"} |\n`;
  }
  md += `\nThe sources are in [tests/compare](../tests/compare). Re-run with \`node scripts/bench_compare.mjs\`, or add \`--write docs/COMPARE.md\` to refresh this page.\n`;
  writeFileSync(writePath, md);
  console.log(`wrote ${writePath}`);
}
