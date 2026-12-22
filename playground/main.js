import { startProgram, stopProgram } from "./run.js";
import { EXAMPLES, EXAMPLE_GROUPS, EMPTY_PAGE } from "./catalog.js";
import { highlightIndy, highlightHtml, highlightWat, highlightHexDump, mountHighlighter } from "./highlight.js";

const STORAGE_KEY = "indy-playground-layout-v1";
const DRAFT_KEY = "indy-playground-draft-v1";
const saveDrafts = new URLSearchParams(location.search).get("draft") !== "off";
const AUTO_COMPILE_MS = 450;
const DRAFT_SAVE_MS = 300;

const indyEl = document.getElementById("source-indy");
const pageEl = document.getElementById("source-page");
const watOut = document.getElementById("wat-out");
const hexOut = document.getElementById("hex-out");
const byteLen = document.getElementById("byte-len");
const consoleOut = document.getElementById("console-out");
const preview = document.getElementById("preview");
const exampleButton = document.getElementById("example-button");
const exampleBrowser = document.getElementById("example-browser");
const exampleSearch = document.getElementById("example-search");
const exampleList = document.getElementById("example-list");
const indyStatus = document.getElementById("indy-status");
const pageStatus = document.getElementById("page-status");
const indyError = document.getElementById("indy-error");
const globalStatus = document.getElementById("global-status");
const workspace = document.getElementById("workspace");
const focusPanel = document.getElementById("focus-panel");
const btnRun = document.getElementById("btn-run");
const btnRunAlt = document.getElementById("btn-run-alt");
const btnTest = document.getElementById("btn-test");
const btnStop = document.getElementById("btn-stop");
const btnDlWasm = document.getElementById("btn-dl-wasm");
const btnCopyWat = document.getElementById("btn-copy-wat");
const btnRevert = document.getElementById("btn-revert");
const root = document.documentElement;

const indyHl = mountHighlighter(indyEl, highlightIndy);
const pageHl = mountHighlighter(pageEl, highlightHtml);

let lastErrorLoc = null;
// Set before the first example is ready: nothing can compile until then.
let compile = null;
const compilerReady = import("../src/compiler/index.js").then((compiler) => {
  compile = compiler.compile;
});
let lastCompile = null;
let lastCompileSource = null;
let wrapOn = false;
let suppressDraft = false;
let autoCompileTimer = null;
let draftTimer = null;
let loadedExampleId = null;
let exampleLoad = 0;
let loadingExample = true;
let baselineIndy = "";
let baselinePage = "";

const DEFAULT_LAYOUT = { leftPct: 50, topPct: 58, wrap: false };

function loadLayout() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_LAYOUT };
    return { ...DEFAULT_LAYOUT, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_LAYOUT };
  }
}

function saveLayout(partial) {
  const next = { ...loadLayout(), ...partial };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

function applyLayout(layout) {
  const left = clamp(layout.leftPct, 22, 78);
  const top = clamp(layout.topPct, 28, 78);
  root.style.setProperty("--left-pct", String(left));
  root.style.setProperty("--top-pct", String(top));
  wrapOn = !!layout.wrap;
  document.body.classList.toggle("wrap-on", wrapOn);
  const wrapBtn = document.getElementById("btn-wrap");
  if (wrapBtn) wrapBtn.setAttribute("aria-pressed", wrapOn ? "true" : "false");
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function loadDraft() {
  if (!saveDrafts) return null;
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function saveDraftNow() {
  if (!saveDrafts || suppressDraft || !loadedExampleId) return;
  const draft = {
    exampleId: loadedExampleId,
    indy: indyEl.value,
    page: pageEl.value,
    savedAt: Date.now(),
  };
  localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  updateRevertState();
}

function scheduleDraftSave() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraftNow, DRAFT_SAVE_MS);
}

function clearDraft() {
  if (saveDrafts) localStorage.removeItem(DRAFT_KEY);
  updateRevertState();
}

function isDirty() {
  return indyEl.value !== baselineIndy || pageEl.value !== baselinePage;
}

function updateRevertState() {
  if (btnRevert) btnRevert.disabled = !isDirty();
}

function currentExample() {
  return EXAMPLES.find((e) => e.id === loadedExampleId) ?? EXAMPLES[0];
}

function syncExampleButton() {
  const ex = currentExample();
  exampleButton.textContent = ex.title;
  exampleButton.title = ex.blurb || ex.title;
}

function renderExampleList() {
  const q = exampleSearch.value.trim().toLowerCase();
  exampleList.innerHTML = "";
  let shown = 0;
  for (const group of EXAMPLE_GROUPS) {
    const items = EXAMPLES.filter((ex) => ex.group === group).filter((ex) => {
      if (!q) return true;
      return `${ex.title} ${ex.blurb} ${ex.id}`.toLowerCase().includes(q);
    });
    if (!items.length) continue;
    shown += items.length;
    const label = document.createElement("div");
    label.className = "example-group";
    label.textContent = group;
    exampleList.appendChild(label);
    for (const ex of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "example-item" + (ex.id === loadedExampleId ? " is-current" : "");
      btn.dataset.example = ex.id;
      const name = document.createElement("span");
      name.textContent = ex.title;
      const blurb = document.createElement("small");
      blurb.textContent = ex.blurb;
      btn.append(name, blurb);
      exampleList.appendChild(btn);
    }
  }
  if (!shown) {
    const empty = document.createElement("div");
    empty.className = "example-group";
    empty.textContent = "No matches";
    exampleList.appendChild(empty);
  }
}

function setExampleBrowser(open) {
  exampleBrowser.hidden = !open;
  exampleButton.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    exampleSearch.value = "";
    renderExampleList();
    exampleSearch.focus();
  }
}

