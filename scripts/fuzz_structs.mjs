/** The programs of test_struct_fuzz: small structs passed around in every way. */
export function structProgram(seed) {
  let state = (seed * 2654435761) >>> 0;
  const below = (n) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) % n;
  };
  const pick = (xs) => xs[below(xs.length)];
  const TYPES = { A: ["i32", "i32"], B: ["f64", "i32", "bool"], C: ["i64"] };
  const lines = [
    "struct A", "  p: i32", "  q: i32", "", "struct B", "  p: f64", "  q: i32", "  r: bool", "", "struct C", "  p: i64", "",
    "fn say(n: i32) -> i32", "  print(n)", "  n", "",
    "struct D", "  a: A", "  k: i32", "",
    "enum Sh", "  One(a: A)", "  Two(c: C, a: A)", "  Zero", "",
    "fn A.add(self, o: A) -> A => A(self.p + o.p, self.q ^ o.q)", "fn A.flip(self) -> A => A(self.q, self.p)", "",
    "fn A.either(self, o: A?) -> A", "  if o == null", "    return self", "  o ?? A(0, 0)", "",
    "fn turn(a: A) -> A => if a.p > a.q then a else A(a.q + 1, a.p)", "",
    "fn through(f: fn(A) -> A, a: A) -> A => f(a)", "",
    "fn bump(mut a: A, by: i32) -> A", "  let old = a", "  for i in 0..2", "    a = A(a.q, a.p + by)", "  if by > 2", "    return a", "  old", "",
    "fn trade(mut a: A, mut b: A)", "  (a, b) = (b, a.flip())", "",
    "fn pair(a: A, b: B) -> (A, B) => (a, B(b.p, a.q, not b.r))", "",
    "fn of_shape(s: Sh, other: A) -> A", "  match s", "    One(a) if a.p == 1 => other", "    One(a), Two(_, a) => a", "    Zero => other", "",
    "fn risky(a: A, k: i32) -> A", "  let r = catch_panic(fn() -> A", "    let xs = [a, a.flip()]", "    xs[k]", "  )", "  match r", "    Ok(x) => x", "    Err(_) => A(a.p, -1)", "",
    "fn id[T](x: T) -> T => x", "",
    "fn some_of[T](x: T, yes: bool) -> T? => if yes then Some(x) else null", "",
    "fn first_of(a, b: A?) -> A? => if a == null then b else a", "",
    "fn wears(from: A?, n: i32) -> A?", "  mut a = from","  for i in 0..n", "    a = if let A(p, q) = a ?? A(n, i) and p > 0 then A(p - 1, q) else null", "  a", "",
  ];
  // Each function takes structs and a count that recursion lowers.
  const functions = Array.from({ length: 2 + below(4) }, (_, k) => ({
    name: `f${k}`,
    params: Array.from({ length: 1 + below(3) }, () => pick(["A", "A", "B", "C"])),
    gives: pick(["A", "A", "B", "C", "i32"]),
  }));
  let names = 0;
  let vars = [];
  const of = (t) => vars.filter((v) => v.t === t);
  const int = (d) => {
    const v = vars.filter((x) => x.t !== "C" && !x.n);
    const c = below(d > 0 ? 7 : 3);
    if (c < 2 && v.length) return `${pick(v).name}.q`;
    if (c === 3) return `(${int(d - 1)} ${pick(["+", "-", "*", "^"])} ${int(d - 1)})`;
    if (c === 4) return `say(${int(d - 1)})`;
    if (c === 5 && of("C").some((x) => !x.n)) return `i32(${pick(of("C").filter((x) => !x.n)).name}.p)`;
    if (c === 6) return `(if ${test()} then ${int(d - 1)} else ${int(d - 1)})`;
    return pick(["1", "2", "7", "n", "-3"]);
  };
  const test = () => {
    const a = of("A").filter((v) => !v.n);
    if (a.length > 1 && below(6) === 0) return `${pick(a).name} == ${pick(a).name}`;
    const b = of("B").filter((v) => !v.n);
    if (b.length && below(4) === 0) return `${pick(b).name}.r`;
    return `(${int(0)} & 1) == ${below(2)}`;
  };
  const call = (f, d) => `${f.name}(${[...f.params.map((t) => make(t, d - 1)), "n - 1"].join(", ")})`;
  function make(t, d) {
    if (t === "i32") return int(d);
    const have = of(t).filter((v) => !v.n);
    const c = below(d > 0 ? 7 : 3);
    if (have.length && c < 2) return pick(have).name;
    if (c === 3) return `(if ${test()} then ${make(t, d - 1)} else ${make(t, d - 1)})`;
    const makers = functions.filter((f) => f.gives === t);
    if (c === 4 && makers.length) return call(pick(makers), d);
    const maybe = of(t).filter((v) => v.n);
    if (c === 5 && maybe.length) return `(${pick(maybe).name} ?? ${make(t, d - 1)})`;
    if (d > 0 && below(3) === 0) {
      const x = () => make(t, d - 1);
      const forms = [() => `id(${x()})`, () => `(${x()}, n).0`, () => `[${x()}, ${x()}][${int(0)} & 1]`, () => `[${x()}].to_list().map(fn(z) => z)[0]`];
      if (t === "A") {
        // What a lambda reads must not be a call of the function it is in, which would make the program too long.
        forms.push(
          () => `(${x()} + ${x()})`, () => `${id()}.flip()`, () => `turn(${x()})`, () => `through(turn, ${x()})`,
          () => `through(fn(z) => A(z.q, ${int(0)}), ${x()})`, () => `through(fn(z) => ${id()}, ${x()})`,
          () => `A(..${x()}, q: ${int(0)})`, () => `D(${x()}, 1).a`, () => `pair(${x()}, ${make("B", d - 1)}).0`,
          () => `of_shape(Sh.One(${x()}), ${x()})`, () => `of_shape(Sh.Two(${make("C", d - 1)}, ${x()}), ${id()})`,
          () => `risky(${x()}, ${int(0)})`, () => `${id()}.either(${pick(["null", x()])})`,
        );
      }
      if (t === "B") forms.push(() => `pair(${make("A", d - 1)}, ${x()}).1`);
      return pick(forms)();
    }
    return `${t}(${TYPES[t].map((x) => (x === "i32" ? int(d - 1) : x === "f64" ? `f64(${int(d - 1)})` : x === "i64" ? `i64(${int(d - 1)})` : test())).join(", ")})`;
  }
  // A struct that may be missing.
  function maybe(t, d) {
    const have = of(t).filter((v) => v.n);
    const c = below(d > 0 ? 10 : 3);
    if (have.length && c < 2) return pick(have).name;
    if (c === 2) return "null";
    if (c === 3) return `(if ${test()} then ${make(t, d - 1)} else ${pick(["null", maybe(t, d - 1)])})`;
    if (c === 4) return `some_of(${make(t, d - 1)}, ${test()})`;
    if (c === 5 && t === "A") return `first_of(${maybe(t, d - 1)}, ${maybe(t, d - 1)})`;
    if (c === 6 && t === "A") return `wears(${maybe(t, d - 1)}, ${1 + below(3)})`;
    // A value that is there, from a branch.
    if (c > 6) return pick([(x) => `(${x}, n).0`, (x) => `id(${x})`, (x) => `[${x}][0]`])(`(if ${test()} then ${make(t, d - 1)} else ${make(t, d - 1)})`);
    return make(t, d);
  }
  // A struct by name, or a new one.
  const id = () => {
    const have = of("A").filter((v) => !v.n);
    return have.length ? pick(have).name : "A(3, 4)";
  };
  const block = (depth, count, gives, loop) => {
    const outer = vars.slice();
    const put = (text) => lines.push("  ".repeat(depth) + text);
    for (let k = 0; k < count; k++) {
      const c = below(20);
      const changing = vars.filter((v) => v.m);
      const whole = changing.filter((v) => v.t === "A" && !v.n);
      if (c === 11 && whole.length) {
        put(pick([`print(bump(mut ${pick(whole).name}, ${int(0)}))`, `${pick(whole).name} += ${make("A", 1)}`]));
      } else if (c === 12 && whole.length > 1) {
        const [a, b] = [whole[0].name, whole[whole.length - 1].name];
        put(pick([`trade(mut ${a}, mut ${b})`, `(${a}, ${b}) = (${b}, ${make("A", 1)})`, `(${b}, ${a}) = (${a}, ${b})`]));
      } else if (c === 13) {
        const [a, b] = [`v${names++}`, `v${names++}`];
        put(`let (${a}, ${b}) = pair(${make("A", 1)}, ${make("B", 1)})`);
        vars.push({ name: a, t: "A" }, { name: b, t: "B" });
      } else if (c === 14 && whole.length) {
        // A lambda that shares a struct variable, called here and expanded in each().
        const [f, a] = [`v${names++}`, pick(whole).name];
        put(`let ${f} = fn(k: i32)`);
        put(`  ${a} = A(${a}.q + k, ${int(0)})`);
        put(pick([`${f}(${int(0)})`, `[1, n].to_list().each(${f})`]));
      } else if (c === 15 && vars.some((v) => v.n)) {
        const [v, a] = [pick(vars.filter((x) => x.n)), `v${names++}`];
        put(`if let Some(${a}) = ${v.name}`);
        put(`  print(${a})`);
        if (v.t === "A") put(`  all.push(${a}.flip())`);
      } else if (c === 16 && depth < 3) {
        const [w, a] = [`w${names++}`, `v${names++}`];
        put(`mut ${w} = 0, ${a} = ${make("A", 1)}`);
        put(`while ${w} < 3`);
        put(`  ${w} += 1`);
        put(`  ${a} = A(${a}.q, ${a}.p + ${w})`);
        vars.push({ name: a, t: "A", m: true });
        block(depth + 1, 1 + below(2), gives, true);
      } else if (c === 17) {
        const [a, b] = [`q${names++}`, `q${names++}`];
        put(`match ${make("A", 1)}`);
        put(pick([`  A(${pick(["0", "1..9", "-3"])}, ${b}) => print(${b})`, `  A(${a}, ${b}) if ${a} > ${b} => print(${a})`, `  A(7, ${a}), A(${a}, 1) => print(${a} * 2)`]));
        put(`  A(${a}, ${b}) => print(${a} - ${b})`);
      } else if (c === 18) {
        const [t, a] = [pick(["A", "B", "C"]), `v${names++}`];
        put(`if let ${a} = ${pick([`some_of(${make(t, 1)}, ${test()})`, ...(of(t).some((v) => v.n) ? [pick(of(t).filter((v) => v.n)).name] : [])])}`);
        vars.push({ name: a, t });
        block(depth + 1, 1 + below(2), gives, loop);
        vars.pop();
      } else if (c === 19 && vars.some((v) => v.n)) {
        const v = pick(vars.filter((x) => x.n));
        put(pick([`${v.name} = ${v.name} ?? ${make(v.t, 1)}`, `print(${v.name} == null)`, `if ${v.name} == null`]));
        if (lines.at(-1).trim().startsWith("if")) put(`  ${v.name} = ${make(v.t, 1)}`);
      } else if (c < 3) {
        const t = pick(["A", "B", "C"]);
        const name = `v${names++}`;
        const n = below(3) === 0;
        put(`${n ? "mut " : pick(["let ", "mut "])}${name}${n ? `: ${t}?` : ""} = ${n ? maybe(t, 2) : make(t, 2)}`);
        vars.push({ name, t, n, m: n || lines.at(-1).trim().startsWith("mut") });
      } else if (c < 5 && changing.length) {
        const v = pick(changing);
        put(`${v.name} = ${v.n ? maybe(v.t, 2) : make(v.t, 2)}`);
      } else if (c === 5 && depth < 4) {
        put(`if ${test()}`);
        block(depth + 1, 1 + below(3), gives, loop);
        if (below(2)) {
          put("else");
          block(depth + 1, 1 + below(3), gives, loop);
        }
      } else if (c === 6 && depth < 3) {
        put(`for i${names++} in 0..${1 + below(3)}`);
        block(depth + 1, 1 + below(3), gives, true);
      } else if (c === 7 && loop) {
        put(`if ${test()}`);
        lines.push("  ".repeat(depth + 1) + pick(["break", "continue"]));
      } else if (c === 8 && gives) {
        put(`if ${test()}`);
        lines.push(`${"  ".repeat(depth + 1)}return ${make(gives, 1)}`);
      } else if (c === 9 && of("A").some((v) => !v.n)) {
        put(`all.push(${pick(of("A").filter((v) => !v.n)).name})`);
      } else {
        put(`print(${make(pick(["A", "B", "C", "i32"]), 2)})`);
      }
    }
    vars = outer;
  };
  for (const f of functions) {
    vars = f.params.map((t, k) => ({ name: `p${k}`, t }));
    lines.push(`fn ${f.name}(${[...f.params.map((t, k) => `p${k}: ${t}`), "n: i32"].join(", ")}) -> ${f.gives}`);
    lines.push("  if n <= 0", `    return ${f.gives === "i32" ? "n" : `${f.gives}(${TYPES[f.gives].map((x) => ({ i32: "n", f64: "0.5", i64: "9", bool: "true" })[x]).join(", ")})`}`);
    if (below(2)) lines.push("  let all = List[A]()");
    else lines.push("  let all = [A(n, 1)].to_list()");
    block(1, 2 + below(5), f.gives, false);
    lines.push("  print(all.len)", `  ${make(f.gives, 2)}`, "");
  }
  vars = [];
  lines.push("pub fn main()", "  let n = 4");
  for (const f of functions) lines.push(`  print(${call(f, 1)})`);
  return `${lines.join("\n")}\n`;
}
