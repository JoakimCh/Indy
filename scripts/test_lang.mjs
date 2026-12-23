#!/usr/bin/env node
/**
 * Language feature tests: tests/lang/<name>.indy + matching <name>.out. One of
 * several files is a folder with a main.indy and a main.out.
 *
 *   node scripts/test_lang.mjs
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { COMPILE_OPTIONS } from "../src/host.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "tests/lang");

const EXTRA_ENV = {
  "extern_scale.indy": { scale: (x) => x * 32 },
};

function normalize(s) {
  return String(s).replace(/\r\n/g, "\n").replace(/\s+$/g, "");
}

const cases = readdirSync(dir)
  .map((f) => (existsSync(join(dir, f, "main.indy")) ? `${f}/main.indy` : f))
  .filter((f) => f.endsWith(".indy"))
  .sort();

let failed = 0;
for (const file of cases) {
  const name = file.replace(/\.indy$/, "");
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

  for (const optimize of [true, false, "size"]) {
    const label = optimize === true ? file : `${file} (${optimize ? "small" : "unoptimized"})`;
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
      } else if (optimize === true) {
        console.log(`OK  ${file}`);
      }
    } catch (e) {
      failed++;
      console.error(`FAIL ${label}`);
      console.error(" ", e.message || e);
    }
  }
}

// Programs made of files: the output each prints, or the error it gives.
const moduleCases = [
  ["app.indy", "12"],
  ["pick.indy", "small 3 6\nbig 15 30\ntrue"],
  ["pick_private.indy", "error: 'shapes.hidden' is private"],
  ["pick_missing.indy", "error: module 'shapes' has no 'nothing'"],
  ["pick_clash.indy", "error: 'make' is already a name in this module"],
  ["all.indy", "24\n122\n6\n2\nall_other.Clash(a: 1)\n(1, 2)\ntrue"],
  ["all_clash.indy", "error: unknown function 'both'; all_shapes and all_other both have it: write all_shapes.both, or import it by name"],
  ["all_clash_type.indy", "error: unknown type 'Dot'; all_shapes and all_other both have it: write all_shapes.Dot, or import it by name"],
  ["all_private.indy", "error: unknown function 'hidden'"],
  ["shadow.indy", "entry\n3"],
  ["ring.indy", "10"],
  ["heads.indy", "10"],
];
for (const [name, expected] of moduleCases) {
  const file = join(root, "tests/modules", name);
  let actual;
  try {
    const source = readFileSync(file, "utf8");
    const { bytes, neededEnv } = compile(source, {
      file,
      readFile: (p) => readFileSync(p, "utf8"),
    });
    const lines = [];
    const instance = await instantiateIndy(bytes, (s) => lines.push(s), neededEnv);
    runMain(instance);
    actual = normalize(lines.join("\n"));
  } catch (e) {
    actual = `error: ${e.detail ?? e.message ?? e}`;
  }
  if (actual !== expected) {
    failed++;
    console.error(`FAIL tests/modules/${name}`);
    console.error(" ", actual);
  } else {
    console.log(`OK  tests/modules/${name}`);
  }
}

console.log(failed ? `\n${failed} failed` : `\nall ${cases.length} language tests passed`);
process.exit(failed ? 1 : 0);
