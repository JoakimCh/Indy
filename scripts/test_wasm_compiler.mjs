#!/usr/bin/env node
/**
 * What the CLI compiles with: the compiler built to Wasm, through
 * src/compiler/wasm-compiler.js, must give the results and the errors
 * compile.js gives, in a build with debug names, a source map URL and the
 * test blocks, which test_selfhost_compile.mjs leaves out. Then the CLI
 * itself must print the same with and without --js.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "../src/compiler/compile.js";
import { loadCompiler } from "./wasm_compiler.mjs";
import { indyFiles } from "./test_selfhost.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const compiler = await loadCompiler();
let failed = 0;
const check = (name, js, indy) => {
  if (js === indy) return;
  failed++;
  let i = 0;
  while (js[i] === indy[i]) i++;
  console.log(`FAIL ${name}\n  JavaScript: ${js.slice(Math.max(0, i - 40), i + 120)}\n  Wasm:       ${indy.slice(Math.max(0, i - 40), i + 120)}`);
};

function resultText(use, source, options) {
  try {
    const { bytes, sourceMap, neededEnv, exports, tests } = use(source, options);
    return JSON.stringify([neededEnv, exports, tests, sourceMap, Buffer.from(bytes).toString("base64")]);
  } catch (e) {
    return JSON.stringify((e.errors ?? [e]).map((x) => {
      const { file, line, col, endCol } = x.span ?? x;
      return [x.message, x.detail, file, line, col, endCol ?? col + 1];
    }));
  }
}

const files = indyFiles(["tests", "examples"]);
for (const file of files) {
  const path = join(root, file);
  const options = { file: path, readFile: (p) => readFileSync(p, "utf8"), tests: true, debug: true, sourceMapUrl: "out.wasm.map" };
  const source = readFileSync(path, "utf8");
  check(file, resultText(compile, source, options), resultText(compiler.compile, source, options));
}

// A result's WAT is still its own after another compile.
const one = compiler.compile("export fn one() -> i32\n  1\n");
compiler.compile("export fn two() -> i32\n  2\n");
check("wat after another compile", compile("export fn one() -> i32\n  1\n").wat, one.wat);

const dir = mkdtempSync(join(tmpdir(), "indy-cli-"));
const cli = (args) => new Promise((done) => {
  execFile(process.execPath, ["scripts/indy.mjs", ...args], { cwd: root, maxBuffer: 1 << 26, env: { ...process.env, INDY_COMPILER: "" } }, (error, stdout, stderr) => done(JSON.stringify([error?.code ?? 0, stdout, stderr])));
});
const commands = [
  ["run", "tests/lang/bytes.indy"],
  ["check", "tests/compile_fail", "tests/modules"],
  ["test", "tests/lang"],
  ["compile", "tests/lang/bytes.indy", "--wat", "--debug", "-o", join(dir, "out.wasm")],
  ["compile", "tests/lang/bytes.indy", "--small", "--no-map", "--no-meta", "-o", join(dir, "small.wasm")],
];
await Promise.all(commands.map(async (args) => {
  const wasm = await cli(args);
  check(`indy ${args.join(" ")}`, await cli([...args, "--js"]), wasm);
}));
rmSync(dir, { recursive: true });

if (failed) process.exit(1);
console.log(`the Wasm compiler gives what compile.js gives for ${files.length} files and ${commands.length} CLI commands`);
