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
};

export const indyEnv = {
  print_str: (...args) => console.log(...args),
  __indy_ref_eq: (left, right) => left === right,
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
