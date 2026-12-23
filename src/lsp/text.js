/** What the language server reads out of a text on its own, without its types. */
import { outline, names } from "../compiler/index.js";

/** What a source declares, as compiler.outline gives it, in a file. */
export function symbolsIn(text, uri, prefix = "") {
  const found = outline(text);
  // A member follows a dot, whatever module its type is in.
  const symbols = found.symbols.map((s) => ({ uri, ...s, name: s.member ? s.name : prefix + s.name }));
  return { complete: found.complete, symbols, imports: found.imports };
}

/** A type's name without its type arguments or module: List[i32] → List, geo.Point → Point. */
export function ownerName(type) {
  return String(type ?? "").replace(/\?$/, "").replace(/\[.*$/, "").replace(/^\$std\./, "").split(".").pop();
}

/** make(text), remembered for the last text asked about: one request asks often. */
function lastOf(make) {
  let last = null;
  let value;
  return (text) => {
    if (text !== last) [value, last] = [make(text), text];
    return value;
  };
}
export const linesOf = lastOf((text) => text.split(/\r\n?|\n/));
export const namesOf = lastOf(names);

/** The identifier at a position, and whether a dot comes right before it. */
export function wordAt(text, line, character) {
  const lineText = linesOf(text)[line] ?? "";
  let start = character;
  let end = character;
  while (start > 0 && /\w/.test(lineText[start - 1])) start--;
  while (end < lineText.length && /\w/.test(lineText[end])) end++;
  const word = lineText.slice(start, end);
  let before = start;
  while (before > 0 && lineText[before - 1] === " ") before--;
  // ..p and 1..n are no member access.
  const afterDot = lineText[before - 1] === "." && lineText[before - 2] !== ".";
  // The name before the dot, for module members: geo.area.
  let qualifier = null;
  if (afterDot) {
    let q = before - 1;
    while (q > 0 && /\w/.test(lineText[q - 1])) q--;
    qualifier = lineText.slice(q, before - 1);
  }
  return { word, afterDot, qualifier, start, end };
}

/**
 * Where the names and lines of one text are in the next, given what changed:
 * moved(line, col, length) gives a name's new { line, col }, 1-based, or null
 * when the change touched it, and line(n) the new number of a line.
 */
export function movedBy(before, after) {
  const most = Math.min(before.length, after.length);
  let head = 0;
  while (head < most && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < most - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const place = (text, end) => {
    const lines = text.slice(0, end).split(/\r\n?|\n/);
    return { line: lines.length, col: lines.at(-1).length + 1 };
  };
  const from = place(before, head);
  const old = place(before, before.length - tail);
  const now = place(after, after.length - tail);
  // a changed to ab is another name, though the a is where it was.
  const [removed, added] = [before.slice(head, before.length - tail), after.slice(head, after.length - tail)];
  const word = (c) => /\w/.test(c ?? "");
  const joinsHead = word(added[0] ?? after[head]) || word(removed[0]);
  const joinsTail = word(added.at(-1) ?? after[head - 1]) || word(removed.at(-1));
  // One change can be of two places far apart. The lines between them that are
  // written as before, and as many times, are those lines.
  const places = (text, last) => {
    const at = new Map();
    text.split(/\r\n?|\n/).slice(from.line - 1, last).forEach((l, i) => (at.has(l) ? at.get(l).push(from.line + i) : at.set(l, [from.line + i])));
    return at;
  };
  const same = new Map();
  if (old.line > from.line && now.line > from.line) {
    const [was, is] = [places(before, old.line), places(after, now.line)];
    for (const [text, at] of was) if (is.get(text)?.length === at.length) at.forEach((n, i) => same.set(n, is.get(text)[i]));
  }
  const line = (n) => {
    if (n < from.line) return n;
    if (n >= old.line) return n + now.line - old.line;
    let near = n;
    while (near >= from.line && !same.has(near)) near--;
    return same.has(near) ? Math.min(now.line, same.get(near) + n - near) : now.line;
  };
  const moved = (line, col, length) => {
    const end = col + length;
    if (line < from.line || (line === from.line && (joinsHead ? end < from.col : end <= from.col))) return { line, col };
    if (line > old.line) return { line: line + now.line - old.line, col };
    if (line === old.line && (joinsTail ? col > old.col : col >= old.col)) return { line: now.line, col: col + now.col - old.col };
    return same.has(line) ? { line: same.get(line), col } : null;
  };
  return { moved, line };
}
