/**
 * The Indy compiler: selfhost/compile_main.indy, written in Indy and built
 * to Wasm, behind plain functions.
 *
 *   const { compile, format } = await loadCompiler(bytes);
 *   const { bytes, sourceMap, neededEnv, exports, tests, warnings, wat } = compile(source, options);
 *
 * Options for compile:
 * - `file` and `readFile(path)`: the program's own path, and how to read the
 *   files it imports;
 * - `optimize`: false, true (the default) or "size";
 * - `tests`: compile the test blocks too;
 * - `debug`: add the standard name section (function and local names);
 * - `sourceMapUrl`: add a sourceMappingURL section naming the map, so
 *   browser DevTools finds it;
 * - `sharedMemory`: build a program that says `memory 1..N` for threads, as
 *   if it said `shared`;
 * - `typeInfo`: an array to fill with what each name turned out to be, for
 *   an editor.
 *
 * `sourceMap` says which line each piece of code came from; it is never
 * inside `bytes`. A mistake in the program throws an IndyError, whose
 * `errors` holds every mistake found. `warnings`, on the result and on that
 * error, is what compiles but is likely a mistake: { message, line, col,
 * endCol, file }.
 */
import { instantiateIndy } from "../host.js";
import { STD_SOURCE } from "./std.js";
import { ARENA_SOURCE } from "./arena.js";
import { memoryModuleSource } from "./memories.js";
import { IndyError } from "./errors.js";
import { buildSourceMap } from "./source-map.js";

/** file: URL → path, without node:url, so the playground can load this module. */
function fileUrlToPath(url) {
  let p = decodeURIComponent(url.pathname);
  if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
  return p;
}

const LIB_DIR = fileUrlToPath(new URL("../../lib", import.meta.url));

const librarySource = (name, std) =>
  name === "$std" ? std : name === "$arena" ? ARENA_SOURCE : memoryModuleSource(name.slice("$mem_".length));

const baseName = (path) => String(path).split(/[\\/]/).pop();

/**
 * The compiler in a module's bytes, ready to compile; `std` is the library it
 * gives programs, and `extra` what a changed compiler imports besides.
 */
export async function loadCompiler(bytes, std = STD_SOURCE, extra = {}) {
  // The file reader of the compile under way.
  let read = null;
  const env = {
    ...extra,
    read_file: (path) => {
      if (!read) return null;
      try {
        return read(path);
      } catch {
        return null;
      }
    },
    library_source: (name) => librarySource(name, std),
  };
  const { exports: indy } = await instantiateIndy(bytes, () => {}, undefined, env);
  // The compiler keeps only its last module: a result's WAT is printed
  // from it while it is still the last, and compiled again after.
  let last = 0;
  const compiler = {
    /** The source with its indentation and spacing tidied; throws an IndyError when it cannot be read. */
    format(source) {
      const text = indy.format_text(withoutMark(source));
      if (text == null) throw errorsOf(indy, 1);
      return text;
    },
    /**
     * What a source declares: { complete, symbols, imports }. After a syntax
     * error complete is false, and the items without one are there.
     */
    outline(source) {
      return JSON.parse(indy.outline_json(source));
    },
    /**
     * The local names of a source: { complete, bindings: [{ name, kind,
     * until, at: [[line, col], ...] }], members }. kind is "local", "label"
     * or "type"; at holds where it is bound, then where it is used; until is
     * the last line of its scope. members is where fields, variants and
     * labels of arguments are named.
     */
    locals(source) {
      return JSON.parse(indy.locals_json(source));
    },
    /**
     * The call that the end of a source is in: { name, line, col, qualifier,
     * afterDot, argument, label }, or null.
     */
    callBefore(source) {
      const text = indy.call_before(source);
      return text == null ? null : JSON.parse(text);
    },
    /** The parameters of a signature, as [start, end] offsets into it. */
    parameterRanges(signature) {
      return JSON.parse(indy.parameter_ranges(signature));
    },
    /** The built-in functions: [[name, signature]]. */
    builtins() {
      return JSON.parse(indy.builtins_json());
    },
    /** Every name written in a source: [{ name, line, col, afterDot, qualifier }]. */
    names(source) {
      return JSON.parse(indy.names_json(source));
    },
    compile(source, options = {}) {
      const mine = ++last;
      const result = compileWith(indy, source, options, (r) => (read = r));
      let wat;
      Object.defineProperty(result, "wat", {
        get: () => (wat ??= last === mine ? indy.wat_text() : compiler.compile(source, options).wat),
      });
      return result;
    },
  };
  return compiler;
}

/** A text without the byte order mark that some editors on Windows put first. */
const withoutMark = (text) => (typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

function compileWith(indy, given, options, setReader) {
  const source = withoutMark(given);
  const sources = new Map([[options.file ? baseName(options.file) : "", source]]);
  setReader(options.readFile && ((path) => {
    const text = withoutMark(options.readFile(path));
    sources.set(baseName(path), text);
    return text;
  }));
  const optimize = options.optimize === "size" ? 2 : options.optimize === false ? 0 : 1;
  let count;
  indy.ask(!!options.sharedMemory, !!options.typeInfo);
  try {
    count = indy.compile_program(source, options.file ?? "", !!options.tests, LIB_DIR, optimize, !!options.debug, options.sourceMapUrl ?? "");
  } finally {
    setReader(null);
  }
  if (options.typeInfo) for (const note of JSON.parse(indy.notes_json())) options.typeInfo.push(note);
  const warnings = JSON.parse(indy.warnings_json());
  if (count > 0) throw Object.assign(errorsOf(indy, count), { warnings });
  const n = indy.byte_count();
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = indy.byte_at(i);
  const lines = [];
  const names = [];
  for (let i = 0, marks = indy.mark_count(); i < marks; i++) {
    const mark = { offset: indy.mark_offset(i), line: indy.mark_line(i), col: indy.mark_col(i) };
    const file = indy.mark_file(i);
    if (file >= 0) mark.file = names[file] ??= indy.mark_file_name(file);
    lines.push(mark);
  }
  const sourceMap = buildSourceMap(lines, sources, options.file ? baseName(options.file).replace(/\.indy$/i, ".wasm") : undefined);
  const neededEnv = Array.from({ length: indy.env_count() }, (_, i) => indy.env_name(i));
  const exports = Array.from({ length: indy.export_count() }, (_, i) => indy.export_name(i));
  const tests = options.tests ? Array.from({ length: indy.test_count() }, (_, i) => ({ export: indy.test_export(i), name: indy.test_name(i) })) : [];
  return { bytes, sourceMap, neededEnv, exports, tests, warnings };
}

/** The errors of a compile, the first, holding them all. */
function errorsOf(indy, count) {
  const errors = [];
  for (let i = 0; i < count; i++) {
    const line = indy.error_line(i);
    const file = indy.error_file(i);
    const span = line ? { line, col: indy.error_col(i), endCol: indy.error_end(i), ...(file && { file }) } : undefined;
    errors.push(new IndyError(indy.error_message(i), span));
  }
  errors[0].errors = errors;
  return errors[0];
}
