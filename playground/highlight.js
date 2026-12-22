/** Tiny zero-dep highlighters for the playground editors. */

const INDENT_KW = new Set([
  "struct",
  "fn",
  "extern",
  "export",
  "let",
  "mut",
  "const",
  "type",
  "memory",
  "memory64",
  "return",
  "if",
  "else",
  "elif",
  "while",
  "for",
  "in",
  "break",
  "continue",
  "pass",
  "match",
  "true",
  "false",
  "null",
  "and",
  "or",
  "not",
  "import",
  "module",
  "pub",
  "global",
  "as",
  "inline",
  "enum",
  "interface",
  "then",
  "by",
]);

const INDENT_TYPES = new Set([
  "i32",
  "i64",
  "u32",
  "u64",
  "f32",
  "f64",
  "bool",
  "string",
  "Extern",
  "view_i32",
  "view_u8",
  "view_u16",
  "view_i8",
  "view_i16",
  "view_u32",
  "view_i64",
  "view_u64",
  "view_f32",
  "view_f64",
  "slice_u8",
  "slice_u16",
  "slice_i8",
  "slice_i16",
  "slice_i32",
  "slice_u32",
  "slice_i64",
  "slice_u64",
  "slice_f32",
  "slice_f64",
  "f32x4",
  "f64x2",
  "i32x4",
  "i64x2",
  "i16x8",
  "i8x16",
  "mask64x2",
  "mask32x4",
  "mask16x8",
  "mask8x16",
]);

/** `async` after extern, `shared` on a memory line and `from` before an import are keywords only there. */
function contextualKeyword(word, s, i) {
  const line = s.slice(s.lastIndexOf("\n", i - 1) + 1, i);
  if (word === "async") return /^\s*extern\s+$/.test(line);
  if (word === "from") return line === "" && /^from\s+\w+\s+import\b/.test(s.slice(i));
  if (word === "shared") return /^\s*memory\b/.test(line);
  return false;
}

function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function span(cls, text) {
  return `<span class="tok-${cls}">${esc(text)}</span>`;
}

/** Highlight Indy source → HTML (escaped). */
export function highlightIndy(source) {
  let out = "";
  let i = 0;
  const s = source;

  while (i < s.length) {
    const ch = s[i];

    if (ch === "#") {
      let j = i + 1;
      while (j < s.length && s[j] !== "\n") j++;
      out += span("comment", s.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "'") {
      // A character literal: 'a' or '\n'.
      const m = /^'(\\.|[^'\\\n]{1,2})'/u.exec(s.slice(i));
      if (m) {
        out += span("number", m[0]);
        i += m[0].length;
        continue;
      }
    }

    if (ch === '"') {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === "\\") {
          j += 2;
          continue;
        }
        if (s[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      out += span("string", s.slice(i, j));
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(s[i + 1] ?? ""))) {
      let j = i;
      if (ch === "0" && /[xXbBoO]/.test(s[i + 1] ?? "")) {
        j += 2;
        while (j < s.length && /[0-9a-fA-F_]/.test(s[j])) j++;
      } else {
        while (j < s.length && /[0-9._]/.test(s[j])) j++;
      }
      out += span("number", s.slice(i, j));
      i = j;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++;
      const word = s.slice(i, j);
      if (INDENT_KW.has(word) || contextualKeyword(word, s, i)) out += span("kw", word);
      else if (INDENT_TYPES.has(word)) out += span("type", word);
      else if (j < s.length && s[j] === "(") out += span("fn", word);
      else out += esc(word);
      i = j;
      continue;
    }

    out += esc(ch);
    i++;
  }

  // Keep a trailing newline so the highlight layer matches textarea scroll height.
  if (!out.endsWith("\n")) out += "\n";
  return out;
}

