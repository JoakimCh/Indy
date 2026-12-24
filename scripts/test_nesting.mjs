#!/usr/bin/env node
/**
 * Values in values, 40 deep, of each kind and in places that ask a value
 * for its type more than once. A compiler that looks twice at each level
 * would take a million times as long here: the time must stay small, whether
 * the program compiles or gives an error.
 */
import { compile } from "../src/indy.js";

const HEAD = `struct Box[T]
  t: T

struct P
  x: i64
  p: P? = null

enum Tr[T]
  Leaf
  Node(l: Tr[T], v: T, r: Tr[T])

enum Ex
  N(i64)
  Add(Ex, Ex)

fn id[T](x: T) -> T => x

fn two[T](a, b: T) -> T => a

fn run[T](f: fn() -> T) -> T => f()

fn P.up(self) -> P => P(self.x + 1)

fn big[T: Ord](a, b: T) -> T => if a > b then a else b
`;

/** By name: the innermost value, and what puts one more level around x. */
const VALUES = {
  ifnull: ["3", (x, i) => `if v == ${i} then null else ${x}`],
  iflit: ["3", (x, i) => `if v == ${i} then ${i} else ${x}`],
  ifthen: ["3", (x, i) => `(if v == ${i} then ${x} else ${i})`],
  ifcond: ["v == 1", (x) => `(if ${x} then v == 1 else v == 2)`],
  iflet: ["3", (x, i) => `(if let q${i} = o then ${i} else ${x})`],
  tuple: ["3", (x) => `(${x}, 1)`],
  tuple2: ["3", (x) => `(1, ${x})`],
  array: ["3", (x) => `[${x}]`],
  array2: ["3", (x) => `[${x}, ${x.length < 60 ? x : "[]"}]`],
  some: ["3", (x) => `Some(${x})`],
  ok: ["3", (x) => `Ok(${x})`],
  okif: ["Ok(3)", (x, i) => `if v == ${i} then Err("a") else ${x}`],
  box: ["3", (x) => `Box(${x})`],
  struct: ["P(1)", (x) => `P(2, ${x})`],
  structn: ["P(1)", (x) => `P(p: ${x}, x: 2)`],
  copy: ["P(1)", (x) => `P(..${x}, x: 2)`],
  tree: ["Tr.Leaf", (x) => `Tr.Node(${x}, 1, Tr.Leaf)`],
  tree2: ["Tr.Leaf", (x) => `Tr.Node(Tr.Leaf, 1, ${x})`],
  expr: ["Ex.N(1)", (x) => `Ex.Add(${x}, Ex.N(2))`],
  id: ["3", (x) => `id(${x})`],
  idv: ["v", (x) => `id(${x})`],
  two: ["3", (x) => `two(${x}, v)`],
  two2: ["3", (x) => `two(3, ${x})`],
  big: ["v", (x) => `big(1, ${x})`],
  max: ["v", (x) => `max(1, ${x})`],
  run: ["3", (x) => `run(fn() => ${x})`],
  lamcall: ["v", (x) => `(fn(a: i64) => a)(${x})`],
  lam: ["3", (x) => `fn() => ${x}`],
  method: ["P(1)", (x) => `${x}.up()`],
  map: ["ys", (x) => `${x}.map(fn(a) => a + 1)`],
  mapin: ["3", (x) => `ys.map(fn(a) => ${x})`],
  red: ["v", (x) => `ys.reduce(0, fn(a, b) => a + ${x})`],
  add: ["v", (x) => `(${x} + 1)`],
  add2: ["v", (x) => `(1 + ${x})`],
  addboth: ["1", (x) => `(1 + ${x})`],
  neg: ["v", (x) => `-(${x})`],
  cmp: ["v == 1", (x) => `(${x}) == true`],
  and: ["v == 1", (x) => `(${x} and v == 2)`],
  in: ["v == 1", (x) => `(${x}) in [true, false]`],
  coal: ["v", (x) => `(o ?? ${x})`],
  coall: ["o", (x) => `(${x} ?? o)`],
  interp: ["v", (x) => `"\\{${x}}"`],
  sub: ["ys", (x) => `${x}[0..]`],
  idx: ["0", (x) => `i32(ys[${x}])`],
  slice: ["ys", (x) => `[..${x}, 1]`],
  sel: ["v", (x) => `select(true, ${x}, 1)`],
  catch: ["v", (x) => `catch_panic(fn() => ${x}).unwrap()`],
  unwrap: ["v", (x) => `Some(${x}).unwrap()`],
  match: ["3", (x, i) => `(match v\n    ${i} => 1\n    _ => 2\n  ) + ${x}`],
  list: ["Tr.Leaf", (x) => `Tr.Node(Tr.Leaf, ${x}, Tr.Leaf)`],
  tuplenull: ["null", (x) => `(${x}, 1)`],
  tupleempty: ["[]", (x) => `(1, ${x})`],
  boxes: ["Tr.Leaf", (x) => `Box(${x})`],
};

/** The places a value goes. */
const PLACES = {
  let: (x) => `let a = ${x}`,
  print: (x) => `print("\\{id(${x})}")`,
  eq: (x) => `print((${x}) == (${x}))`,
  arr: (x) => `let a = [${x}, ${x}]`,
  arg: (x) => `let a = two(${x}, ${x})`,
  lam: (x) => `let a = fn() => ${x}`,
  branch: (x) => `let a = if v == 1 then (${x}) else (${x})`,
};

function program([base, around], place, depth) {
  let value = base;
  for (let i = 0; i < depth; i++) value = around(value, i);
  return `${HEAD}\nfn main()\n  let v = i64("3")\n  let o: i64? = v\n  let ys: List[i64] = [1, 2]\n  ${place(value)}\n`;
}

let cases = 0;
let slow = 0;
for (const [value, make] of Object.entries(VALUES)) {
  for (const [place, put] of Object.entries(PLACES)) {
    cases++;
    // From 16 to 22 levels a doubling shows before it takes forever.
    let before = Infinity;
    for (const depth of [16, 22, 40]) {
      const start = performance.now();
      try {
        compile(program(make, put, depth), { optimize: true });
      } catch (error) {
        if (error.name !== "IndyError") throw error;
      }
      const took = performance.now() - start;
      if (took > 8 * before + 150) {
        slow++;
        console.error(`FAIL ${value} in ${place}: ${depth} levels took ${took.toFixed(0)} ms to compile\n${program(make, put, 3).slice(HEAD.length)}`);
        break;
      }
      before = took;
    }
  }
}
if (slow) process.exit(1);
console.log(`OK  ${cases} ways to nest a value 40 deep compile in time`);