/** Web examples default to page preview; plain labs default to main() → console. */
function prefersPageRun() {
  return !!currentExample().web;
}

function syncRunButtons() {
  btnRun.disabled = loadingExample;
  btnRunAlt.disabled = loadingExample;
  btnTest.disabled = loadingExample;
  const pageFirst = prefersPageRun();
  btnRun.textContent = "Run";
  btnRun.title = pageFirst
    ? "Run page (Ctrl+Enter)"
    : "Run Indy main (Ctrl+Enter)";
  btnRunAlt.textContent = pageFirst ? "Indy" : "Page";
  btnRunAlt.title = pageFirst
    ? "Run Indy main only (Ctrl+Shift+Enter)"
    : "Run page preview (Ctrl+Shift+Enter)";
}

function exampleFromUrl() {
  const params = new URLSearchParams(location.search);
  const id = params.get("e") || params.get("example");
  if (id && EXAMPLES.some((ex) => ex.id === id)) return id;
  return null;
}

function syncUrl(id, { replace = false } = {}) {
  const url = new URL(location.href);
  if (!id || id === EXAMPLES[0].id) url.searchParams.delete("e");
  else url.searchParams.set("e", id);
  url.searchParams.delete("example");
  const next = url.pathname + url.search + url.hash;
  if (replace) history.replaceState(null, "", next);
  else history.pushState(null, "", next);
  document.title = id ? `Indy · ${id}` : "Indy · playground";
}

function setGlobal(msg) {
  globalStatus.textContent = msg;
}

function setConsole(text, isError = false, { reveal = true } = {}) {
  consoleOut.textContent = text;
  consoleOut.classList.toggle("is-error", isError);
  if (reveal) showView("console");
}

function appendConsole(line) {
  consoleOut.classList.remove("is-error");
  consoleOut.textContent += (consoleOut.textContent ? "\n" : "") + line;
}

function asciiGlyph(b) {
  return b >= 32 && b < 127 ? String.fromCharCode(b) : ".";
}

/** Classic hex dump: offset | hex bytes | ASCII (spot strings easily). */
function toHexDump(bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const slice = bytes.subarray(i, Math.min(i + 16, bytes.length));
    const off = i.toString(16).padStart(4, "0");
    let hex = "";
    let ascii = "";
    for (let j = 0; j < 16; j++) {
      if (j === 8) hex += " ";
      if (j < slice.length) {
        hex += slice[j].toString(16).padStart(2, "0") + " ";
        ascii += asciiGlyph(slice[j]);
      } else {
        hex += "   ";
        ascii += " ";
      }
    }
    lines.push(`${off}  ${hex} ${ascii}`);
  }
  return lines.join("\n");
}

function setCompileOutputs(result) {
  watOut.innerHTML = highlightWat(result.wat);
  hexOut.innerHTML = highlightHexDump(toHexDump(result.bytes));
  byteLen.textContent = `${result.bytes.length} B · env ${result.neededEnv.join(", ") || "—"}`;
  lastCompile = result;
  if (btnDlWasm) btnDlWasm.disabled = false;
}

