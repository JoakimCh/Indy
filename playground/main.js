import { compile, instantiateIndy, runMain } from "../src/indy.js";
import { EXAMPLES, EMPTY_PAGE } from "./catalog.js";

const indyEl = document.getElementById("source-indy");
const pageEl = document.getElementById("source-page");
const watOut = document.getElementById("wat-out");
const hexOut = document.getElementById("hex-out");
const byteLen = document.getElementById("byte-len");
const consoleOut = document.getElementById("console-out");
const preview = document.getElementById("preview");
const exampleSelect = document.getElementById("example-select");
const exampleBlurb = document.getElementById("example-blurb");

let lastCompile = null;

function fillExampleSelect() {
  exampleSelect.innerHTML = "";
  for (const ex of EXAMPLES) {
    const opt = document.createElement("option");
    opt.value = ex.id;
    opt.textContent = ex.web ? `${ex.title} · web` : ex.title;
    exampleSelect.appendChild(opt);
  }
}

function currentExample() {
  return EXAMPLES.find((e) => e.id === exampleSelect.value) ?? EXAMPLES[0];
}

function updateBlurb() {
  exampleBlurb.textContent = currentExample().blurb;
}

function setConsole(text, isError = false) {
  consoleOut.textContent = text;
  consoleOut.classList.toggle("is-error", isError);
  showView("console");
}

function appendConsole(line) {
  consoleOut.classList.remove("is-error");
  consoleOut.textContent += (consoleOut.textContent ? "\n" : "") + line;
}

function toHex(bytes) {
  const parts = [];
  for (let i = 0; i < bytes.length; i++) {
    parts.push(bytes[i].toString(16).padStart(2, "0"));
    if ((i + 1) % 16 === 0) parts.push("\n");
    else parts.push(" ");
  }
  return parts.join("").trim();
}

function showOutTab(name) {
  for (const btn of document.querySelectorAll("[data-out-tab]")) {
    btn.classList.toggle("active", btn.dataset.outTab === name);
    btn.setAttribute("aria-selected", btn.dataset.outTab === name ? "true" : "false");
  }
  watOut.hidden = name !== "wat";
  hexOut.hidden = name !== "hex";
}

function showView(name) {
  for (const btn of document.querySelectorAll("[data-view-tab]")) {
    btn.classList.toggle("active", btn.dataset.viewTab === name);
    btn.setAttribute("aria-selected", btn.dataset.viewTab === name ? "true" : "false");
  }
  consoleOut.hidden = name !== "console";
  preview.hidden = name !== "preview";
}

function compileCurrent() {
  const result = compile(indyEl.value);
  watOut.textContent = result.wat;
  hexOut.textContent = toHex(result.bytes);
  byteLen.textContent = `${result.bytes.length} B · env ${result.neededEnv.join(", ") || "—"}`;
  lastCompile = result;
  return result;
}

document.querySelectorAll("[data-out-tab]").forEach((btn) => {
  btn.addEventListener("click", () => showOutTab(btn.dataset.outTab));
});
document.querySelectorAll("[data-view-tab]").forEach((btn) => {
  btn.addEventListener("click", () => showView(btn.dataset.viewTab));
});

document.getElementById("btn-compile").addEventListener("click", () => {
  try {
    compileCurrent();
    setConsole("Compile ok.");
  } catch (e) {
    lastCompile = null;
    watOut.textContent = "";
    hexOut.textContent = "";
    byteLen.textContent = "";
    setConsole(String(e.message || e), true);
  }
});

document.getElementById("btn-run").addEventListener("click", async () => {
  try {
    const { bytes, neededEnv } = compileCurrent();
    setConsole("");
    const instance = await instantiateIndy(bytes, (line) => appendConsole(line), neededEnv);
    const ret = runMain(instance);
    if (ret !== undefined) appendConsole(`; main returned ${ret}`);
  } catch (e) {
    setConsole(String(e.message || e), true);
    console.error(e);
  }
});

/**
 * Run the Page HTML almost as-written:
 * - inject Indy panel source as globalThis.__INDY_SOURCE__
 * - rewrite ../../src/… imports to absolute URLs so srcdoc modules resolve
 *   (works on localhost and project GitHub Pages under /Indy/)
 */
document.getElementById("btn-preview").addEventListener("click", async () => {
  try {
    compileCurrent(); // refresh WAT/hex for the Indy panel
    setConsole("Building preview…");
    const page = preparePreviewHtml(pageEl.value, indyEl.value);
    preview.srcdoc = page;
    showView("preview");
    setConsole("Preview loaded — page compiles Indy via src/indy.js.");
  } catch (e) {
    setConsole(String(e.message || e), true);
    console.error(e);
  }
});

/** Absolute URL of repo `src/` (correct under /Indy/ on GitHub Pages). */
function srcRootUrl() {
  return new URL("../src/", import.meta.url).href;
}

function preparePreviewHtml(html, indySource) {
  let doc = (html && html.trim()) || EMPTY_PAGE;
  const srcRoot = srcRootUrl();

  // srcdoc can't resolve ../../src/ — point modules at this site's src/.
  doc = doc.replace(/(from\s+["'])(?:\.\.\/)+src\//g, `$1${srcRoot}`);

  const inject = `<script>globalThis.__INDY_SOURCE__ = ${JSON.stringify(indySource)};</script>\n`;
  if (/<head[^>]*>/i.test(doc)) {
    doc = doc.replace(/<head[^>]*>/i, (m) => `${m}\n${inject}`);
  } else {
    doc = inject + doc;
  }
  return doc;
}

async function loadText(url) {
  const res = await fetch(url);
  if (!res.ok) return null;
  return res.text();
}

async function loadExample(id) {
  const base = new URL(`../examples/lab/${id}`, import.meta.url);
  const indy = await loadText(`${base.href}.indy`);
  if (indy == null) throw new Error(`missing examples/lab/${id}.indy`);
  indyEl.value = indy;

  const page = await loadText(`${base.href}.html`);
  pageEl.value = page ?? EMPTY_PAGE.replace("./hello.indy", `./${id}.indy`);
  updateBlurb();
}

exampleSelect.addEventListener("change", () => {
  loadExample(exampleSelect.value).catch((e) => setConsole(String(e), true));
});

fillExampleSelect();
showOutTab("wat");
showView("console");
loadExample(exampleSelect.value).catch((e) => setConsole(String(e), true));
