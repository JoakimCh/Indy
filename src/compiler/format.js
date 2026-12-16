import { lex } from "./lexer.js";

/**
 * indy fmt: two spaces per block, one space around binary operators and
 * after commas and colons, none inside brackets or around a dot or a range,
 * at most one blank line in a row, and no spaces at the end of a line.
 *
 * Text is never reordered or rewrapped. A line keeps its own spacing when it
 * has a comment, or when its statement goes on over more lines (an open
 * bracket, a string over several lines): only its indent changes.
 */
/** line without spaces and tabs at its end. (/[ \t]+$/ takes time squared on a long run of spaces inside a line.) */
function trimEnd(line) {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  return line.slice(0, end);
}

export function formatIndy(source) {
  // A file that starts with "# fmt: off" is left as it is written.
  if (/^\s*# fmt: off\s*(\n|$)/.test(source)) return source;
  const text = source.replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const blockStarts = new Map();
  const stringStarts = new Set();
  const stringContinuations = new Set();
  // Line -> its tokens, for lines that hold one whole statement.
  const statements = new Map();
  let depth = 0;
  let atStatementStart = true;
  let current = null;
  for (const token of lex(text, { indentTabWidth: 2 })) {
    if (token.kind === "INDENT") depth++;
    else if (token.kind === "DEDENT") depth--;
    else if (token.kind === "NEWLINE" || token.kind === "EOF") {
      if (current && current.every((t) => t.line === current[0].line) && token.line === current[0].line) {
        statements.set(current[0].line, { tokens: current, end: token.col });
      }
      current = null;
      atStatementStart = true;
    } else {
      if (atStatementStart) {
        blockStarts.set(token.line, depth);
        current = [];
      }
      current?.push(token);
      atStatementStart = false;
      if (token.kind === "STRING" && token.endLine > token.line) {
        stringStarts.add(token.line);
        for (let line = token.line + 1; line <= token.endLine; line++) stringContinuations.add(line);
      }
    }
  }
  const out = [];
  lines.forEach((line, index) => {
    const number = index + 1;
    if (stringContinuations.has(number)) return out.push(line);
    const trimmed = stringStarts.has(number) ? line : trimEnd(line);
    if (!trimmed) {
      // One blank line at most, and none at the start of the file.
      if (out.length && out.at(-1) !== "") out.push("");
      return;
    }
    if (!blockStarts.has(number)) return out.push(trimmed);
    const statement = statements.get(number);
    const body = statement && !line.includes("#") ? respace(line, statement) : trimmed.replace(/^[ \t]+/, "");
    out.push("  ".repeat(blockStarts.get(number)) + body);
  });
  while (out.at(-1) === "") out.pop();
  return out.join("\n") + "\n";
}

const BINARY = new Set([
  "PLUS", "STAR", "STARSTAR", "SLASH", "PERCENT", "EQEQ", "NE", "LT", "GT", "LE", "GE", "EQ",
  "PLUS_EQ", "MINUS_EQ", "STAR_EQ", "SLASH_EQ", "PERCENT_EQ", "AMP_EQ", "PIPE_EQ", "CARET_EQ",
  "SHL_EQ", "SHR_EQ", "USHR_EQ", "AMP", "PIPE", "CARET", "SHL", "SHR", "USHR", "QQ", "ARROW", "FATARROW",
]);
// After these, a minus is a sign: -x.
const BEFORE_SIGN = new Set([
  ...BINARY, "MINUS", "LPAREN", "LBRACK", "COMMA", "COLON", "RETURN", "IF", "ELIF", "ELSE", "WHILE",
  "IN", "AND", "OR", "NOT", "MATCH", "TILDE", "DOTDOT", "DOTDOTEQ",
]);
const WORDS_BEFORE_SIGN = new Set(["then", "by"]);
const NO_SPACE_BEFORE = new Set(["COMMA", "RPAREN", "RBRACK", "DOT", "COLON", "QUESTION", "DOTDOT", "DOTDOTEQ", "PLUSPLUS", "MINUSMINUS"]);
const NO_SPACE_AFTER = new Set(["LPAREN", "LBRACK", "DOT", "DOTDOT", "DOTDOTEQ", "TILDE"]);
// ( and [ right after these is a call, an index, or type arguments.
const CALLS = new Set(["IDENT", "RPAREN", "RBRACK", "FN", "QUESTION", "STRING"]);

/** The statement on this line, its tokens joined by the spacing rules. */
function respace(line, { tokens, end }) {
  const raw = tokens.map((t, i) => {
    const stop = t.kind === "STRING" && t.endCol ? t.endCol : (tokens[i + 1]?.col ?? end);
    return line.slice(t.col - 1, stop - 1).trimEnd();
  });
  let text = raw[0];
  const prefix = (t) => t.kind === "MINUS" || t.kind === "PLUSPLUS" || t.kind === "MINUSMINUS";
  let sign = prefix(tokens[0]);
  for (let i = 1; i < tokens.length; i++) {
    const prev = tokens[i - 1];
    const t = tokens[i];
    const word = prev.kind === "IDENT" && WORDS_BEFORE_SIGN.has(prev.value);
    const isSign = prefix(t) && (BEFORE_SIGN.has(prev.kind) || word);
    let gap = " ";
    if ((NO_SPACE_BEFORE.has(t.kind) && !isSign) || NO_SPACE_AFTER.has(prev.kind) || sign) gap = "";
    if ((t.kind === "LPAREN" || t.kind === "LBRACK") && CALLS.has(prev.kind) && !word) gap = "";
    // A ? that follows a space-free value is the try operator or a nullable type.
    if (t.kind === "QUESTION" && prev.kind === "QUESTION") gap = "";
    text += gap + raw[i];
    sign = isSign;
  }
  return text;
}
