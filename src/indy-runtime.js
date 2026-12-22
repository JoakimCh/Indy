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
  // The shortest decimal that reads back as the same f32.
  str_f32: (n) => {
    for (let digits = 1; digits <= 9 && Number.isFinite(n); digits++) {
      const near = Number(n.toPrecision(digits));
      if (Math.fround(near) === n) return String(near);
    }
    return String(n);
  },
  str_bool: (n) => (n ? "true" : "false"),
  __indy_str_index_of: (s, part, from) => s.indexOf(part, from),
  __indy_str_last_index_of: (s, part) => s.lastIndexOf(part),
  __indy_str_upper: (s) => s.toUpperCase(),
  __indy_str_lower: (s) => s.toLowerCase(),
  __indy_str_trim: (s) => s.trim(),
  __indy_str_trim_start: (s) => s.trimStart(),
  __indy_str_trim_end: (s) => s.trimEnd(),
  __indy_str_replace: (s, old, replacement) => s.replaceAll(old, () => replacement),
  __indy_fmt_fixed: (x, digits) => x.toFixed(Math.max(0, Math.min(100, digits))),
  // a % b on floats: Wasm has no instruction for it.
  __indy_frem: (a, b) => a % b,
  __indy_frem32: (a, b) => a % b,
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

/** What a Wasm trap means, in Indy's words. */
const TRAP_TEXT = [
  [/array element access out of bounds|index out of bounds|out of bounds/i, "index out of range"],
  [/divide by zero|division by zero/i, "division by zero"],
  [/remainder by zero/i, "remainder by zero"],
  [/null/i, "a missing value (null) was used"],
  [/float unrepresentable|integer overflow/i, "the number does not fit the type it is converted to"],
  [/array is too large|array size/i, "the array is too large"],
  [/unreachable/i, "reached code that should never run"],
  [/call stack|too much recursion/i, "too much recursion"],
];

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * A source map's code ranges: sorted [offset, line, file] entries (line 0
 * for code with no line of its own) and the file names.
 */
export function lineTable(sourceMap) {
  if (!sourceMap) return null;
  const map = typeof sourceMap === "string" ? JSON.parse(sourceMap) : sourceMap;
  if (map.lineTable) return map.lineTable;
  const entries = [];
  const state = [0, 0, 0, 0];
  for (const segment of String(map.mappings ?? "").split(",")) {
    if (!segment) continue;
    const fields = [];
    let value = 0;
    let shift = 0;
    for (const ch of segment) {
      const digit = BASE64.indexOf(ch);
      value += (digit & 31) * 2 ** shift;
      if (digit & 32) shift += 5;
      else {
        fields.push(value % 2 ? -Math.floor(value / 2) : value / 2);
        value = 0;
        shift = 0;
      }
    }
    state[0] += fields[0];
    if (fields.length >= 4) {
      state[1] += fields[1];
      state[2] += fields[2];
      state[3] += fields[3];
      entries.push([state[0], state[2] + 1, state[1]]);
    } else entries.push([state[0], 0, 0]);
  }
  const table = { files: map.sources ?? [], entries };
  // Kept on the map, so a second error does not decode it again.
  if (typeof sourceMap === "object") Object.defineProperty(sourceMap, "lineTable", { value: table, configurable: true });
  return table;
}

