import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, COMPILE_OPTIONS, instantiateIndy, runMain } from "../src/indy.js";
import { indyStdlib } from "../src/indy-stdlib.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const assembler = process.env.INDY_WASM_AS || "wasm-as";
const flags = [
  "--enable-gc", "--enable-reference-types", "--enable-bulk-memory",
  "--enable-nontrapping-float-to-int", "--enable-multivalue", "--enable-simd",
];
const extraEnv = { ...indyStdlib, scale: (n) => n * 32, label: () => "score" };
const directories = ["tests/lang", "examples/lab"];
const cases = directories.flatMap((dir) =>
  readdirSync(join(root, dir)).filter((name) => name.endsWith(".indy")).sort().map((name) => join(dir, name))
);
cases.push("tests/modules/app.indy");

async function execute(bytes, neededEnv) {
  assert.ok(WebAssembly.validate(bytes, COMPILE_OPTIONS), "assembled output failed WebAssembly.validate");
  const lines = [];
  const instance = await instantiateIndy(bytes, (line) => lines.push(line), neededEnv, extraEnv);
  const exports = Object.keys(instance.exports).sort();
  const result = exports.includes("main") ? runMain(instance) : undefined;
  const memory = instance.exports.memory;
  return { lines, exports, result, memory: memory && new Uint8Array(memory.buffer) };
}

const temp = mkdtempSync(join(tmpdir(), "indy-wat-"));
try {
  const watPath = join(temp, "module.wat");
  const wasmPath = join(temp, "module.wasm");
  for (const relativeFile of cases) {
    const file = join(root, relativeFile);
    const readFile = (path) => readFileSync(path, "utf8");
    const source = readFile(file);
    for (const optimize of [false, true]) {
      const label = `${relativeFile} (optimize=${optimize})`;
      const { wat, bytes, neededEnv } = compile(source, { file, readFile, optimize });
      writeFileSync(watPath, wat);
      const assembled = spawnSync(assembler, [watPath, "-o", wasmPath, ...flags], { stdio: "inherit" });
      if (assembled.error) throw assembled.error;
      assert.equal(assembled.status, 0, `${label}: wasm-as returned an error`);
      try {
        assert.deepEqual(
          await execute(readFileSync(wasmPath), neededEnv),
          await execute(bytes, neededEnv),
        );
      } catch (error) {
        throw new Error(`WAT round-trip failed for ${label}: ${error.message}`, { cause: error });
      }
    }
  }
  console.log(`WAT round-trip passed for ${cases.length} programs in both compiler modes`);
} finally {
  rmSync(temp, { force: true, recursive: true });
}
