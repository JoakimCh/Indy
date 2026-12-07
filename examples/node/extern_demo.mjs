/**
 * Extern fns: Indy calls into JS
 *
 *   node examples/node/extern_demo.mjs
 */

import Indy from "../../src/indy.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../lab/extern_demo.indy"), "utf8");

const mod = await Indy(source, {
  env: {
    scale: (x) => x * 32,
    label: () => "score",
  },
});

mod.runMain();
console.log("hello() =", mod.hello());
