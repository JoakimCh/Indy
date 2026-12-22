import { startProgram, stopProgram } from "./run.js";
import { EXAMPLES, EXAMPLE_GROUPS, EMPTY_PAGE } from "./catalog.js";
import { highlightIndy, highlightHtml, highlightWat, highlightHexDump } from "./highlight.js";
import { mountEditor } from "./editor.js";
import { encodeShare, decodeShare } from "./share.js";

const LAYOUT_KEY = "indy-playground-layout-v2";
const DRAFT_KEY = "indy-playground-draft-v1";
const AUTO_COMPILE_MS = 250;
const DRAFT_SAVE_MS = 300;
const DEFAULT_LAYOUT = { left: 50, top: 70 };
const saveDrafts = new URLSearchParams(location.search).get("draft") !== "off";

const $ = (id) => document.getElementById(id);
const watOut = $("wat-out");
const hexOut = $("hex-out");
const byteLen = $("byte-len");
const consoleOut = $("console-out");
const preview = $("preview");
const exampleButton = $("example-button");
const exampleBrowser = $("example-browser");
const exampleSearch = $("example-search");
const exampleList = $("example-list");
const indyError = $("indy-error");
const btnRun = $("btn-run");
const btnTest = $("btn-test");
const btnStop = $("btn-stop");
const btnRevert = $("btn-revert");
const btnDownload = $("btn-dl-wasm");

const indy = mountEditor($("source-indy"), {
  highlight: highlightIndy,
  comment: "#",
  indentAfter: opensBlock,
});
const page = mountEditor($("source-page"), { highlight: highlightHtml });

