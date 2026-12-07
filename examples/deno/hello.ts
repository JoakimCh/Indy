/**
 * Deno — tagged template embed
 *
 *   deno run examples/deno/hello.ts
 */

import Indy from "../../src/indy.js";

const mod = await Indy`
export fn greet(name: string) -> string
  "hello from Indy, " + name

fn main()
  print(greet("Deno"))
`;

mod.runMain();
console.log("export:", mod.greet("again"));
