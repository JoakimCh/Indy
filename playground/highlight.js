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
  "is",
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
  if (word === "test") return line === "" && s[i + 4] === " " && s[i + 5] === '"';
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
  const out = indyCode(source, 0, false).out;
  // Keep a trailing newline so the highlight layer matches textarea scroll height.
  return out.endsWith("\n") ? out : out + "\n";
}

const NUMBER = /0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.(?!\.)\d[\d_]*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const WORD = /[A-Za-z_]\w*/y;
// 'a', '\n' or '\u{1F600}'.
const CHARACTER = /'(?:\\u\{[^}\n]*\}|\\.|[^'\\\n]{1,2})'/y;

/** Code from i on: to the end, or in a string's \{...} to the } that closes it. */
function indyCode(s, i, inString) {
  let out = "";
  let depth = 0;
  const take = (regex) => {
    regex.lastIndex = i;
    return regex.exec(s)?.[0];
  };
  while (i < s.length) {
    const ch = s[i];
    let text;
    if (inString && (ch === "\n" || (ch === "}" && depth === 0))) break;
    if (ch === "#") {
      const end = s.indexOf("\n", i);
      text = s.slice(i, end < 0 ? s.length : end);
      out += span("comment", text);
    } else if (ch === '"') {
      const string = indyString(s, i);
      out += string.out;
      i = string.end;
      continue;
    } else if ((text = take(CHARACTER)) || (!/[\w.]/.test(s[i - 1] ?? "") && (text = take(NUMBER)))) {
      out += span("number", text);
    } else if ((text = take(WORD))) {
      const after = s[i + text.length];
      const member = s[i - 1] === "." && s[i - 2] !== ".";
      if (!member && (INDENT_KW.has(text) || contextualKeyword(text, s, i))) out += span("kw", text);
      // A capital starts a type, unless all of it is capitals: that is a const.
      else if (INDENT_TYPES.has(text) || /^[A-Z](?:\w*[a-z]\w*)?$/.test(text)) out += span("type", text);
      else if (after === "(") out += span("fn", text);
      else if (/^[A-Z][A-Z0-9_]+$/.test(text)) out += span("number", text);
      else if (text === "self") out += span("self", text);
      else out += esc(text);
    } else {
      if (ch === "{") depth++;
      if (ch === "}") depth--;
      text = ch;
      out += esc(ch);
    }
    i += text.length;
  }
  return { out, end: i };
}

/** A string from its first quote, with the code in it colored as code. */
function indyString(s, i) {
  let out = "";
  let from = i;
  // Text between """ and """ goes over several lines.
  const quotes = s.startsWith('"""', i) ? '"""' : '"';
  i += quotes.length;
  while (i < s.length && !s.startsWith(quotes, i) && (quotes.length > 1 || s[i] !== "\n")) {
    if (s[i] === "\\" && s[i + 1] === "{") {
      const code = indyCode(s, i + 2, true);
      out += span("string", s.slice(from, i)) + span("esc", "\\{") + code.out;
      i = code.end;
      from = i;
      if (s[i] === "}") {
        out += span("esc", "}");
        from = ++i;
      }
    } else i += s[i] === "\\" ? 2 : 1;
  }
  if (s.startsWith(quotes, i)) i += quotes.length;
  return { out: out + span("string", s.slice(from, i)), end: i };
}

const JS = new RegExp([
  "(?<comment>\\/\\/.*|\\/\\*[^]*?\\*\\/)",
  "(?<string>\"(?:\\\\.|[^\"\\\\\\n])*\"|'(?:\\\\.|[^'\\\\\\n])*'|`(?:\\\\[^]|[^`\\\\])*`)",
  "(?<kw>\\b(?:import|from|export|const|let|function|return|if|else|for|while|of|in|new|await|async|typeof|class|extends|this|true|false|null|undefined|try|catch|finally|throw|switch|case|break|continue|default)\\b)",
  "(?<number>\\b(?:0x[0-9a-f]+|\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?)\\b)",
  "(?<fn>[A-Za-z_$][\\w$]*(?=\\())",
].join("|"), "gi");
const CSS = /(?<comment>\/\*[^]*?\*\/)|(?<string>"[^"\n]*"|'[^'\n]*')|(?<type>(?<=^|[{};]\s*|\n)[^{};\n]+(?=\{))|(?<kw>[\w-]+(?=\s*:))|(?<number>#[0-9a-fA-F]{3,8}\b|-?\b\d*\.?\d+(?:[a-z]+|%)?)/g;

/** Colors what a pattern's named groups find, by their names. */
function highlightWith(pattern, text) {
  let out = "";
  let from = 0;
  for (const m of text.matchAll(pattern)) {
    out += esc(text.slice(from, m.index)) + span(Object.keys(m.groups).find((g) => m.groups[g] !== undefined), m[0]);
    from = m.index + m[0].length;
  }
  return out + esc(text.slice(from));
}

const highlightJs = (text) => highlightWith(JS, text);
const highlightCss = (text) => highlightWith(CSS, text);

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
      const body = /^<(script|style)\b/i.exec(s.slice(i, i + 8))?.[1].toLowerCase();
      i = j;
      if (body) {
        const close = s.toLowerCase().indexOf(`</${body}`, i);
        const stop = close < 0 ? s.length : close;
        out += body === "script" ? highlightJs(s.slice(i, stop)) : highlightCss(s.slice(i, stop));
        i = stop;
      }
      continue;
    }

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
