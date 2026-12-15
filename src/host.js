/**
 * Host glue for the compiler / lab / CLI (print capture, neededEnv filtering, wrapped modules).
 * Production pages should use ./indy-runtime.js instead.
 */

import { indyEnv, indyStrings, panicImports, threadImports, instantiateModule, compileOptions, stringConstantImports, functionValueImports, describeError, sourceLocation, lineTable, loadSourceMap, explainError } from "./indy-runtime.js";

export const COMPILE_OPTIONS = compileOptions;
export { compileOptions, indyStrings, stringConstantImports, functionValueImports, describeError, sourceLocation, lineTable, loadSourceMap, explainError };

export function envHandlers(onPrint = (line) => console.log(line)) {
  return {
    ...indyEnv,
    print_str: (s) => onPrint(s == null ? "null" : String(s)),
  };
}

/**
 * @param {((line: string) => void) | null} onPrint
 * @param {string[] | null | undefined} neededEnv
 * @param {Record<string, Function>} extraEnv
 * @param {Record<string, Record<string, Function>>} otherModules
 */
export function createImports(onPrint, neededEnv, extraEnv = {}, otherModules = {}) {
  const envAll = { ...envHandlers(onPrint ?? ((l) => console.log(l))), ...extraEnv };
  let env;
  if (!neededEnv) {
    env = envAll;
  } else {
    env = {};
    for (const k of neededEnv) {
      if (typeof envAll[k] !== "function") {
        throw new Error(
          `Indy env missing '${k}' — pass it in options.env (extern fn) or use a print handler`
        );
      }
      env[k] = envAll[k];
    }
  }
  // Always supply "" for string literals — required on Node 22; harmless on 24+/browsers.
  // "indy:fn" carries function values; bindImports ties it to the instance.
  const fns = functionValueImports();
  const imports = { "": stringConstantImports(), env, "indy:fn": fns.module, "indy:panic": panicImports, "indy:math": Math, ...otherModules };
  Object.defineProperty(imports, "bindInstance", { value: fns.bind, enumerable: false });
  return imports;
}

export function neededEnvFromBytes(bytes) {
  const mod = new WebAssembly.Module(bytes, COMPILE_OPTIONS);
  return WebAssembly.Module.imports(mod)
    .filter((i) => i.module === "env" && i.kind === "function")
    .map((i) => i.name);
}

export async function instantiateIndy(bytes, onPrint, neededEnv, extraEnv = {}) {
  let envNames = neededEnv;
  if (!envNames) {
    try {
      envNames = neededEnvFromBytes(bytes);
    } catch {
      envNames = undefined;
    }
  }
  const imports = createImports(onPrint, envNames, extraEnv, threadImports(bytes));
  const module = await WebAssembly.compile(bytes, COMPILE_OPTIONS);
  const { instance, exports } = await instantiateModule(module, imports);
  imports.bindInstance(instance, exports);
  // With extern async fn, the exports that can wait return promises; the rest are as they were.
  return exports === instance.exports ? instance : { exports, instance };
}

export function runMain(instance) {
  const main = instance.exports.main;
  if (typeof main !== "function") {
    throw new Error("module does not export main");
  }
  return main();
}

export function wrapInstance(instance, meta = {}) {
  // meta.exports: the exports with extern async fn wrapping, when there is any.
  const exports = meta.exports ?? instance.exports;
  const mod = {
    instance,
    exports,
    bytes: meta.bytes,
    neededEnv: meta.neededEnv,
    url: meta.url,
    sourceMap: meta.sourceMap ?? null,
    // "panic: ... at game.indy:12" for an error from this module.
    describeError: (error) => describeError(error, mod.sourceMap),
    // The same, for a prebuilt module: its source map is fetched the first
    // time (from <url>.map), so a page that never fails never loads it.
    explainError: async (error) => {
      if (!mod.sourceMap && mod.url) mod.sourceMap = await loadSourceMap(`${mod.url}.map`);
      return describeError(error, mod.sourceMap);
    },
    runMain: () => runMain(mod),
  };
  for (const [name, value] of Object.entries(exports)) {
    if (typeof value === "function" && !Object.hasOwn(mod, name)) {
      mod[name] = value.bind(exports);
    }
  }
  return mod;
}

export async function instantiateWasm(bytes, options = {}) {
  const neededEnv =
    options.neededEnv ??
    (() => {
      try {
        return neededEnvFromBytes(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
      } catch {
        return undefined;
      }
    })();
  const imports = createImports(
    options.print ?? ((l) => console.log(l)),
    neededEnv,
    options.env ?? {},
    threadImports(bytes, options.memory, options.memories)
  );
  const module = await WebAssembly.compile(bytes, COMPILE_OPTIONS);
  const { instance, exports } = await instantiateModule(module, imports);
  imports.bindInstance(instance, exports);
  return wrapInstance(instance, {
    exports,
    bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    neededEnv,
  });
}

/** Richer .wasm loader (optional sibling .json for neededEnv). Prefer indy-runtime `load` for apps. */
export async function loadWasm(url, options = {}) {
  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("loadWasm: fetch is required");
  }
  const href = String(url);
  const res = await fetchFn(href);
  if (!res.ok) throw new Error(`loadWasm: failed ${href} (${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());

  let neededEnv = options.neededEnv;
  if (neededEnv === undefined) {
    const metaUrl = href.replace(/\.wasm(\?|#|$)/i, ".json$1");
    if (metaUrl !== href) {
      try {
        const metaRes = await fetchFn(metaUrl);
        if (metaRes.ok) {
          const meta = await metaRes.json();
          if (Array.isArray(meta.neededEnv)) neededEnv = meta.neededEnv;
        }
      } catch {
        /* optional */
      }
    }
  }

  const mod = await instantiateWasm(bytes, {
    print: options.print,
    neededEnv,
    env: options.env,
  });
  mod.url = href;
  return mod;
}
