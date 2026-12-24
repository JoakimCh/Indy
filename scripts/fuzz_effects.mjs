/**
 * Programs whose types have eq, cmp, hash, to_str, add, neg and get of their
 * own that all keep a log. What an optimizer may take for a plain comparison
 * or text then has an effect, so doing it twice, not at all, or in another
 * order shows in what the program prints.
 */
import { mulberry32 } from "./fuzz_mutate.mjs";

const HEAD = `mut log = 0
mut calls = 0

fn seen(k: i32)
  calls += 1
  log = (log * 31 + k) % 1000003
  if calls % 97 == 96
    panic("call \\{calls}")

struct V
  x: i32

fn V.eq(self, o: V) -> bool
  seen(1 + self.x)
  self.x == o.x

fn V.cmp(self, o: V) -> i32
  seen(11 + self.x)
  self.x - o.x

fn V.hash(self) -> i32
  seen(21 + self.x)
  self.x

fn V.to_str(self) -> string
  seen(31 + self.x)
  "v\\{self.x}"

fn V.add(self, o: V) -> V
  seen(41 + self.x)
  V((self.x + o.x) % 5)

fn V.neg(self) -> V
  seen(51 + self.x)
  V((5 - self.x) % 5)

fn V.get(self, i: i32) -> i32
  seen(61 + self.x)
  self.x * i

struct W
  v: V
  n: i32

enum E
  A(v: V)
  B(n: i32)
  C

fn count(k: i32) -> i32
  seen(71 + k)
  k + 1
`;

const TYPES = { int: "i32", bool: "bool", text: "string", V: "V", W: "W", E: "E", list: "List[V]", maybe: "V?", pair: "(V, i32)", ints: "List[i32]" };

class Effects {
  constructor(seed) {
    this.random = mulberry32(seed);
    this.scope = [];
    this.made = 0;
  }
  below(n) {
    return Math.floor(this.random() * n);
  }
  pick(list) {
    return list[this.below(list.length)];
  }
  chance(p) {
    return this.random() < p;
  }

  /** A value of a type without anything inside. */
  leaf(t) {
    const v = () => `V(${this.below(4)})`;
    return {
      int: () => String(this.below(5)),
      bool: () => this.pick(["true", "false", "(calls % 2 == 0)"]),
      text: () => this.pick(['"a"', '"v1"', '"v2"']),
      V: v,
      W: () => `W(${v()}, ${this.below(2)})`,
      E: () => this.pick([`E.A(${v()})`, `E.B(${this.below(3)})`, "E.C"]),
      list: () => `[${v()}, ${v()}].to_list()`,
      maybe: () => this.pick([`Some(${v()})`, "nothing"]),
      pair: () => `(${v()}, ${this.below(3)})`,
      ints: () => `[${this.below(4)}, ${this.below(4)}, ${this.below(4)}].to_list()`,
    }[t]();
  }

