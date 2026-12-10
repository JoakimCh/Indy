import { lex } from "./lexer.js";

/** Normalize block indentation while preserving continuation lines and string values. */
export function formatIndy(source) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blockStarts = new Map();
  const stringStarts = new Set();
  const stringContinuations = new Set();
  let depth = 0;
  let atStatementStart = true;
  for (const token of lex(source, { indentTabWidth: 2 })) {
    if (token.kind === "INDENT") depth++;
    else if (token.kind === "DEDENT") depth--;
    else if (token.kind === "NEWLINE") atStatementStart = true;
    else if (token.kind !== "EOF") {
      if (atStatementStart) blockStarts.set(token.line, depth);
      atStatementStart = false;
      if (token.kind === "STRING" && token.endLine > token.line) {
        stringStarts.add(token.line);
        for (let line = token.line + 1; line <= token.endLine; line++) stringContinuations.add(line);
      }
    }
  }
  const formatted = lines.map((line, index) => {
    const number = index + 1;
    if (stringContinuations.has(number)) return line;
    const trimmed = stringStarts.has(number) ? line : line.replace(/[ \t]+$/, "");
    if (!trimmed || !blockStarts.has(number)) return trimmed;
    return "  ".repeat(blockStarts.get(number)) + trimmed.replace(/^[ \t]+/, "");
  });
  while (formatted.at(-1) === "") formatted.pop();
  return formatted.join("\n") + "\n";
}
