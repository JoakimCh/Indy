/**
 * Optional Indy stdlib — pass into load(..., extraEnv), not part of the default env.
 *
 *   import { load } from "./indy-runtime.js";
 *   import { indyStdlib } from "./indy-stdlib.js";
 *   const exports = await load("./app.wasm", indyStdlib);
 *
 * Declare matching `extern fn` in Indy source.
 *
 * Only what Wasm has no instruction for is here. sqrt, floor, ceil, trunc,
 * round, abs, min, max, the number conversions, and s.parse_i32() are Indy
 * builtins and need no host.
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
export const indyStdlibExterns = `# Optional stdlib — load with indyStdlib as extraEnv.
# sqrt, floor, ceil, trunc, round, abs, min, and max are builtins.
extern fn now_ms() -> f64
extern fn random() -> f64
extern fn sin(x: f64) -> f64
extern fn cos(x: f64) -> f64
extern fn tan(x: f64) -> f64
extern fn atan2(y: f64, x: f64) -> f64
extern fn exp(x: f64) -> f64
extern fn log(x: f64) -> f64
extern fn log2(x: f64) -> f64
extern fn log10(x: f64) -> f64
extern fn pow(a: f64, b: f64) -> f64
`;
