/**
 * Node — tagged template embed
 *
 *   node examples/node/hello.mjs
 */

import Indy, { loadIndy } from "../../src/indy.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const mod = await Indy`
export fn greet(name: string) -> string
  "hello from Indy, " + name

fn main()
  print(greet("Node"))
`;

mod.runMain();
console.log("greet export:", mod.greet("again"));

// Same source → cached module (no recompile)
const again = await Indy`
export fn greet(name: string) -> string
  "hello from Indy, " + name

fn main()
  print(greet("Node"))
`;
console.log("cached same instance:", again.instance === mod.instance);

const root = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(root, "../lab/countdown.indy"), "utf8");
const countdown = await Indy(source, { cacheKey: "countdown-file" });
countdown.runMain();

const labHello = join(root, "../lab/hello.indy");
const fromLoad = await loadIndy(labHello, {
  fetch: async (url) => {
    const body = readFileSync(url, "utf8");
    return { ok: true, status: 200, text: async () => body };
  },
});
fromLoad.runMain();
