import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, COMPILE_OPTIONS } from "../src/indy.js";

const cli = fileURLToPath(new URL("./indy.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "indy-cli-"));
const run = (...args) => {
  const stdout = join(dir, "stdout");
  const stderr = join(dir, "stderr");
  const out = openSync(stdout, "w");
  const err = openSync(stderr, "w");
  try {
    const result = spawnSync(process.execPath, [cli, ...args], { stdio: ["inherit", out, err] });
    if (result.error) throw result.error;
    return { status: result.status, stdout: readFileSync(stdout), stderr: readFileSync(stderr, "utf8") };
  } finally {
    closeSync(out);
    closeSync(err);
  }
};

try {
  const entry = join(dir, "entry.indy");
  writeFileSync(entry, "import helper\nfn main()\n  print(helper.value())\n");
  writeFileSync(join(dir, "helper.indy"), "pub fn value() -> i32\n  missing\n");
  const invalid = run("check", entry);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /helper\.indy:2:3: undefined variable 'missing'\n +missing\n +\^{7}/);
  writeFileSync(join(dir, "helper.indy"), "pub fn value() -> i32\n  42\n");
  assert.equal(run("check", entry).status, 0);

  const source = 'fn main()\n print("first  \n  second\t")\n if true\n  print(42)  \n';
  const unformatted = join(dir, "format.indy");
  writeFileSync(unformatted, source);
  assert.equal(run("fmt", "--check", unformatted).status, 1);
  assert.equal(readFileSync(unformatted, "utf8"), source);
  assert.equal(run("fmt", "--write", unformatted).status, 0);
  const formatted = readFileSync(unformatted, "utf8");
  assert.equal(formatted, 'fn main()\n  print("first  \n  second\t")\n  if true\n    print(42)\n');
  assert.deepEqual(compile(formatted).bytes, compile(source).bytes);
  assert.equal(run("fmt", "--check", unformatted).status, 0);

  const result = run("compile", entry, "--stdout", "--wat");
  assert.equal(result.status, 0);
  assert(WebAssembly.validate(result.stdout, COMPILE_OPTIONS));
  assert.match(result.stderr, /\(module/);
  assert.equal(run("compile", entry, "--out").status, 1);
  console.log("all CLI tests passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
