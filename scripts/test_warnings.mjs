#!/usr/bin/env node
/**
 * What compiles but is likely a mistake: the warnings a program gives, each
 * at its line, and once however the program is built. No test, example or
 * library file has one, apart from those listed.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "../src/indy.js";

const root = fileURLToPath(new URL("..", import.meta.url));

/** The program's warnings are these: [line, pattern]. */
function warns(what, source, expected) {
  for (const optimize of [false, true, "size"]) {
    const { warnings } = compile(source, { optimize, tests: true });
    const got = warnings.map((w) => `${w.line}: ${w.message}`);
    assert.equal(got.length, expected.length, `${what}: ${JSON.stringify(got)}`);
    for (const [i, [line, pattern]] of expected.entries()) {
      assert.equal(warnings[i].line, line, `${what}: ${got[i]}`);
      assert.match(warnings[i].message, pattern, what);
    }
  }
}

const enums = `enum Color
  Red
  Green
  Blue
`;

warns("a Result nobody looks at", `fn save() -> Result[i32, string]
  Err("full")
fn main()
  save()
  let _ = save()
  if let Ok(n) = save()
    print(n)
`, [[4, /this Result is not looked at/]]);
warns("a value that goes nowhere", `fn main()
  mut x = 1
  x == 2
  x + 1
  [x]
  x
  let xs = [1].to_list()
  xs.pop()
  x = 3
  print(x)
`, [[3, /comparison does nothing; to store a value, write =/], [4, /value is not used/], [5, /value is not used/], [6, /value is not used/]]);
warns("code that never runs", `fn f(n: i32) -> i32
  return n
  print(1)
  print(2)
fn main()
  for i in 0..3
    if i == 1
      continue
      print(i)
    print(f(i))
  panic("end")
  print(3)
`, [[3, /never runs/], [9, /never runs/], [12, /never runs/], [4, /never runs/]].sort((a, b) => a[0] - b[0]));
warns("a match that skips a variant", `${enums}fn main()
  let c = Color.Red
  match c
    Red => print("red")
  match c
    Red => print("red")
    _ => pass
  match c
    Red, Green => print("red")
    Blue => pass
`, [[7, /does nothing for Green, Blue; add an arm, or _/]]);
warns("an arm that is never reached", `${enums}fn name(c: Color) -> string
  match c
    Red => "red"
    Green => "green"
    Red => "again"
    Blue => "blue"
    _ => "other"
fn main()
  print(name(Color.Red))
  match 3
    1 => print("one")
    2, 1 => print("two")
    _ => print("other")
  match Some(4)
    Some(n) if n > 5 => print("big")
    Some(n) => print(n)
    None => print("none")
`, [[9, /never reached: an arm before it/], [11, /never reached: the ones before it cover every Color/], [16, /never reached/]]);
warns("a struct that cannot be made", `struct A
  b: B
struct B
  a: A
struct Fine
  next: Fine?
  all: Fine[]
fn main()
  print(1)
`, [[1, /no A can be made: its field b needs a B, which needs an A/]]);
warns("a character that is two units", `fn main()
  for c in "a😀"
    if c == '😀'
      print(1)
  let s = "😀"
  print(s[0] == '😀')
  print(s.chars()[0] == '😀')
`, [[3, /takes two of a string's units/], [6, /takes two of a string's units/]]);
warns("a generic function, once for all its copies", `fn show[T](x: T)
  1 + 1
  print(x)
fn main()
  show(1)
  show("a")
`, [[2, /value is not used/]]);

// A syntax error in each item is told, not only the first; past a bracket
// nobody closed there is nothing to read.
const places = (source) => {
  try {
    compile(source);
  } catch (e) {
    return e.errors.map((x) => `${x.span?.line ?? x.line}`);
  }
  return [];
};
assert.deepEqual(places("fn a()\n  let x = = 3\n\nstruct P\n  x i32\n\nfn empty()\nfn ok()\n  print(1)\n\nfn main()\n  print(1 +)\n"), ["2", "5", "8", "12"]);
assert.deepEqual(places("fn a(\n  print(1)\n\nfn main()\n  print(1 +)\n").length, 1);

// On an error the warnings are there too.
assert.throws(() => compile("fn main()\n  1 + 1\n  nope()\n"), (e) => e.errors.length === 1 && e.warnings.length === 1);

// `pass` is a name like any other when the program has one.
warns("a function named pass", `fn pass(n: i32) -> i32
  n
fn main()
  print(pass(3))
`, []);

// A slice from before arena_reset().
const arena = (body) => `memory 1..4\nfn main()\n  if not arena_init(1)\n    return\n${body}`;
warns("a slice used after a reset", arena(`  let a = arena_i32(4)
  let b = a[1..3]
  let v = view_f32(arena_alloc(16, 4))
  a[0] = 1
  arena_reset()
  print(a.len)
  print(a[0])
  print(a[1])
  b[0] = 2
  v[0] = 1.0
`), [[11, /'a' is from before arena_reset/], [13, /'b' is/], [14, /'v' is/]]);
warns("a slice allocated again", arena(`  mut a = arena_i32(4)
  mut b = arena_i32(4)
  arena_reset()
  a = arena_i32(4)
  a[0] = 1
  if a.len > 2
    b = a
  b[0] = 1
  let c = slice_i32(0, 4)
  if a[0] == 5
    arena_reset()
    return
  a[0] = 2
  arena_reset()
  c[0] = 1
  for a in 0..3
    print(a)
`), []);
warns("a slice from the round before", arena(`  let a = arena_i32(4)
  for i in 0..3
    a[0] = i
    let b = arena_i32(4)
    b[0] = i
    arena_reset()
  while true
    a[1] = 1
    arena_reset()
    break
`), [[7, /'a' is from before/]]);

// They do on purpose what a warning is about.
const ALLOWED = ["tests/lang/function_results.indy", "tests/lang/match_table.indy"];
const list = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "examples/*.indy", "tests/lang/*.indy", "tests/modules/*.indy", "lib/*.indy"], { cwd: root, encoding: "utf8" });
const found = [];
// The compiler itself: its main file brings in all the others.
for (const file of [...list.trim().split("\n"), "selfhost/compile_main.indy"]) {
  if (ALLOWED.includes(file)) continue;
  let warnings;
  try {
    ({ warnings } = compile(readFileSync(root + file, "utf8"), { file: root + file, readFile: (p) => readFileSync(p, "utf8"), tests: true, optimize: false }));
  } catch (e) {
    warnings = e.warnings ?? [];
  }
  for (const w of warnings) found.push(`${w.file ?? file}:${w.line}: ${w.message}`);
}
assert.deepEqual(found, [], found.join("\n"));
console.log("the warnings are as expected");
