#!/usr/bin/env node
/**
 * Indy CLI — compile .indy → .wasm (+ .json meta) for lean website loads.
 *
 *   node scripts/indy.mjs run examples/lab/hello.indy
 *   node scripts/indy.mjs compile examples/lab/web_bounce.indy -o dist/bounce.wasm
 *   node scripts/indy.mjs build examples/lab/web_bounce.indy --out-dir dist
 *   node scripts/indy.mjs fmt examples/lab/hello.indy -w
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { compile, COMPILE_OPTIONS, instantiateIndy, runMain, describeError } from "../src/indy.js";
import { format } from "../src/compiler/index.js";

const commandOptions = {
  run: {},
  test: { filter: { type: "string" } },
  check: {},
  compile: {
    out: { type: "string", short: "o" },
    wat: { type: "boolean" },
    "no-meta": { type: "boolean" },
    "no-map": { type: "boolean" },
    debug: { type: "boolean" },
    small: { type: "boolean" },
    stdout: { type: "boolean" },
  },
  build: { "out-dir": { type: "string" }, "no-map": { type: "boolean" }, debug: { type: "boolean" }, small: { type: "boolean" } },
  fmt: {
    write: { type: "boolean", short: "w" },
    check: { type: "boolean" },
  },
};

function usage() {
  console.error(`Indy CLI

Commands:
  run <file.indy>
      Compile in memory and call main()

  test <file.indy | dir> [more...] [--filter text]
      Run every test "name" block and report which pass; a directory means
      each .indy file in it that has test blocks. --filter runs only the
      tests whose name contains the text. Exits 1 if any fails.

  check <file.indy | dir> [more...]
      Compile and validate files without running them or writing output files

  compile <file.indy> [options]
      Emit Wasm bytecode (and meta JSON and a source map by default)
      -o, --out <file.wasm>   Output path (default: <input>.wasm)
      --wat                   Print WAT (to stderr when combined with --stdout)
      --no-meta               Do not write sibling .json
      --no-map                Do not write <out>.wasm.map, the source map
      --debug                 Put function and local names in the .wasm, and
                              point it at its source map for browser DevTools
      --small                 Optimize for small code: fewer copies of loop
                              bodies and functions, usually a little slower
      --stdout                Write raw wasm bytes to stdout

  build <file.indy> [--out-dir <dir>] [--no-map] [--debug] [--small]
      Compile into a directory as <name>.wasm + <name>.json + <name>.wasm.map

  lsp
      Start the language server on stdin/stdout, for an editor (see docs/EDITORS.md)

  fmt <file.indy | dir> [more...] [options]
      Format indentation and spacing (a file that starts with "# fmt: off" is left alone)
      -w, --write             Write files in place
      --check                 Exit 1 if any file would change

The compiler is written in Indy. It is built from selfhost/ the first time,
which takes a few seconds, and kept in .cache/.

Meta JSON (optional; host loadWasm can use it without inspecting the module):
  { "neededEnv": ["print_str"], "exports": ["main", "..."], "bytes": 248 }
`);
}

function compileFile(file, { tests = false, debug = false, small = false, sourceMapUrl } = {}) {
  const source = readFileSync(file, "utf8");
  const result = compile(source, {
    file: resolve(file),
    readFile: (p) => readFileSync(p, "utf8"),
    tests,
    debug,
    sourceMapUrl,
    ...(small && { optimize: "size" }),
  });
  warn(result.warnings, file);
  const meta = {
    source: basename(file),
    neededEnv: result.neededEnv,
    exports: result.exports,
    bytes: result.bytes.length,
  };
  // Keeps result's lazy wat: a spread would print it at once.
  result.meta = meta;
  return result;
}

function writeMeta(metaPath, meta) {
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
}

function report(error, inputFile) {
  warn(error.warnings ?? [], inputFile);
  if (error.errors?.length > 1) {
    error.errors.forEach((e, i) => {
      if (i) console.error("");
      reportOne(e, inputFile);
    });
    console.error(`\n${error.errors.length} errors`);
    return;
  }
  reportOne(error, inputFile);
}

/** What compiles but is likely a mistake, on stderr as errors are. */
function warn(warnings, inputFile) {
  for (const { message, ...span } of warnings) reportOne({ message, detail: `warning: ${message}`, span: { ...span, file: span.file ?? resolve(inputFile) } }, inputFile);
}

/** What went wrong with a file, in plain words; null for any other error. */
function fileProblem({ code, path }) {
  if (code === "EISDIR") return "that is a directory: give an .indy file";
  if (code === "ENOENT" && path) return `there is no file ${path}${existsSync(`${path}.indy`) ? `; did you mean ${path}.indy?` : ""}`;
  return null;
}

