/**
 * Negative compile tests: tests/compile_fail/<name>.indy + <name>.err
 * Expected file is a substring that must appear in the error message.
 *
 *   node scripts/test_compile_fail.mjs
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "../src/indy.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "tests/compile_fail");

function normalize(s) {
  return String(s).replace(/\r\n/g, "\n").trim();
}

const cases = readdirSync(dir)
  .map((f) => (existsSync(join(dir, f, "main.indy")) ? `${f}/main.indy` : f))
  .filter((f) => f.endsWith(".indy"))
  .sort();

let failed = 0;
for (const file of cases) {
  const name = file.replace(/\.indy$/, "");
  const source = readFileSync(join(dir, file), "utf8");
  const errPath = join(dir, `${name}.err`);
  let expected;
  try {
    expected = normalize(readFileSync(errPath, "utf8"));
  } catch {
    failed++;
    console.error(`FAIL ${file} (missing ${name}.err)`);
    continue;
  }

  try {
    compile(source, file.includes("/") ? { file: join(dir, file), readFile: (p) => readFileSync(p, "utf8") } : {});
    failed++;
    console.error(`FAIL ${file}`);
    console.error("  expected compile error containing:");
    console.error(`    ${expected}`);
    console.error("  but compile succeeded");
  } catch (e) {
    const msg = normalize(e.message || String(e));
    if (!msg.includes(expected)) {
      failed++;
      console.error(`FAIL ${file}`);
      console.error("  expected substring:");
      console.error(`    ${expected}`);
      console.error("  actual message:");
      console.error(`    ${msg}`);
    } else {
      console.log(`OK  ${file}`);
    }
  }
}

console.log(
  failed ? `\n${failed} failed` : `\nall ${cases.length} compile-fail tests passed`
);
process.exit(failed ? 1 : 0);
