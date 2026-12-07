/**
 * Optional Indy stdlib — pass into load(..., extraEnv), not part of the default env.
 *
 *   import { load } from "./indy-runtime.js";
 *   import { indyStdlib } from "./indy-stdlib.js";
 *   const exports = await load("./app.wasm", indyStdlib);
 *
 * Declare matching `extern fn` in Indy source.
 */

export const indyStdlib = {
  now_ms: () => performance.now(),
  random: () => Math.random(),

  sqrt: (x) => Math.sqrt(x),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  abs_f64: (x) => Math.abs(x),
  abs_i32: (n) => Math.abs(n | 0) | 0,
  log: (x) => Math.log(x),
  log10: (x) => Math.log10(x),

  min_i32: (a, b) => Math.min(a | 0, b | 0) | 0,
  max_i32: (a, b) => Math.max(a | 0, b | 0) | 0,
  min_f64: (a, b) => Math.min(a, b),
  max_f64: (a, b) => Math.max(a, b),

  sin: (x) => Math.sin(x),
  cos: (x) => Math.cos(x),
  atan2: (y, x) => Math.atan2(y, x),
  pow: (a, b) => Math.pow(a, b),

  i32_f64: (n) => n,
  f64_i32: (x) => x | 0,

  parse_i32: (s) => parseInt(String(s), 10) | 0,
};

/** Indy extern declarations for the stdlib (paste / include in source). */
export const indyStdlibExterns = `# Optional stdlib — load with indyStdlib as extraEnv
extern fn now_ms() -> f64
extern fn random() -> f64
extern fn sqrt(x: f64) -> f64
extern fn floor(x: f64) -> f64
extern fn ceil(x: f64) -> f64
extern fn abs_f64(x: f64) -> f64
extern fn abs_i32(n: i32) -> i32
extern fn log(x: f64) -> f64
extern fn log10(x: f64) -> f64
extern fn min_i32(a: i32, b: i32) -> i32
extern fn max_i32(a: i32, b: i32) -> i32
extern fn min_f64(a: f64, b: f64) -> f64
extern fn max_f64(a: f64, b: f64) -> f64
extern fn sin(x: f64) -> f64
extern fn cos(x: f64) -> f64
extern fn atan2(y: f64, x: f64) -> f64
extern fn pow(a: f64, b: f64) -> f64
extern fn i32_f64(n: i32) -> f64
extern fn f64_i32(x: f64) -> i32
extern fn parse_i32(s: string) -> i32
`;
