#!/usr/bin/env node
/**
 * Indy CLI — compile .indy → .wasm (+ .json meta) for lean website loads.
 *
 *   node scripts/indy.mjs run examples/lab/hello.indy
 *   node scripts/indy.mjs compile examples/lab/web_bounce.indy -o dist/bounce.wasm
 *   node scripts/indy.mjs build examples/lab/web_bounce.indy --out-dir dist
 *   node scripts/indy.mjs fmt examples/lab/hello.indy -w
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, basename, join, resolve } from "node:path";
import { compile } from "../src/indy.js";
import { instantiateIndy, runMain } from "../src/indy.js";

const args = process.argv.slice(2);
const cmd = args[0];

function usage() {
  console.error(`Indy CLI

Commands:
  run <file.indy>
      Compile in memory and call main()

  compile <file.indy> [options]
      Emit Wasm bytecode (and meta JSON by default)
      -o, --out <file.wasm>   Output path (default: <input>.wasm)
      --wat                   Print WAT to stdout
      --no-meta               Do not write sibling .json
      --stdout                Write raw wasm bytes to stdout

  build <file.indy> --out-dir <dir>
      Compile into a directory as <name>.wasm + <name>.json

  fmt <file.indy> [files...] [options]
      Tiny indent fixer (tabs→2 spaces, trailing trim, snap indent to 2)
      -w, --write             Write files in place
      --check                 Exit 1 if any file would change

Meta JSON (optional; host loadWasm can use it without inspecting the module):
  { "neededEnv": ["print_str"], "exports": ["main", "..."], "bytes": 248 }
`);
  process.exit(1);
}

/** Normalize Indy source whitespace without reordering statements. */
function formatIndy(source) {
  const lines = source.replace(/\t/g, "  ").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out = lines.map((line) => {
    const trimmedRight = line.replace(/[ \t]+$/g, "");
    if (!trimmedRight) return "";
    const m = /^( *)(.*)$/.exec(trimmedRight);
    const spaces = m[1].length;
    const indent = Math.round(spaces / 2) * 2;
    return " ".repeat(indent) + m[2];
  });
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n") + "\n";
}

function flag(name) {
  return args.includes(name);
}

function opt(name, alt) {
  const i = args.indexOf(name);
  if (i >= 0 && args[i + 1]) return args[i + 1];
  if (alt) {
    const j = args.indexOf(alt);
    if (j >= 0 && args[j + 1]) return args[j + 1];
  }
  return null;
}

function compileFile(file) {
  const source = readFileSync(file, "utf8");
  const result = compile(source, {
    file: resolve(file),
    readFile: (p) => readFileSync(p, "utf8"),
  });
  const meta = {
    source: basename(file),
    neededEnv: result.neededEnv,
    exports: result.exports,
    bytes: result.bytes.length,
  };
  return { ...result, meta };
}

function writeMeta(wasmPath, meta) {
  const metaPath = wasmPath.replace(/\.wasm$/i, ".json");
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
  return metaPath;
}

if (!cmd) usage();

if (cmd === "run") {
  const file = args[1];
  if (!file) usage();
  const { bytes, neededEnv } = compileFile(file);
  const instance = await instantiateIndy(bytes, (line) => console.log(line), neededEnv);
  if (typeof instance.exports.main !== "function") {
    console.error("no main() — exports:", Object.keys(instance.exports).join(", "));
    process.exit(1);
  }
  runMain(instance);
} else if (cmd === "compile") {
  const file = args[1];
  if (!file) usage();
  const { bytes, wat, meta } = compileFile(file);

  if (flag("--wat")) console.log(wat);

  if (flag("--stdout")) {
    process.stdout.write(bytes);
  } else {
    const out =
      opt("-o", "--out") ??
      resolve(file.replace(/\.indy$/i, ".wasm"));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, bytes);
    console.error(`wrote ${out} (${bytes.length} bytes)`);
    if (!flag("--no-meta")) {
      const metaPath = writeMeta(out, meta);
      console.error(`wrote ${metaPath}`);
    }
    console.error(`env: ${meta.neededEnv.join(", ") || "(none)"}`);
    console.error(`exports: ${meta.exports.join(", ")}`);
  }
} else if (cmd === "build") {
  const file = args[1];
  const outDir = opt("--out-dir") ?? "dist";
  if (!file) usage();
  const { bytes, meta } = compileFile(file);
  const name = basename(file).replace(/\.indy$/i, "");
  mkdirSync(outDir, { recursive: true });
  const wasmPath = join(outDir, `${name}.wasm`);
  writeFileSync(wasmPath, bytes);
  const metaPath = writeMeta(wasmPath, meta);
  console.error(`build ${name}:`);
  console.error(`  ${wasmPath} (${bytes.length} B)`);
  console.error(`  ${metaPath}`);
  console.error(`  env=[${meta.neededEnv}] exports=[${meta.exports}]`);
} else if (cmd === "fmt") {
  const files = args.slice(1).filter((a) => !a.startsWith("-"));
  if (!files.length) usage();
  const write = flag("-w") || flag("--write");
  const check = flag("--check");
  let dirty = 0;
  for (const file of files) {
    const before = readFileSync(file, "utf8");
    const after = formatIndy(before);
    if (before === after) {
      if (!check) console.error(`ok ${file}`);
      continue;
    }
    dirty++;
    if (check) {
      console.error(`would reformat ${file}`);
    } else if (write) {
      writeFileSync(file, after);
      console.error(`wrote ${file}`);
    } else {
      process.stdout.write(after);
    }
  }
  if (check && dirty) process.exit(1);
} else {
  usage();
}