  /** An expression of a type, at most depth operations deep. */
  make(t, depth) {
    const have = this.scope.filter((s) => s.type === t);
    if (have.length && (depth <= 0 || this.chance(0.3))) return this.pick(have).name;
    if (depth <= 0) return this.leaf(t);
    const x = (u) => this.make(u, depth - 1);
    // A lambda leaves the variables that change alone: with one, no chain is made one loop.
    const each = (from, to) => {
      const name = `p${this.made++}`;
      const outside = this.scope;
      this.scope = [...outside.filter((s) => !s.mutable), { name, type: from }];
      const body = x(to);
      this.scope = outside;
      return `fn(${name}) => ${body}`;
    };
    const compared = (types, ops) => {
      const u = this.pick(types);
      return `(${x(u)} ${this.pick(ops)} ${x(u)})`;
    };
    const same = () => compared(Object.keys(TYPES), ["==", "!="]);
    const ways = {
      int: [
        () => `((${x("int")} ${this.pick(["+", "-", "*"])} ${x("int")}) % 7)`,
        () => "(log % 9)",
        () => "calls",
        () => `count(${x("int")})`,
        () => `${x("V")}.x`,
        () => `${x("list")}.len`,
        () => `${x("list")}.map(${each("V", "int")}).sum()`,
        () => `${x("list")}.map(${each("V", "V")}).count(${each("V", "bool")})`,
        () => `${x("ints")}.map(${each("int", "V")}).filter(${each("V", "bool")}).len`,
        () => `${x("text")}.len`,
        () => `${x("V")}[${x("int")}]`,
        () => `${x("list")}.to_set().len`,
        () => `select(${x("bool")}, ${x("int")}, ${x("int")})`,
        () => `max(${x("int")}, ${x("int")})`,
      ],
      bool: [
        same,
        same,
        same,
        () => compared(["V", "pair", "int", "text"], ["<", "<=", ">", ">="]),
        () => `(${x("bool")} ${this.pick(["and", "or"])} ${x("bool")})`,
        () => `(not ${x("bool")})`,
        () => `(${x("V")} in ${x("list")})`,
        () => `(${x("V")} in [${x("V")}, ${x("V")}])`,
        () => `${x("list")}.contains(${x("V")})`,
        () => `${x("list")}.map(${each("V", "V")}).any(${each("V", "bool")})`,
        () => `${x("list")}.filter(${each("V", "bool")}).all(${each("V", "bool")})`,
        () => `${x("ints")}.map(${each("int", "bool")}).any(${each("bool", "bool")})`,
      ],
      text: [
        () => `str(${x(this.pick(["V", "W", "E", "list", "pair", "int"]))})`,
        () => `${x("list")}.map(${each("V", "text")}).join("")`,
        () => `(${x("text")} + ${x("text")})`,
        () => `${x("list")}.join("-")`,
      ],
      V: [
        () => `V(${this.below(4)})`,
        () => `(${x("V")} + ${x("V")})`,
        () => `(-${x("V")})`,
        () => `(${x("maybe")} ?? ${x("V")})`,
        () => `${x("list")}.reduce(${x("V")}, fn(a, b) => a + b)`,
        () => `${x("W")}.v`,
        () => `${x("pair")}.0`,
      ],
      W: [() => `W(${x("V")}, ${x("int")})`],
      E: [() => `E.A(${x("V")})`, () => `E.B(${x("int")})`],
      list: [
        () => `[${x("V")}, ${x("V")}].to_list()`,
        () => `${x("list")}.map(${each("V", "V")})`,
        () => `${x("list")}.filter(${each("V", "bool")})`,
        () => `${x("list")}.sorted()`,
        () => `${x("ints")}.map(${each("int", "V")})`,
      ],
      maybe: [
        () => `Some(${x("V")})`,
        () => `${x("list")}.find(${each("V", "bool")})`,
        () => `${x("list")}.map(${each("V", "V")}).find(${each("V", "bool")})`,
      ],
      pair: [() => `(${x("V")}, ${x("int")})`],
      ints: [() => `${x("list")}.map(${each("V", "int")})`, () => `${x("ints")}.filter(${each("int", "bool")})`],
    }[t];
    return this.pick([...ways, () => `(if ${x("bool")} then ${x(t)} else ${x(t)})`])();
  }

  inBlock(out, by, depth, count, add = []) {
    const outside = this.scope;
    this.scope = [...outside, ...add];
    for (let i = 0; i < count; i++) this.statement(out, by, depth);
    this.scope = outside;
  }

  statement(out, by, depth) {
    const kind = this.below(6);
    const changing = this.scope.filter((s) => s.mutable);
    if (kind === 0 && changing.length) {
      const to = this.pick(changing);
      out.push(`${by}${to.name} = ${this.make(to.type, 2)}`);
    } else if (kind === 1 && depth < 2) {
      out.push(`${by}if ${this.make("bool", 2)}`);
      this.inBlock(out, `${by}  `, depth + 1, 1);
      out.push(`${by}else`);
      this.inBlock(out, `${by}  `, depth + 1, 1);
    } else if (kind === 2 && depth < 2) {
      const name = `n${this.made++}`;
      out.push(`${by}for ${name} in 0..3`);
      this.inBlock(out, `${by}  `, depth + 1, 2, [{ name, type: "int" }]);
    } else {
      const type = this.pick(Object.keys(TYPES));
      const name = `x${this.made++}`;
      const mutable = this.chance(0.4);
      out.push(`${by}${mutable ? "mut" : "let"} ${name}: ${TYPES[type]} = ${this.make(type, 3)}`);
      this.scope = [...this.scope, { name, type, mutable }];
      if (this.chance(0.4)) out.push(`${by}seen(${{ int: name, bool: `if ${name} then 1 else 2` }[type] ?? `str(${name}).len`})`);
    }
  }

  build() {
    const functions = [];
    const calls = [];
    for (let f = 0; f < 6; f++) {
      this.scope = [{ name: "a", type: "V" }, { name: "b", type: "V" }, { name: "xs", type: "list" }, { name: "k", type: "int" }];
      const body = [];
      for (let i = 0; i < 5; i++) this.statement(body, "  ", 0);
      functions.push(`fn f${f}(a, b: V, xs: List[V], k: i32) -> string\n  let nothing: V? = null\n${body.join("\n")}\n  ${this.make("text", 2)}\n`);
      calls.push(`  print(catch_panic(fn() => f${f}(V(1), V(2), [V(1), V(0), V(2)].to_list(), ${this.below(4)})))\n  print("\\{log} \\{calls}")\n`);
    }
    return `${HEAD}\n${functions.join("\n")}\nfn main()\n${calls.join("")}`;
  }
}

export const effectsProgram = (seed) => new Effects(seed).build();
