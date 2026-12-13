/**
 * Replace one generated section of a Markdown page, between
 * `<!-- begin: NAME -->` and `<!-- end: NAME -->`, and leave the rest as written.
 * The benchmark scripts use it to refresh their part of docs/PERFORMANCE.md.
 */
import { readFileSync, writeFileSync } from "node:fs";

export function writeDocSection(path, name, body) {
  const text = readFileSync(path, "utf8");
  const begin = `<!-- begin: ${name} -->`;
  const end = `<!-- end: ${name} -->`;
  const from = text.indexOf(begin);
  const to = text.indexOf(end);
  if (from < 0 || to < from) throw new Error(`${path} has no "${begin}" ... "${end}" section`);
  writeFileSync(path, text.slice(0, from + begin.length) + "\n" + body.trim() + "\n" + text.slice(to));
}
