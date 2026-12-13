#!/usr/bin/env node
/**
 * Times the particle-life step of examples/lab/web_swarm.indy against the
 * same step in JavaScript (web_swarm.js), from the same starting state, and
 * checks that one step of each lands in the same place.
 *
 *   node scripts/bench_swarm.mjs                 4096 to 65536 particles
 *   node scripts/bench_swarm.mjs 16384 --steps 50
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, instantiateIndy } from "../src/indy.js";
import { createJsStep } from "../examples/lab/web_swarm.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const stepsAt = args.indexOf("--steps");
const steps = stepsAt >= 0 ? Number(args.splice(stepsAt, 2)[1]) : 40;
const counts = args.length ? args.map(Number) : [4096, 16384, 65536];

const source = readFileSync(join(root, "examples/lab/web_swarm.indy"), "utf8");
const { bytes, neededEnv } = compile(source);
const { exports: e } = await instantiateIndy(bytes, null, neededEnv);

/** A swarm of n, warmed up so it has formed clumps, and its memory layout. */
export function swarmOf(n, warm = 30) {
  const swarm = e.create(n, 7);
  for (let t = 0; t < warm; t++) e.step(swarm);
  const layout = {
    count: e.count(swarm),
    stride: e.stride(swarm),
    world: e.world_size(swarm),
    stateOffset: e.state_offset(swarm),
    matrixOffset: e.matrix_offset(swarm),
  };
  return { swarm, layout };
}

function state(layout) {
  return new Float32Array(e.memory.buffer, layout.stateOffset, 5 * layout.stride);
}

const rows = [];
for (const n of counts) {
  const { swarm, layout } = swarmOf(n);
  const start = state(layout).slice();
  const jsStep = createJsStep(e.memory, layout);

  // One step each from the same state: the positions must agree.
  e.step(swarm);
  const afterIndy = state(layout).slice();
  state(layout).set(start);
  jsStep();
  const afterJs = state(layout);
  let worst = 0;
  for (let i = 0; i < layout.count; i++) {
    worst = Math.max(worst, Math.abs(afterIndy[i] - afterJs[i]), Math.abs(afterIndy[layout.stride + i] - afterJs[layout.stride + i]));
  }
  if (!(worst < 1e-3)) throw new Error(`Indy and JavaScript disagree after one step: ${worst}`);

  const time = (run) => {
    state(layout).set(start);
    for (let t = 0; t < 5; t++) run();
    state(layout).set(start);
    const samples = [];
    for (let t = 0; t < steps; t++) {
      const t0 = performance.now();
      run();
      samples.push(performance.now() - t0);
    }
    return samples.sort((a, b) => a - b)[samples.length >> 1];
  };
  const indy = time(() => e.step(swarm));
  const js = time(jsStep);
  rows.push({ particles: n, "Indy ms": indy.toFixed(2), "JS ms": js.toFixed(2), "JS / Indy": (js / indy).toFixed(2) + "×" });
}
console.table(rows);
console.log(`median step time over ${steps} steps; one step of each agrees`);