function clearCompileOutputs() {
  watOut.textContent = "";
  hexOut.textContent = "";
  byteLen.textContent = "";
  lastCompile = null;
  lastCompileSource = null;
  if (btnDlWasm) btnDlWasm.disabled = true;
}

function parseErrorLoc(err) {
  if (err && err.span && err.span.line != null) {
    return {
      line: err.span.line,
      col: err.span.col || 1,
      endCol: err.span.endCol ?? null,
      message: String(err.message || err),
    };
  }
  if (err && err.line != null) {
    return {
      line: err.line,
      col: err.col || 1,
      endCol: err.endCol ?? null,
      message: String(err.message || err),
    };
  }
  const msg = String(err && err.message ? err.message : err);
  const m = msg.match(/^(\d+):(\d+):\s*(.*)$/s);
  if (m) return { line: Number(m[1]), col: Number(m[2]), endCol: null, message: msg };
  return { line: null, col: null, endCol: null, message: msg };
}

function guessEndCol(loc, source) {
  if (loc.endCol != null) return loc.endCol;
  const quoted = loc.message.match(/'([^']+)'/);
  if (quoted && loc.line != null) {
    const row = source.split("\n")[loc.line - 1] ?? "";
    const start = Math.max((loc.col || 1) - 1, 0);
    if (row.slice(start).startsWith(quoted[1])) return (loc.col || 1) + quoted[1].length;
  }
  return null;
}

function offsetAtLineCol(source, line, col) {
  if (line == null || line < 1) return 0;
  const lines = source.split("\n");
  let off = 0;
  for (let i = 0; i < line - 1 && i < lines.length; i++) off += lines[i].length + 1;
  const row = lines[line - 1] ?? "";
  return off + Math.min(Math.max((col || 1) - 1, 0), row.length);
}

function clearIndyError() {
  lastErrorLoc = null;
  indyError.hidden = true;
  indyError.textContent = "";
  indyError.classList.remove("is-warning");
  indyEl.classList.remove("has-error");
}

/** What compiles but is likely a mistake: the first, and how many more. A click goes to its line. */
function showWarnings(warnings) {
  if (!warnings.length) return;
  const { line, col, endCol, message } = warnings[0];
  lastErrorLoc = { line, col, endCol };
  indyError.hidden = false;
  indyError.classList.add("is-warning");
  indyError.textContent = `${line}:${col}: warning: ${message}${warnings.length > 1 ? ` (and ${warnings.length - 1} more)` : ""}`;
}

function showIndyError(err, { focus = true } = {}) {
  const loc = parseErrorLoc(err);
  lastErrorLoc = loc;
  indyError.hidden = false;
  indyError.classList.remove("is-warning");
  indyError.textContent = loc.message;
  indyEl.classList.add("has-error");
  if (loc.line != null) {
    const endCol = guessEndCol(loc, indyEl.value);
    const start = offsetAtLineCol(indyEl.value, loc.line, loc.col);
    const lineText = indyEl.value.split("\n")[loc.line - 1] ?? "";
    const end =
      endCol != null
        ? offsetAtLineCol(indyEl.value, loc.line, endCol)
        : offsetAtLineCol(indyEl.value, loc.line, 1) + lineText.length;
    if (focus) {
      indyEl.focus();
      indyEl.setSelectionRange(start, Math.max(end, start + 1));
      const lineHeight = 1.5 * 0.82 * 16;
      indyEl.scrollTop = Math.max(0, (loc.line - 3) * lineHeight);
      indyHl.refresh();
    }
  }
  if (focus) showView("console");
}

indyError.addEventListener("click", () => {
  if (lastErrorLoc && lastErrorLoc.line != null) {
    const warning = indyError.classList.contains("is-warning");
    showIndyError({ message: indyError.textContent, line: lastErrorLoc.line, col: lastErrorLoc.col, endCol: lastErrorLoc.endCol });
    indyError.classList.toggle("is-warning", warning);
  }
});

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

function caretPos(el) {
  const value = el.value;
  const idx = el.selectionStart ?? 0;
  const before = value.slice(0, idx);
  const line = before.split("\n").length;
  const col = before.length - before.lastIndexOf("\n");
  const lines = value.length ? value.split("\n").length : 0;
  return { line, col, lines, chars: value.length };
}

