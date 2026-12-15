#!/usr/bin/env node
/**
 * Check each Indy kernel in tests/compare against its C twin and an
 * independent reference (node:crypto, zlib, or a small JS version that is
 * itself checked against published test vectors).
 *
 *   node scripts/test_compare.mjs            all cases
 *   node scripts/test_compare.mjs sha256 md5 only these
 *
 * The C column is skipped when clang or wasm-ld is not installed.
 */
import {
  CASES, INPUT_MAX, crc32, fnv1a32, hex, loadC, loadIndy, murmur3_32, siphash24, testBytes, testKey, toWat, watProblem, xxh32,
} from "./compare/cases.mjs";

// The JS references must match published vectors before they can judge anyone.
function checkReferences() {
  const text = (s) => new TextEncoder().encode(s);
  const expect = (label, actual, wanted) => {
    if (actual !== wanted) throw new Error(`reference ${label}: ${actual.toString(16)} != ${wanted.toString(16)}`);
  };
  expect("fnv1a('a')", fnv1a32(text("a")), 0xe40c292c);
  expect("fnv1a('foobar')", fnv1a32(text("foobar")), 0xbf9cf968);
  expect("crc32('123456789')", crc32(text("123456789")), 0xcbf43926);
  expect("murmur3('', 0)", murmur3_32(text(""), 0), 0);
  expect("murmur3('', 1)", murmur3_32(text(""), 1), 0x514e28b7);
  expect("murmur3('hello', 0)", murmur3_32(text("hello"), 0), 0x248bfa47);
  expect("murmur3(fox, 0)", murmur3_32(text("The quick brown fox jumps over the lazy dog"), 0), 0x2e4ff723);
  expect("xxh32('', 0)", xxh32(text(""), 0), 0x02cc5d05);
  expect("xxh32('abc', 0)", xxh32(text("abc"), 0), 0x32d153ff);
  expect("xxh32(fox, 0)", xxh32(text("Nobody inspects the spammish repetition"), 0), 0xe2293b2f);
  const key = Uint8Array.from({ length: 16 }, (_, i) => i);
  const msg = Uint8Array.from({ length: 15 }, (_, i) => i);
  if (hex(siphash24(msg, key)) !== "e545be4961ca29a1") throw new Error("reference siphash24 vector");
  if (hex(siphash24(new Uint8Array(0), key)) !== "310e0edd47db6f72") throw new Error("reference siphash24 empty");
}

const LENGTHS = [
  0, 1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 31, 32, 33, 55, 56, 57, 63, 64, 65,
  111, 112, 113, 127, 128, 129, 135, 136, 137, 200, 1000, 4099, 65553, INPUT_MAX,
];

checkReferences();
const only = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const cases = only.length ? CASES.filter((c) => only.includes(c.name)) : CASES;
if (only.length && cases.length !== only.length) {
  console.error(`unknown case; choose from ${CASES.map((c) => c.name).join(", ")}`);
  process.exit(1);
}

const data = testBytes(INPUT_MAX);
let failed = 0;
let cSkipped = false;
for (const c of cases) {
  const key = testKey(c);
  const impls = [];
  try {
    impls.push(await loadIndy(c));
    impls.push(await loadIndy(c, { optimize: false }));
    impls[1].kind = "Indy (unoptimized)";
    impls.push(await loadIndy(c, { optimize: "size" }));
    impls[2].kind = "Indy (small)";
  } catch (e) {
    failed++;
    console.error(`FAIL ${c.name}: Indy did not compile\n  ${e.message}`);
    continue;
  }
  const cMod = loadC(c);
  if (cMod) impls.push(cMod);
  else cSkipped = true;
  // scripts/compare_wat.mjs prints the C side as text: check that it can.
  const cWat = cMod && (await toWat(cMod.wasm));
  if (cWat === "" || (cWat && !cWat.includes("(func $run"))) {
    failed++;
    console.error(`FAIL ${c.name}: the C module did not print as text`);
    continue;
  }
  // Indy's own text must be WAT that WABT reads back.
  const watError = await watProblem(impls[0].wat);
  if (watError) {
    failed++;
    console.error(`FAIL ${c.name}: Indy's WAT does not parse: ${watError}`);
    continue;
  }
  let bad = null;
  for (const len of LENGTHS) {
    const input = data.subarray(0, len);
    const want = hex(c.ref(input, key));
    for (const impl of impls) {
      let got;
      try {
        got = hex(impl.digest(input, key));
      } catch (e) {
        got = `trap: ${e.message}`;
      }
      if (got !== want) {
        bad ??= `${impl.kind} at length ${len}:\n    want ${want.slice(0, 80)}\n    got  ${got.slice(0, 80)}`;
      }
    }
    if (bad) break;
  }
  if (bad) {
    failed++;
    console.error(`FAIL ${c.name} ${bad}`);
  } else {
    console.log(`OK  ${c.name.padEnd(10)} ${impls.map((m) => m.kind).join(", ")} match the reference at ${LENGTHS.length} lengths`);
  }
}
if (cSkipped) console.log("(C twins skipped: clang with wasm-ld is not installed)");
console.log(failed ? `\n${failed} failed` : `\nall ${cases.length} compare cases passed`);
process.exit(failed ? 1 : 0);
