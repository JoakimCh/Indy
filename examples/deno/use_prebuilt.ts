/**
 *   deno run --allow-read examples/deno/use_prebuilt.ts
 *
 * (build first: deno run -A scripts/indy.mjs build examples/lab/web_bounce.indy --out-dir dist)
 */

import { load } from "../../src/indy-runtime.js";

const url = new URL("../../dist/web_bounce.wasm", import.meta.url);
const { next_v, next_p } = await load(url);

let x = 98;
let v = 5;
v = next_v(x, v, 0, 100);
x = next_p(x, v, 0, 100);
console.log("prebuilt bounce →", { x, v });