function formatEditorStatus(el) {
  const { line, col, lines, chars } = caretPos(el);
  return `Ln ${line}, Col ${col} · ${lines} lines · ${chars} chars`;
}

function refreshEditorStatus() {
  indyStatus.textContent = formatEditorStatus(indyEl);
  pageStatus.textContent = formatEditorStatus(pageEl);
}

function compileCurrent() {
  clearIndyError();
  const source = indyEl.value;
  if (lastCompile && lastCompileSource === source) {
    btnDlWasm.disabled = false;
    showWarnings(lastCompile.warnings);
    return lastCompile;
  }
  const result = compile(source);
  setCompileOutputs(result);
  showWarnings(result.warnings);
  lastCompileSource = source;
  return result;
}

function autoCompileQuiet() {
  try {
    const result = compileCurrent();
    if (!running) setGlobal(`Live · ${result.bytes.length} B`);
  } catch (e) {
    clearCompileOutputs();
    showIndyError(e, { focus: false });
    setGlobal("Live · compile error");
  }
}

function scheduleAutoCompile() {
  clearTimeout(autoCompileTimer);
  autoCompileTimer = setTimeout(autoCompileQuiet, AUTO_COMPILE_MS);
}

/** Indent-friendly Tab: insert 2 spaces (or indent selection). Shift+Tab outdents. */
function onEditorKeydown(e) {
  if (e.key !== "Tab") return;
  e.preventDefault();
  const el = e.currentTarget;
  const start = el.selectionStart;
  const end = el.selectionEnd;
  const value = el.value;
  if (e.shiftKey) {
    const lineStart = value.lastIndexOf("\n", start - 1) + 1;
    const block = value.slice(lineStart, end);
    const next = block.replace(/^ {1,2}/gm, "");
    el.value = value.slice(0, lineStart) + next + value.slice(end);
    el.selectionStart = start;
    el.selectionEnd = lineStart + next.length;
  } else if (start !== end) {
    const lineStart = value.lastIndexOf("\n", start - 1) + 1;
    const block = value.slice(lineStart, end);
    const next = block.replace(/^/gm, "  ");
    el.value = value.slice(0, lineStart) + next + value.slice(end);
    el.selectionStart = start;
    el.selectionEnd = lineStart + next.length;
  } else {
    el.value = value.slice(0, start) + "  " + value.slice(end);
    el.selectionStart = el.selectionEnd = start + 2;
  }
  refreshEditorStatus();
  if (el === indyEl) {
    indyHl.refresh();
    scheduleDraftSave();
    scheduleAutoCompile();
  } else {
    pageHl.refresh();
    scheduleDraftSave();
  }
  updateRevertState();
}

function bindSplitters() {
  const splitVTop = document.getElementById("split-v-top");
  const splitVBottom = document.getElementById("split-v-bottom");
  const splitH = document.getElementById("split-h");

  function dragVertical(ev) {
    const rect = workspace.getBoundingClientRect();
    const x = (ev.clientX ?? ev.touches?.[0]?.clientX) - rect.left;
    const pct = clamp((x / rect.width) * 100, 22, 78);
    root.style.setProperty("--left-pct", String(pct));
    return pct;
  }

  function dragHorizontal(ev) {
    const rect = workspace.getBoundingClientRect();
    const y = (ev.clientY ?? ev.touches?.[0]?.clientY) - rect.top;
    const pct = clamp((y / rect.height) * 100, 28, 78);
    root.style.setProperty("--top-pct", String(pct));
    return pct;
  }

  function attachDrag(el, kind) {
    const start = (ev) => {
      if (ev.button != null && ev.button !== 0) return;
      ev.preventDefault();
      el.classList.add("dragging");
      document.body.classList.add(kind === "v" ? "resizing" : "resizing-row");

      const move = (e) => {
        if (kind === "v") dragVertical(e);
        else dragHorizontal(e);
      };
      const up = (e) => {
        el.classList.remove("dragging");
        document.body.classList.remove("resizing", "resizing-row");
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        const pct = kind === "v" ? dragVertical(e) : dragHorizontal(e);
        if (kind === "v") saveLayout({ leftPct: pct });
        else saveLayout({ topPct: pct });
        setGlobal(`Layout · left ${Math.round(Number(root.style.getPropertyValue("--left-pct")))}% · top ${Math.round(Number(root.style.getPropertyValue("--top-pct")))}%`);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    };

    el.addEventListener("pointerdown", start);
    el.addEventListener("dblclick", () => {
      if (kind === "v") {
        applyLayout(saveLayout({ leftPct: DEFAULT_LAYOUT.leftPct }));
      } else {
        applyLayout(saveLayout({ topPct: DEFAULT_LAYOUT.topPct }));
      }
      setGlobal("Layout reset for this axis");
    });

    el.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 5 : 2;
      const curLeft = Number(root.style.getPropertyValue("--left-pct")) || DEFAULT_LAYOUT.leftPct;
      const curTop = Number(root.style.getPropertyValue("--top-pct")) || DEFAULT_LAYOUT.topPct;
      if (kind === "v" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        const next = clamp(curLeft + (e.key === "ArrowRight" ? step : -step), 22, 78);
        applyLayout(saveLayout({ leftPct: next }));
      }
      if (kind === "h" && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        const next = clamp(curTop + (e.key === "ArrowDown" ? step : -step), 28, 78);
        applyLayout(saveLayout({ topPct: next }));
      }
    });
  }

  attachDrag(splitVTop, "v");
  attachDrag(splitVBottom, "v");
  attachDrag(splitH, "h");

  const syncV = (ev) => {
    if (!document.body.classList.contains("resizing")) return;
    dragVertical(ev);
  };
  window.addEventListener("pointermove", syncV);
}

