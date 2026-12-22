/**
 * Source maps for Wasm (the Source Map v3 format, as browsers read them).
 * The "column" of a mapping is a byte offset in the module, and the whole
 * module is one line. DevTools uses this to show .indy lines in stack traces
 * and to step through them; Indy's runtime uses it to say where a panic
 * happened.
 */
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function vlq(value) {
  let v = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = "";
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += BASE64[digit];
  } while (v > 0);
  return out;
}

/**
 * marks: { offset, line, col, file } in offset order; line 0 means no line.
 * sources: file name → source text, for sourcesContent.
 */
export function buildSourceMap(marks, sources = new Map(), file = undefined) {
  const names = [];
  const index = new Map();
  for (const m of marks) {
    const key = m.file ?? "";
    if (m.line && !index.has(key)) {
      index.set(key, names.length);
      names.push(key);
    }
  }
  const segments = [];
  let offset = 0;
  let source = 0;
  let line = 0;
  let col = 0;
  for (const m of marks) {
    let segment = vlq(m.offset - offset);
    offset = m.offset;
    if (m.line) {
      const s = index.get(m.file ?? "");
      segment += vlq(s - source) + vlq(m.line - 1 - line) + vlq(Math.max(0, m.col - 1) - col);
      source = s;
      line = m.line - 1;
      col = Math.max(0, m.col - 1);
    }
    segments.push(segment);
  }
  const map = { version: 3, sources: names, names: [], mappings: segments.join(",") };
  if (file) map.file = file;
  if (names.every((n) => sources.has(n))) map.sourcesContent = names.map((n) => sources.get(n));
  return map;
}
