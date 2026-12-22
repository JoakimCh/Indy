#!/usr/bin/env node
/**
 * The Wasm that Clang and Indy produce for each tests/compare kernel, as text
 * to read side by side, plus a count of what each module's code does.
 *
 *   node scripts/compare_wat.mjs                  all cases
 *   node scripts/compare_wat.mjs sha256 chacha20  only these
 *   node scripts/compare_wat.mjs --out dir        where the .wat files go (default dist/wat)
 *   node scripts/compare_wat.mjs --no-optimize    Indy with its optimizer off
 *   node scripts/compare_wat.mjs --cflags "-O2"   other Clang flags (default -O3 -mbulk-memory)
 *
 * Writes <name>.indy.wat and <name>.c.wat. The Indy side is the compiler's
 * own text, which keeps the source's local names; the C side is printed by
 * WABT's wasm2wat (the wabt dev dependency: npm install) and needs clang with
 * wasm-ld. Both print one instruction per line, so the counts compare.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { compile } from "../src/indy.js";
import { CASES as HASHES, PROGRAMS, C_FLAGS, buildC, compareDir, root, toWat } from "./compare/cases.mjs";

const CASES = [...HASHES, ...PROGRAMS];
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? null : args.splice(i, 2)[1];
};
const outDir = resolve(option("--out") ?? join(root, "dist/wat"));
const cflags = option("--cflags")?.split(/\s+/).filter(Boolean) ?? C_FLAGS;
const optimize = !args.includes("--no-optimize");
const only = args.filter((a) => !a.startsWith("-"));
const cases = only.length ? CASES.filter((c) => only.includes(c.name)) : CASES;
if (only.length && cases.length !== only.length) {
  console.error(`unknown case; choose from ${CASES.map((c) => c.name).join(", ")}`);
  process.exit(1);
}

/**
 * What a module's code does, counted from its text: one instruction per line
 * inside a function, as wasm2wat prints them unfolded.
 */
function countWat(wat) {
  const counts = { functions: 0, instructions: 0, locals: 0, localOps: 0, loads: 0, stores: 0, branches: 0, calls: 0 };
  let inFunc = false;
  for (const raw of wat.split("\n")) {
    if (/^  \(func /.test(raw)) {
      inFunc = true;
      counts.functions++;
      continue;
    }
    if (/^  \(/.test(raw)) inFunc = false;
    if (!inFunc) continue;
    const line = raw.trim();
    if (line.startsWith("(local")) {
      counts.locals += (line.match(/\(local /g) ?? []).length;
      continue;
    }
    const op = line.split(/[\s)]/)[0];
    // An empty else is in the text but not in the binary.
    if (!op || op === "end" || op === "else") continue;
    counts.instructions++;
    if (/^local\./.test(op)) counts.localOps++;
    else if (/\.load/.test(op)) counts.loads++;
    else if (/\.store/.test(op)) counts.stores++;
    else if (/^br(_if|_table)?$/.test(op)) counts.branches++;
    else if (/^(return_)?call/.test(op)) counts.calls++;
  }
  return counts;
}

const haveWabt = (await toWat(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))) !== null;
mkdirSync(outDir, { recursive: true });

const columns = ["instructions", "locals", "localOps", "loads", "stores", "branches", "calls"];
const heads = ["instrs", "locals", "local.*", "loads", "stores", "branches", "calls", "bytes"];
const cell = (v) => String(v).padStart(9);
console.log(`${"".padEnd(16)}${heads.map(cell).join("")}`);
let cMissing = false;
const line = (name, label, wat, bytes) => {
  const counts = countWat(wat);
  console.log(`${name.padEnd(11)}${label.padEnd(5)}${columns.map((k) => cell(counts[k])).join("")}${cell(bytes.length)}`);
};
for (const c of cases) {
  const file = join(compareDir, `${c.name}.indy`);
  const indy = compile(readFileSync(file, "utf8"), { file, readFile: (p) => readFileSync(p, "utf8"), optimize });
  writeFileSync(join(outDir, `${c.name}.indy.wat`), indy.wat);
  line(c.name, "Indy", indy.wat, indy.bytes);
  const cBytes = haveWabt ? buildC(c, cflags) : null;
  if (!cBytes) {
    cMissing = true;
    continue;
  }
  const wat = await toWat(cBytes);
  writeFileSync(join(outDir, `${c.name}.c.wat`), wat);
  line("", "C", wat, cBytes);
}
console.log(`\nwrote ${relative(process.cwd(), outDir) || "."}/<case>.indy.wat${cMissing ? "" : " and <case>.c.wat"}` +
  `${optimize ? "" : " (Indy unoptimized)"}; C is clang ${cflags.join(" ")}`);
if (cMissing) {
  console.log(haveWabt ? "(C skipped: clang with wasm-ld is not installed)" : "(C skipped: run npm install for the wabt package)");
}