function applyFocusPanel(name) {
  const id = name || "indy";
  workspace.classList.remove("focus-indy", "focus-page", "focus-out", "focus-console");
  workspace.classList.add(`focus-${id}`);
  if (focusPanel) focusPanel.value = id;
}

document.querySelectorAll("[data-out-tab]").forEach((btn) => {
  btn.addEventListener("click", () => showOutTab(btn.dataset.outTab));
});
document.querySelectorAll("[data-view-tab]").forEach((btn) => {
  btn.addEventListener("click", () => showView(btn.dataset.viewTab));
});

function compileOnly() {
  if (loadingExample) return false;
  try {
    compileCurrent();
    setGlobal(`Compiled · ${lastCompile.bytes.length} B`);
    return true;
  } catch (e) {
    clearCompileOutputs();
    showIndyError(e);
    setConsole(errorText(e), true);
    setGlobal("Compile failed");
    return false;
  }
}

/** Every error a compile found, one per line. */
function errorText(e) {
  return (e?.errors ?? [e]).map((x) => String(x?.message || x)).join("\n");
}

function formatRunError(msg) {
  const m = msg.match(/Indy env missing '([^']+)'/);
  if (m) {
    return `${msg}\n\nHint: '${m[1]}' isn’t in the playground stdlib — use Run (page) so the HTML can supply it.`;
  }
  return msg;
}

let running = false;

function setRunning(on) {
  running = on;
  btnStop.hidden = !on;
}

/** Runs a compile's main, or its tests, in a worker, and shows what it prints. */
function runJob({ bytes, neededEnv, sourceMap }, tests, finished) {
  setConsole("");
  applyFocusPanel("console");
  setGlobal("Running…");
  setRunning(true);
  startProgram({ bytes, neededEnv, sourceMap, tests }, (message) => {
    if (message.lines) appendConsole(message.lines.join("\n"));
    if (!message.done) return;
    setRunning(false);
    if (message.error) showRunError(message.error);
    else finished(message);
  });
}

function stopRun() {
  if (!running) return;
  stopProgram();
  setRunning(false);
  appendConsole("; stopped");
  setGlobal("Stopped");
}

function showRunError({ message, described, where }) {
  // A panic or trap: point at the line it happened on.
  if (where) showIndyError({ line: where.line, col: 1, message: described });
  else clearIndyError();
  const text = described?.startsWith("panic:") ? described : formatRunError(message);
  appendConsole(text);
  consoleOut.classList.add("is-error");
  setGlobal("Run failed");
}

function runIndyMain() {
  let result;
  try {
    result = compileCurrent();
  } catch (e) {
    showIndyError(e);
    setConsole(errorText(e), true);
    setGlobal("Run failed");
    return;
  }
  runJob(result, undefined, ({ result: value }) => {
    if (value !== undefined) appendConsole(`; main returned ${value}`);
    setGlobal(`Ran main · ${result.bytes.length} B`);
  });
}

