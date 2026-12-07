/**
 * Slim runtime — load precompiled .wasm (returns exports)
 *
 *   node scripts/indy.mjs build examples/lab/web_bounce.indy --out-dir dist
 *   node examples/node/use_prebuilt.mjs
 */

import { load } from "../../src/indy-runtime.js";
import { installLocalFetch } from "./local_fetch.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

installLocalFetch();

const here = dirname(fileURLToPath(import.meta.url));
const { next_v, next_p } = await load(join(here, "../../dist/web_bounce.wasm"));

let x = 98;
let v = 5;
v = next_v(x, v, 0, 100);
x = next_p(x, v, 0, 100);
console.log("prebuilt bounce →", { x, v });
