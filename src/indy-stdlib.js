/**
 * Optional Indy stdlib: pass it into load(..., extraEnv). It is not part of
 * the default env.
 *
 *   import { load } from "./indy-runtime.js";
 *   import { indyStdlib } from "./indy-stdlib.js";
 *   const exports = await load("./app.wasm", indyStdlib);
 *
 * Declare matching `extern fn` in Indy source (indyStdlibExterns).
 *
 * Only what Indy has no builtin for is here: the time. sin, pow, random and
 * the rest of JavaScript's Math are builtins now, which every loader wires to
 * Math through the "indy:math" import module; sqrt, floor and the like are
 * single Wasm instructions. The math entries below stay for programs that
 * still declare them with extern fn, which wins over the builtin.
 */

export const indyStdlib = {
  now_ms: () => performance.now(),
  random: () => Math.random(),
  sin: (x) => Math.sin(x),
  cos: (x) => Math.cos(x),
  tan: (x) => Math.tan(x),
  atan2: (y, x) => Math.atan2(y, x),
  exp: (x) => Math.exp(x),
  log: (x) => Math.log(x),
  log2: (x) => Math.log2(x),
  log10: (x) => Math.log10(x),
  pow: (a, b) => Math.pow(a, b),
};

/** Indy extern declarations for the stdlib (paste / include in source). */
export const indyStdlibExterns = `# Optional stdlib: load with indyStdlib as extraEnv.
extern fn now_ms() -> f64
`;
