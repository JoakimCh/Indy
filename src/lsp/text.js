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