async function runPagePreview() {
  try {
    compileCurrent();
    const page = preparePreviewHtml(pageEl.value, indyEl.value);
    preview.srcdoc = page;
    setConsole("Preview loaded — page compiles Indy via src/indy.js.", false, { reveal: false });
    showView("preview");
    applyFocusPanel("console");
    setGlobal("Preview running");
  } catch (e) {
    const loc = parseErrorLoc(e);
    if (loc.line != null) showIndyError(e);
    else clearIndyError();
    setConsole(errorText(e), true);
    setGlobal("Preview failed");
    console.error(e);
  }
}

/** Runs each test "name" block, as indy test does: ok or FAIL with why. */
function runIndyTests() {
  let result;
  try {
    // A compile still waiting would write over this run's status.
    clearTimeout(autoCompileTimer);
    autoCompileQuiet();
    result = compile(indyEl.value, { tests: true });
  } catch (e) {
    showIndyError(e);
    setConsole(errorText(e), true);
    setGlobal("Tests failed to compile");
    return;
  }
  if (!result.tests.length) {
    setConsole('no tests found; write one as test "name" with an indented body');
    applyFocusPanel("console");
    setGlobal("No tests");
    return;
  }
  runJob(result, result.tests, ({ passed, failed }) => {
    appendConsole(`${passed} passed, ${failed} failed`);
    consoleOut.classList.toggle("is-error", failed > 0);
    setGlobal(failed ? `Tests · ${failed} failed` : "Tests passed");
  });
}

function runPrimary() {
  if (loadingExample) return;
  return prefersPageRun() ? runPagePreview() : runIndyMain();
}

function runAlternate() {
  if (loadingExample) return;
  return prefersPageRun() ? runIndyMain() : runPagePreview();
}

btnRun.addEventListener("click", () => {
  runPrimary();
});
btnRunAlt.addEventListener("click", () => {
  runAlternate();
});
btnTest.addEventListener("click", () => {
  runIndyTests();
});
btnStop.addEventListener("click", stopRun);

document.getElementById("btn-wrap").addEventListener("click", () => {
  wrapOn = !wrapOn;
  applyLayout(saveLayout({ wrap: wrapOn }));
  setGlobal(wrapOn ? "Soft wrap on" : "Soft wrap off");
});

document.getElementById("btn-reset-layout").addEventListener("click", () => {
  applyLayout(saveLayout({ ...DEFAULT_LAYOUT }));
  setGlobal("Layout reset");
});

document.getElementById("btn-clear-console").addEventListener("click", () => {
  setConsole("");
  setGlobal("Console cleared");
});

btnCopyWat?.addEventListener("click", async () => {
  const text = lastCompile?.wat ?? watOut.textContent ?? "";
  if (!text) {
    setGlobal("Nothing to copy");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    setGlobal("WAT copied");
  } catch {
    setGlobal("Copy failed");
  }
});

