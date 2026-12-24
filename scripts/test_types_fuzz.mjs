/**
 * Every kind of value in every kind of place: a type made at random (a slice in
 * a Result in a tuple) is held by globals, lambdas, loops, generic functions and
 * struct fields, compared, used as a key and shown. The three builds must agree,
 * and what the compiler refuses must be something it is right to refuse. One of
 * the places is a call of any method of the library, made from its signature.
 *
 *   node scripts/test_types_fuzz.mjs [--seeds N] [--start M]
 */

import { readFileSync } from "node:fs";
import { compile, instantiateIndy } from "../src/indy.js";
import { mulberry32 } from "./fuzz_mutate.mjs";

const option = (name, or) => (process.argv.includes(name) ? Number(process.argv[process.argv.indexOf(name) + 1]) : or);
const seeds = option("--seeds", 250);
const start = option("--start", 1);

const TYPES = `memory 1
memory big 1

enum Unit
  Red
  Blue

enum Part
  Num(n: i32)
  Text(s: string)
  Gone

enum Tree[T]
  Leaf
  Node(v: T, rest: Tree[T])

struct Point
  x: i32
  s: string

struct Key2
  x: i32

fn Key2.hash(self) -> i32 => self.x

fn Key2.eq(self, o: Key2) -> bool => self.x == o.x

struct Box[T]
  v: T

interface Named
  fn name(self) -> string

struct Dog
  n: string

fn Dog.name(self) -> string => self.n
`;