/** Very light HTML highlighter for the Page panel. */
export function highlightHtml(source) {
  let out = "";
  let i = 0;
  const s = source;

  while (i < s.length) {
    if (s.startsWith("<!--", i)) {
      const end = s.indexOf("-->", i + 4);
      const j = end < 0 ? s.length : end + 3;
      out += span("comment", s.slice(i, j));
      i = j;
      continue;
    }

    if (s[i] === "<") {
      const end = s.indexOf(">", i + 1);
      const j = end < 0 ? s.length : end + 1;
      let k = i;
      while (k < j) {
        if (s[k] === '"' || s[k] === "'") {
          const q = s[k];
          let n = k + 1;
          while (n < j && s[n] !== q) n++;
          if (n < j) n++;
          out += span("string", s.slice(k, n));
          k = n;
          continue;
        }
        if (/[A-Za-z\/!]/.test(s[k])) {
          let n = k + 1;
          while (n < j && /[A-Za-z0-9:_-]/.test(s[n])) n++;
          const word = s.slice(k, n);
          out += span(word.startsWith("!") ? "comment" : "kw", word);
          k = n;
          continue;
        }
        out += esc(s[k]);
        k++;
      }
      i = j;
      continue;
    }

    // Outside tags: still escape, tint JS-ish keywords lightly inside script bodies is hard —
    // leave plain escaped text.
    let j = i + 1;
    while (j < s.length && s[j] !== "<") j++;
    out += esc(s.slice(i, j));
    i = j;
  }

  if (!out.endsWith("\n")) out += "\n";
  return out;
}

/** Light WAT highlighter for the output panel. */
export function highlightWat(source) {
  let out = "";
  let i = 0;
  const s = source;
  const kw = /^(module|func|type|import|export|memory|param|result|local|block|loop|if|else|end|call|return)\b/;

  while (i < s.length) {
    if (s[i] === ";") {
      let j = i + 1;
      while (j < s.length && s[j] !== "\n") j++;
      out += span("comment", s.slice(i, j));
      i = j;
      continue;
    }
    if (s[i] === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === "\\") j += 2;
        else j++;
      }
      if (j < s.length) j++;
      out += span("string", s.slice(i, j));
      i = j;
      continue;
    }
    if (s[i] === "$") {
      let j = i + 1;
      while (j < s.length && /[A-Za-z0-9._-]/.test(s[j])) j++;
      out += span("fn", s.slice(i, j));
      i = j;
      continue;
    }
    if (/[0-9]/.test(s[i]) || (s[i] === "-" && /[0-9]/.test(s[i + 1] ?? ""))) {
      let j = i + 1;
      while (j < s.length && /[0-9.eE+-]/.test(s[j])) j++;
      out += span("number", s.slice(i, j));
      i = j;
      continue;
    }
    if (/[A-Za-z]/.test(s[i])) {
      const rest = s.slice(i);
      const m = rest.match(kw) || rest.match(/^[A-Za-z][A-Za-z0-9._-]*/);
      const word = m ? m[0] : s[i];
      if (kw.test(word) || word.includes(".")) out += span(word.includes(".") ? "type" : "kw", word);
      else out += esc(word);
      i += word.length;
      continue;
    }
    out += esc(s[i]);
    i++;
  }
  if (!out.endsWith("\n")) out += "\n";
  return out;
}

/** Color the ASCII column of a hex dump (printable runs). */
export function highlightHexDump(text) {
  // toHexDump: "OOOO  " + 49-char hex field + " " + 16-char ascii
  const ASCII_AT = 56;
  const lines = text.split("\n");
  const out = lines
    .map((line) => {
      if (line.length <= ASCII_AT) return esc(line);
      const hex = line.slice(0, ASCII_AT);
      const ascii = line.slice(ASCII_AT);
      const colored = ascii.replace(/([^\s.]+|\.+)/g, (chunk) =>
        /^\.+$/.test(chunk) ? esc(chunk) : span("string", chunk)
      );
      return esc(hex) + colored;
    })
    .join("\n");
  return out.endsWith("\n") ? out : out + "\n";
}

/**
 * Wire a transparent textarea over a highlight <pre>.
 * @returns {{ refresh: () => void }}
 */
export function mountHighlighter(textarea, highlightFn) {
  const shell = document.createElement("div");
  shell.className = "code-shell";
  const hl = document.createElement("pre");
  hl.className = "code-hl";
  hl.setAttribute("aria-hidden", "true");

  const parent = textarea.parentNode;
  parent.insertBefore(shell, textarea);
  shell.appendChild(hl);
  shell.appendChild(textarea);
  textarea.classList.add("code-input");

  const refresh = () => {
    hl.innerHTML = highlightFn(textarea.value);
  };

  const syncScroll = () => {
    hl.scrollTop = textarea.scrollTop;
    hl.scrollLeft = textarea.scrollLeft;
  };

  textarea.addEventListener("input", () => {
    refresh();
    syncScroll();
  });
  textarea.addEventListener("scroll", syncScroll);

  refresh();
  return { refresh, shell, hl };
}
