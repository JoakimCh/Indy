/**
 * Deno — Indy physics script beside TypeScript
 *
 *   deno run examples/deno/game_step.ts
 */

import Indy from "../../src/indy.js";

const physics = await Indy`
export fn next_v(p: i32, v: i32, lo: i32, hi: i32) -> i32
  let n = p + v
  if n < lo or n > hi
    return 0 - v
  v

export fn next_p(p: i32, v: i32, lo: i32, hi: i32) -> i32
  let n = p + v
  if n < lo
    return lo
  if n > hi
    return hi
  n
`;

let x = 0;
let v = 4;
const lo = 0;
const hi = 20;

console.log("tick | x | v");
for (let t = 0; t < 16; t++) {
  v = physics.next_v(x, v, lo, hi);
  x = physics.next_p(x, v, lo, hi);
  console.log(
    `${String(t).padStart(4)} | ${String(x).padStart(2)} | ${v}`,
  );
}