function reportOne(error, inputFile) {
  const { line, col, endCol, file = error.file ?? inputFile } = error.span ?? error;
  if (error.described) {
    console.error(error.described);
    return;
  }
  if (error.name === "IndyPanic") {
    console.error(`panic: ${error.message}`);
    return;
  }
  if (!file || line == null || col == null) {
    console.error(fileProblem(error) ?? error.message);
    return;
  }
  const path = relative(process.cwd(), file) || file;
  console.error(`${path}:${line}:${col}: ${error.detail ?? error.message}`);
  let sourceLine;
  try {
    sourceLine = readFileSync(file, "utf8").split(/\r\n?|\n/)[line - 1];
  } catch {
    return;
  }
  if (sourceLine === undefined) return;
  const width = Math.max(1, Math.min(endCol ?? col + 1, sourceLine.length + 1) - col);
  console.error(`  ${sourceLine}\n  ${sourceLine.slice(0, col - 1).replace(/[^\t]/g, " ")}${"^".repeat(width)}`);
}

/** The .indy files a list of paths names: files as given, directories searched through. */
function indyFiles(paths) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".indy")) out.push(path);
    }
  };
  for (const path of paths) {
    if (statSync(path).isDirectory()) walk(path);
    else out.push(path);
  }
  return out;
}

/** One file's test blocks: [passed, failed]. */
async function runFileTests(file, filter) {
  const { bytes, neededEnv, tests, sourceMap } = compileFile(file, { tests: true });
  const instance = await located(sourceMap, () => instantiateIndy(bytes, (line) => console.log(line), neededEnv));
  let failed = 0;
  const chosen = tests.filter((test) => !filter || test.name.includes(filter));
  for (const test of chosen) {
    try {
      instance.exports[test.export]();
      console.log(`ok    ${test.name}`);
    } catch (error) {
      failed++;
      const why = describeError(error, sourceMap).replace(/^panic: /, "");
      console.log(`FAIL  ${test.name}: ${why}`);
    }
  }
  return [chosen.length - failed, failed];
}

async function runTests(paths, { filter }) {
  const named = paths.filter((p) => !statSync(p).isDirectory());
  // In a directory, only files with test blocks; a file named on its own always runs.
  const files = indyFiles(paths).filter((f) => named.includes(f) || /^test\s+"/m.test(readFileSync(f, "utf8")));
  let passed = 0;
  let failed = 0;
  let broken = 0;
  for (const file of files) {
    if (files.length > 1) console.log(`${relative(process.cwd(), file)}`);
    try {
      const [p, f] = await runFileTests(file, filter);
      passed += p;
      failed += f;
    } catch (error) {
      broken++;
      report(error, file);
    }
  }
  const where = files.length > 1 ? ` in ${files.length} files` : "";
  const notBuilt = broken ? `, ${broken} ${broken === 1 ? "file" : "files"} did not start` : "";
  console.log(passed + failed || broken ? `${passed} passed, ${failed} failed${where}${notBuilt}` : "no tests found");
  return failed || broken ? 1 : 0;
}

async function run(file) {
  const { bytes, neededEnv, sourceMap } = compileFile(file);
  // Loading runs the starting values. A main that waits for an extern async
  // fn returns a promise.
  await located(sourceMap, async () => runMain(await instantiateIndy(bytes, (line) => console.log(line), neededEnv)));
}

/** Does work; an error from the module then says where in the source it is. */
async function located(sourceMap, work) {
  try {
    return await work();
  } catch (error) {
    if (error && typeof error === "object" && !error.span) error.described = describeError(error, sourceMap);
    throw error;
  }
}

/** Writes the source map next to the .wasm, unless --no-map. */
function writeSourceMap(wasmPath, sourceMap, options) {
  if (options["no-map"]) return null;
  const mapPath = `${wasmPath}.map`;
  writeFileSync(mapPath, JSON.stringify(sourceMap) + "\n");
  return mapPath;
}

function compileCommand(file, options) {
  const out = options.out ?? resolve(file.replace(/\.indy$/i, "") + ".wasm");
  const debug = !!options.debug;
  const withMap = !options.stdout && !options["no-map"];
  const { bytes, wat, meta, sourceMap } = compileFile(file, { debug, small: !!options.small, sourceMapUrl: debug && withMap ? `${basename(out)}.map` : undefined });

  if (options.wat) {
    if (options.stdout) console.error(wat);
    else console.log(wat);
  }

  if (options.stdout) {
    process.stdout.write(bytes);
  } else {
    const metaPath = options["no-meta"] ? null : out.replace(/\.wasm$/i, "") + ".json";
    if (resolve(out) === resolve(file) ||
        (metaPath && resolve(metaPath) === resolve(file))) {
      throw new Error("Output path conflicts with the input file.");
    }
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, bytes);
    console.error(`wrote ${out} (${bytes.length} bytes)`);
    const mapPath = writeSourceMap(out, sourceMap, options);
    if (mapPath) console.error(`wrote ${mapPath}`);
    if (metaPath) {
      writeMeta(metaPath, meta);
      console.error(`wrote ${metaPath}`);
    }
    console.error(`env: ${meta.neededEnv.join(", ") || "(none)"}`);
    console.error(`exports: ${meta.exports.join(", ")}`);
  }
}