/** Whether the line typed so far is followed by an indented body. */
function opensBlock(line) {
  const code = line.replace(/#[^"]*$/, "").trim();
  if (/(=>|=|->|[([{,])$/.test(code)) return /(=>|[([{])$/.test(code);
  if (/^(pub +|export +|inline +)*(fn|struct|enum|interface|module)\b/.test(code)) return !/=>/.test(code);
  if (/^(pub +|global +)*(const|let|mut)$/.test(code) || /^(pub +|export +)?extern\b.*\bfn$/.test(code)) return true;
  if (/^(let|mut|return)\b.*=\s*(if|match)\b/.test(code)) return !/\bthen\b/.test(code);
  return /^(if|elif|else|while|for|match|test|\w+:\s*(for|while))\b/.test(code) && !/\bthen\b/.test(code) || /=>? *fn\([^)]*\)( *-> *\S+)?$/.test(code);
}

// The compiler: null until it is loaded, before the first example is.
let compiler = null;
const compilerReady = import("../src/compiler/index.js").then((loaded) => (compiler = loaded));

// What is being worked on. `original` is the example as it was written;
// `shared` is set for a program that came in a link, from someone else.
let example = EXAMPLES[0];
let original = { indy: "", page: "" };
let shared = false;
let loading = true;
let loads = 0;
let built = null;
let builtFrom = null;
let errorPlace = null;
let compileTimer = null;
let draftTimer = null;

// --- layout ---------------------------------------------------------------

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function stored(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function store(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // No room, or storage is turned off: the page works without.
  }
}

let layout = { ...DEFAULT_LAYOUT, ...stored(LAYOUT_KEY) };

function setLayout(change) {
  layout = { ...layout, ...change };
  layout.left = clamp(layout.left, 15, 85);
  layout.top = clamp(layout.top, 15, 92);
  document.documentElement.style.setProperty("--left", `${layout.left}%`);
  document.documentElement.style.setProperty("--top", `${layout.top}%`);
  store(LAYOUT_KEY, layout);
}

/** A bar that sets layout[key], in percent of the element around it. */
function bindSplit(el, key) {
  const across = key === "left";
  el.addEventListener("pointerdown", (e) => {
    if (e.button) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    el.classList.add("dragging");
    document.body.classList.add("resizing");
    const box = el.parentElement.getBoundingClientRect();
    const move = (ev) => setLayout({ [key]: across ? ((ev.clientX - box.left) / box.width) * 100 : ((ev.clientY - box.top) / box.height) * 100 });
    el.addEventListener("pointermove", move);
    el.addEventListener("lostpointercapture", () => {
      el.removeEventListener("pointermove", move);
      el.classList.remove("dragging");
      document.body.classList.remove("resizing");
    }, { once: true });
  });
  el.addEventListener("dblclick", () => setLayout({ [key]: DEFAULT_LAYOUT[key] }));
  el.addEventListener("keydown", (e) => {
    const by = (across ? { ArrowLeft: -2, ArrowRight: 2 } : { ArrowUp: -2, ArrowDown: 2 })[e.key];
    if (!by) return;
    e.preventDefault();
    setLayout({ [key]: layout[key] + by });
  });
}

/** Shows one view of a group, as "result:console". */
function show(name) {
  const group = `${name.split(":")[0]}:`;
  for (const tab of document.querySelectorAll(`[data-tab^="${group}"]`)) tab.setAttribute("aria-selected", String(tab.dataset.tab === name));
  for (const view of document.querySelectorAll(`[data-view^="${group}"]`)) view.hidden = view.dataset.view !== name;
  if (group === "result:") $("btn-fullscreen").hidden = name !== "result:preview";
  if (group === "wasm:") showWasm();
  if (group === "source:") (name === "source:indy" ? indy : page).refresh();
}

const showing = (name) => document.querySelector(`[data-tab="${name}"]`).getAttribute("aria-selected") === "true";
const setStatus = (text) => ($("global-status").textContent = text);

// --- compiling ------------------------------------------------------------

function hexDump(bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const row = [...bytes.subarray(i, i + 16)];
    const hex = row.map((b, j) => `${j === 8 ? " " : ""}${b.toString(16).padStart(2, "0")} `).join("").padEnd(49);
    lines.push(`${i.toString(16).padStart(4, "0")}  ${hex} ${row.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("")}`);
  }
  return lines.join("\n");
}

const sizeText = (n) => (n < 10000 ? `${n.toLocaleString("en")} bytes` : `${(n / 1024).toFixed(1)} KB`);

/** The module as text or bytes, whichever is on the screen: both are long. */
function showWasm() {
  const wat = showing("wasm:wat");
  const out = wat ? watOut : hexOut;
  // While the code has an error, what it was before stays, dimmed.
  out.classList.toggle("is-stale", !built);
  if (!built || out.shown === built) return;
  out.shown = built;
  const at = out.scrollTop;
  out.innerHTML = wat ? highlightWat(built.wat) : highlightHexDump(hexDump(built.bytes));
  out.scrollTop = at;
}

function setBuilt(result, source) {
  built = result;
  builtFrom = source;
  btnDownload.disabled = !result;
  byteLen.textContent = result ? sizeText(result.bytes.length) : "";
  showWasm();
}

const markOf = ({ line, col, endCol }, kind) => ({ line: line - 1, from: col - 1, to: Math.max(col, (endCol ?? col + 1) - 1), kind });

/** The banner over the code, and the marks in it. */
function showProblem(kind, text, places) {
  errorPlace = places[0] ?? null;
  indyError.hidden = !text;
  indyError.classList.toggle("is-warning", kind === "warning");
  indyError.textContent = text ?? "";
  indy.setMarks(places.map((p) => markOf(p, kind)));
}

const clearProblem = () => showProblem("", null, []);
const others = (list) => (list.length > 1 ? ` (and ${list.length - 1} more)` : "");

/** Compiles the program as it is, or gives what was made from it before. Shows what is wrong, and gives null then. */
function build() {
  const source = indy.textarea.value;
  if (built && builtFrom === source) return built;
  clearTimeout(compileTimer);
  try {
    const start = performance.now();
    const result = compiler.compile(source);
    result.ms = performance.now() - start;
    setBuilt(result, source);
    const { warnings } = result;
    showProblem("warning", warnings.length ? `${warnings[0].line}:${warnings[0].col}: warning: ${warnings[0].message}${others(warnings)}` : null, warnings);
    return result;
  } catch (e) {
    setBuilt(null, null);
    const errors = e.errors ?? [e];
    showProblem("error", `${errors[0].message}${others(errors)}`, errors.map((x) => x.span).filter((s) => s?.line));
    setStatus(errors.length > 1 ? `${errors.length} errors` : "1 error");
    return null;
  }
}

function buildSoon() {
  clearTimeout(compileTimer);
  compileTimer = setTimeout(() => {
    if (loading) return;
    const result = build();
    if (result && !running) setStatus(`Compiled in ${result.ms.toFixed(1)} ms`);
  }, AUTO_COMPILE_MS);
}

indyError.addEventListener("click", () => {
  if (!errorPlace) return;
  show("source:indy");
  const { line, from, to } = markOf(errorPlace, "error");
  indy.select({ line, character: from }, { line, character: to });
});

// --- running --------------------------------------------------------------

let running = false;

function setRunning(on) {
  running = on;
  btnStop.hidden = !on;
}

function setConsole(text, isError = false) {
  consoleOut.textContent = text;
  consoleOut.classList.toggle("is-error", isError);
  show("result:console");
}

function addToConsole(text, kind = "") {
  const end = consoleOut.scrollTop + consoleOut.clientHeight >= consoleOut.scrollHeight - 8;
  const line = `${consoleOut.textContent ? "\n" : ""}${text}`;
  if (kind) {
    const span = document.createElement("span");
    span.className = kind;
    span.textContent = line;
    consoleOut.append(span);
  } else consoleOut.append(line);
  if (end) consoleOut.scrollTop = consoleOut.scrollHeight;
}

/** On a small screen the result is further down the page. */
function bringResult() {
  if (window.innerWidth <= 860) document.querySelector(".result-panel").scrollIntoView({ behavior: "smooth" });
}

/** Whether running the program means loading its page. */
const runsAsPage = () => !!example.web || page.textarea.value !== original.page;

function run() {
  if (loading) return;
  stopRun();
  const result = build();
  if (!result) return setConsole(indyError.textContent, true);
  if (runsAsPage()) runPage();
  else runMain(result);
}

/** Runs a compile's main, or its tests, in a worker, and shows what it prints. */
function start({ bytes, neededEnv, sourceMap }, tests, finished) {
  preview.removeAttribute("srcdoc");
  setConsole("");
  setStatus("Running…");
  setRunning(true);
  const from = performance.now();
  startProgram({ bytes, neededEnv, sourceMap, tests }, (message) => {
    if (message.lines) addToConsole(message.lines.join("\n"));
    if (!message.done) return;
    setRunning(false);
    if (message.error) showRunError(message.error);
    else finished(message, message.ms ?? performance.now() - from);
  });
}

function runMain(result) {
  start(result, undefined, ({ result: value }, ms) => {
    if (value !== undefined) addToConsole(`main returned ${value}`, "note");
    setStatus(`Ran in ${ms < 1 ? ms.toFixed(2) : ms < 100 ? ms.toFixed(1) : Math.round(ms)} ms`);
  });
}

/** Runs each test "name" block, as indy test does: ok or FAIL with why. */
function runTests() {
  if (loading) return;
  stopRun();
  if (!build()) return setConsole(indyError.textContent, true);
  const result = compiler.compile(indy.textarea.value, { tests: true });
  if (!result.tests.length) {
    setConsole('no tests found; write one as test "name" with an indented body');
    setStatus("No tests");
    return;
  }
  start(result, result.tests, ({ passed, failed }) => {
    addToConsole(`${passed} passed, ${failed} failed`);
    consoleOut.classList.toggle("is-error", failed > 0);
    setStatus(failed ? `${failed} failed` : "Tests passed");
  });
}

function stopRun() {
  if (!running) return;
  stopProgram();
  setRunning(false);
  addToConsole("stopped", "note");
  setStatus("Stopped");
}

function showRunError({ message, described, where }) {
  // A panic or trap: point at the line it happened on.
  if (where) {
    const text = indy.textarea.value.split("\n")[where.line - 1] ?? "";
    showProblem("error", described, [{ line: where.line, col: text.search(/\S/) + 1, endCol: text.length + 1 }]);
  }
  const missing = /Indy env missing '([^']+)'/.exec(message);
  addToConsole(missing ? `${message}\n\n${missing[1]} is an extern fn: a page has to supply it.` : described ?? message, "failure");
  setStatus("Stopped by an error");
}

function runPage() {
  // Someone else's page gets an origin of its own, apart from what this site keeps.
  if (shared) preview.setAttribute("sandbox", "allow-scripts allow-pointer-lock");
  else preview.removeAttribute("sandbox");
  preview.srcdoc = pageDocument(page.textarea.value, indy.textarea.value);
  consoleOut.textContent = "";
  show("result:preview");
  setStatus("Page running");
}

/** The page with the program in it, and with addresses that work from here. */
function pageDocument(html, source) {
  const src = new URL("../src/", import.meta.url).href;
  const doc = (html.trim() || EMPTY_PAGE).replace(/(from\s+["'])(?:\.\.\/)+src\//g, `$1${src}`);
  const base = /<base\s/i.test(doc) ? "" : `<base href="${new URL("../examples/lab/", import.meta.url).href}">\n`;
  const given = `${base}<script>
globalThis.__INDY_SOURCE__ = ${JSON.stringify(source).replace(/</g, "\\u003c")};
for (const event of ["error", "unhandledrejection"])
  addEventListener(event, (e) => {
    if (e.target instanceof Element && e.target.localName !== "script") return;
    const why = e.reason ?? e.error ?? e.message ?? "the page's script, or one it imports, could not be loaded";
    parent.postMessage({ pageError: String(why.message ?? why) }, "*");
  }, true);
{
  const log = console.log;
  let left = 1000;
  console.log = (...values) => {
    log(...values);
    if (left-- > 0) parent.postMessage({ pageLog: values.map(String).join(" ") }, "*");
  };
}
</script>\n`;
  return /<head[^>]*>/i.test(doc) ? doc.replace(/<head[^>]*>/i, (head) => `${head}\n${given}`) : given + doc;
}

// What a page prints, and why it failed: its own console is out of sight.
window.addEventListener("message", ({ source, data }) => {
  if (source !== preview.contentWindow) return;
  if (typeof data?.pageLog === "string") addToConsole(data.pageLog);
  if (typeof data?.pageError !== "string") return;
  addToConsole(data.pageError, "failure");
  show("result:console");
  setStatus("The page had an error");
});

// --- examples, drafts and links -------------------------------------------

function showExamples(open) {
  exampleBrowser.hidden = !open;
  exampleButton.setAttribute("aria-expanded", String(open));
  if (!open) return;
  exampleSearch.value = "";
  listExamples();
  exampleSearch.focus();
}

function listExamples() {
  const words = exampleSearch.value.toLowerCase().split(/\s+/).filter(Boolean);
  const matching = EXAMPLES.filter((ex) => words.every((w) => `${ex.id} ${ex.title} ${ex.blurb} ${ex.group}`.toLowerCase().includes(w)));
  exampleList.replaceChildren(...EXAMPLE_GROUPS.map((group) => {
    const section = document.createElement("section");
    const items = matching.filter((ex) => ex.group === group);
    section.hidden = !items.length;
    section.innerHTML = `<h2>${group}</h2>`;
    for (const ex of items) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.example = ex.id;
      button.className = "example-item";
      if (ex === example) button.setAttribute("aria-current", "true");
      button.innerHTML = "<b></b><small></small>";
      button.firstChild.textContent = ex.title;
      button.lastChild.textContent = ex.blurb;
      section.append(button);
    }
    return section;
  }));
  if (!matching.length) exampleList.textContent = "Nothing matches.";
}

const isChanged = () => indy.textarea.value !== original.indy || page.textarea.value !== original.page;

function saveDraft() {
  clearTimeout(draftTimer);
  btnRevert.disabled = !isChanged();
  if (!saveDrafts || loading) return;
  if (isChanged()) store(DRAFT_KEY, { exampleId: example.id, indy: indy.textarea.value, page: page.textarea.value, shared });
  else localStorage.removeItem(DRAFT_KEY);
}

async function loadText(url) {
  const response = await fetch(url);
  return response.ok ? response.text() : null;
}

/**
 * Loads an example and runs it, or `program`, someone's version of it: a
 * draft, or what came in a link. Code from a link waits for Run.
 */
async function loadExample(id, program = null) {
  const load = ++loads;
  stopRun();
  loading = true;
  btnRun.disabled = btnTest.disabled = true;
  const next = EXAMPLES.find((ex) => ex.id === id) ?? EXAMPLES[0];
  const file = new URL(`../examples/lab/${next.id}`, import.meta.url).href;
  const [source, html] = await Promise.all([loadText(`${file}.indy`), next.web ? loadText(`${file}.html`) : null, compilerReady]);
  if (load !== loads) return;
  if (source === null) throw new Error(`examples/lab/${next.id}.indy is missing`);
  example = next;
  original = { indy: source, page: html ?? EMPTY_PAGE };
  shared = !!program?.shared;
  indy.textarea.value = program?.indy ?? original.indy;
  page.textarea.value = program?.page ?? original.page;
  for (const editor of [indy, page]) {
    editor.textarea.setSelectionRange(0, 0);
    editor.textarea.scrollTop = 0;
    editor.refresh();
  }
  assist?.changed();
  exampleButton.textContent = example.title;
  document.title = `${example.title} · Indy playground`;
  loading = false;
  btnRun.disabled = btnTest.disabled = false;
  btnRevert.disabled = !isChanged();
  preview.removeAttribute("srcdoc");
  setBuilt(null, null);
  watOut.replaceChildren();
  hexOut.replaceChildren();
  clearProblem();
  show("source:indy");
  if (program) {
    build();
    setConsole("");
    addToConsole(shared ? "This program came in a link. Read it, then press Run." : "Your changes from last time. Press Run to run them.", "note");
    setStatus("Ready");
  } else run();
}

const failed = (e) => {
  setConsole(String(e?.message ?? e), true);
  setStatus("Could not load");
};

function addressOf(id) {
  const url = new URL(location.href);
  url.searchParams.delete("example");
  if (id === EXAMPLES[0].id) url.searchParams.delete("e");
  else url.searchParams.set("e", id);
  url.hash = "";
  return url;
}

function openExample(id) {
  if (saveDrafts) localStorage.removeItem(DRAFT_KEY);
  history.pushState(null, "", addressOf(id));
  return loadExample(id).catch(failed);
}

function idInAddress() {
  const params = new URLSearchParams(location.search);
  const id = params.get("e") ?? params.get("example");
  return EXAMPLES.some((ex) => ex.id === id) ? id : null;
}

/** What the address asks for: a program in a link, an example, or where one left off. */
async function openAddress() {
  const program = await decodeShare(location.hash);
  if (program) {
    // The program is a draft from here on, so a reload keeps the changes to it.
    history.replaceState(null, "", addressOf(program.e));
    await loadExample(program.e, { ...program, shared: true });
    return saveDraft();
  }
  const draft = saveDrafts ? stored(DRAFT_KEY) : null;
  const id = idInAddress() ?? draft?.exampleId ?? EXAMPLES[0].id;
  await loadExample(id, draft?.exampleId === id && typeof draft.indy === "string" ? draft : null);
}

async function share() {
  const program = { e: example.id, indy: indy.textarea.value };
  if (page.textarea.value !== original.page) program.page = page.textarea.value;
  const url = addressOf(example.id);
  if (isChanged()) url.hash = await encodeShare(program);
  try {
    await navigator.clipboard.writeText(url.href);
    flash($("btn-share"), "Link copied");
  } catch {
    prompt("A link to this program:", url.href);
  }
}

function flash(button, text) {
  button.dataset.label ??= button.textContent;
  button.textContent = text;
  clearTimeout(button.timer);
  button.timer = setTimeout(() => (button.textContent = button.dataset.label), 1500);
}

function formatCode() {
  if (loading) return;
  const { textarea } = indy;
  try {
    const next = compiler.format(textarea.value);
    if (next !== textarea.value) {
      const at = indy.place();
      const scroll = textarea.scrollTop;
      show("source:indy");
      indy.replace(0, textarea.value.length, next);
      const caret = indy.offset(at);
      textarea.setSelectionRange(caret, caret);
      textarea.scrollTop = scroll;
    }
    flash($("btn-format"), "Formatted");
  } catch {
    // Code that does not parse stays as it is, and says why.
    build();
    flash($("btn-format"), "Fix the error first");
  }
}

// --- wiring ---------------------------------------------------------------

btnRun.addEventListener("click", () => {
  run();
  bringResult();
});
btnTest.addEventListener("click", () => {
  runTests();
  bringResult();
});
btnStop.addEventListener("click", stopRun);
btnRevert.addEventListener("click", () => openExample(example.id));
$("btn-share").addEventListener("click", () => share());
$("btn-format").addEventListener("click", formatCode);
$("btn-fullscreen").addEventListener("click", () => preview.requestFullscreen?.());
$("btn-copy-wat").addEventListener("click", async (e) => {
  if (!built) return;
  const button = e.currentTarget;
  await navigator.clipboard.writeText(showing("wasm:wat") ? built.wat : hexDump(built.bytes)).then(() => flash(button, "Copied"), () => flash(button, "Not allowed"));
});
btnDownload.addEventListener("click", () => {
  if (!built) return;
  const url = URL.createObjectURL(new Blob([built.bytes], { type: "application/wasm" }));
  Object.assign(document.createElement("a"), { href: url, download: `${example.id}.wasm` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
for (const tab of document.querySelectorAll("[data-tab]")) tab.addEventListener("click", () => show(tab.dataset.tab));

exampleButton.addEventListener("click", () => showExamples(exampleBrowser.hidden));
exampleSearch.addEventListener("input", listExamples);
exampleSearch.addEventListener("keydown", (e) => {
  if (e.key === "Enter") exampleList.querySelector("[data-example]")?.click();
});
exampleList.addEventListener("click", (e) => {
  const button = e.target.closest("[data-example]");
  if (!button) return;
  showExamples(false);
  openExample(button.dataset.example);
});
document.addEventListener("pointerdown", (e) => {
  if (!exampleBrowser.hidden && !exampleBrowser.contains(e.target) && !exampleButton.contains(e.target)) showExamples(false);
});

window.addEventListener("popstate", () => openAddress().catch(failed));
// A link opened in this tab changes only what follows the #.
window.addEventListener("hashchange", () => location.hash && openAddress().catch(failed));
window.addEventListener("beforeunload", saveDraft);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !exampleBrowser.hidden) {
    showExamples(false);
    exampleButton.focus();
  }
  if (!e.metaKey && !e.ctrlKey) return;
  const does = { Enter: run, s: formatCode, k: () => showExamples(true) }[e.key];
  if (!does) return;
  e.preventDefault();
  does();
});

function showPlace() {
  const editor = showing("source:indy") ? indy : page;
  const { line, character } = editor.place();
  $("source-status").textContent = `Ln ${line + 1}, Col ${character + 1}`;
}
document.addEventListener("selectionchange", showPlace);
for (const editor of [indy, page]) {
  editor.textarea.addEventListener("input", () => {
    if (editor === indy) {
      if (builtFrom !== editor.textarea.value) indy.setMarks([]);
      buildSoon();
    }
    btnRevert.disabled = !isChanged();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraft, DRAFT_SAVE_MS);
    showPlace();
  });
}

bindSplit($("split-v"), "left");
bindSplit($("split-h"), "top");
setLayout({});
for (const name of ["source:indy", "wasm:wat", "result:console"]) show(name);

// The language server is a second compiler, so it waits for the first.
let assist = null;
if (typeof Worker === "function") {
  compilerReady.then(async () => {
    assist = (await import("./assist.js")).mountAssist(indy);
  });
}
openAddress().catch(async (e) => {
  await loadExample(idInAddress() ?? EXAMPLES[0].id).catch(() => {});
  failed(e);
});
