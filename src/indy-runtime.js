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

/** What a Wasm trap means, in Indy's words. */
const TRAP_TEXT = [
  [/array element access out of bounds|index out of bounds|out of bounds/i, "index out of range"],
  [/divide by zero|division by zero/i, "division by zero"],
  [/remainder by zero/i, "remainder by zero"],
  [/null/i, "a missing value (null) was used"],
  [/float unrepresentable|integer overflow/i, "the number does not fit the type it is converted to"],
  [/unreachable/i, "reached code that should never run"],
  [/call stack|too much recursion/i, "too much recursion"],
];

function readS32(view, at) {
  let result = 0;
  let shift = 0;
  let b;
  do {
    b = view[at.i++];
    result |= (b & 0x7f) << shift;
    shift += 7;
  } while (b & 0x80);
  return shift < 32 && (b & 0x40) ? result | (-1 << shift) : result;
}

function readU32(view, at) {
  let result = 0;
  let shift = 0;
  for (;;) {
    const b = view[at.i++];
    result |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return result >>> 0;
    shift += 7;
  }
}

/** The "indy.lines" table of a module: sorted [offset, line, file] entries and the file names. */
export function lineTable(bytesOrModule) {
  let module = bytesOrModule;
  if (!(module instanceof WebAssembly.Module)) {
    try {
      module = new WebAssembly.Module(bytesOrModule, compileOptions);
    } catch {
      return null;
    }
  }
  const [section] = WebAssembly.Module.customSections(module, "indy.lines");
  if (!section) return null;
  const view = new Uint8Array(section);
  const at = { i: 0 };
  const files = [null];
  for (let n = readU32(view, at); n > 0; n--) {
    const len = readU32(view, at);
    files.push(new TextDecoder().decode(view.subarray(at.i, at.i + len)));
    at.i += len;
  }
  const entries = [];
  let offset = 0;
  let line = 0;
  for (let n = readU32(view, at); n > 0; n--) {
    offset += readU32(view, at);
    line += readS32(view, at);
    entries.push([offset, line, readU32(view, at)]);
  }
  return { files, entries };
}

/**
 * Where in the Indy source an error thrown by Wasm code happened, from the
 * offsets in its stack trace: { line, file }, or null. Code from Indy's own
 * library has no line, so the first frame with one is the caller's.
 */
export function sourceLocation(error, bytesOrModule) {
  const table = error && typeof error === "object" ? lineTable(bytesOrModule) : null;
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
    if (found >= 0 && entries[found][1] > 0) return { line: entries[found][1], file: files[entries[found][2]] };
  }
  return null;
}

/**
 * An error from running Indy code, as one line: "panic: <why> at main.indy:12".
 * A trap (an index out of range, division by zero, ...) gets Indy's words for it.
 */
export function describeError(error, bytesOrModule) {
  const isPanic = error?.name === "IndyPanic";
  let why = String(error?.message ?? error);
  if (!isPanic) {
    const trap = error instanceof WebAssembly.RuntimeError || error instanceof RangeError;
    const known = trap && TRAP_TEXT.find(([pattern]) => pattern.test(why));
    if (known) why = known[1];
    else if (!trap) return why;
  }
  const where = sourceLocation(error, bytesOrModule);
  const at = where ? ` at ${where.file ? `${where.file}:` : "line "}${where.line}` : "";
  return `panic: ${why}${at}`;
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
