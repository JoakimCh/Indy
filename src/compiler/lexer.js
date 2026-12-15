const KEYWORDS = new Set([
  "struct",
  "fn",
  "extern",
  "export",
  "let",
  "mut",
  "const",
  "type",
  "memory",
  "return",
  "if",
  "else",
  "elif",
  "while",
  "for",
  "in",
  "break",
  "continue",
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
]);

export class LexError extends Error {
  constructor(message, line, col) {
    super(`${line}:${col}: ${message}`);
    this.detail = message;
    this.line = line;
    this.col = col;
  }
}

/**
 * Whether the tokens of this line end with a lambda's header, `fn(a, b)` or
 * `fn(a: i32) -> i32`, so that its body follows on the next lines.
 */
function endsWithLambdaHeader(tokens, from) {
  let fn = -1;
  for (let k = tokens.length - 1; k >= from; k--) {
    if (tokens[k].kind === "FN") {
      fn = k;
      break;
    }
  }
  if (fn < 0 || tokens[fn + 1]?.kind !== "LPAREN") return false;
  let depth = 0;
  let k = fn + 1;
  for (; k < tokens.length; k++) {
    if (tokens[k].kind === "LPAREN") depth++;
    else if (tokens[k].kind === "RPAREN" && --depth === 0) break;
  }
  if (k >= tokens.length) return false;
  if (k === tokens.length - 1) return true;
  if (tokens[k + 1].kind !== "ARROW") return false;
  return !tokens.slice(k + 2).some((t) => t.kind === "FATARROW");
}

