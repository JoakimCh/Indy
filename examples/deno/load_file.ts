/**
 * Deno — loadIndy from a file URL (compiles)
 *
 *   deno run --allow-read examples/deno/load_file.ts
 */

import Indy, { loadIndy } from "../../src/indy.js";

const url = new URL("../lab/points.indy", import.meta.url);
const mod = await loadIndy(url);
mod.runMain();

const fibUrl = new URL("../lab/fibonacci.indy", import.meta.url);
const fib = await loadIndy(fibUrl);
console.log("fib(9) =", fib.fib(9));

const tiny = await Indy`
fn double(n: i32) -> i32
  n * 2
`;
console.log("double(21) =", tiny.double(21));
