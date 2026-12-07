/**
 * Headless check: Indy FFT over shared memory (no mic).
 *
 *   node examples/node/spectrum_fft.mjs
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Indy from "../../src/indy.js";
import { indyStdlib } from "../../src/indy-stdlib.js";
import { memViews } from "../../src/indy-memory.js";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../lab/web_spectrum.indy"), "utf8");

const mod = await Indy(source, { env: indyStdlib, fresh: true });
const mem = memViews(mod.exports);

const N = 256;
const width = 128;
const pixelOff = mod.pixel_offset();
const freqBin = 8;

for (let i = 0; i < N; i++) {
  mem.f32[i] = Math.sin((2 * Math.PI * freqBin * i) / N);
}

const peak = mod.analyze(width);
console.log("peak bin from Indy FFT:", peak);
console.log("memory pages:", mem.pages());

if (Math.abs(peak - freqBin) > 1) {
  console.error(`expected peak near ${freqBin}, got ${peak}`);
  process.exit(1);
}

for (let x = 0; x < width; x++) {
  const bin = 1 + Math.floor((x * (N / 2 - 1)) / width);
  if (bin !== peak) continue;
  const o = pixelOff + x * 4;
  const energy = mem.u8[o] + mem.u8[o + 1] + mem.u8[o + 2];
  if (energy < 40) {
    console.error(`column x=${x} too dark (${energy})`);
    process.exit(1);
  }
  console.log("peak column energy:", energy);
}

console.log("shared-memory FFT OK");
