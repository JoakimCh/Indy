/**
 * A code editor on a plain textarea: a layer of colored text beneath it,
 * line numbers, marks under mistakes, and typing that knows indentation.
 * Edits go through the browser, so undo and redo work.
 */
const INDENT = "  ";

/** Places are 0-based { line, character }, as the language server has them. */
export function mountEditor(textarea, { highlight, comment = null, indentAfter = null }) {
  const shell = document.createElement("div");
  shell.className = "code-shell";
  shell.innerHTML = `<div class="code-gutter" aria-hidden="true"><pre></pre></div><div class="code-area"><pre class="code-hl" aria-hidden="true"></pre><pre class="code-marks" aria-hidden="true"></pre></div>`;
  const [gutter, hl, marksLayer] = [".code-gutter pre", ".code-hl", ".code-marks"].map((s) => shell.querySelector(s));
  textarea.parentNode.insertBefore(shell, textarea);
  shell.querySelector(".code-area").append(textarea);
  textarea.classList.add("code-input");
  textarea.wrap = "off";

  let marks = [];
  let lineCount = 0;

  function refresh() {
    hl.innerHTML = highlight(textarea.value);
    const lines = textarea.value.split("\n").length;
    if (lines !== lineCount) {
      lineCount = lines;
      gutter.innerHTML = Array.from({ length: lines }, (_, i) => `<span>${i + 1}</span>`).join("\n");
      drawMarks();
    }
    syncScroll();
  }

  function syncScroll() {
    for (const layer of [hl, marksLayer]) {
      layer.scrollTop = textarea.scrollTop;
      layer.scrollLeft = textarea.scrollLeft;
    }
    gutter.style.transform = `translateY(${-textarea.scrollTop}px)`;
  }

  /** Lines under parts of the text: [{ line, from, to, kind }], kind being error or warning. */
  function setMarks(next) {
    marks = next;
    drawMarks();
    syncScroll();
  }

  function drawMarks() {
    const lines = textarea.value.split("\n");
    const out = document.createDocumentFragment();
    lines.forEach((text, i) => {
      let at = 0;
      for (const m of marks.filter((m) => m.line === i).sort((a, b) => a.from - b.from)) {
        if (m.from < at) continue;
        const span = document.createElement("span");
        span.className = `mark-${m.kind}`;
        // A mistake at the end of a line has no character of its own.
        span.textContent = text.slice(m.from, m.to) || " ";
        out.append(text.slice(at, m.from), span);
        at = Math.max(m.to, m.from);
      }
      out.append(`${text.slice(at)}\n`);
    });
    marksLayer.replaceChildren(out);
    gutter.querySelectorAll("span").forEach((el, i) => {
      const kinds = marks.filter((m) => m.line === i).map((m) => m.kind);
      el.className = kinds.includes("error") ? "has-error" : kinds.length ? "has-warning" : "";
    });
  }

  /** Puts text in place of a range, as typing does. */
  function replace(from, to, text) {
    textarea.focus();
    textarea.setSelectionRange(from, to);
    if (textarea.value.slice(from, to) === text) return;
    const done = text ? document.execCommand?.("insertText", false, text) : document.execCommand?.("delete");
    if (!done) {
      textarea.setRangeText(text, from, to, "end");
      textarea.dispatchEvent(new Event("input"));
    }
  }

  /** Changes each line the selection touches, and keeps those lines selected. */
  function changeLines(change) {
    const { value, selectionStart: start, selectionEnd: end } = textarea;
    const from = value.lastIndexOf("\n", start - 1) + 1;
    // A selection that ends at the start of a line leaves that line alone.
    const last = end > start && value[end - 1] === "\n" ? end - 1 : end;
    const to = value.indexOf("\n", last) < 0 ? value.length : value.indexOf("\n", last);
    const lines = value.slice(from, to).split("\n");
    const next = change(lines).join("\n");
    replace(from, to, next);
    if (start === end) {
      const caret = Math.max(from, start + next.length - (to - from));
      textarea.setSelectionRange(caret, caret);
    } else textarea.setSelectionRange(from, from + next.length);
  }

  function toggleComment(lines) {
    const written = lines.filter((l) => l.trim());
    if (written.every((l) => l.trimStart().startsWith(comment))) {
      return lines.map((l) => l.replace(new RegExp(`^(\\s*)${comment} ?`), "$1"));
    }
    const depth = Math.min(...written.map((l) => l.match(/^\s*/)[0].length));
    return lines.map((l) => (l.trim() ? `${l.slice(0, depth)}${comment} ${l.slice(depth)}` : l));
  }

  textarea.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const { value, selectionStart: start, selectionEnd: end } = textarea;
    if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      if (e.shiftKey) changeLines((lines) => lines.map((l) => l.replace(/^ {1,2}/, "")));
      else if (start !== end) changeLines((lines) => lines.map((l) => (l ? INDENT + l : l)));
      else replace(start, end, INDENT);
    } else if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      const before = value.slice(value.lastIndexOf("\n", start - 1) + 1, start);
      const indent = before.match(/^ */)[0];
      replace(start, end, `\n${indent}${indentAfter?.(before) ? INDENT : ""}`);
      revealCaret();
    } else if (e.key === "Backspace" && start === end && !e.ctrlKey && !e.altKey && !e.metaKey) {
      // In the indentation, one step at a time.
      const before = value.slice(value.lastIndexOf("\n", start - 1) + 1, start);
      if (before.length >= 2 && /^ +$/.test(before)) {
        e.preventDefault();
        replace(start - (before.length % 2 || 2), start, "");
      }
    } else if (e.key === "/" && comment && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      changeLines(toggleComment);
    }
  });

  function place(offset = textarea.selectionStart) {
    const before = textarea.value.slice(0, offset);
    const start = before.lastIndexOf("\n") + 1;
    return { line: before.split("\n").length - 1, character: offset - start };
  }

  function offset({ line, character }) {
    const lines = textarea.value.split("\n");
    if (line >= lines.length) return textarea.value.length;
    return lines.slice(0, line).reduce((sum, l) => sum + l.length + 1, 0) + Math.min(character, lines[line].length);
  }

  /** The size of a character, and where the text starts within the textarea. */
  function metrics() {
    const style = getComputedStyle(textarea);
    metrics.canvas ??= document.createElement("canvas").getContext("2d");
    metrics.canvas.font = `${style.fontSize} ${style.fontFamily}`;
    return {
      width: metrics.canvas.measureText("0".repeat(100)).width / 100,
      height: parseFloat(style.lineHeight),
      left: parseFloat(style.paddingLeft),
      top: parseFloat(style.paddingTop),
    };
  }

  /** Where a place is on the screen. */
  function pointOf({ line, character }) {
    const m = metrics();
    const box = textarea.getBoundingClientRect();
    return { x: box.left + m.left + character * m.width - textarea.scrollLeft, y: box.top + m.top + line * m.height - textarea.scrollTop, height: m.height };
  }

  /** The place at a point on the screen, or null where no text is. */
  function placeAt(x, y) {
    const m = metrics();
    const box = textarea.getBoundingClientRect();
    const line = Math.floor((y - box.top - m.top + textarea.scrollTop) / m.height);
    const character = Math.floor((x - box.left - m.left + textarea.scrollLeft) / m.width);
    const text = textarea.value.split("\n")[line];
    return text === undefined || character < 0 || character >= text.length ? null : { line, character };
  }

  function revealCaret() {
    const { line, character } = place();
    const m = metrics();
    const y = m.top + line * m.height;
    if (y < textarea.scrollTop) textarea.scrollTop = y - m.height;
    else if (y + 2 * m.height > textarea.scrollTop + textarea.clientHeight) textarea.scrollTop = y + 2 * m.height - textarea.clientHeight;
    if (character * m.width < textarea.scrollLeft) textarea.scrollLeft = 0;
  }

  /** Selects a range and brings it into view. */
  function select(from, to) {
    textarea.focus();
    textarea.setSelectionRange(offset(from), offset(to));
    textarea.scrollTop = Math.max(0, (from.line - 4) * metrics().height);
    syncScroll();
  }

  textarea.addEventListener("input", refresh);
  textarea.addEventListener("scroll", syncScroll);
  refresh();
  return { textarea, shell, refresh, setMarks, replace, place, offset, pointOf, placeAt, select };
}