/** Fetches a module's source map, as `compile` and `build` write it next to the .wasm; null if there is none. */
export async function loadSourceMap(url) {
  try {
    const response = await fetch(url);
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/**
 * Where in the Indy source an error thrown by Wasm code happened, from the
 * offsets in its stack trace and the module's source map: { line, file }, or
 * null. Code from Indy's own library has no line, so the first frame with
 * one is the caller's.
 */
export function sourceLocation(error, sourceMap) {
  const table = error && typeof error === "object" ? lineTable(sourceMap) : null;
  if (!table) return null;
  const { entries, files } = table;
  for (const match of String(error.stack ?? "").matchAll(/wasm-function\[\d+\]:0x([0-9a-f]+)/gi)) {
    const pc = parseInt(match[1], 16);
    let lo = 0;
    let hi = entries.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (entries[mid][0] <= pc) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (found >= 0 && entries[found][1] > 0) return { line: entries[found][1], file: files[entries[found][2]] || null };
  }
  return null;
}

/**
 * An error from running Indy code, as one line: "panic: <why> at main.indy:12".
 * A trap (an index out of range, division by zero, ...) gets Indy's words for
 * it. The place needs the module's source map; without one it is left out.
 */
export function describeError(error, sourceMap) {
  const isPanic = error?.name === "IndyPanic";
  let why = String(error?.message ?? error);
  if (!isPanic) {
    const trap = error instanceof WebAssembly.RuntimeError || error instanceof RangeError;
    const known = trap && TRAP_TEXT.find(([pattern]) => pattern.test(why));
    if (known) why = known[1];
    else if (!trap) return why;
  }
  const where = sourceLocation(error, sourceMap);
  const at = where ? ` at ${where.file ? `${where.file}:` : "line "}${where.line}` : "";
  return `panic: ${why}${at}`;
}

/**
 * describeError for a prebuilt module: fetches `<wasmUrl>.map` (once) to say
 * where the error happened. The map is only loaded when something fails.
 */
const fetchedMaps = new Map();
export async function explainError(error, wasmUrl) {
  const url = `${wasmUrl}.map`;
  if (!fetchedMaps.has(url)) fetchedMaps.set(url, loadSourceMap(url));
  return describeError(error, await fetchedMaps.get(url));
}

export const indyEnv = {
  print_str: (...args) => console.log(...args),
  __indy_ref_eq: (left, right) => left === right,
  __indy_panic: (message) => {
    throw new IndyPanic(message);
  },
  ...indyStrings,
};

/** What a caught error says: a panic's message, Indy's words for a trap, or a JavaScript error's own. */
function errorWords(error) {
  const why = String(error?.message ?? error);
  if (!(error instanceof WebAssembly.RuntimeError || error instanceof RangeError)) return why;
  return TRAP_TEXT.find(([pattern]) => pattern.test(why))?.[1] ?? why;
}

/** Why the last attempt gave nothing. Indy asks right after, before any other. */
let caught = "";

/**
 * The "indy:panic" import module, for catch_panic. `attempt` calls the Indy
 * function and gives null when a panic or a trap stopped it. In a program
 * with an `extern async fn` no JavaScript may be on the stack while it
 * waits: there a try_table catches by the tag, and only what JavaScript
 * throws, so a trap goes by.
 */
export const panicImports = {
  attempt(run, closure) {
    try {
      return run(closure);
    } catch (error) {
      caught = errorWords(error);
      return null;
    }
  },
  caught: () => caught,
  tag: globalThis.WebAssembly?.JSTag,
  message: errorWords,
};

/**
 * The limits of the shared memory a module imports as "indy:thread"
 * "memory" (it says `memory 1..N shared`), or null if it has none.
 */
export function sharedMemoryLimits(bytes, name = "memory") {
  return sharedMemoryImports(bytes).find((m) => m.name === name) ?? null;
}

/**
 * Every memory the module imports from "indy:thread", in order: "memory"
 * for the main one and "memory.<name>" for a shared named one, with the
 * limits to create each with.
 */
export function sharedMemoryImports(bytes) {
  const found = [];
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let at = 8;
  const leb = () => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const byte = b[at++];
      result += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (byte < 0x80) return result;
    }
  };
  const text = () => {
    const length = leb();
    at += length;
    return new TextDecoder().decode(b.subarray(at - length, at));
  };
  const valType = () => {
    const kind = b[at++];
    if (kind === 0x63 || kind === 0x64) leb();
  };
  while (at < b.length) {
    const id = b[at++];
    const size = leb();
    if (id !== 2) {
      at += size;
      continue;
    }
    for (let count = leb(); count > 0; count--) {
      const module = text();
      const name = text();
      const kind = b[at++];
      if (kind === 0x00) leb();
      else if (kind === 0x01) {
        valType();
        const flags = b[at++];
        leb();
        if (flags & 1) leb();
      } else if (kind === 0x02) {
        const flags = b[at++];
        const initial = leb();
        const maximum = flags & 1 ? leb() : undefined;
        if (module === "indy:thread") found.push({ name, initial, maximum, shared: (flags & 2) !== 0 });
      } else if (kind === 0x03) {
        valType();
        at++;
      } else if (kind === 0x04) {
        at++;
        leb();
      }
    }
    return found;
  }
  return found;
}

/**
 * A new shared memory for a module that needs one: pass it to the module
 * and to every worker that runs the module, through threadImports.
 */
export function createSharedMemory(bytes, name = "memory") {
  const limits = sharedMemoryLimits(bytes, name);
  if (!limits) return null;
  try {
    return new WebAssembly.Memory({ initial: limits.initial, maximum: limits.maximum, shared: limits.shared });
  } catch (error) {
    throw new Error(
      `this module shares its memory between threads, which needs SharedArrayBuffer: a page must be cross-origin isolated (COOP and COEP headers; see HOST.md). ${error.message}`
    );
  }
}

