/**
 * Node — load a .indy file from disk (compiles)
 *
 *   node examples/node/load_file.mjs
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Indy, { loadIndy } from "../../src/indy.js";

const here = dirname(fileURLToPath(import.meta.url));
const path = join(here, "../lab/fibonacci.indy");

const source = readFileSync(path, "utf8");
const mod = await Indy(source, { print: (line) => console.log(line) });
console.log("fib(10) =", mod.fib(10));
mod.runMain();

const mod2 = await loadIndy(path, {
  cacheKey: "fib-file",
  fetch: async (url) => ({
    ok: true,
    status: 200,
    text: async () => readFileSync(url, "utf8"),
  }),
});
console.log("cached load fib(8) =", mod2.fib(8));
