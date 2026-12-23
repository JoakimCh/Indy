/**
 * Indy — full toolkit (compiler + host).
 *
 * Dev / lab / CLI:
 *   import Indy, { loadIndy } from "./indy.js";
 *   const mod = await Indy`fn add(a: i32, b: i32) -> i32\n  a + b`;
 *
 * Production websites (prebuilt .wasm, no compiler):
 *   import { load } from "./indy-runtime.js";
 *   const { greet } = await load("./greet.wasm");
 */

import { compile as compileSource } from "./compiler/index.js";
import {
  COMPILE_OPTIONS,
  createImports,
  envHandlers,
  neededEnvFromBytes,
  instantiateIndy,
  runMain,
  wrapInstance,
  instantiateWasm,
  loadWasm,
  describeError,
  sourceLocation,
  loadSourceMap,
} from "./host.js";

export {
  describeError,
  sourceLocation,
  loadSourceMap,
  compileSource as compile,
  COMPILE_OPTIONS,
  createImports,
  envHandlers,
  neededEnvFromBytes,
  instantiateIndy,
  runMain,
  wrapInstance,
  instantiateWasm,
  loadWasm,
};

const compileCache = new Map();
const moduleCache = new Map();

function moduleCacheKey(source, options = {}) {
  return `${options.cacheKey ?? options.hostId ?? "default"}\0${source}`;
}

function wrapCompiled(source, compiled, instance) {
  const mod = wrapInstance(instance, {
    bytes: compiled.bytes,
    neededEnv: compiled.neededEnv,
    sourceMap: compiled.sourceMap,
  });
  mod.source = source;
  Object.defineProperty(mod, "wat", { get: () => compiled.wat, enumerable: true, configurable: true });
  return mod;
}

/** Compile Indy source; cached by exact source string. */
export function compileCached(source) {
  let entry = compileCache.get(source);
  if (entry) return entry;
  const result = compileSource(source);
  entry = {
    bytes: result.bytes,
    get wat() {
      return result.wat;
    },
    neededEnv: result.neededEnv,
    exports: result.exports,
    sourceMap: result.sourceMap,
  };
  compileCache.set(source, entry);
  return entry;
}

/**
 * @param {string} source
 * @param {{ print?: (line: string) => void, env?: Record<string, Function>, cache?: boolean, cacheKey?: string, fresh?: boolean }} [options]
 */
export async function createModule(source, options = {}) {
  const useCache = options.cache !== false && !options.fresh;
  const key = moduleCacheKey(source, options);

  if (useCache && moduleCache.has(key)) {
    return moduleCache.get(key);
  }

  const work = (async () => {
    const compiled = compileCached(source);
    const onPrint = options.print ?? ((line) => console.log(line));
    const instance = await instantiateIndy(
      compiled.bytes,
      onPrint,
      compiled.neededEnv,
      options.env ?? {}
    );
    return wrapCompiled(source, compiled, instance);
  })();

  if (useCache) moduleCache.set(key, work);
  try {
    return await work;
  } catch (e) {
    if (useCache) moduleCache.delete(key);
    throw e;
  }
}

export function clearIndyCache() {
  compileCache.clear();
  moduleCache.clear();
}

/**
 * Tagged template or direct call:
 *   await Indy`fn main() ...`
 *   await Indy(source, { print, fresh })
 */
export async function Indy(stringsOrSource, ...rest) {
  if (typeof stringsOrSource === "string") {
    const options = rest[0] && typeof rest[0] === "object" ? rest[0] : {};
    return createModule(stringsOrSource, options);
  }

  if (Array.isArray(stringsOrSource) && Object.hasOwn(stringsOrSource, "raw")) {
    const source = String.raw({ raw: stringsOrSource }, ...rest);
    return createModule(source, {});
  }

  throw new TypeError("Indy: use Indy`source` or Indy(source, options)");
}

/**
 * Load a .indy URL/path (fetch) or pass source text — compiles with the kitchen sink.
 * For production .wasm only, use load() from indy-runtime.js.
 */
export async function loadIndy(urlOrSource, options = {}) {
  const text = await resolveSource(urlOrSource, options);
  return createModule(text, options);
}

async function resolveSource(urlOrSource, options) {
  if (urlOrSource instanceof URL) {
    return fetchText(urlOrSource.href, options);
  }

  const s = String(urlOrSource);
  // A program has lines; a URL is one.
  if (/[\r\n]/.test(s.trim())) return s;
  const looksLikeIndyFile = /\.indy(\?|#|$)/i.test(s);
  const looksLikeUrl =
    /^(https?:|file:)/i.test(s) ||
    s.startsWith("./") ||
    s.startsWith("../") ||
    s.startsWith("/");
  const looksLikeCode = /^\s*(#|struct\b|fn\b)/m.test(s);

  if (looksLikeIndyFile || (looksLikeUrl && !looksLikeCode)) {
    return fetchText(s, options);
  }
  return s;
}

async function fetchText(url, options) {
  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new Error(
      "loadIndy: fetch is unavailable; read the file and call Indy(source), or pass options.fetch"
    );
  }
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`loadIndy: failed to load ${url} (${res.status})`);
  return res.text();
}

export default Indy;
