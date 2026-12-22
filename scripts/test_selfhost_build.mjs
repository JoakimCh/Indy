#!/usr/bin/env node
/**
 * The self-build. The archived JavaScript compiler (bootstrap/) builds the
 * Indy compiler, and that build builds the one everything uses. That one
 * must build itself into the same bytes: it works on the biggest Indy
 * program there is, and nothing it does depends on what built it.
 *
 *   node scripts/test_selfhost_build.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compilerBytes } from "../src/compiler/build.js";
import { loadCompiler } from "../src/compiler/compiler.js";

const file = fileURLToPath(new URL("../selfhost/compile_main.indy", import.meta.url));
const options = { file, readFile: (p) => readFileSync(p, "utf8") };
const source = readFileSync(file, "utf8");

const used = await compilerBytes();
const compiler = await loadCompiler(used);
const start = performance.now();
const again = compiler.compile(source, options);
const seconds = ((performance.now() - start) / 1000).toFixed(1);
assert.ok(Buffer.from(used).equals(Buffer.from(again.bytes)), `the compiler builds itself into other bytes: ${again.bytes.length}, not ${used.length}`);

// A result's WAT is its own after another compile, too.
const one = compiler.compile("export fn one() -> i32\n  1\n");
compiler.compile("export fn two() -> i32\n  2\n");
assert.match(one.wat, /export "one"/);
assert.throws(() => compiler.compile("fn main()\n  nope()\n"), /2:3: unknown function 'nope'/);
console.log(`the compiler builds itself into the same ${used.length} bytes, in ${seconds} s`);
