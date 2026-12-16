/**
 * What the language server reads from the text itself: where each name is
 * written, which names a function declares, and which call the cursor is in.
 */
import { lex } from "../compiler/lexer.js";

/**
 * Every name written in the file, with 1-based line and col: { name, line,
 * col, afterDot, qualifier }. Names inside "\{...}" count too.
 */
export function identTokens(text) {
  const out = [];
  const walk = (tokens, offset = null) => {
    tokens.forEach((t, i) => {
      if (t.kind === "STRING" && Array.isArray(t.value)) {
        for (const part of t.value) {
          if (part.kind !== "expr" || !part.origin) continue;
          try {
            walk(lex(part.value), part.origin);
          } catch {
            // A half-typed interpolation: its names are left out.
          }
        }
        return;
      }
      if (t.kind !== "IDENT") return;
      const prev = tokens[i - 1];
      const afterDot = prev?.kind === "DOT";
      const qualifier = afterDot && tokens[i - 2]?.kind === "IDENT" ? tokens[i - 2].value : null;
      const line = offset ? offset.line + t.line - 1 : t.line;
      const col = offset && t.line === 1 ? offset.col + t.col - 1 : t.col;
      out.push({ name: t.value, line, col, afterDot, qualifier, next: tokens[i + 1]?.kind ?? null });
    });
  };
  try {
    walk(lex(text));
  } catch {
    // Text that does not lex yet has no names to offer.
  }
  return out;
}

/**
 * The top-level item that holds a line: { start, end } lines (1-based,
 * inclusive), from one line that starts in column 1 to the next.
 */
export function enclosingItem(text, line) {
  const lines = text.split(/\r\n?|\n/);
  const top = (i) => /^\S/.test(lines[i] ?? "") && !/^#/.test(lines[i]);
  let start = line - 1;
  while (start > 0 && !top(start)) start--;
  let end = line;
  while (end < lines.length && !top(end)) end++;
  return { start: start + 1, end };
}

/**
 * True when name is declared inside lines start..end: as a parameter, a
 * let or mut, a for variable, a lambda's parameter, or a pattern's binding.
 */
export function declaredIn(text, name, { start, end }) {
  const tokens = identTokens(text).filter((t) => t.line >= start && t.line <= end && t.name === name && !t.afterDot);
  if (!tokens.length) return false;
  const lines = text.split(/\r\n?|\n/);
  // A regular expression has a size limit: a name too long for one is
  // taken as declared nowhere here.
  if (name.length > 1000) return false;
  const escaped = name.replace(/[$]/g, "\\$");
  const patterns = [
    new RegExp(`\\b(let|mut)\\s+(mut\\s+)?${escaped}\\b`),
    new RegExp(`\\bfor\\s+(\\w+\\s*,\\s*)?${escaped}\\b`),
    new RegExp(`\\bfor\\s+${escaped}\\s*,`),
    new RegExp(`[(,]\\s*(mut\\s+)?${escaped}\\s*:`),
    new RegExp(`\\bfn\\s*\\(([^)]*[\\s,(])?${escaped}\\s*[,):]`),
    new RegExp(`\\bif let\\s+(\\w+\\()?([^=]*[\\s,(])?${escaped}\\b[^=]*=`),
    new RegExp(`\\b[A-Z]\\w*\\(([^)]*[\\s,(])?${escaped}\\s*[,)][^=]*=>`),
    new RegExp(`\\(\\s*(\\w+\\s*,\\s*)*${escaped}\\s*(,\\s*\\w+\\s*)*\\)\\s*=`),
    // let ((a, b), c) = ..., let Point(x, y) = p, for (k, v) in ..., for Point(x, y) in ...
    new RegExp(`\\b(let|mut)\\s+(\\w+)?\\(([^=]*[\\s,(])?${escaped}\\s*[,)][^=]*=`),
    new RegExp(`\\bfor\\s+(\\w+)?\\((.*[\\s,(])?${escaped}\\s*[,)].*\\bin\\b`),
    // outer: for ...: a loop label.
    new RegExp(`^\\s*${escaped}\\s*:\\s*(for|while)\\b`),
  ];
  for (let i = start - 1; i < end && i < lines.length; i++) {
    const code = lines[i].replace(/#.*$/, "");
    if (patterns.some((p) => p.test(code))) return true;
  }
  return false;
}

/**
 * The call the cursor is in: the name called, what is before its dot, and
 * which argument the cursor is at. null when it is in no call.
 */
export function callAt(text, line, character) {
  const lines = text.split(/\r\n?|\n/);
  // From the cursor back, across lines of the same statement.
  let row = line;
  let col = character;
  let depth = 0;
  let commas = 0;
  let inString = false;
  for (;;) {
    const lineText = lines[row] ?? "";
    for (let i = col - 1; i >= 0; i--) {
      const c = lineText[i];
      if (c === '"') inString = !inString;
      if (inString) continue;
      if (c === ")" || c === "]") depth++;
      else if (c === "(" || c === "[") {
        if (depth === 0) {
          if (c === "[") return null;
          let j = i;
          while (j > 0 && lineText[j - 1] === " ") j--;
          let k = j;
          while (k > 0 && /\w/.test(lineText[k - 1])) k--;
          // xs.map[string](...): skip the type arguments.
          if (k === j && lineText[j - 1] === "]") {
            let d = 0;
            for (k = j - 1; k >= 0; k--) {
              if (lineText[k] === "]") d++;
              else if (lineText[k] === "[" && --d === 0) break;
            }
            j = k;
            while (k > 0 && /\w/.test(lineText[k - 1])) k--;
          }
          const name = lineText.slice(k, j);
          if (!name || /^(if|while|for|in|and|or|not|return|match|elif)$/.test(name)) return null;
          let q = k;
          let qualifier = null;
          if (lineText[q - 1] === ".") {
            let p = q - 1;
            while (p > 0 && /\w/.test(lineText[p - 1])) p--;
            qualifier = lineText.slice(p, q - 1) || null;
          }
          return { name, qualifier, afterDot: lineText[k - 1] === ".", argument: commas, line: row, col: k };
        }
        depth--;
      } else if (c === "," && depth === 0) commas++;
    }
    // Inside brackets a statement can go on from the line above.
    if (row === 0 || depth < 0) return null;
    row--;
    col = (lines[row] ?? "").length;
    if (/^\S/.test(lines[row + 1] ?? "") ) return null;
  }
}

/**
 * The parameters of a signature such as "fn f(a: i32, b: string) -> bool",
 * as [start, end] offsets into it.
 */
export function parameterRanges(signature) {
  const open = signature.indexOf("(");
  if (open < 0) return [];
  const ranges = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open + 1; i < signature.length; i++) {
    const c = signature[i];
    if (c === "(" || c === "[") depth++;
    else if (c === "]") depth--;
    else if (c === ")") {
      if (depth === 0) {
        if (signature.slice(from, i).trim()) ranges.push([from, i]);
        break;
      }
      depth--;
    } else if (c === "," && depth === 0) {
      ranges.push([from, i]);
      from = i + 2;
    }
  }
  return ranges;
}
