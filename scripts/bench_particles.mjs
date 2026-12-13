import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, instantiateIndy } from "../src/indy.js";

const arenaSource = readFileSync(new URL("../examples/lab/arena_particles.indy", import.meta.url), "utf8");
const packedSource = readFileSync(new URL("../examples/lab/arena_particles_packed.indy", import.meta.url), "utf8");
const simdSource = readFileSync(new URL("../examples/lab/arena_particles_simd.indy", import.meta.url), "utf8");
const packedF64Source = packedSource.replace("memory 1..9", "memory 1..17")
  .replace("memory_size() < 9 and not arena_init(8)", "memory_size() < 17 and not arena_init(16)")
  .replaceAll("slice_f32", "slice_f64")
  .replaceAll("arena_f32", "arena_f64")
  .replaceAll("] = f32(", "] = f64(");
const gcSource = arenaSource.replace("memory 1..9\n", "")
  .replace("  if memory_size() < 9 and not arena_init(8)\n    return null\n  arena_reset()\n", "")
  .replaceAll("slice_f32", "f64[]")
  .replaceAll("arena_f32(COUNT)", "f64[COUNT]")
  .replaceAll("] = f32(", "] = f64(");
const viewSource = arenaSource.replaceAll("slice_f32", "view_f32")
  .replaceAll("arena_f32(COUNT)", "view_f32(arena_alloc(COUNT * 4, 4))")
  .replaceAll("x.len", "COUNT");
const viewF64Source = viewSource.replace("memory 1..9", "memory 1..17")
  .replace("memory_size() < 9 and not arena_init(8)", "memory_size() < 17 and not arena_init(16)")
  .replaceAll("view_f32", "view_f64")
  .replaceAll("arena_alloc(COUNT * 4, 4)", "arena_alloc(COUNT * 8, 8)")
  .replaceAll("] = f32(", "] = f64(");

async function loadIndy(bytes) {
  const { exports } = await instantiateIndy(bytes, () => {});
  return { exports, bytes: bytes.length };
}

function optimizeWasm(bytes, level) {
  const dir = mkdtempSync(join(tmpdir(), "indy-wasm-opt-"));
  try {
    const input = join(dir, "input.wasm");
    const output = join(dir, "output.wasm");
    writeFileSync(input, bytes);
    const result = spawnSync("wasm-opt", [
      "--enable-gc", "--enable-reference-types", "--enable-bulk-memory",
      "--enable-nontrapping-float-to-int", "--enable-multivalue", "--enable-simd",
      level, input, "-o", output,
    ], { stdio: "inherit" });
    if (result.error?.code === "ENOENT") {
      throw new Error("--wasm-opt requires Binaryen's wasm-opt on PATH");
    }
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`wasm-opt ${level} failed`);
    return readFileSync(output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function loadC(flags) {
  const dir = mkdtempSync(join(tmpdir(), "indy-particles-"));
  try {
    const output = join(dir, "particles.wasm");
    const source = fileURLToPath(new URL("./bench/particles.c", import.meta.url));
    const result = spawnSync("clang", [
      "--target=wasm32-unknown-unknown", ...flags, "-nostdlib", "-ffreestanding",
      "-Wl,--no-entry", "-Wl,--export=create", "-Wl,--export=step", "-Wl,--export=checksum",
      "-o", output, source,
    ], { stdio: "inherit" });
    if (result.error?.code === "ENOENT") return null;
    if (result.error) throw result.error;
    if (result.status !== 0) return null;
    const bytes = readFileSync(output);
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes));
    return { exports, bytes: bytes.length };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const layouts = [
  { name: "Indy checked f32 slices", source: arenaSource },
  { name: "Indy packed f32 slices", source: packedSource, levels: ["-O2", "-O3", "-Os"] },
  { name: "Indy packed, optimizer off", source: packedSource, optimize: false },
  { name: "Indy packed f64 slices", source: packedF64Source, levels: ["-O3"] },
  { name: "Indy explicit SIMD f32", source: simdSource, levels: ["-O3"] },
  { name: "Indy raw f32 views", source: viewSource },
  { name: "Indy raw f64 views", source: viewF64Source },
  { name: "Indy GC f64", source: gcSource, levels: ["-O3"] },
];
const runs = [];
for (const { name, source, optimize, levels = [] } of layouts) {
  const { bytes } = compile(source, { optimize });
  runs.push([name, await loadIndy(bytes)]);
  if (process.argv.includes("--wasm-opt")) {
    for (const level of levels) {
      const optimized = optimizeWasm(bytes, level);
      runs.push([`${name} + wasm-opt ${level}`, await loadIndy(optimized)]);
    }
  }
}
const c = loadC(["-O2"]);
if (c) runs.push(["Clang -O2 f32", c]);
else console.log("C omitted because Clang could not build the Wasm kernel.");
if (c && process.argv.includes("--c-simd")) {
  const scalar = loadC(["-O3"]);
  const simd = loadC(["-O3", "-msimd128"]);
  if (scalar) runs.push(["Clang -O3 scalar f32", scalar]);
  if (simd) runs.push(["Clang -O3 SIMD f32", simd]);
}

const warmup = 40;
const sampleSteps = 120;
const sampleCount = 7;
const variants = runs.map(([name, { exports, bytes }]) => ({
  name, exports, bytes, state: exports.create(), samples: [],
}));
for (const { name, state } of variants) assert.notEqual(state, null, `${name} failed to initialize`);

function check() {
  const values = variants.map(({ exports, state }) => exports.checksum(state));
  assert(values[0] > 0, "particle buffers must contain data");
  for (const value of values) assert.equal(value, values[0]);
  return values[0];
}

check();
for (const variant of variants) {
  for (let i = 0; i < warmup; i++) variant.exports.step(variant.state);
}
check();
for (let trial = 0; trial < sampleCount; trial++) {
  for (let i = 0; i < variants.length; i++) {
    const { exports, state, samples } = variants[(i + trial) % variants.length];
    const start = performance.now();
    for (let step = 0; step < sampleSteps; step++) exports.step(state);
    samples.push((performance.now() - start) / sampleSteps);
  }
  check();
}

console.table(variants.map(({ name, bytes, samples }) => ({
  variant: name,
  "Wasm bytes": bytes,
  "median ms/step": samples.sort((a, b) => a - b)[Math.floor(sampleCount / 2)].toFixed(3),
})));
console.log(`32,768 particles, ${warmup + sampleCount * sampleSteps} steps per variant, matching checksum ${check()}`);
