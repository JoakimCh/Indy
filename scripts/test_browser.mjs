import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { instantiateIndy, runMain } from "../src/indy.js";

const engine = process.argv[2];
assert.ok(["chromium", "firefox"].includes(engine), "Pass chromium or firefox");
const playwright = process.env.INDY_PLAYWRIGHT
  ? await import(pathToFileURL(process.env.INDY_PLAYWRIGHT).href)
  : await import("playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const origin = "http://indy.test";
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".indy": "text/plain; charset=utf-8",
};
const args = process.env.INDY_BROWSER ? { executablePath: process.env.INDY_BROWSER } : {};
const browser = await playwright[engine].launch(args);
try {
  const context = await browser.newContext({ acceptDownloads: true });
  // Serve the checkout through the browser's request router on one HTTP origin.
  await context.route(origin + "/**", async (route) => {
    let path = new URL(route.request().url()).pathname;
    if (path.endsWith("/")) path += "index.html";
    const contentType = types[extname(path)];
    if (!contentType) return route.fulfill({ status: 404 });
    try {
      const body = await readFile(join(root, path));
      await route.fulfill({ body, contentType });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await route.fulfill({ status: 404 });
    }
  });

  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`${origin}/tests/browser.html`);
  try {
    await page.waitForFunction(() => /^(PASS|FAIL) ·/.test(document.title));
  } finally {
    console.log(await page.locator("#results").innerText());
  }
  assert.match(await page.title(), /^PASS ·/);

  await page.goto(`${origin}/examples/lab/arena_particles_simd.html`);
  await page.locator("#pause").click();
  assert.equal(await page.locator("#pause").innerText(), "Resume");
  assert.match(await page.locator("#status").innerText(), /particles/);
  const snapshot = () => page.locator("canvas").evaluate((canvas) => canvas.toDataURL());
  await page.locator("#reset").click();
  const initial = await snapshot();
  assert.notEqual(initial, "data:,");
  await page.locator("#pause").click();
  await page.waitForFunction((before) => document.querySelector("canvas").toDataURL() !== before, initial);
  console.log("Standalone SIMD example loaded, paused, reset and resumed");

  await page.goto(`${origin}/playground/?draft=off&e=web_greet`);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#btn-dl-wasm").click(),
  ]);
  assert.equal(download.suggestedFilename(), "web_greet.wasm");
  const bytes = await readFile(await download.path());
  const lines = [];
  const instance = await instantiateIndy(bytes, (line) => lines.push(line));
  runMain(instance);
  assert.deepEqual(lines, ["Hello, world — from Indy"]);
  assert.equal(instance.exports.greet("Joakim"), "Hello, Joakim — from Indy");
  assert.deepEqual(errors, [], "unexpected browser exceptions");
  console.log(`${engine}: browser download ran successfully`);
} finally {
  await browser.close();
}
