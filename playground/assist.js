/**
 * What the language server knows, shown in the editor: completion while
 * typing, the parameters of a call, and the type or signature of what the
 * pointer rests on. All of it runs in this browser.
 */
import { highlightIndy } from "./highlight.js";

const URI = "indy:playground";
const KIND = { 2: "method", 3: "fn", 5: "field", 6: "name", 14: "keyword", 20: "variant", 22: "struct", 25: "type" };
const HOVER_MS = 280;
const MOST_ITEMS = 60;

export function mountAssist(editor) {
  const { textarea } = editor;
  const worker = new Worker(new URL("./assist-worker.js", import.meta.url), { type: "module" });
  const waiting = new Map();
  let ready = false;
  let version = 0;
  let nextId = 1;

  worker.onmessage = ({ data }) => {
    if (data.ready) {
      ready = true;
      worker.postMessage({ method: "textDocument/didOpen", params: { textDocument: { uri: URI, text: textarea.value } } });
    } else if (waiting.has(data.id)) {
      waiting.get(data.id)(data.result ?? null);
      waiting.delete(data.id);
    }
  };

  function ask(method, params = {}) {
    if (!ready) return Promise.resolve(null);
    const id = nextId++;
    worker.postMessage({ id, method: `textDocument/${method}`, params: { textDocument: { uri: URI }, ...params } });
    return new Promise((resolve) => waiting.set(id, resolve));
  }

  function changed() {
    version++;
    if (ready) worker.postMessage({ method: "textDocument/didChange", params: { textDocument: { uri: URI }, contentChanges: [{ text: textarea.value }] } });
  }

  // --- completion ---

  const list = popup("assist-list");
  list.setAttribute("role", "listbox");
  let items = [];
  let chosen = 0;
  // What was typed when the list was closed or shown: an answer that comes
  // after Escape opens nothing, and Enter takes nothing from an old list.
  let closedAt = -1;
  let shownAt = -1;

  const closeList = () => (list.hidden = true);

  /** Whether the text before the caret ends in code, not in a string or a comment. */
  function inCode(before) {
    const stack = [];
    for (let i = 0; i < before.length; i++) {
      const inText = stack.at(-1)?.startsWith('"');
      if (before.startsWith('"""', i) && stack.at(-1) !== '"') {
        if (inText) stack.pop();
        else stack.push('"""');
        i += 2;
        continue;
      }
      if (inText && before[i] === "\\") {
        if (before[++i] === "{") stack.push("{");
      } else if (before[i] === '"') {
        if (stack.at(-1) === '"') stack.pop();
        else if (!inText) stack.push('"');
      } else if (!inText && before[i] === "#") {
        i = before.indexOf("\n", i);
        if (i < 0) return false;
      } else if (stack.at(-1) === '"' && before[i] === "\n") stack.pop();
      else if (!inText && before[i] === "{") stack.push("{");
      else if (!inText && before[i] === "}") stack.pop();
    }
    return !stack.at(-1)?.startsWith('"');
  }

  async function complete(forced = false) {
    const at = editor.place();
    const before = textarea.value.split("\n")[at.line].slice(0, at.character);
    const word = before.match(/[A-Za-z_]\w*$/)?.[0] ?? "";
    const dot = /(^|[^.])\.$/.test(before.slice(0, before.length - word.length));
    // 1.5 has no members, and a name being made up is not one to complete.
    const naming = /\b(fn|let|mut|const|struct|enum|type|interface|for|module)\s+\w*$/.test(before) || /\d\.$/.test(before);
    if (!inCode(textarea.value.slice(0, textarea.selectionStart)) || (!forced && (naming || (!dot && word.length < 2)))) return closeList();
    const asked = version;
    const found = await ask("completion", { position: at });
    if (asked !== version || (!forced && closedAt === version) || document.activeElement !== textarea) return;
    const lower = word.toLowerCase();
    items = (found ?? [])
      .filter((it) => it.label.toLowerCase().includes(lower))
      .map((it) => ({ ...it, rank: it.label.startsWith(word) ? 0 : it.label.toLowerCase().startsWith(lower) ? 1 : 2 }))
      .sort((a, b) => a.rank - b.rank || (a.sortText?.[0] ?? "").localeCompare(b.sortText?.[0] ?? "") || (word ? a.label.length - b.label.length : 0))
      .slice(0, MOST_ITEMS);
    if (!items.length || (!forced && items[0].label === word)) return closeList();
    chosen = 0;
    list.replaceChildren(...items.map((it, i) => {
      const row = document.createElement("div");
      row.setAttribute("role", "option");
      row.innerHTML = `<i class="kind-${KIND[it.kind] ?? "name"}">${KIND[it.kind] ?? "name"}</i><b></b><span>${it.detail ? highlightIndy(it.detail).trimEnd() : ""}</span>`;
      row.querySelector("b").textContent = it.label;
      row.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        accept(i);
      });
      return row;
    }));
    list.hidden = false;
    shownAt = version;
    put(list, editor.pointOf({ line: at.line, character: at.character - word.length }), true);
    choose(0);
  }

  function choose(i) {
    chosen = (i + items.length) % items.length;
    [...list.children].forEach((row, j) => row.setAttribute("aria-selected", String(j === chosen)));
    list.children[chosen].scrollIntoView?.({ block: "nearest" });
  }

  function accept(i) {
    const end = textarea.selectionStart;
    const word = textarea.value.slice(0, end).match(/\w*$/)[0];
    editor.replace(end - word.length, end, items[i].label);
    closeList();
  }

  // Before the editor's own keys: Enter takes what is chosen, when a list is open.
  textarea.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === " ") {
      e.preventDefault();
      complete(true);
    } else if (e.key === "Escape") {
      closeList();
      closedAt = version;
      tip.hidden = true;
    } else if (!list.hidden && shownAt === version && !e.ctrlKey && !e.metaKey) {
      const does = { ArrowDown: () => choose(chosen + 1), ArrowUp: () => choose(chosen - 1), Enter: () => accept(chosen), Tab: () => accept(chosen) }[e.key];
      if (!does) return;
      e.preventDefault();
      does();
    }
  }, { capture: true });

  // --- the call being typed, and what the pointer rests on ---

  const tip = popup("assist-tip");
  let hoverTimer = null;
  let hovered = "";

  async function parameters() {
    const at = editor.place();
    const asked = version;
    const help = await ask("signatureHelp", { position: at });
    if (asked !== version) return;
    const now = editor.place();
    if (now.line !== at.line || now.character !== at.character) return;
    const call = help?.signatures[0];
    if (!call) {
      if (tip.dataset.for === "call") tip.hidden = true;
      return;
    }
    const [from, to] = call.parameters[help.activeParameter]?.label ?? [0, 0];
    tip.innerHTML = `<code></code>`;
    const active = document.createElement("b");
    active.textContent = call.label.slice(from, to);
    tip.firstChild.append(call.label.slice(0, from), active, call.label.slice(to));
    tip.dataset.for = "call";
    tip.hidden = false;
    put(tip, editor.pointOf(at), false);
  }

  textarea.addEventListener("pointermove", (e) => {
    const at = e.buttons ? null : editor.placeAt(e.clientX, e.clientY);
    const text = at && textarea.value.split("\n")[at.line];
    const word = at && /\w/.test(text[at.character]) ? { line: at.line, character: text.slice(0, at.character).match(/\w*$/).index } : null;
    const key = word ? `${word.line}:${word.character}` : "";
    if (key === hovered) return;
    hovered = key;
    clearTimeout(hoverTimer);
    if (tip.dataset.for === "hover") tip.hidden = true;
    if (word) hoverTimer = setTimeout(() => hover(word, key), HOVER_MS);
  });
  textarea.addEventListener("pointerleave", () => {
    clearTimeout(hoverTimer);
    hovered = "";
    if (tip.dataset.for === "hover") tip.hidden = true;
  });

  async function hover(at, key) {
    const found = await ask("hover", { position: at });
    if (key !== hovered || !found || !list.hidden) return;
    tip.innerHTML = markdown(found.contents.value);
    tip.dataset.for = "hover";
    tip.hidden = false;
    put(tip, editor.pointOf(at), false);
  }

  textarea.addEventListener("input", (e) => {
    changed();
    const typed = e.inputType?.startsWith("insertText") && e.data?.length === 1;
    if (typed ? /[\w.]/.test(e.data) : !list.hidden && e.inputType?.startsWith("delete")) complete();
    else closeList();
    if ((typed && /[(,]/.test(e.data)) || (!tip.hidden && tip.dataset.for === "call")) parameters();
    else tip.hidden = true;
  });
  for (const gone of ["blur", "scroll", "pointerdown"]) {
    textarea.addEventListener(gone, () => {
      closeList();
      tip.hidden = true;
    });
  }

  return { changed };
}

function popup(name) {
  const el = document.createElement("div");
  el.className = `assist ${name}`;
  el.hidden = true;
  document.body.append(el);
  return el;
}

/** Puts a popup at a line: below it, or above when that is where the room is or `below` is false. */
function put(el, { x, y, height }, below) {
  const { offsetWidth: w, offsetHeight: h } = el;
  const under = y + height + 4;
  const over = y - h - 4;
  el.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`;
  el.style.top = `${below ? (under + h > innerHeight && over > 0 ? over : under) : over > 0 ? over : under}px`;
}

const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/** The little Markdown that hover texts have. */
function markdown(text) {
  return text.split(/```indy\n([\s\S]*?)\n```/).map((part, i) => {
    if (i % 2) return `<pre>${highlightIndy(part).trimEnd()}</pre>`;
    const plain = part.replace(/^\s*---\s*$/gm, "").trim();
    return plain && `<p>${escape(plain).replace(/`([^`]+)`/g, "<code>$1</code>")}</p>`;
  }).join("");
}
