/**
 * Slim runtime + optional stdlib as extraEnv
 *
 *   node scripts/indy.mjs build examples/lab/stdlib_demo.indy --out-dir dist
 *   node examples/node/stdlib_demo.mjs
 */

import { load } from "../../src/indy-runtime.js";
import { indyStdlib } from "../../src/indy-stdlib.js";
import { installLocalFetch } from "./local_fetch.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

installLocalFetch();

const here = dirname(fileURLToPath(import.meta.url));
const { main } = await load(join(here, "../../dist/stdlib_demo.wasm"), indyStdlib);
main();