function build(file, outDir = "dist", options = {}) {
  const name = basename(file).replace(/\.indy$/i, "");
  const debug = !!options.debug;
  const { bytes, meta, sourceMap } = compileFile(file, { debug, small: !!options.small, sourceMapUrl: debug && !options["no-map"] ? `${name}.wasm.map` : undefined });
  mkdirSync(outDir, { recursive: true });
  const wasmPath = join(outDir, `${name}.wasm`);
  writeFileSync(wasmPath, bytes);
  const mapPath = writeSourceMap(wasmPath, sourceMap, options);
  const metaPath = join(outDir, `${name}.json`);
  writeMeta(metaPath, meta);
  console.error(`build ${name}:`);
  console.error(`  ${wasmPath} (${bytes.length} B)`);
  console.error(`  ${metaPath}`);
  if (mapPath) console.error(`  ${mapPath}`);
  console.error(`  env=[${meta.neededEnv}] exports=[${meta.exports}]`);
}

function checkFiles(files) {
  let failed = false;
  for (const file of files) {
    try {
      const { bytes } = compileFile(file, { tests: true });
      new WebAssembly.Module(bytes, COMPILE_OPTIONS);
      console.log(`OK  ${file}`);
    } catch (error) {
      failed = true;
      report(error, file);
    }
  }
  return failed ? 1 : 0;
}

function formatFiles(files, { write, check }) {
  if (write && check) throw new Error("Choose either --write or --check.");
  let failed = false;
  for (const file of files) {
    try {
      const before = readFileSync(file, "utf8");
      const after = format(before);
      if (!check && !write) process.stdout.write(after);
      else if (before !== after) {
        if (check) {
          failed = true;
          console.error(`would reformat ${file}`);
        } else {
          writeFileSync(file, after);
          console.error(`wrote ${file}`);
        }
      }
    } catch (error) {
      failed = true;
      report(error, file);
    }
  }
  return failed ? 1 : 0;
}

async function main([cmd, ...args]) {
  if (typeof process.versions.node === "string" && !process.versions.deno && !process.versions.bun && parseInt(process.versions.node, 10) < 26) {
    console.error(`Indy needs Node.js 26 or newer; this is ${process.versions.node}.`);
    return 1;
  }
  if (!cmd || cmd === "--help" || cmd === "-h") {
    usage();
    return cmd ? 0 : 1;
  }
  if (cmd === "lsp") {
    // The language server runs until the editor closes it.
    const { startServer } = await import("../src/lsp/stdio.js");
    startServer();
    return new Promise(() => {});
  }
  let file;
  try {
    if (!Object.hasOwn(commandOptions, cmd)) throw new Error(`Unknown command '${cmd}'.${cmd.endsWith(".indy") ? ` To run a program: run ${cmd}` : ""}`);
    const { positionals, values } = parseArgs({
      args,
      options: { ...commandOptions[cmd], help: { type: "boolean", short: "h" } },
      allowPositionals: true,
    });
    if (values.help) {
      usage();
      return 0;
    }
    [file] = positionals;
    const multiple = cmd === "check" || cmd === "fmt" || cmd === "test";
    if (!file || (!multiple && positionals.length !== 1)) {
      throw new Error(`'${cmd}' expects ${multiple ? "one or more input files or directories" : "one input file"}.`);
    }
    if (cmd === "check") return checkFiles(indyFiles(positionals));
    if (cmd === "fmt") return formatFiles(indyFiles(positionals), values);
    if (cmd === "test") return await runTests(positionals, values);
    if (cmd === "run") await run(file);
    else if (cmd === "compile") compileCommand(file, values);
    else build(file, values["out-dir"], values);
    return 0;
  } catch (error) {
    report(error, file);
    return 1;
  }
}

// `indy run x.indy | head`: the reader has all it wants.
process.stdout.on("error", (error) => {
  if (error.code !== "EPIPE") throw error;
  process.exit(0);
});

process.exitCode = await main(process.argv.slice(2));