/** Types, with two different values of each. */
const PLAIN = {
  i32: ["1", "2"],
  u32: ["4_000_000_000", "2"],
  i64: ["5_000_000_000", "2"],
  u64: ["1", "18_446_744_073_709_551_615"],
  f32: ["1.5", "2.0"],
  f64: ["1.5", "2.0"],
  bool: ["true", "false"],
  string: ['"a"', '"b"'],
  Unit: ["Unit.Red", "Unit.Blue"],
  Part: ["Part.Num(1)", 'Part.Text("q")'],
  Point: ['Point(1, "a")', 'Point(2, "b")'],
  Key2: ["Key2(1)", "Key2(2)"],
  Range: ["(0..3)", "(1..2)"],
  slice_u8: ["slice_u8(0, 4)", "slice_u8(8, 2)"],
  slice_f64: ["slice_f64(0, 4)", "slice_f64(8, 2)"],
  view_i32: ["view_i32(0)", "view_i32(4)"],
  "big.slice_i32": ["big.slice_i32(0, 4)", "big.slice_i32(0, 5)"],
  f32x4: ["f32x4_splat(1.0)", "f32x4_splat(2.0)"],
  i64x2: ["i64x2_splat(1)", "i64x2_splat(2)"],
  "(fn(i32) -> i32)": ["(fn(x) => x + 1)", "(fn(x) => x + 2)"],
  Named: ['Dog("a")', 'Dog("b")'],
};
/** What holds one: its type, and two values made of a and b. */
const HOLDERS = [
  (t, a, b) => [`${t}?`, a, "null"],
  (t, a, b) => [`${t}[]`, `[${a}]`, `[${b}, ${a}]`],
  (t, a, b) => [`List[${t}]`, `[${a}].to_list()`, `[${a}, ${b}].to_list()`],
  (t, a, b) => [`(${t}, i32)`, `(${a}, 1)`, `(${b}, 1)`],
  (t, a, b) => [`(string, ${t})`, `("k", ${a})`, `("k", ${b})`],
  (t, a, b) => [`Result[${t}, string]`, `Ok(${a})`, 'Err("x")'],
  (t, a, b) => [`Result[f64, ${t}]`, "Ok(1.5)", `Err(${b})`],
  (t, a, b) => [`Box[${t}]`, `Box(${a})`, `Box(${b})`],
  (t, a, b) => [`Tree[${t}]`, `Tree.Node(${a}, Tree.Leaf)`, `Tree.Node(${b}, Tree.Node(${a}, Tree.Leaf))`],
  (t, a, b) => [`Map[i32, ${t}]`, `[(1, ${a})]`, `[(1, ${b}), (2, ${a})]`],
];
const PLACES = {
  global: (t, a, b) => `mut held: ${t} = ${a}

fn main()
  let old = held
  held = ${b}
  held = old
  print("ok")
`,
  branches: (t, a, b) => `fn pick(c: bool) -> ${t} => if c then ${a} else ${b}

fn main()
  let x = pick(true)
  let y = pick(false)
  let z: ${t} = if "ab".len > 1 then x else y
  for i in 0..2
    let v = match i
      0 => z
      _ => y
    let (w, k) = (v, i)
    print(k)
`,
  lambda: (t, a, b) => `fn main()
  mut x: ${t} = ${a}
  let set = fn()
    x = ${b}
  set()
  let get = fn() -> ${t} => x
  let y = get()
  print("ok")
`,
  loop: (t, a, b) => `fn main()
  mut x: ${t} = ${a}
  for i in 0..3
    let y: ${t} = ${b}
    if i == 1
      x = y
  let xs: List[${t}] = [x, x].to_list()
  xs.reverse()
  xs.pop()
  xs.insert(0, x)
  xs.push(xs[1])
  print(xs.len)
`,
  generic: (t, a, b) => `fn same[T](x: T) -> T => x

fn maybe[T](x: T, c: bool) -> T?
  if c
    return x
  null

fn main()
  let x: ${t} = ${a}
  let y = same(x)
  let z = maybe(y, true)
  print(maybe(x, false) == null)
  print(if let q = z then "some" else "none")
`,
  caught: (t, a, b) => `fn risky(n: i32) -> ${t}
  if n > 3
    panic("big")
  ${a}

fn main()
  print(catch_panic(fn() => risky(5)).is_ok())
  print(catch_panic(fn() => risky(1)).is_ok())
`,
  fields: (t, a, b) => `struct Two
  v: ${t}
  w: ${t}

fn main()
  let h = Two(${a}, ${b})
  let k = Two(..h, w: h.v)
  h.v = k.w
  let Two(v, w) = k
  let p: ${t} = v
  print("ok")
`,
  given: (t, a, b) => `struct Holds
  v: ${t}

fn take(x: ${t}, y: ${t}) -> i32 => 1

fn made(c: bool) -> ${t}
  if c
    return ${a}
  match c
    true => ${b}
    _ => ${a}

fn main()
  print(take(${a}, y: ${b}))
  let xs = List[${t}]()
  xs.push(${a})
  xs.push(${b})
  xs[0] = ${b}
  let m = Map[string, ${t}]()
  m["a"] = ${a}
  m["a"] = ${b}
  let h = Holds(${b})
  h.v = ${a}
  let get: fn(i32) -> ${t} = fn(n) => ${a}
  h.v = get(1)
  mut x: ${t} = ${b}
  x = ${a}
  x = if xs.len > 1 then ${b} else ${a}
  let none: (${t})? = null
  let y = none ?? x
  let pair: (${t}, ${t}) = (${a}, ${b})
  let (p, q) = pair
  let all: ${t}[] = [${b}, ${a}]
  print((xs.len, m.len, all.len))
`,
  beside: (t, a, b) => ((a = a.replaceAll(".to_list()", "")), (b = b.replaceAll(".to_list()", ""))) && `fn two[T](x: T, y: T) -> T => y

fn main()
  let x: ${t} = ${a}
  let c = [x].len == 1
  print((x == ${a}, ${a} == x, x != ${b}, x in [${b}]))
  assert_eq(x, ${a})
  assert_eq(${a}, x)
  let p = if c then ${b} else x
  let q = match c
    true => ${b}
    _ => x
  let r = two(${b}, x)
  let s = two(x, ${b})
  let l = [${b}, x, ${a}]
  let m: List[${t}] = [1, 2].map(fn(n) => ${b})
  let o = [x].find(fn(v) => true) ?? ${b}
  print((p == q, r == s, l[0] == m[1], o == l[2]))
`,
  mut: (t, a, b) => `fn set(mut x: ${t}, y: ${t})
  x = y

fn main()
  mut x: ${t} = ${a}
  set(mut x, ${b})
  let keep = x
  print("ok")
`,
  equal: (t, a, b) => `fn main()
  let x: ${t} = ${a}
  let y: ${t} = ${b}
  let z: ${t} = ${a}
  print((x == y, x == z, y != x, [x].to_list().contains(z), x in [y, z]))
`,
  text: (t, a, b) => `fn main()
  let x: ${t} = ${a}
  let y: ${t} = ${b}
  print(x)
  print("\\{y}!")
  print([x, y])
`,
  key: (t, a, b) => `fn main()
  let m = Map[${t}, i32]()
  let x: ${t} = ${a}
  let y: ${t} = ${b}
  m[x] = 1
  m[y] = 2
  let again: ${t} = ${a}
  m[again] += 5
  print((m[x], m[y], m.len))
`,
};
/** The library's methods of List, Map, Set, Option and Result, read from its source. */
const METHODS = readFileSync(new URL("../src/compiler/std.js", import.meta.url), "utf8").split("\n").flatMap((line) => {
  const start = line.match(/^pub fn (List|Map|Set|Option|Result)\[[\w, ]+\]\.([a-z]\w*)(?:\[[\w, ]+\])?\(self(?:, )?/);
  if (!start) return [];
  let end = start[0].length;
  for (let depth = 1; depth; end++) depth += line[end] === "(" ? 1 : line[end] === ")" ? -1 : 0;
  const params = parts(line.slice(start[0].length, end - 1)).map((p) => p.slice(p.indexOf(":") + 1).split("=")[0].trim());
  return [{ owner: start[1], name: start[2], params, gives: line.slice(end).split(" => ")[0].startsWith(" -> ") }];
});

/** Splits at the commas that are in no brackets. */
function parts(text) {
  const out = [""];
  let depth = 0;
  for (const c of text) {
    if ("([".includes(c)) depth++;
    if (")]".includes(c)) depth--;
    if (c === "," && !depth) out.push("");
    else out[out.length - 1] += c;
  }
  return out.map((p) => p.trim()).filter((p) => p);
}

/** A value of the type a parameter is written with, where T, K and U are the type tested. */
function argument(type, a, b, first) {
  const plain = { T: a, K: a, U: b, V: "1", A: "2", B: "3", E: '"e"', F: "4", i32: "1", bool: "true", string: '"-"' };
  if (plain[type]) return first || !["T", "K"].includes(type) ? plain[type] : b;
  const lambda = type.match(/^fn\((.*?)\)(?: -> (.*))?$/);
  if (lambda) {
    const takes = parts(lambda[1]);
    const names = ["p", "q", "r"].slice(0, takes.length);
    // A test of two is an order, and nothing comes before anything here.
    const same = takes.findIndex((t) => t === lambda[2]);
    const gives = lambda[2] === "bool" ? String(takes.length !== 2 || takes[0] !== takes[1]) : same >= 0 ? names[same] : lambda[2] && argument(lambda[2], a, b, true);
    return `fn(${names.join(", ")}) => ${gives ?? "print(1)"}`;
  }
  const held = type.match(/^(\w*)(?:\[(.*)\])$/);
  if (held?.[1] === "Option") return `Some(${argument(held[2], a, b, true)})`;
  if (held?.[1] === "Result") return `Ok(${argument(parts(held[2])[0], a, b, true)})`;
  if (held?.[1] === "Map") return `[(${argument(parts(held[2])[0], a, b, true)}, ${argument(parts(held[2])[1], a, b, true)})]`;
  if (held?.[1]) return `[${argument(held[2], a, b, true)}, ${argument(held[2], a, b, false)}]`;
  return type.endsWith("[]") ? `[${argument(type.slice(0, -2), a, b, true)}]` : `(${parts(type.slice(1, -1)).map((t) => argument(t, a, b, true)).join(", ")})`;
}

PLACES.method = (t, a, b, pick) => {
  const { owner, name, params, gives } = pick(METHODS);
  const own = { List: `List[${t}]`, Set: `Set[${t}]`, Map: `Map[${t}, i32]`, Option: `Option[${t}]`, Result: `Result[${t}, string]` }[owner];
  const values = { List: `[${a}, ${b}, ${a}]`, Set: `[${a}, ${b}]`, Map: `[(${a}, 1), (${b}, 2)]`, Option: pick([`Some(${b})`, "None"]), Result: pick([`Ok(${b})`, 'Err("no")']) }[owner];
  const call = `x.${name}(${params.map((p, i) => argument(p, a, b, i === 0)).join(", ")})`;
  return `fn main()
  let x: ${own} = ${values}
${gives ? `  let y = ${call}\n  print([y].to_list().len)` : `  ${call}`}
  match 1
    1 => print(${owner === "Option" || owner === "Result" ? "2" : "x.len"})
    _ => print("no")
`;
};

const [MEMORIES, DECLARED] = [TYPES.slice(0, TYPES.indexOf("enum")), TYPES.slice(TYPES.indexOf("enum"))];
/** The same types declared in a file of their own, and used through its name. */
const SHAPES = DECLARED.replace(/^(enum|struct|interface|fn) /gm, "pub $1 ");
const through = (code) => code.replace(/\b(Unit|Part|Tree|Point|Key2|Box|Named|Dog)\b/g, "shapes.$1");

/** Why each place may be refused some types. */
const REFUSED = {
  global: /a global cannot hold/,
  mut: /a mut parameter cannot be a tuple/,
  equal: /comparison functions for vectors|compares lane by lane|values do not compare/,
  text: /cannot turn .* into text/,
  // x in [0..3] asks whether x is in the range; functions and Named have no ==.
  beside: /Range and i32|give 'x' a type|mismatch: .*Named|has no ==|comparison functions for vectors|compares lane by lane|values do not compare|cannot turn .* into text/,
  method: /a Map key must be|cannot be a Map key|cannot be a key of|cannot work here|cannot tell|nothing (here )?says|null needs a type|more than the most|does not fit in|this lambda takes 2 values/,
  key: /a Map key must be|cannot be a Map key/,
};

let failed = 0;
let refused = 0;
for (let seed = start; seed < start + seeds; seed++) {
  const random = mulberry32(seed);
  const pick = (xs) => xs[Math.floor(random() * xs.length)];
  let type = pick(Object.keys(PLAIN));
  let [a, b] = PLAIN[type];
  for (let depth = pick([0, 1, 1, 2, 2, 3]); depth > 0; depth--) {
    // A ?? is a ? with a type in between, which has no value of its own to write here.
    const next = pick(HOLDERS)(type, a, b);
    if (!next[0].endsWith("??")) [type, a, b] = next;
  }
  const place = pick(Object.keys(PLACES));
  const code = PLACES[place](type, a, b, pick);
  const source = random() < 0.5 ? `${TYPES}\n${code}` : `import shapes\n\n${MEMORIES}\n${through(code)}`;
  const outs = [];
  for (const optimize of [false, true, "size"]) {
    const lines = [];
    try {
      const { bytes, neededEnv } = compile(source, { optimize, file: "main.indy", readFile: () => SHAPES });
      (await instantiateIndy(bytes, (line) => lines.push(line), neededEnv)).exports.main();
    } catch (error) {
      lines.push(error.span ? `refused: ${error.message}` : `stopped: ${error.message}`);
    }
    outs.push(lines.join("; "));
  }
  let right = outs[0].startsWith("refused") ? REFUSED[place]?.test(outs[0]) : !/stopped/.test(outs[0]) || (place === "method" && /stopped: (-|unwrap)/.test(outs[0]));
  if (outs[0].startsWith("refused")) refused++;
  // Everything is a key that holds nothing which can change or has no ==, and is found by an equal one.
  const noKey = /List|Map|\[\]|fn|slice|view|x\d|Named|Range/.test(type) && outs[0].startsWith("refused");
  if (place === "key" && !noKey && outs[0] !== "(6, 2, 2)") right = false;
  if (right && new Set(outs).size === 1) continue;
  failed++;
  if (failed <= 8) console.error(`FAIL seed ${seed}: ${place} of ${type}, with ${a} and ${b}\n  ${[...new Set(outs)].join("\n  ").slice(0, 600)}`);
}
if (failed) {
  console.error(`${failed} of ${seeds} failed; --seeds 1 --start SEED runs one`);
  process.exit(1);
}
console.log(`OK  ${seeds} types in a place agree in the plain, fast and small builds (${refused} rightly refused)`);
