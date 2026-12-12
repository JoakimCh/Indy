/**
 * Slim Indy runtime for precompiled .wasm (no compiler).
 *
 *   import { load, indyEnv } from "./indy-runtime.js";
 *   const { greet } = await load("./greet.wasm", { scale: (x) => x * 32 });
 */

export const indyStrings = {
  str_i32: (n) => String(n | 0),
  str_i64: (n) => String(typeof n === "bigint" ? n : BigInt(n)),
  str_f64: (n) => String(n),
  str_bool: (n) => (n ? "true" : "false"),
  __indy_str_index_of: (s, part, from) => s.indexOf(part, from),
  __indy_str_last_index_of: (s, part) => s.lastIndexOf(part),
  __indy_str_upper: (s) => s.toUpperCase(),
  __indy_str_lower: (s) => s.toLowerCase(),
  __indy_str_trim: (s) => s.trim(),
  __indy_str_trim_start: (s) => s.trimStart(),
  __indy_str_trim_end: (s) => s.trimEnd(),
  __indy_str_replace: (s, old, replacement) => s.replaceAll(old, () => replacement),
  __indy_str_parse_f64: (s) => {
    const text = s.trim().replaceAll("_", "");
    return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) || /^[+-]?Infinity$/.test(text) ? Number(text) : NaN;
  },
};

/** Thrown by Indy's panic and failed asserts. */
export class IndyPanic extends Error {
  constructor(message) {
    super(message);
    this.name = "IndyPanic";
  }
}

export const indyEnv = {
  print_str: (...args) => console.log(...args),
  __indy_ref_eq: (left, right) => left === right,
  __indy_panic: (message) => {
    throw new IndyPanic(message);
  },
  ...indyStrings,
};

export const compileOptions = {
  builtins: ["js-string"],
  importedStringConstants: "",
};

/**
 * Fallback for engines without native `importedStringConstants` (e.g. Node 22).
 * Import field name → JS string. Engines that honor compileOptions ignore this entry.
 */
export function stringConstantImports() {
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== "string") return undefined;
        return key;
      },
    }
  );
}

/**
 * @param {string | URL} url
 * @param {Record<string, Function>} [extraEnv]  extern fns / overrides
 * @returns {Promise<WebAssembly.Exports>}
 */
export async function load(url, extraEnv = {}) {
  const bytes = await fetch(url).then((r) => r.arrayBuffer());
  const { instance } = await WebAssembly.instantiate(
    bytes,
    {
      "": stringConstantImports(),
      env: { ...indyEnv, ...extraEnv },
    },
    compileOptions
  );
  return instance.exports;
}
