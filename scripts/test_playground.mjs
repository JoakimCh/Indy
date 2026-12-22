#!/usr/bin/env node
/**
 * The playground page, driven in Node with jsdom: it loads an example, and
 * its Tests button runs the test blocks and shows ok or FAIL for each.
 *
 *   npm install                     (once; or set JSDOM_PATH to a jsdom install)
 *   node scripts/test_playground.mjs
 *
 * Without jsdom the check says so and is skipped, unless INDY_REQUIRE_JSDOM is
 * set, as it is in CI: then a missing jsdom is a failure.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function loadJsdom() {
  const places = [process.env.JSDOM_PATH, join(root, "node_modules/jsdom")].filter(Boolean);
  for (const place of places) {
    try {
      return await import(pathToFileURL(createRequire(join(place, "x")).resolve(place)).href);
    } catch {
      // Not there; try the next place.
    }
  }
  try {
    return await import("jsdom");
  } catch {
    return null;
  }
}

const jsdom = await loadJsdom();
if (!jsdom) {
  if (process.env.INDY_REQUIRE_JSDOM) {
    console.error("playground check failed: jsdom is not installed, and INDY_REQUIRE_JSDOM is set (run npm install)");
    process.exit(1);
  }
  console.log("playground check skipped: jsdom is not installed (npm install)");
  process.exit(0);
}
const { JSDOM } = jsdom.default ?? jsdom;

const html = readFileSync(join(root, "playground/index.html"), "utf8").replace(/<script[^>]*src=[^>]*><\/script>/g, "");
const dom = new JSDOM(html, { url: "http://localhost/playground/index.html?example=testing&draft=off", pretendToBeVisual: true });
const { window } = dom;
for (const name of ["window", "document", "location", "history", "localStorage", "navigator", "HTMLElement", "Node", "Event", "KeyboardEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  if (!(name in globalThis) || name === "window" || name === "document" || name === "location" || name === "history" || name === "localStorage" || name === "navigator") {
    Object.defineProperty(globalThis, name, { value: name === "window" ? window : window[name], configurable: true, writable: true });
  }
}
// The page reads its examples next to it: from disk here.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const href = String(url);
  if (href.startsWith("file:")) {
    try {
      const text = readFileSync(fileURLToPath(href), "utf8");
      return { ok: true, status: 200, text: async () => text };
    } catch {
      return { ok: false, status: 404, text: async () => "" };
    }
  }
  return realFetch(url);
};

const until = async (test, what, ms = 10000) => {
  const start = Date.now();
  while (!test()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

await import(pathToFileURL(join(root, "playground/main.js")).href);
const $ = (id) => window.document.getElementById(id);
const indy = $("source-indy");
const tests = $("btn-test");
const out = $("console-out");

try {
  await until(() => !tests.disabled && indy.value.includes('test "double"'), "the testing example to load");

  // The example's tests pass.
  tests.click();
  await until(() => /passed, \d+ failed/.test(out.textContent), "the test run");
  assert.match(out.textContent, /ok {4}double/);
  assert.match(out.textContent, /ok {4}average/);
  assert.match(out.textContent, /2 passed, 0 failed/);
  assert.match($("global-status").textContent, /Tests passed/);

  // A failing test says which, and why.
  indy.value = indy.value.replace("assert_eq(double(21), 42)", "assert_eq(double(21), 43)");
  out.textContent = "";
  tests.click();
  await until(() => /passed, \d+ failed/.test(out.textContent), "the second test run");
  assert.match(out.textContent, /FAIL {2}double: .*42.*43|FAIL {2}double: .*43.*42/);
  assert.match(out.textContent, /1 passed, 1 failed/);
  assert(out.classList.contains("is-error"));

  // No test blocks: it says how to write one.
  indy.value = "fn main()\n  print(1)\n";
  out.textContent = "";
  tests.click();
  await until(() => /no tests found/.test(out.textContent), "the empty run");

  // Running main: a panic says why and where, after what was printed.
  indy.value = "fn main()\n  print(1)\n  let xs = [1]\n  1 + 1\n  print(xs[xs.len])\n";
  $("btn-run").click();
  await until(() => /index out of range/.test(out.textContent), "the run that panics");
  assert.match(out.textContent, /^1\npanic: index out of range at line 5/);
  assert.equal($("btn-stop").hidden, true);

  // A warning shows without stopping anything.
  indy.value = "fn main()\n  1 + 1\n  print(7)\n";
  $("btn-run").click();
  await until(() => /Ran main/.test($("global-status").textContent), "the run with a warning");
  assert.equal(out.textContent, "7");
  assert.match($("indy-error").textContent, /^2:5: warning: this value is not used/);

  console.log("all playground checks passed");
  process.exit(0);
} catch (error) {
  console.error("FAIL playground:", error.message);
  console.error(out.textContent);
  process.exit(1);
}