btnDlWasm?.addEventListener("click", () => {
  if (loadingExample || !lastCompile?.bytes || btnDlWasm.disabled) {
    setGlobal("Nothing to download — fix compile errors first");
    return;
  }
  const name = `${loadedExampleId || "indy"}.wasm`;
  const blob = new Blob([lastCompile.bytes], { type: "application/wasm" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
  setGlobal(`Downloaded ${name}`);
});

btnRevert?.addEventListener("click", () => {
  if (!loadedExampleId) return;
  clearDraft();
  loadExample(loadedExampleId, { updateHistory: false, forceBaseline: true }).catch((e) => {
    setConsole(String(e), true);
    setGlobal("Revert failed");
  });
});

focusPanel?.addEventListener("change", () => {
  applyFocusPanel(focusPanel.value);
  setGlobal(`Focus · ${focusPanel.value}`);
});

function srcRootUrl() {
  return new URL("../src/", import.meta.url).href;
}

function preparePreviewHtml(html, indySource) {
  let doc = (html && html.trim()) || EMPTY_PAGE;
  const srcRoot = srcRootUrl();
  doc = doc.replace(/(from\s+["'])(?:\.\.\/)+src\//g, `$1${srcRoot}`);
  const literal = JSON.stringify(indySource).replace(/</g, "\\u003c");
  // A page's own files, such as a JavaScript module beside it, resolve as
  // they would in examples/lab.
  const base = /<base\s/i.test(doc) ? "" : `<base href="${new URL("../examples/lab/", import.meta.url).href}">\n`;
  const inject = `${base}<script>globalThis.__INDY_SOURCE__ = ${literal};</script>\n`;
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

async function loadExample(id, { updateHistory = true, replace = false, forceBaseline = false } = {}) {
  const load = ++exampleLoad;
  stopRun();
  loadingExample = true;
  syncRunButtons();
  clearTimeout(autoCompileTimer);
  const base = new URL(`../examples/lab/${id}`, import.meta.url);
  let indy;
  let html;
  try {
    [indy, html] = await Promise.all([loadText(`${base.href}.indy`), loadText(`${base.href}.html`), compilerReady]);
    if (load !== exampleLoad) return;
    if (indy == null) throw new Error(`missing examples/lab/${id}.indy`);
  } catch (error) {
    if (load === exampleLoad) throw error;
    return;
  } finally {
    if (load === exampleLoad) {
      loadingExample = false;
      syncRunButtons();
    }
  }
  const page = html ?? EMPTY_PAGE.replace("./hello.indy", `./${id}.indy`);
  clearCompileOutputs();
  clearIndyError();

  suppressDraft = true;
  baselineIndy = indy;
  baselinePage = page;
  loadedExampleId = id;
  syncExampleButton();

  const draft = forceBaseline ? null : loadDraft();
  if (draft && draft.exampleId === id && (draft.indy !== indy || draft.page !== page)) {
    indyEl.value = draft.indy ?? indy;
    pageEl.value = draft.page ?? page;
    setGlobal(`Restored draft · ${id}`);
  } else {
    indyEl.value = indy;
    pageEl.value = page;
    if (forceBaseline) setGlobal(`Reverted · ${id}`);
    else setGlobal(`Loaded ${id}`);
  }

  indyHl.refresh();
  pageHl.refresh();
  refreshEditorStatus();
  updateRevertState();
  syncRunButtons();
  suppressDraft = false;
  if (updateHistory) syncUrl(id, { replace });
  scheduleAutoCompile();
}

exampleButton.addEventListener("click", () => {
  setExampleBrowser(exampleBrowser.hidden);
});

exampleSearch.addEventListener("input", renderExampleList);

exampleList.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-example]");
  if (!btn) return;
  setExampleBrowser(false);
  clearDraft();
  loadExample(btn.dataset.example).catch((err) => {
    setConsole(String(err), true);
    setGlobal("Load failed");
  });
});

document.addEventListener("pointerdown", (e) => {
  if (exampleBrowser.hidden) return;
  if (exampleBrowser.contains(e.target) || exampleButton.contains(e.target)) return;
  setExampleBrowser(false);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !exampleBrowser.hidden) {
    setExampleBrowser(false);
    exampleButton.focus();
  }
});

window.addEventListener("popstate", () => {
  const id = exampleFromUrl() || EXAMPLES[0].id;
  loadExample(id, { updateHistory: false }).catch((e) => {
    setConsole(String(e), true);
    setGlobal("Load failed");
  });
});

for (const el of [indyEl, pageEl]) {
  el.addEventListener("keydown", onEditorKeydown);
  el.addEventListener("keyup", refreshEditorStatus);
  el.addEventListener("click", refreshEditorStatus);
  el.addEventListener("input", () => {
    if (el === indyEl) {
      clearIndyError();
      btnDlWasm.disabled = true;
      scheduleAutoCompile();
    }
    refreshEditorStatus();
    scheduleDraftSave();
    updateRevertState();
  });
}

window.addEventListener("keydown", (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (!mod) return;
  if (e.key === "Enter" && e.shiftKey) {
    e.preventDefault();
    runAlternate();
  } else if (e.key === "Enter") {
    e.preventDefault();
    runPrimary();
  } else if (e.key.toLowerCase() === "b") {
    e.preventDefault();
    compileOnly();
  }
});

window.addEventListener("beforeunload", () => {
  saveDraftNow();
});

applyLayout(loadLayout());
applyFocusPanel(focusPanel?.value || "indy");
bindSplitters();
syncExampleButton();
syncRunButtons();
showOutTab("wat");
showView("console");
refreshEditorStatus();
{
  const draft = loadDraft();
  const initial = exampleFromUrl() || draft?.exampleId || EXAMPLES[0].id;
  loadExample(initial, { replace: true }).catch((e) => {
    setConsole(String(e), true);
    setGlobal("Load failed");
  });
}