export function lex(source, { line = 1, col = 1, fragment = false, indentTabWidth = 0 } = {}) {
  source = source.replace(/\r\n?/g, "\n");
  const tokens = [];
  const indents = [0];
  // Open ( and [ (by their closing character). Inside them, line breaks and
  // indentation mean nothing, except in a lambda's body: a line that ends
  // with `fn(...)` pushes a block frame, and lines are read by indentation
  // again until they come back to the frame's indent.
  const delimiters = [];
  const layout = () => delimiters.length === 0 || typeof delimiters[delimiters.length - 1] === "object";
  let lineStart = 0;
  let i = 0;
  let atLineStart = true;

  const peek = (n = 0) => source[i + n] ?? "";
  const advance = () => {
    const ch = source[i++];
    if (ch === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };
  // After a backslash: \n \t \r \0 \\ \" \' and \u{1F600}, a code point in hex.
  const readEscape = (quote, where) => {
    const escLine = line;
    const escCol = col - 1;
    const esc = advance();
    const map = { n: "\n", t: "\t", r: "\r", 0: "\0", '"': '"', "'": "'", "\\": "\\" };
    if (esc in map) return map[esc];
    if (esc === "u" && peek() === "{") {
      advance();
      let hex = "";
      while (peek() && /[0-9A-Fa-f_]/.test(peek())) hex += advance();
      const code = parseInt(hex.replaceAll("_", ""), 16);
      if (peek() !== "}" || !hex || !(code <= 0x10ffff)) throw new LexError("\\u{...} holds a code point in hex, from 0 to 10FFFF: \\u{1F600}", escLine, escCol);
      advance();
      return String.fromCodePoint(code);
    }
    const shown = esc === undefined || esc === "\n" ? "" : esc;
    throw new LexError(`unknown escape '\\${shown}' in ${where}; the escapes are \\n \\t \\r \\0 \\\\ \\${quote} \\u{hex}${quote === '"' ? " and \\{expr}" : ""}`, escLine, escCol);
  };

  const push = (kind, value = null, startLine = line, startCol = col, raw = undefined) => {
    tokens.push({ kind, value, line: startLine, col: startCol, ...(raw === undefined ? {} : { raw }) });
  };

  const skipSpaces = () => {
    while (peek() === " " || peek() === "\t") advance();
  };

  while (i < source.length) {
    if (atLineStart && !fragment && layout()) {
      let spaces = 0;
      while (peek() === " " || peek() === "\t") {
        if (peek() === "\t" && !indentTabWidth) {
          throw new LexError("tabs are not allowed; use spaces", line, col);
        }
        spaces += advance() === "\t" ? indentTabWidth : 1;
      }
      if (peek() === "#" || peek() === "\n" || peek() === "") {
        if (peek() === "#") {
          while (peek() && peek() !== "\n") advance();
        }
        if (peek() === "\n") {
          advance();
          atLineStart = true;
          continue;
        }
        break;
      }
      const current = indents[indents.length - 1];
      if (spaces > current) {
        indents.push(spaces);
        push("INDENT", spaces, line, 1);
      } else {
        while (spaces < indents[indents.length - 1]) {
          indents.pop();
          push("DEDENT", indents[indents.length - 1], line, 1);
          const frame = delimiters[delimiters.length - 1];
          if (typeof frame === "object" && indents[indents.length - 1] <= frame.base) {
            // Back at the line that opened the lambda: the ( or [ around it resumes.
            delimiters.pop();
            break;
          }
        }
        if (spaces !== indents[indents.length - 1]) {
          throw new LexError("inconsistent indentation", line, 1);
        }
      }
      atLineStart = false;
    }

    const ch = peek();
    if (ch === "") break;

    if (ch === "\n") {
      if (!fragment && !layout() && endsWithLambdaHeader(tokens, lineStart)) {
        delimiters.push({ base: indents[indents.length - 1] });
      }
      if (!fragment && layout()) push("NEWLINE");
      advance();
      atLineStart = true;
      lineStart = tokens.length;
      continue;
    }
    if (ch === " " || ch === "\t") {
      skipSpaces();
      continue;
    }

    if (ch === "#") {
      while (peek() && peek() !== "\n") advance();
      continue;
    }

    atLineStart = false;
    const startLine = line;
    const startCol = col;

    if (ch === "'") {
      // 'a' is the number of one character (its Unicode code point).
      advance();
      let text = "";
      if (peek() === "\\") {
        advance();
        text = readEscape("'", "a character");
      } else {
        while (peek() && peek() !== "'" && peek() !== "\n") text += advance();
      }
      if (peek() !== "'") throw new LexError("a character is written like 'a', with one character between single quotes", startLine, startCol);
      advance();
      const points = [...text];
      if (points.length !== 1) throw new LexError("a character is written like 'a', with one character between single quotes", startLine, startCol);
      const code = points[0].codePointAt(0);
      push("INT", code, startLine, startCol, String(code));
      continue;
    }
    if (ch === '"') {
      advance();
      const parts = [];
      let buf = "";
      while (peek() && peek() !== '"') {
        if (peek() === "\\" && peek(1) === "{") {
          advance();
          advance();
          if (buf.length) {
            parts.push({ kind: "text", value: buf });
            buf = "";
          }
          let expr = "";
          const origin = { line, col };
          let depth = 1;
          while (peek() && depth > 0) {
            const c = advance();
            if (c === "{") depth++;
            else if (c === "}") {
              depth--;
              if (depth === 0) break;
            }
            expr += c;
          }
          parts.push({ kind: "expr", value: expr, origin });
        } else if (peek() === "\\") {
          advance();
          buf += readEscape('"', "a string");
        } else {
          buf += advance();
        }
      }
      if (peek() !== '"') throw new LexError("unterminated string", startLine, startCol);
      advance();
      if (buf.length || parts.length === 0) parts.push({ kind: "text", value: buf });
      push("STRING", parts, startLine, startCol);
      Object.assign(tokens[tokens.length - 1], { endLine: line, endCol: line === startLine ? col : startCol + 1 });
      continue;
    }

    if (ch === "0" && /[xXbBoO]/.test(peek(1))) {
      const base = peek(1).toLowerCase();
      const digit = base === "x" ? /[0-9A-Fa-f_]/ : base === "b" ? /[01_]/ : /[0-7_]/;
      advance();
      advance();
      let digits = "";
      while (digit.test(peek())) digits += advance();
      if (/[0-9A-Za-z]/.test(peek())) {
        throw new LexError(`invalid digit '${peek()}' in ${base === "x" ? "hex" : base === "b" ? "binary" : "octal"} literal`, line, col);
      }
      const clean = digits.replace(/_/g, "");
      if (!clean.length || digits.startsWith("_") || digits.endsWith("_")) {
        throw new LexError("expected digits after the number prefix", startLine, startCol);
      }
      const raw = `0${base}${clean}`;
      push("INT", Number(BigInt(raw)), startLine, startCol, raw);
      continue;
    }

    // `t.0` is a tuple field: after a name, `)`, `]`, or a field number, `.`
    // is a dot and the digits after it are a whole number.
    const prev = tokens[tokens.length - 1]?.kind;
    const afterValue = prev === "IDENT" || prev === "RPAREN" || prev === "RBRACK" || (prev === "INT" && tokens[tokens.length - 2]?.kind === "DOT");
    if (ch === "." && afterValue && /[0-9]/.test(peek(1))) {
      advance();
      push("DOT", ".", startLine, startCol);
      continue;
    }
    if (prev === "DOT" && /[0-9]/.test(ch)) {
      let raw = "";
      while (/[0-9]/.test(peek())) raw += advance();
      push("INT", Number(raw), startLine, startCol, raw);
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(peek(1)))) {
      let raw = "";
      let isFloat = false;
      const digitRun = () => {
        while (/[0-9]/.test(peek()) || (peek() === "_" && /[0-9]/.test(peek(1)) && /[0-9]/.test(source[i - 1] ?? ""))) {
          const c = advance();
          if (c !== "_") raw += c;
        }
      };
      digitRun();
      if (peek() === "." && /[0-9]/.test(peek(1))) {
        isFloat = true;
        raw += advance();
        digitRun();
      }
      if (peek() === "e" || peek() === "E") {
        isFloat = true;
        raw += advance();
        if (peek() === "+" || peek() === "-") raw += advance();
        if (!/[0-9]/.test(peek())) throw new LexError("expected digits in exponent", line, col);
        while (/[0-9]/.test(peek())) raw += advance();
      }
      push(isFloat ? "FLOAT" : "INT", Number(raw), startLine, startCol, isFloat ? undefined : raw);
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let raw = "";
      while (/[A-Za-z0-9_]/.test(peek())) raw += advance();
      if (KEYWORDS.has(raw)) push(raw.toUpperCase(), raw, startLine, startCol);
      else push("IDENT", raw, startLine, startCol);
      continue;
    }

    const four = ch + peek(1) + peek(2) + peek(3);
    if (four === ">>>=") {
      for (let k = 0; k < 4; k++) advance();
      push("USHR_EQ", four, startLine, startCol);
      continue;
    }

    const three = ch + peek(1) + peek(2);
    const threeOps = {
      ">>>": "USHR",
      "..=": "DOTDOTEQ",
      "<<=": "SHL_EQ",
      ">>=": "SHR_EQ",
    };
    if (threeOps[three]) {
      advance();
      advance();
      advance();
      push(threeOps[three], three, startLine, startCol);
      continue;
    }

    const two = ch + peek(1);
    const twoOps = {
      "==": "EQEQ",
      "!=": "NE",
      "<=": "LE",
      ">=": "GE",
      "->": "ARROW",
      "=>": "FATARROW",
      "..": "DOTDOT",
      "??": "QQ",
      "<<": "SHL",
      ">>": "SHR",
      "++": "PLUSPLUS",
      "--": "MINUSMINUS",
      "+=": "PLUS_EQ",
      "-=": "MINUS_EQ",
      "*=": "STAR_EQ",
      "/=": "SLASH_EQ",
      "%=": "PERCENT_EQ",
      "&=": "AMP_EQ",
      "|=": "PIPE_EQ",
      "^=": "CARET_EQ",
    };
    if (twoOps[two]) {
      advance();
      advance();
      push(twoOps[two], two, startLine, startCol);
      continue;
    }

    const oneOps = {
      "(": "LPAREN",
      ")": "RPAREN",
      "[": "LBRACK",
      "]": "RBRACK",
      ",": "COMMA",
      ":": "COLON",
      ".": "DOT",
      "?": "QUESTION",
      "+": "PLUS",
      "-": "MINUS",
      "*": "STAR",
      "/": "SLASH",
      "%": "PERCENT",
      "<": "LT",
      ">": "GT",
      "=": "EQ",
      "&": "AMP",
      "|": "PIPE",
      "^": "CARET",
      "~": "TILDE",
    };
    if (oneOps[ch]) {
      advance();
      if (ch === "(" || ch === "[") delimiters.push(ch === "(" ? ")" : "]");
      else if (ch === delimiters[delimiters.length - 1]) delimiters.pop();
      push(oneOps[ch], ch, startLine, startCol);
      continue;
    }

    throw new LexError(`unexpected character '${ch}'`, startLine, startCol);
  }

  if (!atLineStart) push("NEWLINE");
  while (indents.length > 1) {
    indents.pop();
    push("DEDENT", indents[indents.length - 1]);
  }
  push("EOF");
  return tokens;
}
