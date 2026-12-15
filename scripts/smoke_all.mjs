import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { indyStdlib } from "../src/indy-stdlib.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "examples/lab");
const files = readdirSync(dir).filter((f) => f.endsWith(".indy")).sort();

const EXTRA = {
  "extern_demo.indy": { scale: (x) => x * 32, label: () => "score" },
  "stdlib_demo.indy": indyStdlib,
  "web_spectrum.indy": indyStdlib,
  "web_particles.indy": indyStdlib,
  "web_plasma.indy": indyStdlib,
  "web_mandelbrot.indy": indyStdlib,
  "web_fetch.indy": {
    fetch_text: async (path) => readFileSync(join(dir, path), "utf8"),
    sleep: async () => {},
    show: () => {},
  },
};
// These wait for promises, which needs JavaScript Promise Integration (Node 24).
const ASYNC = new Set(["web_fetch.indy"]);

let failed = 0;
for (const file of files) {
  const source = readFileSync(join(dir, file), "utf8");
  if (ASYNC.has(file) && typeof WebAssembly.Suspending !== "function") {
    compile(source);
    console.log(`OK  ${file}  (compiled; running it needs JSPI, which Node ${process.versions.node} lacks)`);
    continue;
  }
  try {
    const { bytes, neededEnv } = compile(source, {
      file: join(dir, file),
      readFile: (path) => readFileSync(path, "utf8"),
    });
    const lines = [];
    const extraEnv = EXTRA[file] ?? {};
    const instance = await instantiateIndy(bytes, (s) => lines.push(s), neededEnv, extraEnv);
    if (typeof instance.exports.main === "function") await runMain(instance);
    if (file === "web_fetch.indy") {
      const words = await instance.exports.survey("hello.indy, missing.indy");
      if (!(words > 0)) throw new Error(`survey counted ${words} words`);
    }
    console.log(`OK  ${file}  (${bytes.length} B, env=[${neededEnv}], ${lines.length} lines)`);
  } catch (e) {
    failed++;
    console.error(`FAIL ${file}`);
    console.error(" ", e.message || e);
  }
}

console.log(failed ? `\n${failed} failed` : `\nall ${files.length} lab examples passed`);
process.exit(failed ? 1 : 0);