/**
 * The "indy:thread" import module: the shared memories the module imports.
 * `memory` is the main one and `memories` holds named ones by name, as
 * { scratch: app.exports.scratch }; any not given is made new.
 */
export function threadImports(bytes, memory = null, memories = {}) {
  const wanted = sharedMemoryImports(bytes);
  if (!wanted.length) return {};
  const module = {};
  for (const { name } of wanted) {
    const given = name === "memory" ? memory : memories[name.slice("memory.".length)];
    module[name] = given ?? createSharedMemory(bytes, name);
  }
  return { "indy:thread": module };
}

/**
 * JavaScript Promise Integration, for `extern async fn`: the imports that
 * return promises and the exports that can wait for one, as the module's
 * "indy.async" section lists them, or null for a module without any.
 */
export function asyncInfo(module) {
  const [section] = WebAssembly.Module.customSections(module, "indy.async");
  return section ? JSON.parse(new TextDecoder().decode(section)) : null;
}

/** Wraps each async import in WebAssembly.Suspending, so a call waits for its promise. */
export function suspendingImports(imports, info) {
  if (!info) return imports;
  if (typeof WebAssembly.Suspending !== "function") {
    throw new Error("this module uses extern async fn, which needs JavaScript Promise Integration (WebAssembly.Suspending): use Chrome 137 or newer, or Node 26 or newer");
  }
  for (const [module, name] of info.imports) {
    const fn = imports[module]?.[name];
    if (typeof fn === "function") imports[module] = { ...imports[module], [name]: new WebAssembly.Suspending(fn) };
  }
  return imports;
}

/**
 * The exports, with each one that can wait wrapped in WebAssembly.promising:
 * calling it returns a promise of its result. The others stay as they are.
 */
export function promisingExports(exports, info) {
  if (!info?.exports.length) return exports;
  const wrapped = { ...exports };
  for (const name of info.exports) wrapped[name] = WebAssembly.promising(exports[name]);
  return wrapped;
}

/** Instantiates a compiled module, with the promise wrapping above where it uses extern async fn. */
export async function instantiateModule(module, imports) {
  const info = asyncInfo(module);
  const instance = await WebAssembly.instantiate(module, suspendingImports(imports, info));
  return { instance, exports: promisingExports(instance.exports, info) };
}

export const compileOptions = {
  builtins: ["js-string"],
  importedStringConstants: "",
};

/**
 * WebAssembly.compile with the options Indy needs. A small module compiles
 * at once: the engine's async compile waits tens of milliseconds even for a
 * few kilobytes, and browsers allow a synchronous compile on the main thread
 * for modules this small.
 */
export async function compileModule(bytes) {
  return bytes.byteLength <= 4096 ? new WebAssembly.Module(bytes, compileOptions) : WebAssembly.compile(bytes, compileOptions);
}

/**
 * Fallback for engines without native `importedStringConstants`.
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
 * The "indy:fn" import module: how function values cross to JavaScript.
 * Bind it to the instance once made, so an Indy function handed out can call
 * back in. Every load in this file does that for you.
 */
export function functionValueImports() {
  let exports = null;
  const module = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== "string") return undefined;
        // A JS function called from Indy.
        if (key.startsWith("apply:")) return (f, ...args) => f(...args);
        // An Indy function handed to JS.
        if (key.startsWith("wrap:")) {
          const call = `__indy_call:${key.slice(5)}`;
          return (closure) => (closure == null ? null : (...args) => exports[call](closure, ...args));
        }
        return undefined;
      },
    }
  );
  // With extern async fn, pass the wrapped exports too: a function value
  // that can wait then gives JavaScript a promise instead of failing.
  return { module, bind: (instance, wrapped = instance.exports) => void (exports = wrapped) };
}

/**
 * @param {string | URL} url
 * @param {Record<string, Function>} [extraEnv]  extern fns / overrides
 * @returns {Promise<WebAssembly.Exports>}
 */
export async function load(url, extraEnv = {}) {
  const bytes = await fetch(url).then((r) => r.arrayBuffer());
  const fns = functionValueImports();
  const module = await compileModule(bytes);
  const { instance, exports } = await instantiateModule(
    module,
    {
      "": stringConstantImports(),
      env: { ...indyEnv, ...extraEnv },
      "indy:fn": fns.module,
      "indy:panic": panicImports,
      "indy:math": Math,
      ...threadImports(bytes),
    }
  );
  fns.bind(instance, exports);
  return exports;
}
