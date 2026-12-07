/**
 * Slim runtime + extern env
 *
 *   node scripts/indy.mjs build examples/lab/extern_demo.indy --out-dir dist
 *   node examples/node/runtime_extern.mjs
 */

import { load } from "../../src/indy-runtime.js";
import { installLocalFetch } from "./local_fetch.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

installLocalFetch();

const here = dirname(fileURLToPath(import.meta.url));
const { hello, main } = await load(join(here, "../../dist/extern_demo.wasm"), {
  scale: (x) => x * 32,
  label: () => "score",
});

console.log(hello());
main();
