#!/usr/bin/env node
/**
 * Language feature tests: tests/lang/<name>.indy + matching <name>.out
 *
 *   node scripts/test_lang.mjs
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { COMPILE_OPTIONS } from "../src/host.js";
import { indyStdlib } from "../src/indy-stdlib.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "tests/lang");

const EXTRA_ENV = {
  "extern_scale.indy": { scale: (x) => x * 32 },
  "stdlib_math.indy": indyStdlib,
};

function normalize(s) {
  return String(s).replace(/\r\n/g, "\n").replace(/\s+$/g, "");
}

const cases = readdirSync(dir)
  .filter((f) => f.endsWith(".indy"))
  .sort();

let failed = 0;
for (const file of cases) {
  const name = basename(file, ".indy");
  const source = readFileSync(join(dir, file), "utf8");
  const expectedPath = join(dir, `${name}.out`);
  let expected;
  try {
    expected = normalize(readFileSync(expectedPath, "utf8"));
  } catch {
    failed++;
    console.error(`FAIL ${file} (missing ${name}.out)`);
    continue;
  }

  for (const optimize of [true, false]) {
    const label = optimize ? file : `${file} (unoptimized)`;
    try {
      const { bytes, neededEnv, exports } = compile(source, {
        file: join(dir, file),
        readFile: (p) => readFileSync(p, "utf8"),
        optimize,
      });
      if (!WebAssembly.validate(bytes, COMPILE_OPTIONS)) {
        throw new Error("WebAssembly.validate failed");
      }
      const lines = [];
      const extraEnv = EXTRA_ENV[file] ?? {};
      const instance = await instantiateIndy(
        bytes,
        (s) => lines.push(String(s)),
        neededEnv,
        extraEnv
      );

      if (file === "export_only.indy") {
        if (typeof instance.exports.visible !== "function") {
          throw new Error("expected export 'visible'");
        }
        if (typeof instance.exports.hidden === "function") {
          throw new Error("helper 'hidden' must not be exported");
        }
        if (!exports.includes("visible") || !exports.includes("main")) {
          throw new Error(`bad export list: ${exports}`);
        }
      }

      if (typeof instance.exports.main === "function") runMain(instance);
      const actual = normalize(lines.join("\n"));
      if (actual !== expected) {
        failed++;
        console.error(`FAIL ${label}`);
        console.error("  expected:");
        console.error(expected.replace(/^/gm, "    "));
        console.error("  actual:");
        console.error(actual.replace(/^/gm, "    "));
      } else if (optimize) {
        console.log(`OK  ${file}`);
      }
    } catch (e) {
      failed++;
      console.error(`FAIL ${label}`);
      console.error(" ", e.message || e);
    }
  }
}

{
  const modDir = join(root, "tests/modules");
  const file = join(modDir, "app.indy");
  try {
    const source = readFileSync(file, "utf8");
    const { bytes, neededEnv } = compile(source, {
      file,
      readFile: (p) => readFileSync(p, "utf8"),
    });
    const lines = [];
    const instance = await instantiateIndy(bytes, (s) => lines.push(s), neededEnv);
    runMain(instance);
    const actual = normalize(lines.join("\n"));
    if (actual !== "12") {
      failed++;
      console.error("FAIL tests/modules/app.indy");
      console.error(" ", actual);
    } else {
      console.log("OK  tests/modules/app.indy");
    }
  } catch (e) {
    failed++;
    console.error("FAIL tests/modules/app.indy");
    console.error(" ", e.message || e);
  }
}

console.log(failed ? `\n${failed} failed` : `\nall ${cases.length} language tests passed`);
process.exit(failed ? 1 : 0);
