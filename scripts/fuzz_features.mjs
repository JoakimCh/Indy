/**
 * Language features for the differential fuzzer (scripts/test_fuzz.mjs):
 * match in every form, enums with data and their nested patterns, a generic
 * enum, interfaces, tuples, default and named arguments, List methods, Set,
 * while let, catch_panic, and the Option and Result methods. Each generator
 * writes Indy and the JavaScript that means the same, as the rest of the
 * fuzzer does. They are methods of the fuzzer's Program, added with
 * Object.assign, so `this` is the program being written.
 */

// Declarations every program starts with.
export const FEATURE_INDY = [
  "enum Op", "  Lit(v: i32)", "  Add(a: Op, b: Op)", "  Mul(a: Op, b: Op)", "  Neg(a: Op)", "",
  "fn eval(o: Op) -> i32", "  match o", "    Lit(v) => v", "    Add(a, b) => eval(a) + eval(b)", "    Mul(a, b) => eval(a) * eval(b)", "    Neg(a) => -eval(a)", "",
  "enum Color", "  Red", "  Green", "  Blue", "",
  "fn color(n: i32) -> Color", "  match n & 3", "    0 => Color.Red", "    1 => Color.Green", "    _ => Color.Blue", "",
  "enum Either[A, B]", "  Left(A)", "  Right(B)", "",
  "fn side(e: Either[i32, bool]) -> i32", "  match e", "    Left(n) => n", "    Right(b) => if b then 1 else 0", "",
  "struct V", "  k: i32", "",
  // V sorts from the largest k down, and two are equal when their low bits are.
  "fn V.cmp(self, other: V) -> i32", "  other.k.cmp(self.k)", "",
  "fn V.eq(self, other: V) -> bool", "  (self.k & 7) == (other.k & 7)", "",
  "interface Score", "  fn score(self) -> i32", "  fn twice(self, k: i32) -> i32 => self.score() * 2 + k", "",
  "fn V.score(self) -> i32", "  self.k * 3", "",
  "fn total[T: Score](xs: List[T]) -> i32", "  mut s = 0", "  for x in xs", "    s += x.twice(5) - x.score() - 5", "  s", "",
  "struct W", "  k: i32", "  note: string", "",
  "fn W.score(self) -> i32", "  self.k - self.note.len", "",
  "struct Link", "  v: i32", "  next: Link?", "",
  "fn linked(n: i32) -> Link?", "  if n <= 0 then null else Link(n * 5, linked(n - 1))", "",
  "struct Down", "  n: i32", "",
  "fn Down.next(self) -> i32?", "  if self.n <= 0", "    return null", "  self.n -= 1", "  self.n", "",
  "fn part(n: i32) -> (i32, i32?)?", "  if n & 3 == 0 then null elif n & 3 == 1 then (n, null) else (n, n ^ 1)", "",
  "fn divmod(a: i32, b: i32) -> (i32, i32)", "  (a / b, a % b)", "",
  "fn scale(x: i32, k: i32 = 3, c: i32 = 1) -> i32", "  x * k + c", "",
  "fn asked(mut x: i32, g: fn() -> i32, k: i32) -> i32", "  let old = g()", "  let up = fn(n: i32)", "    x = x * 3 + n", "  up(k)", "  [k, 1].to_list().each(up)", "  let now = if g() == old then 1 else 0", "  x += now", "  old ^ x", "",
  // Expanded into its callers, as it takes a lambda: each ? leaves only it.
  "fn tried(one: fn(i32) -> i32?, n, k: i32) -> i32?", "  mut", "    s = 0, i = 0", "  while i < 3", "    i += 1", "    one(i)?", "    if i > 1 and one(n ^ i)? > k", "      s += (if i == 2 then null else Some(k)) ?? one(s)?", "    s ^= i", "  s + n", "",
  // One generic function for numbers and for V, through Ord's > and V.cmp.
  "fn biggest[T: Ord](xs: List[T], fallback: T) -> T", "  if xs.len == 0", "    return fallback", "  mut best = xs[0]", "  for x in xs", "    if x > best", "      best = x", "  best", "",
];

// Their JavaScript, and the helpers the twins call. Written as functions
// here and turned back into source for the twin.
const helpers = {
  Lit: (v) => ({ t: "Lit", v }),
  Add: (a, b) => ({ t: "Add", a, b }),
  Mul: (a, b) => ({ t: "Mul", a, b }),
  Neg: (a) => ({ t: "Neg", a }),
  evalOp: (o) => (o.t === "Lit" ? o.v : o.t === "Add" ? (evalOp(o.a) + evalOp(o.b)) | 0 : o.t === "Mul" ? Math.imul(evalOp(o.a), evalOp(o.b)) : -evalOp(o.a) | 0),
  showOp: (o) => (o.t === "Lit" ? "Lit(" + o.v + ")" : o.t === "Neg" ? "Neg(" + showOp(o.a) + ")" : o.t + "(" + showOp(o.a) + ", " + showOp(o.b) + ")"),
  eqOp: (x, y) => x.t === y.t && (x.t === "Lit" ? x.v === y.v : eqOp(x.a, y.a) && (x.t === "Neg" || eqOp(x.b, y.b))),
  COLORS: ["Red", "Green", "Blue"],
  color: (n) => ((n & 3) === 0 ? 0 : (n & 3) === 1 ? 1 : 2),
  side: (e) => (e.l ? e.v : e.v ? 1 : 0),
  showEither: (e) => (e.l ? "Left(" + e.v + ")" : "Right(" + e.v + ")"),
  vEq: (a, b) => (a & 7) === (b & 7),
  total: (ks) => ks.reduce((s, k) => (s + Math.imul(k, 3)) | 0, 0),
  biggest: (xs, fallback, gt) => (xs.length ? xs.reduce((best, x) => (gt(x, best) ? x : best)) : fallback),
  linked: (n) => (n <= 0 ? null : { v: n * 5, next: linked(n - 1) }),
  showLink: (p) => (p === null ? "None" : "Some(Link(v: " + p.v + ", next: " + showLink(p.next) + "))"),
  part: (n) => ((n & 3) === 0 ? null : (n & 3) === 1 ? [n, null] : [n, n ^ 1]),
  showPart: (p) => (p === null ? "None" : "Some((" + p[0] + ", " + showOpt(p[1]) + "))"),
  groupBy: (xs, f) => {
    const m = new Map();
    for (const x of xs) m.has(f(x)) ? m.get(f(x)).push(x) : m.set(f(x), [x]);
    return new Map([...m].map(([k, v]) => [k, showList(v)]));
  },
  divmod: (a, b) => [div(a, b), (a % b) | 0],
  asked: (x, g, k) => {
    const old = g();
    for (const n of [k, k, 1]) x = (Math.imul(x, 3) + n) | 0;
    x = (x + (g() === old ? 1 : 0)) | 0;
    return [old ^ x, x];
  },
  tried: (one, n, k) => {
    let s = 0;
    for (let i = 1; i <= 3; i++) {
      if (one(i) === null) return null;
      if (i > 1) {
        const v = one(n ^ i);
        if (v === null) return null;
        if (v > k) {
          const w = i === 2 ? one(s) : k;
          if (w === null) return null;
          s = (s + w) | 0;
        }
      }
      s ^= i;
    }
    return (s + n) | 0;
  },
  scale: (x, k = 3, c = 1) => (Math.imul(x, k) + c) | 0,
  showList: (xs) => "[" + xs.join(", ") + "]",
  showSet: (s) => "{" + [...s].join(", ") + "}",
  showMap: (m) => "{" + [...m].map(([k, v]) => k + ": " + v).join(", ") + "}",
  showTuple: (t) => "(" + t.join(", ") + ")",
  pairCmp: (p, q) => (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : p[1] < q[1] ? -1 : p[1] > q[1] ? 1 : 0),
  pairKey: (a, b) => a + "," + b,
  mgetor: (m, k, d) => (m.has(k) ? m.get(k) : d),
  ipow: (x, k) => {
    let r = 1;
    for (let i = 0; i < k; i++) r = Math.imul(r, x);
    return r;
  },
  rangeList: (lo, hi, s, incl) => {
    const out = [];
    if (s > 0) for (let i = lo; incl ? i <= hi : i < hi; i += s) out.push(i);
    else for (let i = lo; incl ? i >= hi : i > hi; i += s) out.push(i);
    return out;
  },
  showOpt: (o) => (o === null ? "None" : "Some(" + o + ")"),
  showRes: (r) => (r.ok ? "Ok(" + r.v + ")" : "Err(" + r.e + ")"),
  catchP: (f) => {
    try {
      return { ok: true, v: f() };
    } catch (e) {
      if (!(e instanceof Panic)) throw e;
      return { ok: false, e: e.message };
    }
  },
  lidx: (xs, i) => {
    if (i < 0 || i >= xs.length) throw new Panic("list index " + i + " is outside 0.." + xs.length);
    return i;
  },
  lget: (xs, i) => xs[lidx(xs, i)],
  // Bytes as an array of numbers 0..255, and its encoders.
  bUleb: (x) => {
    let v = x >>> 0;
    const out = [];
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(v);
    return out;
  },
  bSleb: (x) => {
    let v = x | 0;
    const out = [];
    for (;;) {
      const b = v & 0x7f;
      v >>= 7;
      if ((v === 0 && !(b & 0x40)) || (v === -1 && b & 0x40)) return [...out, b];
      out.push(b | 0x80);
    }
  },
  bLe: (x, n) => Array.from({ length: n }, (_, k) => (x >>> (8 * k)) & 255),
  bGet: (b, i) => {
    if (i < 0 || i >= b.length) throw new Panic("bytes index " + i + " is outside 0.." + b.length);
    return b[i];
  },
  nIntern: (nm, s) => {
    if (!nm.m.has(s)) {
      nm.m.set(s, nm.a.length);
      nm.a.push(s);
    }
    return nm.m.get(s);
  },
  showBytes: (b) => "Bytes(" + b.map((x) => x.toString(16).padStart(2, "0")).join(" ") + ")",
  lset: (xs, i, v) => {
    xs[lidx(xs, i)] = v;
  },
  lpop: (xs) => {
    if (!xs.length) throw new Panic("pop from an empty list");
    return xs.pop();
  },
  lfirst: (xs) => {
    if (!xs.length) throw new Panic("first of an empty list");
    return xs[0];
  },
  llast: (xs) => {
    if (!xs.length) throw new Panic("last of an empty list");
    return xs[xs.length - 1];
  },
  lremove: (xs, i) => xs.splice(lidx(xs, i), 1)[0],
  linsert: (xs, i, v) => {
    if (i < 0 || i > xs.length) throw new Panic("insert at " + i + " is outside 0..=" + xs.length);
    xs.splice(i, 0, v);
  },
  lmin: (xs) => {
    if (!xs.length) throw new Panic("min of an empty list");
    return xs.reduce((a, b) => (b < a ? b : a));
  },
  lmax: (xs) => {
    if (!xs.length) throw new Panic("max of an empty list");
    return xs.reduce((a, b) => (a < b ? b : a));
  },
  lswap: (xs, i, j) => {
    const a = xs[lidx(xs, i)];
    xs[i] = xs[lidx(xs, j)];
    xs[j] = a;
  },
  // A list can be its own argument, and grow past what a spread can pass.
  ladd_all: (xs, ys) => {
    for (let i = 0, n = ys.length; i < n; i++) xs.push(ys[i]);
  },
  ldedup: (xs) => {
    const kept = xs.filter((x, i) => i === 0 || x !== xs[i - 1]);
    xs.length = 0;
    xs.push(...kept);
  },
  lbsearch: (xs, v) => {
    let lo = 0;
    let hi = xs.length;
    while (lo < hi) {
      const mid = lo + ((hi - lo) >> 1);
      if (xs[mid] < v) lo = mid + 1;
      else if (v < xs[mid]) hi = mid;
      else return mid;
    }
    return -1;
  },
  lslice: (xs, a, b) => {
    if (a < 0 || b > xs.length || a > b) throw new Panic("list slice " + a + ".." + b + " is outside 0.." + xs.length);
    return xs.slice(a, b);
  },
  unwrapO: (o) => {
    if (o === null) throw new Panic("unwrap of None");
    return o;
  },
  expectO: (o, why) => {
    if (o === null) throw new Panic(why);
    return o;
  },
  listEq: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
  setEq: (a, b) => a.size === b.size && [...a].every((x) => b.has(x)),
  // s.at(i)
  atOr: (s, i) => (i >= 0 && i < s.length ? s.charCodeAt(i) : -1),
  union: (a, b) => new Set([...a, ...b]),
  intersect: (a, b) => new Set([...a].filter((x) => b.has(x))),
  difference: (a, b) => new Set([...a].filter((x) => !b.has(x))),
};
export const FEATURE_JS = Object.entries(helpers)
  .map(([name, value]) => `const ${name} = ${typeof value === "function" ? value.toString() : JSON.stringify(value)};`)
  .join("\n");

// --focus names for these, and what each covers.
export const FEATURE_AREAS = ["match", "enums", "tuples", "lists", "sets", "catch", "options", "membership", "shared", "tables"];

// A scope a lambda's body sees: a lambda cannot capture a tuple.
export const lambdaScope = (scope, names) => ({ ...scope, tuples: [], ints: [...scope.ints, ...names.map((name) => ({ name, mut: false }))] });

const SMALL = [-3, -1, 0, 1, 2, 3, 4, 5, 7, 8, 10, 100];

export const featureMethods = {
  // One of several choices, each with a weight; choices whose weight is 0 are left out.
  weighted(choices) {
    const live = choices.filter(([w]) => w > 0);
    let r = this.random() * live.reduce((s, [w]) => s + w, 0);
    for (const [w, f] of live) {
      r -= w;
      if (r < 0) return f();
    }
    return live.at(-1)[1]();
  },

  // An Op tree; its twin is nested objects.
  opExpr(scope, depth) {
    if (scope.ops.length && this.chance(0.3)) {
      const o = this.pick(scope.ops);
      return { i: o, j: o };
    }
    if (depth <= 0 || this.chance(0.3)) {
      const e = this.int(scope, 1);
      return { i: `Op.Lit(${e.i})`, j: `Lit(${e.j})` };
    }
    const kind = this.pick(["Add", "Mul", "Neg"]);
    const a = this.opExpr(scope, depth - 1);
    if (kind === "Neg") return { i: `Op.Neg(${a.i})`, j: `Neg(${a.j})` };
    const b = this.opExpr(scope, depth - 1);
    return { i: `Op.${kind}(${a.i}, ${b.i})`, j: `${kind}(${a.j}, ${b.j})` };
  },

  // An i32 that often panics: a List index or slice outside, an unwrap of None.
  panickyInt(scope, d) {
    const lists = scope.lists;
    return this.weighted([
      [lists.length ? 3 : 0, () => {
        const xs = this.pick(lists);
        const k = this.int(scope, d);
        return { i: `${xs}[${k.i} % 9]`, j: `lget(${xs}, ${k.j} % 9)` };
      }],
      [lists.length ? 1 : 0, () => {
        const xs = this.pick(lists);
        const [li, lj] = this.lambdaBool(scope, d);
        const word = this.pick(["first", "last"]);
        return { i: `${xs}.filter(${li}).${word}()`, j: `l${word}(${xs}.filter(${lj}))` };
      }],
      [this.maybes.length ? 2 : 0, () => {
        const m = this.pick(this.maybes);
        const x = this.int(scope, d);
        return this.chance(0.5) ? { i: `${m}(${x.i}).unwrap()`, j: `unwrapO(${m}(${x.j}))` } : { i: `${m}(${x.i}).expect("gone")`, j: `expectO(${m}(${x.j}), "gone")` };
      }],
      [1, () => this.int(scope, d)],
    ]);
  },

  // An i32 from the features above.
  featureInt(scope, d) {
    const W = this.featureWeights;
    const a = () => this.int(scope, d);
    // lo..hi by s as a value, with small ends so it stays short.
    const range = () => {
      const [lo, hi] = [a(), a()];
      const s = this.pick([1, 1, 2, 3, -1, -2]);
      const incl = this.chance(0.4);
      const by = s === 1 ? "" : ` by ${s}`;
      return { i: `((${lo.i}) & 15)${incl ? "..=" : ".."}((${hi.i}) & 15)${by}`, j: `rangeList((${lo.j}) & 15, (${hi.j}) & 15, ${s}, ${incl})` };
    };
    return this.weighted([
      [W.tuples, () => {
        // ** on an i32, with a small power.
        const x = a();
        const k = this.below(7);
        return { i: `(${x.i} ** ${k})`, j: `ipow(${x.j}, ${k})` };
      }],
      [W.tuples, () => {
        const r = range();
        const form = this.below(3);
        if (form === 0) return { i: `(${r.i}).sum()`, j: `${r.j}.reduce((s, v) => (s + v) | 0, 0)` };
        if (form === 1) return { i: `(${r.i}).len`, j: `${r.j}.length` };
        const z = a();
        return { i: `(if (${r.i}).contains(${z.i}) then 1 else 0)`, j: `(${r.j}.includes(${z.j}) ? 1 : 0)` };
      }],
      [W.tuples, () => {
        // A copy with one field changed: the copied value comes first.
        const [x, y, z] = [a(), a(), a()];
        const field = this.pick(["a", "b"]);
        return { i: `P(..P(${x.i}, ${y.i}), ${field}: ${z.i}).sum()`, j: `((pb) => P_sum(P(${field === "a" ? `${z.j}, pb.b` : `pb.a, ${z.j}`})))(P(${x.j}, ${y.j}))` };
      }],
      [W.enums, () => {
        const o = this.opExpr(scope, 2);
        return { i: `eval(${o.i})`, j: `evalOp(${o.j})` };
      }],
      [W.enums, () => {
        if (this.chance(0.5)) {
          const x = a();
          return { i: `side(Either.Left(${x.i}))`, j: `side({ l: true, v: ${x.j} })` };
        }
        const b = this.bool(scope, d);
        return { i: `side(Either.Right(${b.i}))`, j: `side({ l: false, v: ${b.j} })` };
      }],
      [W.enums, () => {
        if (scope.lists.length && this.chance(0.5)) {
          const xs = this.pick(scope.lists);
          const x = this.fresh("x");
          return { i: `total(${xs}.map(fn(${x}) => V(${x})))`, j: `total(${xs})` };
        }
        const x = a();
        const y = a();
        return { i: `total([V(${x.i}), V(${y.i})])`, j: `total([${x.j}, ${y.j}])` };
      }],
      [scope.lists.length ? W.enums : 0, () => {
        // biggest for i32, and for V, where > means a smaller k.
        const xs = this.pick(scope.lists);
        const f = a();
        if (this.chance(0.5)) return { i: `biggest(${xs}, ${f.i})`, j: `biggest(${xs}, ${f.j}, (p, q) => p > q)` };
        const x = this.fresh("x");
        return { i: `biggest(${xs}.map(fn(${x}) => V(${x})), V(${f.i})).k`, j: `biggest(${xs}, ${f.j}, (p, q) => q > p)` };
      }],
      [W.enums, () => {
        // Default and named arguments, in the order of the parameters.
        const x = a();
        const form = this.below(4);
        if (form === 0) return { i: `scale(${x.i})`, j: `scale(${x.j})` };
        const y = a();
        if (form === 1) return { i: `scale(${x.i}, k: ${y.i})`, j: `scale(${x.j}, ${y.j})` };
        if (form === 2) return { i: `scale(${x.i}, c: ${y.i})`, j: `scale(${x.j}, 3, ${y.j})` };
        const z = a();
        return { i: `scale(${x.i}, ${y.i}, ${z.i})`, j: `scale(${x.j}, ${y.j}, ${z.j})` };
      }],
      [scope.lists.length ? W.lists * 3 : 0, () => {
        const xs = this.pick(scope.lists);
        const form = this.below(8);
        if (form === 6) {
          const f = this.pick(["sum", "min", "max", "take", "skip"]);
          if (f === "sum") return { i: `${xs}.sum()`, j: `${xs}.reduce((s, v) => (s + v) | 0, 0)` };
          if (f === "min" || f === "max") return { i: `${xs}.${f}()`, j: `l${f}(${xs})` };
          const n = a();
          const take = `Math.max(0, Math.min(${n.j} % 6, ${xs}.length))`;
          return f === "take"
            ? { i: `${xs}.take(${n.i} % 6).sum()`, j: `${xs}.slice(0, ${take}).reduce((s, v) => (s + v) | 0, 0)` }
            : { i: `${xs}.skip(${n.i} % 6).len`, j: `(${xs}.length - ${take})` };
        }
        if (form === 7) {
          const e = a();
          return { i: `${xs}.binary_search(${e.i})`, j: `lbsearch(${xs}, ${e.j})` };
        }
        if (form === 0) {
          const e = a();
          return { i: `${xs}.index_of(${e.i})`, j: `${xs}.indexOf(${e.j})` };
        }
        if (form === 1) {
          const [li, lj] = this.lambdaBool(scope, d);
          return { i: `${xs}.find_index(${li})`, j: `${xs}.findIndex(${lj})` };
        }
        if (form === 2) {
          const word = this.pick(["first", "last"]);
          return { i: `${xs}.${word}()`, j: `l${word}(${xs})` };
        }
        if (form === 3) {
          // An index that may be outside, or one that is inside unless the List is empty.
          const k = a();
          if (this.chance(0.5)) return { i: `${xs}.get(${k.i} % 9)`, j: `lget(${xs}, ${k.j} % 9)` };
          return { i: `${xs}.get((${k.i} & 1023) % max(${xs}.len, 1))`, j: `lget(${xs}, (${k.j} & 1023) % Math.max(${xs}.length, 1))` };
        }
        if (form === 4) return { i: `${xs}.to_set().len`, j: `new Set(${xs}).size` };
        const x = a();
        const y = a();
        const s = this.fresh("s");
        const v = this.fresh("x");
        return {
          i: `${xs}.slice(${x.i} & 3, (${x.i} & 3) + (${y.i} & 3)).reduce(0, fn(${s}, ${v}) => ${s} + ${v})`,
          j: `lslice(${xs}, ${x.j} & 3, (${x.j} & 3) + (${y.j} & 3)).reduce((${s}, ${v}) => (${s} + ${v}) | 0, 0)`,
        };
      }],
      [W.tuples, () => {
        if (scope.tuples.length && this.chance(0.6)) {
          const t = this.pick(scope.tuples);
          const k = this.below(t.n);
          return { i: `${t.name}.${k}`, j: `${t.name}[${k}]` };
        }
        const x = a();
        const y = a();
        const k = this.below(2);
        return { i: `divmod(${x.i}, (${y.i} & 7) + 1).${k}`, j: `divmod(${x.j}, (${y.j} & 7) + 1)[${k}]` };
      }],
      [W.catch * 2, () => {
        const e = this.panickyInt(lambdaScope(scope, []), d);
        const dflt = a();
        return { i: `catch_panic(fn() => ${e.i}).unwrap_or(${dflt.i})`, j: `((r, d) => (r.ok ? r.v : d))(catchP(() => ${e.j}), ${dflt.j})` };
      }],
      [this.maybes.length ? W.options * 3 : 0, () => this.optionMore(scope, d)],
      [W.options * 2, () => this.triedInt(scope, d)],
      [scope.sets.length ? W.sets : 0, () => {
        const s = this.pick(scope.sets);
        if (this.chance(0.5) || scope.sets.length < 2) return { i: `${s}.len`, j: `${s}.size` };
        const t = this.pick(scope.sets);
        const op = this.pick(["union", "intersect", "difference"]);
        return { i: `${s}.${op}(${t}).len`, j: `${op}(${s}, ${t}).size` };
      }],
      [W.catch, () => this.panickyInt(scope, d)],
    ]);
  },

  // A function with ? in it that is expanded here, because it takes a lambda.
  triedInt(scope, d) {
    const v = this.fresh("x");
    const inner = lambdaScope(scope, [v]);
    const [x, k, dflt, e, c] = [this.int(scope, d), this.int(scope, d), this.int(scope, d), this.int(inner, d), this.bool(inner, 1)];
    return { i: `tried(fn(${v}) => if ${c.i} then ${e.i} else null, ${x.i}, ${k.i}).unwrap_or(${dflt.i})`, j: `orElse(tried((${v}) => (${c.j} ? ${e.j} : null), ${x.j}, ${k.j}), ${dflt.j})` };
  },

  // The Option methods the rest of the fuzzer leaves out.
  optionMore(scope, d) {
    const m = this.pick(this.maybes);
    const x = this.int(scope, d);
    const call = { i: `${m}(${x.i})`, j: `${m}(${x.j})` };
    const form = this.below(6);
    if (form === 5) return this.chance(0.5) ? { i: `${call.i}.unwrap()`, j: `unwrapO(${call.j})` } : { i: `${call.i}.expect("gone")`, j: `expectO(${call.j}, "gone")` };
    if (form === 4) {
      // unwrap_or_else runs its function only for None.
      const y = this.int(lambdaScope(scope, []), d);
      return { i: `${call.i}.unwrap_or_else(fn() => ${y.i})`, j: `((o) => (o === null ? ${y.j} : o))(${call.j})` };
    }
    const dflt = this.int(scope, d);
    let i = call.i;
    let j = call.j;
    if (form === 0) {
      const v = this.fresh("x");
      const m2 = this.pick(this.maybes);
      const e = this.int(lambdaScope(scope, [v]), d);
      i += `.and_then(fn(${v}) => ${m2}(${e.i}))`;
      j = `((o) => (o === null ? null : ((${v}) => ${m2}(${e.j}))(o)))(${j})`;
    } else if (form === 1) {
      const [li, lj] = this.lambdaBool(scope, d);
      i += `.filter(${li})`;
      j = `((o) => (o === null || !(${lj})(o) ? null : o))(${j})`;
    } else if (form === 2) {
      const m2 = this.pick(this.maybes);
      const y = this.int(lambdaScope(scope, []), d);
      i += `.or_else(fn() => ${m2}(${y.i}))`;
      j = `((o) => (o === null ? ${m2}(${y.j}) : o))(${j})`;
    } else {
      i += `.ok_or("none")`;
    }
    return { i: `${i}.unwrap_or(${dflt.i})`, j: `orElse(${j}, ${dflt.j})` };
  },

  // A bool from the features above.
  featureBool(scope, d) {
    const W = this.featureWeights;
    const a = () => this.int(scope, d);
    return this.weighted([
      [W.enums, () => {
        const x = this.opExpr(scope, 2);
        const y = this.chance(0.5) ? x : this.opExpr(scope, 2);
        const op = this.pick(["==", "!="]);
        return { i: `(${x.i} ${op} ${y.i})`, j: `(${op === "!=" ? "!" : ""}eqOp(${x.j}, ${y.j}))` };
      }],
      [W.enums, () => {
        const x = a();
        if (this.chance(0.5)) {
          const c = this.below(3);
          return { i: `(color(${x.i}) == Color.${["Red", "Green", "Blue"][c]})`, j: `(color(${x.j}) === ${c})` };
        }
        const y = a();
        return { i: `(color(${x.i}) != color(${y.i}))`, j: `(color(${x.j}) !== color(${y.j}))` };
      }],
      [W.enums, () => {
        // V compares through its cmp and eq methods.
        const x = a();
        const y = a();
        const op = this.pick(["<", "<=", ">", ">=", "==", "!="]);
        if (op === "==" || op === "!=") return { i: `(V(${x.i}) ${op} V(${y.i}))`, j: `(${op === "!=" ? "!" : ""}vEq(${x.j}, ${y.j}))` };
        return { i: `(V(${x.i}) ${op} V(${y.i}))`, j: `((p, q) => q ${op} p)(${x.j}, ${y.j})` };
      }],
      [scope.lists.length ? W.lists * 2 : 0, () => {
        const xs = this.pick(scope.lists);
        const form = this.below(4);
        if (form === 0) {
          const e = a();
          return { i: `${xs}.contains(${e.i})`, j: `${xs}.includes(${e.j})` };
        }
        if (form === 3) {
          const ys = this.pick(scope.lists);
          return { i: `(${xs} == ${ys})`, j: `listEq(${xs}, ${ys})` };
        }
        const [li, lj] = this.lambdaBool(scope, d);
        return form === 1 ? { i: `${xs}.any(${li})`, j: `${xs}.some(${lj})` } : { i: `${xs}.all(${li})`, j: `${xs}.every(${lj})` };
      }],
      [scope.sets.length ? W.sets : 0, () => {
        const s = this.pick(scope.sets);
        if (this.chance(0.3)) {
          const t = this.pick(scope.sets);
          return { i: `(${s} == ${t})`, j: `setEq(${s}, ${t})` };
        }
        const e = a();
        return { i: `${s}.has(${e.i} & 15)`, j: `${s}.has(${e.j} & 15)` };
      }],
      [this.maybes.length ? W.options : 0, () => {
        const m = this.pick(this.maybes);
        const x = a();
        const form = this.below(4);
        if (form === 0) return { i: `${m}(${x.i}).is_some()`, j: `(${m}(${x.j}) !== null)` };
        if (form === 1) return { i: `${m}(${x.i}).is_none()`, j: `(${m}(${x.j}) === null)` };
        if (form === 2) return { i: `(${m}(${x.i}) == None)`, j: `(${m}(${x.j}) === null)` };
        const v = a();
        return { i: `(${m}(${x.i}) == Some(${v.i}))`, j: `((o, v) => o === v)(${m}(${x.j}), ${v.j})` };
      }],
      [W.catch, () => {
        const e = this.panickyInt(lambdaScope(scope, []), d);
        return { i: `catch_panic(fn() => ${e.i}).is_ok()`, j: `catchP(() => ${e.j}).ok` };
      }],
      [W.enums, () => {
        // A plain enum's variants are numbered from 0, and compare by number.
        const x = a();
        const y = a();
        const form = this.below(4);
        if (form === 0) {
          const op = this.pick(["<", "<=", ">", ">="]);
          return { i: `(color(${x.i}) ${op} color(${y.i}))`, j: `(color(${x.j}) ${op} color(${y.j}))` };
        }
        if (form === 1) return { i: `(i32(color(${x.i})) == (${y.i} & 3))`, j: `(color(${x.j}) === (${y.j} & 3))` };
        if (form === 2) return { i: `(Color(i32(u32(${x.i}) % 3)) == color(${y.i}))`, j: `(((${x.j} >>> 0) % 3) === color(${y.j}))` };
        const cs = [0, 1, 2].filter(() => this.chance(0.5));
        if (!cs.length) cs.push(this.below(3));
        const names = cs.map((c) => `Color.${["Red", "Green", "Blue"][c]}`);
        return { i: `(color(${x.i}) in [${names.join(", ")}])`, j: `[${cs}].includes(color(${x.j}))` };
      }],
      [W.membership, () => this.membershipBool(scope, d)],
    ]);
  },

  // lo <= x and x <= hi and its relatives, on a name with constant bounds
  // (one unsigned compare when optimized), and x in [...], on a name or on
  // a value read once.
  membershipBool(scope, d) {
    const EDGES = [-2147483648, -2147483647, -1, 0, 1, 2, 9, 10, 47, 48, 57, 100, 2147483646, 2147483647];
    const constant = () => (this.chance(0.7) ? this.pick(EDGES) : this.below(200) - 100);
    const subject = () => {
      if (scope.ints.length && this.chance(0.8)) {
        const v = this.pick(scope.ints).name;
        return { i: v, j: v };
      }
      return this.int(scope, d);
    };
    const x = subject();
    const form = this.below(5);
    if (form <= 1) {
      // Two comparisons of x with constants, either way around.
      const side = () => {
        const op = this.pick(["<", "<=", ">", ">="]);
        const c = constant();
        if (this.chance(0.3)) {
          const flipped = { "<": ">", "<=": ">=", ">": "<", ">=": "<=" }[op];
          return { i: `${c} ${flipped} ${x.i}`, j: `${c} ${flipped} ${x.j}` };
        }
        return { i: `${x.i} ${op} ${c}`, j: `${x.j} ${op} ${c}` };
      };
      const l = side();
      const r = side();
      const op = this.pick(["and", "or"]);
      return { i: `(${l.i} ${op} ${r.i})`, j: `(${l.j} ${op === "and" ? "&&" : "||"} ${r.j})` };
    }
    if (form === 2) {
      // s.at(i): a character, or -1 past either end.
      const text = this.pick(["abc_9", "Q", "", "x y+"]);
      const range = this.pick([["'a'..='z'", 97, 122], ["'0'..'9'", 48, 56], ["-1..=0", -1, 0]]);
      return {
        i: `("${text}".at(${x.i} % 7) in [${range[0]}, '_'])`,
        j: `((c) => (c >= ${range[1]} && c <= ${range[2]}) || c === 95)(atOr(${JSON.stringify(text)}, ${x.j} % 7))`,
      };
    }
    const items = [];
    const tests = [];
    for (let k = 1 + this.below(4); k > 0; k--) {
      if (this.chance(0.5)) {
        const c = constant();
        items.push(String(c));
        tests.push(`v === ${c}`);
      } else {
        let lo = constant();
        let hi = constant();
        if (lo > hi) [lo, hi] = [hi, lo];
        const inclusive = this.chance(0.5);
        items.push(`${lo}..${inclusive ? "=" : ""}${hi}`);
        tests.push(`(v >= ${lo} && v ${inclusive ? "<=" : "<"} ${hi})`);
      }
    }
    const not = form === 4;
    return {
      i: `(${x.i} ${not ? "not in" : "in"} [${items.join(", ")}])`,
      j: `(${not ? "!" : ""}((v) => ${tests.join(" || ")})(${x.j}))`,
    };
  },

  // A line that only main may have: helpers print nothing, so a helper a
  // fused pipeline calls has no effect to reorder. In a helper, a change
  // to one of its own mut locals instead, or nothing.
  effect(scope, flags, e) {
    if (!flags.inHelper) return { i: `print(${e.i})`, j: `print(${e.j});` };
    const muts = scope.ints.filter((v) => v.mut);
    if (!muts.length) return null;
    const v = this.pick(muts);
    return { i: `${v.name} += ${e.i}`, j: `${v.name} = (${v.name} + ${e.j}) | 0;` };
  },

  // A pattern over an Op at path (its twin's text), its test, and the names it binds.
  // A top-level Op pattern that only names values: a match of these can
  // jump straight to its arm by the tag.
  opFlatPattern(path, binds) {
    const name = (j, op) => {
      if (this.chance(0.3)) return "_";
      const n = this.fresh(op ? "o" : "n");
      binds.push({ name: n, j, op });
      return n;
    };
    const kind = this.pick(["Lit", "Neg", "Add", "Mul"]);
    if (kind === "Lit") return { i: `Lit(${name(`${path}.v`, false)})`, test: `${path}.t === "Lit"` };
    if (kind === "Neg") return { i: `Neg(${name(`${path}.a`, true)})`, test: `${path}.t === "Neg"` };
    return { i: `${kind}(${name(`${path}.a`, true)}, ${name(`${path}.b`, true)})`, test: `${path}.t === "${kind}"` };
  },

  // Two or three patterns over an Op that name the same values, perhaps in
  // different places and orders. The first that fits gives them.
  opSharedPatterns(path, binds) {
    const o = this.fresh("o");
    const p = this.fresh("o");
    const n = this.fresh("n");
    const is = (at, t) => `${at}.t === "${t}"`;
    const [a, b] = [`${path}.a`, `${path}.b`];
    const shapes = this.pick([
      [
        { i: `Neg(${o})`, test: is(path, "Neg"), js: [a] },
        { i: `Add(${o}, _)`, test: is(path, "Add"), js: [a] },
        { i: `Mul(_, ${o})`, test: is(path, "Mul"), js: [b] },
        { i: `Add(_, Neg(${o}))`, test: `${is(path, "Add")} && ${is(b, "Neg")}`, js: [`${b}.a`] },
      ],
      [
        { i: `Lit(${n})`, test: is(path, "Lit"), js: [`${path}.v`] },
        { i: `Neg(Lit(${n}))`, test: `${is(path, "Neg")} && ${is(a, "Lit")}`, js: [`${a}.v`] },
        { i: `Add(Lit(${n}), _)`, test: `${is(path, "Add")} && ${is(a, "Lit")}`, js: [`${a}.v`] },
        { i: `Add(_, Lit(${n}))`, test: `${is(path, "Add")} && ${is(b, "Lit")}`, js: [`${b}.v`] },
      ],
      [
        { i: `Add(${o}, ${p})`, test: is(path, "Add"), js: [a, b] },
        { i: `Mul(${p}, ${o})`, test: is(path, "Mul"), js: [b, a] },
        { i: `Neg(Mul(${o}, ${p}))`, test: `${is(path, "Neg")} && ${is(a, "Mul")}`, js: [`${a}.a`, `${a}.b`] },
      ],
      [
        { i: `Add(${o}, Lit(${n}))`, test: `${is(path, "Add")} && ${is(b, "Lit")}`, js: [a, `${b}.v`] },
        { i: `Add(Lit(${n}), ${o})`, test: `${is(path, "Add")} && ${is(a, "Lit")}`, js: [b, `${a}.v`] },
        { i: `Mul(Lit(${n}), ${o})`, test: `${is(path, "Mul")} && ${is(a, "Lit")}`, js: [b, `${a}.v`] },
      ],
    ]);
    const names = [...new Set(shapes[0].i.match(/\b[on]\d+/g))];
    while (shapes.length > 2 && this.chance(0.6)) shapes.splice(this.below(shapes.length), 1);
    if (this.chance(0.5)) shapes.reverse();
    names.forEach((name, k) => {
      const j = shapes.slice(0, -1).map((s) => `(${s.test}) ? ${s.js[k]} : `).join("") + shapes.at(-1).js[k];
      binds.push({ name, j, op: name[0] === "o" });
    });
    return { i: shapes.map((s) => s.i).join(", "), test: shapes.map((s) => `(${s.test})`).join(" || ") };
  },

  opPattern(path, depth, binds) {
    const r = this.below(10);
    if (depth <= 0 || r < 2) return { i: "_", test: "true" };
    if (r < 5) {
      const form = this.below(3);
      if (form === 0) {
        const k = this.pick(SMALL);
        return { i: `Lit(${k})`, test: `${path}.t === "Lit" && ${path}.v === ${k}` };
      }
      if (form === 1) {
        const n = this.fresh("n");
        binds.push({ name: n, j: `${path}.v`, op: false });
        return { i: `Lit(${n})`, test: `${path}.t === "Lit"` };
      }
      return { i: "Lit(_)", test: `${path}.t === "Lit"` };
    }
    if (r < 7) {
      const a = this.opPattern(`${path}.a`, depth - 1, binds);
      return { i: `Neg(${a.i})`, test: `${path}.t === "Neg" && ${a.test}` };
    }
    if (r < 9) {
      const kind = this.pick(["Add", "Mul"]);
      const a = this.opPattern(`${path}.a`, depth - 1, binds);
      const b = this.opPattern(`${path}.b`, depth - 1, binds);
      return { i: `${kind}(${a.i}, ${b.i})`, test: `${path}.t === "${kind}" && ${a.test} && ${b.test}` };
    }
    // A bare name names a variant at the top, so only a value inside one binds a name.
    if (!path.includes(".")) return { i: "_", test: "true" };
    const n = this.fresh("o");
    binds.push({ name: n, j: path, op: true });
    return { i: n, test: "true" };
  },

  // An indented block that gives a value: some statements, then a value, which
  // may be an if or match of such blocks. In the twin, name = value.
  valueBlock(scope, depth, flags, name) {
    const inner = { ...scope, ints: [...scope.ints], ops: [...scope.ops] };
    this.block(inner, depth, this.below(3), flags);
    const v = this.fresh("v");
    const e = this.int(inner, 2);
    this.line(depth, `let ${v} = ${e.i}`, `const ${v} = ${e.j};`);
    inner.ints.push({ name: v, mut: false });
    if (depth < 5 && this.chance(0.3)) this.valueIf(inner, depth, flags, name, "if");
    else {
      const last = this.int(inner, 2);
      this.line(depth, last.i, `${name} = ${last.j};`);
    }
  },

  valueIf(scope, depth, flags, name, start) {
    const c = this.bool(scope, 2);
    this.line(depth, `${start} ${c.i}`, `if (${c.j}) {`);
    this.valueBlock(scope, depth + 1, flags, name);
    if (this.chance(0.3)) {
      const d = this.bool(scope, 2);
      this.line(depth, `elif ${d.i}`, `} else if (${d.j}) {`);
      this.valueBlock(scope, depth + 1, flags, name);
    }
    this.line(depth, "else", "} else {");
    this.valueBlock(scope, depth + 1, flags, name);
    this.line(depth, null, "}");
  },

  // let v = if c, with blocks; or x + if c, where x is read before them.
  ifLet(scope, depth, flags) {
    const name = this.fresh("iv");
    const before = this.chance(0.3) ? this.int(scope, 2) : null;
    if (before) {
      const [b, v] = [this.fresh("b"), this.fresh("w")];
      this.line(depth, null, `const ${b} = ${before.j}; let ${v};`);
      this.valueIf(scope, depth, flags, v, `let ${name} = ${before.i} + if`);
      this.line(depth, null, `const ${name} = (${b} + ${v}) | 0;`);
    } else {
      this.line(depth, null, `let ${name};`);
      this.valueIf(scope, depth, flags, name, `let ${name} = if`);
    }
    scope.ints.push({ name, mut: false });
  },

  // let v = match ...: over an i32 with numbers, ranges, alternatives,
  // names and guards; over an Op with nested patterns; over text; over a bool;
  // or over a List or an array of up to four numbers.
  matchLet(scope, depth, flags) {
    const name = this.fresh("mv");
    const t = this.fresh("t");
    const label = this.fresh("L");
    const kind = this.weighted([[3, () => "int"], [this.featureWeights.enums * 2, () => "op"], [1, () => "str"], [1, () => "bool"], [2, () => "list"]]);
    const arm = (pat, test, binds, guard) => {
      const armScope = { ...scope, ints: [...scope.ints], ops: [...scope.ops] };
      for (const b of binds.filter((x) => x.list)) armScope.ints.push({ name: `${b.name}.len`, mut: false }, { name: `${b.name}.sum()`, mut: false });
      for (const b of binds.filter((x) => !x.list)) (b.op ? armScope.ops : armScope.ints).push(b.op ? b.name : { name: b.name, mut: false });
      const g = guard ? this.bool(armScope, 1) : null;
      const opBind = binds.find((b) => b.op);
      const e = opBind && this.chance(0.5) ? { i: `eval(${opBind.name})`, j: `evalOp(${opBind.name})` } : this.int(armScope, 2);
      const lets = binds.map((b) => `const ${b.name} = ${b.j}; `).join("");
      if (this.chance(0.25)) {
        this.line(depth + 1, `${pat}${g ? ` if ${g.i}` : ""}`, `if (${test}) { ${lets}if (${g ? g.j : "true"}) {`);
        this.valueBlock(armScope, depth + 2, flags, name);
        this.line(depth + 1, null, `break ${label}; } }`);
        return;
      }
      this.line(depth + 1, `${pat}${g ? ` if ${g.i}` : ""} => ${e.i}`, `if (${test}) { ${lets}if (${g ? g.j : "true"}) { ${name} = ${e.j}; break ${label}; } }`);
    };
    if (kind === "bool") {
      const b = this.bool(scope, 2);
      this.line(depth, `let ${name} = match ${b.i}`, `let ${name}; ${label}: { const ${t} = ${b.j};`);
      const first = this.chance(0.5);
      arm(String(first), `${t} === ${first}`, [], false);
      const e = this.int(scope, 2);
      this.line(depth + 1, `${!first} => ${e.i}`, `${name} = ${e.j}; }`);
    } else if (kind === "str") {
      const x = this.int(scope, 2);
      this.line(depth, `let ${name} = match str(${x.i} & 3)`, `let ${name}; ${label}: { const ${t} = String(${x.j} & 3);`);
      for (let n = 1 + this.below(3); n > 0; n--) {
        const words = [...new Set([this.below(4), this.below(4)])].slice(0, 1 + this.below(2));
        arm(words.map((w) => `"${w}"`).join(", "), words.map((w) => `${t} === "${w}"`).join(" || "), [], this.chance(0.2));
      }
      const e = this.int(scope, 2);
      this.line(depth + 1, `_ => ${e.i}`, `${name} = ${e.j}; }`);
    } else if (kind === "list") {
      const vs = Array.from({ length: 4 }, () => this.int(scope, 1));
      const n = this.int(scope, 2);
      const cut = this.chance(0.7) ? { i: `[..${n.i} & 3]`, j: `.slice(0, ${n.j} & 3)` } : { i: "", j: "" };
      const list = this.chance(0.5) ? ".to_list()" : "";
      this.line(depth, `let ${name} = match [${vs.map((v) => v.i).join(", ")}]${list}${cut.i}`, `let ${name}; ${label}: { const ${t} = [${vs.map((v) => v.j).join(", ")}]${cut.j};`);
      for (let k = 1 + this.below(4); k > 0; k--) {
        const binds = [];
        const p = this.listPattern(t, binds);
        arm(p.i, p.test, binds, this.chance(0.2));
      }
      const e = this.int(scope, 2);
      this.line(depth + 1, `_ => ${e.i}`, `${name} = ${e.j}; }`);
    } else if (kind === "op") {
      const o = this.opExpr(scope, 3);
      this.line(depth, `let ${name} = match ${o.i}`, `let ${name}; ${label}: { const ${t} = ${o.j};`);
      // Flat: no nested patterns or guards, so it can be a jump table.
      const flat = this.chance(0.4);
      for (let n = flat ? 3 + this.below(3) : 1 + this.below(4); n > 0; n--) {
        const binds = [];
        const p = this.chance(0.3) ? this.opSharedPatterns(t, binds) : flat ? this.opFlatPattern(t, binds) : this.opPattern(t, 3, binds);
        arm(p.i, p.test, binds, !flat && this.chance(0.3));
      }
      const e = this.int(scope, 2);
      this.line(depth + 1, `_ => ${e.i}`, `${name} = ${e.j}; }`);
    } else {
      const x = this.int(scope, 2);
      this.line(depth, `let ${name} = match ${x.i}`, `let ${name}; ${label}: { const ${t} = ${x.j};`);
      // A table: more arms of numbers close together, none guarded, so it
      // can be a jump table (taken values, holes, and values past the ends).
      const table = this.chance(0.4);
      for (let n = table ? 3 + this.below(6) : 1 + this.below(5); n > 0; n--) {
        const form = table ? this.below(3) : this.below(5);
        if (form === 0) {
          const k = this.pick(SMALL);
          arm(String(k), `${t} === ${k}`, [], !table && this.chance(0.2));
        } else if (form === 1) {
          const ks = [this.pick(SMALL), this.pick(SMALL), this.pick(SMALL)].slice(0, 2 + this.below(2));
          arm(ks.join(", "), ks.map((k) => `${t} === ${k}`).join(" || "), [], !table && this.chance(0.2));
        } else if (form === 2) {
          const lo = this.below(14) - 5;
          const hi = lo + 1 + this.below(8);
          const inclusive = this.chance(0.4);
          const open = this.below(8); // ..hi, lo.., or both ends
          const from = open === 0 ? "" : lo;
          const to = open === 1 ? "" : `${inclusive ? "=" : ""}${hi}`;
          arm(`${from}..${to}`, [from !== "" && `${t} >= ${lo}`, to !== "" && `${t} ${inclusive ? "<=" : "<"} ${hi}`].filter(Boolean).join(" && "), [], !table && this.chance(0.3));
        } else {
          const v = this.fresh("n");
          arm(v, "true", [{ name: v, j: t, op: false }], true);
        }
      }
      if (this.chance(0.5)) {
        const e = this.int(scope, 2);
        this.line(depth + 1, `_ => ${e.i}`, `${name} = ${e.j}; }`);
      } else {
        const v = this.fresh("n");
        const e = this.int({ ...scope, ints: [...scope.ints, { name: v, mut: false }] }, 2);
        this.line(depth + 1, `${v} => ${e.i}`, `{ const ${v} = ${t}; ${name} = ${e.j}; } }`);
      }
    }
    scope.ints.push({ name, mut: false });
  },

  // [a, 0, ..rest, 1..5]: numbers, ranges, names and _ for the first and last
  // values, and perhaps a name for those between.
  listPattern(t, binds) {
    const n = this.below(4);
    const rest = this.chance(0.6) ? this.below(n + 1) : -1;
    const tests = [`${t}.length ${rest < 0 ? "===" : ">="} ${n}`];
    const parts = [];
    for (let i = 0; i <= n; i++) {
      if (i === rest) {
        const v = this.chance(0.5) ? this.fresh("n") : "";
        parts.push(`..${v}`);
        if (v) {
          // Its length and its sum are numbers an arm can use.
          const twin = `{ len: ${t}.length - ${n}, sum: () => ${t}.slice(${i}, ${t}.length - ${n - i}).reduce((x, y) => (x + y) | 0, 0) }`;
          binds.push({ name: v, j: twin, op: false, list: true });
        }
      }
      if (i === n) break;
      const at = rest >= 0 && i >= rest ? `${t}[${t}.length - ${n - i}]` : `${t}[${i}]`;
      const form = this.below(4);
      if (form === 0) {
        const k = this.pick(SMALL);
        parts.push(String(k));
        tests.push(`${at} === ${k}`);
      } else if (form === 1) {
        const lo = this.below(14) - 5;
        const hi = lo + 1 + this.below(20);
        const open = this.below(5);
        parts.push(`${open ? lo : ""}..${open === 1 ? "" : hi}`);
        if (open) tests.push(`${at} >= ${lo}`);
        if (open !== 1) tests.push(`${at} < ${hi}`);
      } else if (form === 2) {
        const v = this.fresh("n");
        parts.push(v);
        binds.push({ name: v, j: at, op: false });
      } else parts.push("_");
    }
    return { i: `[${parts.join(", ")}]`, test: tests.join(" && ") };
  },

  // The end of a helper: its result, or a block if or match whose
  // branches each end in one.
  helperTail(inner) {
    // A module sees only its own names, and its helpers keep to libInt.
    const tail = this.inLib ? "plain" : this.weighted([[8, () => "plain"], [this.featureWeights.match, () => "if"], [this.featureWeights.match, () => "match"]]);
    const flags = { inHelper: true, inLoop: false };
    const branch = (depth, js) => {
      const scope = copyScopeLite(inner);
      for (let n = this.below(3); n > 0; n--) this.statement(scope, depth, flags);
      const e = this.int(scope, 2);
      this.line(depth, e.i, `return ${e.j};${js}`);
    };
    if (tail === "plain") {
      const r = this.int(inner, 3);
      this.line(1, r.i, `return ${r.j};`);
    } else if (tail === "if") {
      const c = this.bool(inner, 2);
      this.line(1, `if ${c.i}`, `if (${c.j}) {`);
      branch(2, "");
      this.line(1, "else", "} else {");
      branch(2, " }");
    } else {
      const x = this.int(inner, 2);
      const t = this.fresh("t");
      this.line(1, `match ${x.i}`, `{ const ${t} = ${x.j};`);
      for (let n = 1 + this.below(3); n > 0; n--) {
        const lo = this.below(10) - 3;
        const range = this.chance(0.5);
        const hi = lo + 1 + this.below(5);
        this.line(2, range ? `${lo}..${hi}` : String(lo), range ? `if (${t} >= ${lo} && ${t} < ${hi}) {` : `if (${t} === ${lo}) {`);
        branch(3, " }");
      }
      this.line(2, "_", "{");
      branch(3, " } }");
    }
  },

  // A Bytes built from pushes of each kind, maybe joined with another,
  // then read back as a number: its length, a checksum, or one byte.
  bytesStatement(scope, depth, flags) {
    const fill = (b) => {
      // Edges of LEB128's byte counts, where an off-by-one would show.
      const EDGES = [63, 64, -64, -65, 127, 128, 16383, 16384, -8192, -8193, 2147483647];
      for (let n = 1 + this.below(4); n > 0; n--) {
        const edge = this.chance(0.3) ? this.pick([...EDGES, "min"]) : null;
        const x = edge === "min" ? { i: "(-2147483647 - 1)", j: "(-2147483648)" } : edge !== null ? { i: `(${edge})`, j: `(${edge})` } : this.int(scope, 2);
        const [m, j] = this.pick([
          ["push", `[(${x.j}) & 255]`],
          ["push_uleb", `bUleb(${x.j})`],
          ["push_sleb", `bSleb(${x.j})`],
          ["push_u16_le", `bLe(${x.j}, 2)`],
          ["push_u32_le", `bLe(${x.j}, 4)`],
          ["push_utf8", null],
        ]);
        if (m === "push_utf8") this.line(depth, `${b}.push_utf8(str(${x.i}))`, `${b}.push(...new TextEncoder().encode(String(${x.j})));`);
        else this.line(depth, `${b}.${m}(${x.i})`, `${b}.push(...${j});`);
      }
    };
    const b = this.fresh("b");
    this.line(depth, `let ${b} = Bytes()`, `const ${b} = [];`);
    fill(b);
    if (this.chance(0.4)) {
      const c = this.fresh("b");
      this.line(depth, `let ${c} = Bytes()`, `const ${c} = [];`);
      fill(c);
      this.line(depth, `${b}.push_bytes(${c})`, `${b}.push(...${c});`);
      if (this.chance(0.5)) fill(b);
    }
    const v = this.fresh("bv");
    const form = this.below(4);
    if (form === 0) {
      this.line(depth, `let ${v} = ${b}.len`, `let ${v} = ${b}.length;`);
    } else if (form === 1) {
      const x = this.fresh("x");
      this.line(depth, `mut ${v} = 0`, `let ${v} = 0;`);
      this.line(depth, `for ${x} in ${b}`, `for (const ${x} of ${b}) {`);
      this.line(depth + 1, `${v} = ${v} * 31 + ${x}`, `${v} = (Math.imul(${v}, 31) + ${x}) | 0; }`);
    } else if (form === 2) {
      const k = this.int(scope, 2);
      this.line(depth, `let ${v} = ${b}[(${k.i} & 0x7FFF_FFFF) % ${b}.len]`, `let ${v} = ${b}[((${k.j}) & 0x7fffffff) % ${b}.length];`);
    } else {
      // An index that may be outside: the panic message must match.
      const k = this.below(12);
      this.line(depth, `let ${v} = ${b}[${k}]`, `let ${v} = bGet(${b}, ${k});`);
    }
    scope.ints.push({ name: v, mut: false });
    if (!flags.inHelper && this.chance(0.3)) this.line(depth, `print(${b})`, `print(showBytes(${b}));`);
    return true;
  },

  // Names: interning whole strings and parts of a fixed text, then a
  // number, a lookup, or a name's length read back.
  namesStatement(scope, depth) {
    const TEXT = "ab ba abc b a";
    const nm = this.fresh("nm");
    this.line(depth, `let ${nm} = Names()`, `const ${nm} = { m: new Map(), a: [] };`);
    const ids = [];
    for (let n = 2 + this.below(5); n > 0; n--) {
      const id = this.fresh("id");
      if (this.chance(0.5)) {
        const x = this.int(scope, 2);
        this.line(depth, `let ${id} = ${nm}.intern(str(${x.i} & 7))`, `const ${id} = nIntern(${nm}, String(${x.j} & 7));`);
      } else {
        const start = this.below(TEXT.length + 1);
        const end = Math.min(TEXT.length, start + this.below(4));
        this.line(depth, `let ${id} = ${nm}.intern_part("${TEXT}", ${start}, ${end})`, `const ${id} = nIntern(${nm}, "${TEXT}".slice(${start}, ${end}));`);
      }
      ids.push(id);
    }
    const v = this.fresh("nv");
    const form = this.below(4);
    if (form === 0) {
      this.line(depth, `let ${v} = ${ids.join(" * 7 + ")}`, `const ${v} = ${ids.join(" * 7 + ")};`);
    } else if (form === 1) {
      const x = this.int(scope, 2);
      this.line(depth, `let ${v} = ${nm}.find(str(${x.i} & 7)).unwrap_or(-1)`, `const ${v} = ${nm}.m.has(String(${x.j} & 7)) ? ${nm}.m.get(String(${x.j} & 7)) : -1;`);
    } else if (form === 2) {
      this.line(depth, `let ${v} = ${nm}.len`, `const ${v} = ${nm}.a.length;`);
    } else {
      const k = this.int(scope, 2);
      this.line(depth, `let ${v} = ${nm}[(${k.i} & 0x7FFF_FFFF) % ${nm}.len].len`, `const ${v} = ${nm}.a[((${k.j}) & 0x7fffffff) % ${nm}.a.length].length;`);
    }
    scope.ints.push({ name: v, mut: false });
    return true;
  },

  // Tuples as values: in a List, as Map keys, matched, and compared whole.
  tupleValueStatement(scope, depth, flags) {
    if (flags.inHelper) return false;
    const pair = (mask = -1) => {
      const [x, y] = [this.int(scope, 2), this.int(scope, 2)];
      const m = (e) => (mask < 0 ? e : `(${e}) & ${mask}`);
      return { i: `(${m(x.i)}, ${m(y.i)})`, j: `[${m(x.j)}, ${m(y.j)}]` };
    };
    const form = this.below(6);
    if (form === 5) {
      // let with nested tuple and struct patterns.
      const [x, y, z, w] = [this.int(scope, 2), this.int(scope, 2), this.int(scope, 2), this.int(scope, 2)];
      const [a, b, c] = ["da", "db", "dc"].map((n) => this.fresh(n));
      const skip = this.chance(0.5);
      this.line(depth, `let ((${a}, ${b}), P(${c}, ${skip ? "_" : this.fresh("dd")})) = ((${x.i}, ${y.i}), P(${z.i}, ${w.i}))`, `{ const ${a} = ${x.j}, ${b} = ${y.j}, ${c} = ${z.j}; ${w.j};`);
      this.line(depth, `print(${a} * 3 + ${b} - ${c})`, `print((Math.imul(${a}, 3) + ${b} - ${c}) | 0); }`);
      return true;
    }
    if (form === 4) {
      // zip and enumerate, taken apart by for (a, b) in ...
      const list = () => Array.from({ length: this.below(5) }, () => this.int(scope, 2));
      const [za, zb, acc, a, b, i] = ["za", "zb", "acc", "a", "b", "i"].map((n) => this.fresh(n));
      const [xs, ys] = [list(), list()];
      const kind = this.below(3);
      const typed = (items) => (items.length ? `[${items.map((e) => e.i).join(", ")}].to_list()` : "List[i32]()");
      this.line(depth, `let ${za} = ${typed(xs)}`, `{ const ${za} = [${xs.map((e) => e.j).join(", ")}];`);
      this.line(depth, `let ${zb} = ${typed(ys)}`, `const ${zb} = [${ys.map((e) => e.j).join(", ")}];`);
      this.line(depth, `mut ${acc} = 0`, `let ${acc} = 0;`);
      if (kind === 0) {
        this.line(depth, `for (${a}, ${b}) in ${za}.zip(${zb})`, `for (let ${i} = 0; ${i} < Math.min(${za}.length, ${zb}.length); ${i}++) { const ${a} = ${za}[${i}], ${b} = ${zb}[${i}];`);
        this.line(depth + 1, `${acc} = ${acc} * 3 + (${a} ^ ${b})`, `${acc} = (Math.imul(${acc}, 3) + (${a} ^ ${b})) | 0; }`);
      } else if (kind === 1) {
        this.line(depth, `for (${i}, ${a}) in ${za}.enumerate()`, `for (let ${i} = 0; ${i} < ${za}.length; ${i}++) { const ${a} = ${za}[${i}];`);
        this.line(depth + 1, `${acc} = ${acc} * 5 + ${a} - ${i}`, `${acc} = (Math.imul(${acc}, 5) + ${a} - ${i}) | 0; }`);
      } else {
        this.line(depth, `for ${i}, (${a}, ${b}) in ${za}.zip(${zb})`, `for (let ${i} = 0; ${i} < Math.min(${za}.length, ${zb}.length); ${i}++) { const ${a} = ${za}[${i}], ${b} = ${zb}[${i}];`);
        this.line(depth + 1, `${acc} = ${acc} * 7 + ${i} * (${a} - ${b})`, `${acc} = (Math.imul(${acc}, 7) + Math.imul(${i}, (${a} - ${b}) | 0)) | 0; }`);
      }
      this.line(depth, `print(${acc})`, `print(${acc}); }`);
      return true;
    }
    if (form === 0) {
      const xs = this.fresh("pl");
      const items = Array.from({ length: 1 + this.below(4) }, () => pair(this.chance(0.5) ? 3 : -1));
      this.line(depth, `mut ${xs} = [${items.map((p) => p.i).join(", ")}].to_list()`, `const ${xs} = [${items.map((p) => p.j).join(", ")}];`);
      if (this.chance(0.5)) {
        const p = pair();
        this.line(depth, `${xs}.push(${p.i})`, `${xs}.push(${p.j});`);
      }
      if (this.chance(0.6)) this.line(depth, `${xs}.sort()`, `${xs}.sort(pairCmp);`);
      const show = this.below(4);
      if (show === 0) this.line(depth, `print(${xs})`, `print(showList(${xs}.map(showTuple)));`);
      else if (show === 1) {
        const p = pair(3);
        this.line(depth, `print(${xs}.contains(${p.i}))`, `print(((p) => ${xs}.some((q) => pairCmp(p, q) === 0))(${p.j}));`);
      } else if (show === 2) {
        const e = this.int(scope, 2);
        const k = this.below(2);
        this.line(depth, `print(${xs}[(${e.i} & 1023) % ${xs}.len].${k})`, `print(${xs}[(${e.j} & 1023) % ${xs}.length][${k}]);`);
      } else if (this.chance(0.6)) {
        // A lambda that takes each pair apart.
        const [a, b] = [this.fresh("a"), this.fresh("b")];
        const e = this.int({ ...scope, ints: [...scope.ints, { name: a, mut: false }, { name: b, mut: false }] }, 2);
        const block = this.chance(0.3);
        const names = this.chance(0.3) ? [a, "_"] : [a, b];
        const body = names[1] === "_" ? { i: `${a} * 3`, j: `Math.imul(${a}, 3)` } : e;
        this.line(depth, `print(${xs}.map(fn((${names.join(", ")}))${block ? " -> i32" : ` => ${body.i}).sum())`}`, `print(${xs}.map(([${a}, ${b}]) => ${body.j}).reduce((s, x) => (s + x) | 0, 0));`);
        if (block) {
          this.line(depth + 1, body.i, null);
          this.line(depth, `).sum())`, null);
        }
      } else {
        const q = this.fresh("q");
        this.line(depth, `print(${xs}.map(fn(${q}) => ${q}.0 ^ ${q}.1).sum())`, `print(${xs}.reduce((s, ${q}) => (s + (${q}[0] ^ ${q}[1])) | 0, 0));`);
      }
      return true;
    }
    if (form === 1) {
      const m = this.fresh("pm");
      this.line(depth, `mut ${m} = Map[(i32, i32), i32]()`, `const ${m} = new Map();`);
      for (let n = 1 + this.below(4); n > 0; n--) {
        const p = pair(3);
        const v = this.int(scope, 2);
        this.line(depth, `${m}[${p.i}] = ${v.i}`, `${m}.set(pairKey(...${p.j}), ${v.j});`);
      }
      const q = pair(3);
      this.line(depth, `print(${m}.len + ${m}.get_or(${q.i}, -1))`, `print((${m}.size + mgetor(${m}, pairKey(...${q.j}), -1)) | 0);`);
      return true;
    }
    if (form === 2) {
      // A match on a pair of small numbers: literals, _, names with a guard.
      const p = pair(3);
      const t = this.fresh("mt");
      this.line(depth, `match ${p.i}`, `{ const ${t} = ${p.j};`);
      const lit = () => this.below(4);
      for (let n = 1 + this.below(3); n > 0; n--) {
        const v = this.int(scope, 2);
        const kind = this.below(4);
        if (kind === 0) {
          const [a, b] = [lit(), lit()];
          this.line(depth + 1, `(${a}, ${b}) => print(${v.i})`, `if (${t}[0] === ${a} && ${t}[1] === ${b}) { print(${v.j}); } else`);
        } else if (kind === 1) {
          const a = lit();
          this.line(depth + 1, `(${a}, _) => print(${v.i})`, `if (${t}[0] === ${a}) { print(${v.j}); } else`);
        } else if (kind === 2) {
          const b = lit();
          this.line(depth + 1, `(_, ${b}) => print(${v.i})`, `if (${t}[1] === ${b}) { print(${v.j}); } else`);
        } else {
          const [a, b] = [this.fresh("a"), this.fresh("b")];
          this.line(depth + 1, `(${a}, ${b}) if ${a} < ${b} => print(${a} * 4 + ${b})`, `if (${t}[0] < ${t}[1]) { print((${t}[0] * 4 + ${t}[1]) | 0); } else`);
        }
      }
      const v = this.int(scope, 2);
      this.line(depth + 1, `_ => print(${v.i})`, `{ print(${v.j}); } }`);
      return true;
    }
    const [p, q] = [pair(this.chance(0.5) ? 1 : -1), pair(this.chance(0.5) ? 1 : -1)];
    const op = this.pick(["==", "!=", "<", "<=", ">", ">="]);
    const jsOp = op === "==" ? "===" : op === "!=" ? "!==" : op;
    this.line(depth, `print(${p.i} ${op} ${q.i})`, `print(pairCmp(${p.j}, ${q.j}) ${jsOp} 0);`);
    return true;
  },

  // A Map with tuples of plain names for keys, and functions called through
  // an index: both are names in brackets, which could also be types.
  tableStatement(scope, depth) {
    const [g, fs, x, y, s, n] = ["tg", "tf", "tx", "ty", "ts", "tn"].map((p) => this.fresh(p));
    const inner = copyScopeLite(scope);
    inner.ints = [...inner.ints, { name: x, mut: false }];
    const e = () => this.int(inner, 1);
    const [one, two] = [0, 1].map(() => this.int(lambdaScope(scope, [n]), 1));
    const seed = this.int(scope, 1);
    this.line(depth, `let ${g} = Map[(i32, i32), i32](), ${fs} = [fn(${n}: i32) => ${one.i}, fn(${n}: i32) => ${two.i}]`, `const ${g} = new Map(), ${fs} = [(${n}) => ${one.j}, (${n}) => ${two.j}];`);
    this.line(depth, `mut ${s} = ${seed.i}`, `let ${s} = ${seed.j};`);
    this.line(depth, `for ${x} in 0..3`, `for (let ${x} = 0; ${x} < 3; ${x}++) {`);
    const at = e();
    inner.ints.push({ name: y, mut: false });
    this.line(depth + 1, `let ${y} = ${at.i} & 1`, `const ${y} = ${at.j} & 1;`);
    const first = e();
    this.line(depth + 1, `${g}[(${x}, ${y})] = ${first.i}`, `${g}.set(${x} + "," + ${y}, ${first.j});`);
    const own = `${g}[(${x}, ${y})]`;
    const ownJs = `${g}.get(${x} + "," + ${y})`;
    for (let i = 1 + this.below(3); i > 0; i--) {
      const v = e();
      const form = this.below(6);
      if (form === 0) this.line(depth + 1, `${own} += ${v.i}`, `${g}.set(${x} + "," + ${y}, (${ownJs} + ${v.j}) | 0);`);
      else if (form === 1) this.line(depth + 1, `${g}[(${y}, ${x})] = ${own} ^ ${v.i}`, `${g}.set(${y} + "," + ${x}, ${ownJs} ^ ${v.j});`);
      else if (form === 2) this.line(depth + 1, `${s} += ${fs}[${y}](${v.i})`, `${s} = (${s} + ${fs}[${y}](${v.j})) | 0;`);
      else if (form === 3) this.line(depth + 1, `${s} ^= [${x}, 7].to_list().map(fn(${n}) => ${fs}[${y}](${n} + ${x})).sum()`, `${s} = ${s} ^ ((${fs}[${y}]((${x} + ${x}) | 0) + ${fs}[${y}]((7 + ${x}) | 0)) | 0);`);
      else if (form === 4) this.line(depth + 1, `${s} -= if (${y}, ${x}) in ${g} then ${g}[(${y}, ${x})] else ${v.i}`, `${s} = (${s} - (${g}.has(${y} + "," + ${x}) ? ${g}.get(${y} + "," + ${x}) : ${v.j})) | 0;`);
      else this.line(depth + 1, `${own}++`, `${g}.set(${x} + "," + ${y}, (${ownJs} + 1) | 0);`);
    }
    this.line(depth + 1, `${s} = ${s} * 31 + ${own}`, `${s} = (Math.imul(${s}, 31) + ${ownJs}) | 0; }`);
    this.line(depth, `print("\\{${s}} \\{${g}.len}")`, `print(${s} + " " + ${g}.size);`);
    return true;
  },

  // Two variables that a loop changes every way there is: in lambdas called
  // or expanded there, in a swap, through a mut parameter, and in the
  // condition of a choice, with what the optimizer likes to move around them.
  sharedStatement(scope, depth) {
    const [a, b, s, w, up] = ["sa", "sb", "ss", "sw", "up"].map((p) => this.fresh(p));
    const inner = copyScopeLite(scope);
    inner.ints = [...inner.ints, ...[a, b, s, w].map((name) => ({ name, mut: false }))];
    const e = (d = 1) => this.int(inner, d);
    const x = this.int(scope, 2);
    const y = this.int(scope, 2);
    this.line(depth, `mut ${a} = ${x.i}, ${b} = ${y.i}, ${s} = 0, ${w} = 0`, `let ${a} = ${x.j}, ${b} = ${y.j}, ${s} = 0, ${w} = 0;`);
    const kept = this.chance(0.6);
    if (kept) {
      const k = this.fresh("k");
      const v = this.int(lambdaScope(inner, [k]), 1);
      this.line(depth, `let ${up} = fn(${k}: i32) -> i32`, `const ${up} = (${k}) => {`);
      this.line(depth + 1, `${a} = ${a} * 3 + ${k}`, `${a} = (Math.imul(${a}, 3) + ${k}) | 0;`);
      const again = this.below(6);
      if (again === 0) this.line(depth + 1, `if ${k} > 0 and ${k} < 9\n${"  ".repeat(depth + 2)}return ${up}(${k} / 2) * 5 + ${b}`, `if (${k} > 0 && ${k} < 9) return (Math.imul(${up}((${k} / 2) | 0), 5) + ${b}) | 0;`);
      if (again === 1) this.line(depth + 1, `if ${k} > 0 and ${k} < 9\n${"  ".repeat(depth + 2)}return ${up}(${k} - 1)`, `if (${k} > 0 && ${k} < 9) return ${up}(${k} - 1);`);
      this.line(depth + 1, v.i, `return ${v.j}; };`);
    }
    this.line(depth, `while ${w} < 3`, `while (${w} < 3) {`);
    this.line(depth + 1, `${w} += 1`, `${w} = (${w} + 1) | 0;`);
    const n = 2 + this.below(3);
    for (let i = 0; i < n; i++) {
      const form = this.below(7);
      const v = e();
      if (form === 0) this.line(depth + 1, `${s} = ${s} * 31 + i32(u32(${a}) % 1000)`, `${s} = (Math.imul(${s}, 31) + ((${a} >>> 0) % 1000)) | 0;`);
      else if (form === 1) this.line(depth + 1, `${s} = ${s} ^ i32(f64(${a}) / 4.0)`, `${s} = ${s} ^ Math.trunc(${a} / 4);`);
      else if (form === 2) this.line(depth + 1, `(${a}, ${b}) = (${b}, ${a} + ${v.i})`, `[${a}, ${b}] = [${b}, (${a} + ${v.j}) | 0];`);
      else if (form === 3) {
        const k = this.fresh("k");
        this.line(depth + 1, `[1, ${v.i}].to_list().each(fn(${k})`, `for (const ${k} of [1, ${v.j}]) {`);
        this.line(depth + 2, `${b} += ${k} ^ ${a}`, `${b} = (${b} + (${k} ^ ${a})) | 0; }`);
        this.line(depth + 1, ")", "");
      } else if (form === 4) this.line(depth + 1, `${s} += asked(mut ${a}, fn() => ${a} + ${b}, ${v.i})`, `{ const [r, x] = asked(${a}, () => (${a} + ${b}) | 0, ${v.j}); ${a} = x; ${s} = (${s} + r) | 0; }`);
      else if (kept && form === 5) this.line(depth + 1, `${s} += if ${up}(${v.i}) > ${b} then ${a} else ${b} - ${a}`, `${s} = (${s} + (${up}(${v.j}) > ${b} ? ${a} : (${b} - ${a}) | 0)) | 0;`);
      else if (kept) this.line(depth + 1, `${b} ^= select(${up}(${v.i}) > 0, ${a}, ${s})`, `{ const c = ${up}(${v.j}) > 0; ${b} = ${b} ^ (c ? ${a} : ${s}); }`);
      else this.line(depth + 1, `${a} -= ${v.i}`, `${a} = (${a} - ${v.j}) | 0;`);
    }
    this.line(depth, "", "}");
    this.indy.pop();
    this.line(depth, `print("\\{${s}} \\{${a}} \\{${b}}")`, `print(${s} + " " + ${a} + " " + ${b});`);
    return true;
  },

  // A statement from the features above.
  featureStatement(scope, depth, flags) {
    const W = this.featureWeights;
    const nest = depth < 3;
    const muts = scope.ints.filter((v) => v.mut);
    const done = this.weighted([
      [W.match * 3, () => this.matchLet(scope, depth, flags)],
      [W.match, () => this.ifLet(scope, depth, flags)],
      [nest ? W.shared * 2 : 0, () => this.sharedStatement(scope, depth)],
      [nest ? W.tables * 2 : 0, () => this.tableStatement(scope, depth)],
      [nest ? W.enums : 0, () => {
        // A statement match over a plain enum; arms may be missing.
        const x = this.int(scope, 2);
        const c = this.fresh("c");
        const order = [0, 1, 2].sort(() => this.random() - 0.5);
        const groups = [];
        while (order.length) groups.push(order.splice(0, 1 + this.below(2)));
        if (this.chance(0.3)) groups.pop();
        const wild = this.chance(0.3);
        const arms = groups.map((g) => [g.map((k) => helpersColorName(k)).join(", "), g.map((k) => `${c} === ${k}`).join(" || ")]);
        if (wild) arms.push(["_", "true"]);
        const lines = [];
        for (const [pat, test] of arms) {
          const e = this.int(scope, 2);
          const fx = this.effect(scope, flags, e);
          if (fx) lines.push([pat, test, fx]);
        }
        if (!lines.length) return false;
        this.line(depth, `match color(${x.i})`, `{ const ${c} = color(${x.j});`);
        lines.forEach(([pat, test, fx], k) => this.line(depth + 1, `${pat} => ${fx.i}`, `${k ? "else " : ""}if (${test}) { ${fx.j} }${k === lines.length - 1 ? " }" : ""}`));
        return true;
      }],
      [W.tuples * 2, () => {
        const form = this.below(4);
        if (form === 0) {
          const q = this.fresh("q");
          const r = this.fresh("r");
          const x = this.int(scope, 2);
          const y = this.int(scope, 2);
          const skip = this.chance(0.2);
          this.line(depth, `let (${q}, ${skip ? "_" : r}) = divmod(${x.i}, (${y.i} & 7) + 1)`, `const [${q}, ${r}] = divmod(${x.j}, (${y.j} & 7) + 1);`);
          scope.ints.push({ name: q, mut: false });
          if (!skip) scope.ints.push({ name: r, mut: false });
          return true;
        }
        if (form === 1 || !scope.tuples.length) {
          const t = this.fresh("tu");
          const n = 2 + this.below(2);
          const items = Array.from({ length: n }, () => this.int(scope, 2));
          this.line(depth, `mut ${t} = (${items.map((x) => x.i).join(", ")})`, `const ${t} = [${items.map((x) => x.j).join(", ")}];`);
          scope.tuples.push({ name: t, n, mut: true });
          return true;
        }
        if (form === 2) {
          const t = this.pick(scope.tuples);
          const k = this.below(t.n);
          const e = this.int(scope, 2);
          const op = this.pick(["=", "+=", "^="]);
          this.line(depth, `${t.name}.${k} ${op} ${e.i}`, `${t.name}[${k}] = ${op === "=" ? e.j : `(${t.name}[${k}] ${op[0]} ${e.j}) | 0`};`);
          return true;
        }
        if (muts.length >= 2) {
          // Both right-hand values are computed before either is stored.
          const [a, b] = [this.pick(muts), this.pick(muts)];
          if (a === b) return false;
          if (this.chance(0.5)) this.line(depth, `(${a.name}, ${b.name}) = (${b.name}, ${a.name})`, `;[${a.name}, ${b.name}] = [${b.name}, ${a.name}];`);
          else {
            const x = this.int(scope, 2);
            const y = this.int(scope, 2);
            this.line(depth, `(${a.name}, ${b.name}) = (${x.i}, ${y.i})`, `;[${a.name}, ${b.name}] = [${x.j}, ${y.j}];`);
          }
          return true;
        }
        if (flags.inHelper) return false;
        const t = this.pick(scope.tuples);
        this.line(depth, `print(${t.name})`, `print(showTuple(${t.name}));`);
        return true;
      }],
      [nest ? W.tuples * 2 : 0, () => this.tupleValueStatement(scope, depth, flags)],
      [W.enums, () => {
        const o = this.fresh("op");
        const e = this.opExpr(scope, 3);
        this.line(depth, `let ${o} = ${e.i}`, `const ${o} = ${e.j};`);
        scope.ops.push(o);
        if (!flags.inHelper) {
          if (this.chance(0.5)) this.line(depth, `print(${o})`, `print(showOp(${o}));`);
          else this.line(depth, `print(str(${o}).len + eval(${o}))`, `print((showOp(${o}).length + evalOp(${o})) | 0);`);
        }
        return true;
      }],
      [nest ? W.enums : 0, () => {
        // A generic enum, and a match with a guard over it.
        const e = this.fresh("ei");
        const c = this.bool(scope, 2);
        const x = this.int(scope, 2);
        const b = this.bool(scope, 2);
        this.line(depth, `let ${e}: Either[i32, bool] = if ${c.i} then Either.Left(${x.i}) else Either.Right(${b.i})`, `const ${e} = ${c.j} ? { l: true, v: ${x.j} } : { l: false, v: ${b.j} };`);
        const n = this.fresh("n");
        const f = this.fresh("f");
        const g = this.bool(lambdaScope(scope, [n]), 1);
        const arms = [
          [`Left(${n}) if ${g.i}`, `${e}.l && ((${n}) => ${g.j})(${e}.v)`, this.int({ ...scope, ints: [...scope.ints, { name: n, mut: false }] }, 2), n],
          [`Left(${n})`, `${e}.l`, this.int({ ...scope, ints: [...scope.ints, { name: n, mut: false }] }, 2), n],
          [`Right(${f})`, "true", this.int(scope, 2), null],
        ];
        const lines = arms.map(([p, test, v, bound]) => [p, test, this.effect(scope, flags, v), bound]).filter((a) => a[2]);
        if (lines.length < 3) return false;
        this.line(depth, `match ${e}`, "{");
        lines.forEach(([p, test, fx, bound], k) =>
          this.line(depth + 1, `${p} => ${fx.i}`, `${k ? "else " : ""}if (${test}) { ${bound ? `const ${bound} = ${e}.v; ` : ""}${fx.j} }${k === 2 ? " }" : ""}`),
        );
        if (!flags.inHelper && this.chance(0.5)) this.line(depth, `print(${e})`, `print(showEither(${e}));`);
        return true;
      }],
      [scope.pushable.length ? W.lists * 3 : 0, () => this.listStatement(scope, depth, flags)],
      [W.sets * 2, () => this.setStatement(scope, depth, flags)],
      [W.lists * 2, () => this.bytesStatement(scope, depth, flags)],
      [W.lists, () => this.namesStatement(scope, depth)],
      [nest && scope.pushable.length ? W.lists : 0, () => {
        // while let over a List that loses a value each time round.
        const xs = this.pick(scope.pushable);
        const v = this.fresh("wv");
        const [li, lj] = this.lambdaBool(scope, 1);
        this.line(depth, `while let Some(${v}) = ${xs}.find(${li})`, `for (;;) { const ${v} = ${xs}.find(${lj}); if (${v} === undefined) break;`);
        this.line(depth + 1, `${xs}.remove(${xs}.index_of(${v}))`, `${xs}.splice(${xs}.indexOf(${v}), 1);`);
        const inner = { ...copyScopeLite(scope), pushable: scope.pushable.filter((p) => p !== xs) };
        inner.ints.push({ name: v, mut: false });
        this.block(inner, depth + 1, 1 + this.below(2), { ...flags, inLoop: true });
        this.line(depth, "", "}");
        this.indy.pop();
        return true;
      }],
      [W.catch * 2, () => this.catchStatement(scope, depth, flags)],
      [nest ? W.options * 3 : 0, () => this.missingStatement(scope, depth, flags)],
      [W.enums * 2, () => this.structStatement(scope, depth, flags)],
      [W.enums, () => {
        // Sorting through V's cmp, which puts the largest first.
        if (!scope.lists.length) return false;
        const xs = this.pick(scope.lists);
        const vs = this.fresh("vs");
        const x = this.fresh("x");
        this.line(depth, `mut ${vs} = ${xs}.map(fn(${x}) => V(${x} & 15))`, `const ${vs} = ${xs}.map((${x}) => ${x} & 15);`);
        this.line(depth, `${vs}.sort()`, `${vs}.sort((a, b) => b - a);`);
        if (flags.inHelper) return true;
        if (this.chance(0.5)) this.line(depth, `print(${vs}.map(fn(${x}) => ${x}.k))`, `print(showList(${vs}));`);
        else this.line(depth, `print(total(${vs}))`, `print(total(${vs}));`);
        return true;
      }],
      [flags.inHelper ? 0 : W.options + W.catch, () => {
        // Printing an Option, a Result, a Map or a caught panic whole.
        const form = this.below(4);
        if (form === 0 && this.maybes.length) {
          const m = this.pick(this.maybes);
          const x = this.int(scope, 2);
          this.line(depth, `print(${m}(${x.i}))`, `print(showOpt(${m}(${x.j})));`);
        } else if (form === 1) {
          const x = this.int(scope, 2);
          const y = this.int(scope, 2);
          this.line(depth, `print(both(${x.i}, ${y.i}))`, `print(((r) => (r.ok ? "Ok(" + r.v + ")" : "Err(" + r.e + ")"))(both(${x.j}, ${y.j})));`);
        } else if (form === 2 && scope.maps.length) {
          const m = this.pick(scope.maps);
          this.line(depth, `print(${m})`, `print(showMap(${m}));`);
        } else {
          const e = this.panickyInt(lambdaScope(scope, []), 2);
          this.line(depth, `print(catch_panic(fn() => ${e.i}))`, `print(showRes(catchP(() => ${e.j})));`);
        }
        return true;
      }],
    ]);
    // A choice that found nothing to do writes an ordinary statement.
    if (done === false) this.statement(scope, depth, { ...flags, noFeature: true });
  },

  // Tests for null that narrow what they test, and if let with a condition.
  missingStatement(scope, depth, flags) {
    if (!this.maybes.length) return false;
    const m = this.pick(this.maybes);
    const e = this.int(scope, 2);
    const n = this.fresh("mb");
    const form = this.below(7);
    // A break or continue in these bodies would skip what ends the loop.
    const calm = { ...flags, inLoop: false, labels: [] };
    const withInt = (name) => {
      const inner = copyScopeLite(scope);
      inner.ints = [...inner.ints, { name, mut: false }];
      return inner;
    };
    const close = () => {
      this.line(depth, "", "}");
      this.indy.pop();
    };
    if (form === 0) {
      // if let x = e and condition, with an else.
      const c = this.bool(withInt(n), 1);
      const t = this.fresh("t");
      this.line(depth, `if let ${n} = ${m}(${e.i}) and (${c.i})`, `{ const ${n} = ${m}(${e.j}); if (${n} !== null && (${c.j})) {`);
      this.block(withInt(n), depth + 1, 1 + this.below(2), flags);
      this.line(depth, "else", "} else {");
      this.block(copyScopeLite(scope), depth + 1, 1, flags);
      this.line(depth, `let ${t} = if let ${n} = ${m}(${e.i}) and (${c.i}) then ${n} else 7`, `}} const ${t} = ((${n}) => (${n} !== null && (${c.j}) ? ${n} : 7))(${m}(${e.j}));`);
      scope.ints.push({ name: t, mut: false });
      return true;
    }
    if (form === 6) {
      // ?? that leaves, inside a loop so that there is something to leave.
      const i = this.fresh("i");
      const sum = this.fresh("s");
      const word = this.pick(["break", "continue"]);
      const arg = this.int(withInt(i), 1);
      const inner = withInt(i);
      inner.ints.push({ name: n, mut: false });
      const more = this.int(inner, 2);
      const test = this.bool(inner, 1);
      this.line(depth, `mut ${sum} = 0`, `let ${sum} = 0;`);
      this.line(depth, `for ${i} in 0..5`, `for (let ${i} = 0; ${i} < 5; ${i}++) {`);
      this.line(depth + 1, `let ${n} = ${m}(${arg.i}) ?? ${word}`, `const ${n} = ${m}(${arg.j}); if (${n} === null) ${word};`);
      this.line(depth + 1, `${sum} += if ${test.i} then ${word} else ${more.i}`, `if (${test.j}) ${word}; ${sum} = (${sum} + ${more.j}) | 0;`);
      close();
      scope.ints.push({ name: sum, mut: false });
      return true;
    }
    if (form === 5) {
      // Two lets and a test, in one condition; then the same as a value.
      const o = this.fresh("mb");
      const second = this.int(withInt(n), 1);
      const both = withInt(n);
      both.ints.push({ name: o, mut: false });
      const c = this.bool(both, 1);
      const before = this.bool(scope, 1);
      const t = this.fresh("t");
      const head = `(${before.i}) and let ${n} = ${m}(${e.i}) and let ${o} = ${m}(${second.i}) and (${c.i})`;
      const test = `(${before.j}) && (${n} = ${m}(${e.j})) !== null && (${o} = ${m}(${second.j})) !== null && (${c.j})`;
      this.line(depth, `if ${head}`, `{ let ${n}, ${o}; if (${test}) {`);
      this.block(both, depth + 1, 1 + this.below(2), flags);
      this.line(depth, "else", "} else {");
      this.block(copyScopeLite(scope), depth + 1, 1, flags);
      this.line(depth, `let ${t} = if ${head} then ${n} ^ ${o} else 7`, `}} const ${t} = (() => { let ${n}, ${o}; return ${test} ? ${n} ^ ${o} : 7; })();`);
      scope.ints.push({ name: t, mut: false });
      return true;
    }
    if (form === 1) {
      // A let that is there inside the if, for lambdas too.
      const op = this.pick(["", " and", " or"]);
      const c = this.bool(op === " and" ? withInt(n) : scope, 1);
      this.line(depth, `let ${n} = ${m}(${e.i})`, `const ${n} = ${m}(${e.j});`);
      if (op === " or") this.line(depth, `if not (${n} == null or (${c.i}))`, `if (!(${n} === null || (${c.j}))) {`);
      else if (op) this.line(depth, `if ${n} != null and (${c.i})`, `if (${n} !== null && (${c.j})) {`);
      else this.line(depth, `if ${n} != null`, `if (${n} !== null) {`);
      this.block(withInt(n), depth + 1, 1 + this.below(2), flags);
      close();
      return true;
    }
    if (form === 2) {
      // A mut that is there until it gets a new value.
      const v = this.fresh("v");
      const s = this.fresh("s");
      const y = this.int(scope, 1);
      const last = this.chance(0.5) ? "null" : `${m}(${y.i})`;
      this.line(depth, `mut ${n} = ${m}(${e.i})`, `let ${n} = ${m}(${e.j});`);
      this.line(depth, `mut ${s} = 0`, `let ${s} = 0;`);
      this.line(depth, `if ${n} != null`, `if (${n} !== null) {`);
      this.line(depth + 1, `let ${v} = ${n} ^ 3`, `const ${v} = ${n} ^ 3;`);
      this.block(withInt(v), depth + 1, 1, flags);
      this.line(depth + 1, `${s} = ${n} + ${v}`, `${s} = (${n} + ${v}) | 0;`);
      this.line(depth + 1, `${n} = ${last}`, `${n} = ${last === "null" ? last : `${m}(${y.j})`};`);
      this.line(depth + 1, `${s} += ${n} ?? 5`, `${s} = (${s} + orElse(${n}, 5)) | 0;`);
      close();
      scope.ints.push({ name: s, mut: false });
      return true;
    }
    if (form === 3) {
      // while n != null, counting down or along a chain.
      const s = this.fresh("s");
      const v = this.fresh("v");
      const along = this.chance(0.5);
      this.line(depth, `mut ${s} = 0`, `let ${s} = 0;`);
      if (along) this.line(depth, `mut ${n} = linked((${e.i}) & 3)`, `let ${n} = linked((${e.j}) & 3);`);
      else this.line(depth, `mut ${n}: i32? = (${e.i}) & 3`, `let ${n} = (${e.j}) & 3;`);
      this.line(depth, `while ${n} != null`, `while (${n} !== null) {`);
      this.line(depth + 1, `let ${v} = ${n}${along ? ".v" : ""}`, `const ${v} = ${n}${along ? ".v" : ""};`);
      this.block(withInt(v), depth + 1, 1 + this.below(2), calm);
      this.line(depth + 1, `${s} += ${n}${along ? ".v" : ""}`, `${s} = (${s} + ${n}${along ? ".v" : ""}) | 0;`);
      if (along) this.line(depth + 1, `${n} = ${n}.next`, `${n} = ${n}.next;`);
      else this.line(depth + 1, `${n} = if ${n} > 0 then ${n} - 1 else null`, `${n} = ${n} > 0 ? ${n} - 1 : null;`);
      close();
      scope.ints.push({ name: s, mut: false });
      return true;
    }
    // Past `if n == null` that goes on with the loop.
    const i = this.fresh("i");
    this.line(depth, `for ${i} in 0..3`, `for (let ${i} = 0; ${i} < 3; ${i}++) {`);
    this.line(depth + 1, `let ${n} = ${m}(${i} + (${e.i}))`, `const ${n} = ${m}((${i} + (${e.j})) | 0);`);
    this.line(depth + 1, `if ${n} == null`, `if (${n} === null)`);
    this.line(depth + 2, "continue", "continue;");
    this.block(withInt(n), depth + 1, 1 + this.below(2), { ...flags, inLoop: true });
    close();
    return true;
  },

  // Values of an interface type, structs printed whole, a type's own
  // iterator, copies, groups, and tuples that may be missing.
  structStatement(scope, depth, flags) {
    const form = this.below(6);
    const e = this.int(scope, 2);
    const f = this.int(scope, 2);
    if (form === 0) {
      const xs = this.fresh("ss");
      const s = this.fresh("s");
      const x = this.fresh("x");
      this.line(depth, `let ${xs}: List[Score] = [V(${e.i}), W(${f.i}, "ab"), V(3)]`, `const ${xs} = [Math.imul(${e.j}, 3), ((${f.j}) - 2) | 0, 9];`);
      const form2 = this.below(3);
      if (form2 === 0) this.line(depth, `let ${s} = total(${xs})`, `const ${s} = ${xs}.reduce((a, b) => (a + b) | 0, 0);`);
      else if (form2 === 1) this.line(depth, `let ${s} = ${xs}.map(fn(${x}) => ${x}.${this.chance(0.5) ? "score()" : `twice(1) - 1 - ${x}.score()`}).max()`, `const ${s} = Math.max(...${xs});`);
      else {
        const c = this.bool(scope, 1);
        this.line(depth, `let ${x}: Score = if ${c.i} then V(${f.i}) else W(${e.i}, "")`, `const ${x} = ${c.j} ? Math.imul(${f.j}, 3) : ${e.j};`);
        this.line(depth, `let ${s} = ${x}.score() ^ (${xs}[1].twice(${x}.score()) - ${xs}[1].score() - ${x}.score())`, `const ${s} = ${x} ^ ${xs}[1];`);
      }
      scope.ints.push({ name: s, mut: false });
      return true;
    }
    if (form === 1) {
      const i = this.fresh("i");
      const x = this.fresh("x");
      this.line(depth, `for ${i}, ${x} in Down((${e.i}) & 3)`, `for (let ${i} = 0, ${x} = ((${e.j}) & 3) - 1; ${x} >= 0; ${i}++, ${x}--) {`);
      const inner = copyScopeLite(scope);
      inner.ints = [...inner.ints, { name: i, mut: false }, { name: x, mut: false }];
      this.block(inner, depth + 1, 1 + this.below(2), { ...flags, inLoop: true });
      this.line(depth, "", "}");
      this.indy.pop();
      return true;
    }
    if (form === 2 && scope.lists.length) {
      const xs = this.pick(scope.lists);
      const ys = this.fresh("cp");
      this.line(depth, `let ${ys} = ${xs}.copy()`, `const ${ys} = [...${xs}];`);
      this.line(depth, `${ys}.push(${e.i})`, `${ys}.push(${e.j});`);
      scope.lists.push(ys);
      scope.pushable.push(ys);
      return true;
    }
    if (flags.inHelper) return false;
    if (form === 3 && scope.lists.length) {
      const xs = this.pick(scope.lists);
      const x = this.fresh("x");
      if (this.chance(0.5)) this.line(depth, `print(${xs}.group_by(fn(${x}) => ${x} & 3))`, `print(showMap(groupBy(${xs}, (${x}) => ${x} & 3)));`);
      else this.line(depth, `print(${xs}.to_map(fn(${x}) => (${x} & 7, ${x} ^ 1)))`, `print(showMap(new Map(${xs}.map((${x}) => [${x} & 7, ${x} ^ 1]))));`);
      return true;
    }
    if (form === 4) {
      this.line(depth, `print(part(${e.i}))`, `print(showPart(part(${e.j})));`);
      return true;
    }
    this.line(depth, `print("\\{W(${e.i}, "q")} \\{linked((${f.i}) & 3)}")`, `print("W(k: " + (${e.j}) + ", note: q) " + showLink(linked((${f.j}) & 3)));`);
    return true;
  },

  // A change to a List: pop, insert, remove, sort, reverse, an index out of
  // range, a slice of it, or a print.
  listStatement(scope, depth, flags) {
    const xs = this.pick(scope.pushable);
    const form = this.below(16);
    if (form >= 14) {
      // A lambda that changes a variable around it: in one line, or a block.
      const sum = this.fresh("sum");
      const v = this.fresh("k");
      const k = this.below(9);
      const other = this.pick(scope.lists);
      this.line(depth, `mut ${sum} = ${k}`, `let ${sum} = ${k};`);
      if (this.chance(0.6)) this.line(depth, `${other}.each(fn(${v}) => ${sum} += ${v} ^ ${k})`, `for (const ${v} of ${other}) ${sum} = (${sum} + (${v} ^ ${k})) | 0;`);
      else {
        const f = this.fresh("f");
        this.line(depth, `let ${f} = fn(${v}: i32) => ${sum} = ${sum} * 3 + ${v}`, `const ${f} = (${v}) => { ${sum} = (Math.imul(${sum}, 3) + ${v}) | 0; };`);
        this.line(depth, `${other}.each(${f})`, `for (const ${v} of ${other}) ${f}(${v});`);
        this.line(depth, `${f}(${k})`, `${f}(${k});`);
      }
      if (!flags.inHelper) this.line(depth, `print(${sum})`, `print(${sum});`);
      else this.line(depth, `${xs}.push(${sum})`, `${xs}.push(${sum});`);
    } else if (form >= 10) {
      const f = this.pick(["swap", "extend", "dedup", "sort_by_key"]);
      if (f === "swap") {
        const i = this.int(scope, 2);
        const j = this.int(scope, 2);
        this.line(depth, `${xs}.swap(${i.i} % 5, ${j.i} & 3)`, `lswap(${xs}, ${i.j} % 5, ${j.j} & 3);`);
      } else if (f === "extend") {
        const ys = this.pick(scope.lists);
        this.line(depth, `${xs}.extend(${ys})`, `ladd_all(${xs}, ${ys});`);
      } else if (f === "dedup") {
        this.line(depth, `${xs}.dedup()`, `ldedup(${xs});`);
      } else {
        const v = this.fresh("k");
        const m = this.pick([1, 3, 7]);
        const how = this.below(3);
        if (how === 0) this.line(depth, `${xs}.sort_by_key(fn(${v}) => ${v} & ${m})`, `${xs}.sort((p, q) => (p & ${m}) - (q & ${m}));`);
        else if (how === 1) this.line(depth, `${xs}.extend(${xs}.sorted_by_key(fn(${v}) => ${v} & ${m}).take(2))`, `${xs}.push(...[...${xs}].sort((p, q) => (p & ${m}) - (q & ${m})).slice(0, 2));`);
        else this.line(depth, `${xs}.extend(${xs}.sorted().reversed().take(2))`, `${xs}.push(...[...${xs}].sort((p, q) => q - p).slice(0, 2));`);
      }
      // Show what the change did.
      if (!flags.inHelper && this.chance(0.5)) this.line(depth, `print(${xs})`, `print(showList(${xs}));`);
    } else if (form === 0) {
      const v = this.fresh("pv");
      if (this.chance(0.7)) {
        this.line(depth, `let ${v} = if ${xs}.len > 0 then ${xs}.pop() else 0`, `const ${v} = ${xs}.length > 0 ? ${xs}.pop() : 0;`);
      } else this.line(depth, `let ${v} = ${xs}.pop()`, `const ${v} = lpop(${xs});`);
      scope.ints.push({ name: v, mut: false });
    } else if (form === 1) {
      const k = this.int(scope, 2);
      const e = this.int(scope, 2);
      this.line(depth, `${xs}.insert(${k.i} % (${xs}.len + 1), ${e.i})`, `linsert(${xs}, ${k.j} % (${xs}.length + 1), ${e.j});`);
    } else if (form === 2) {
      const k = this.int(scope, 2);
      const v = this.fresh("rv");
      if (this.chance(0.3)) this.line(depth, `let ${v} = ${xs}.remove(${k.i} & 7)`, `const ${v} = lremove(${xs}, ${k.j} & 7);`);
      else this.line(depth, `let ${v} = ${xs}.remove((${k.i} & 1023) % max(${xs}.len, 1))`, `const ${v} = lremove(${xs}, (${k.j} & 1023) % Math.max(${xs}.length, 1));`);
      scope.ints.push({ name: v, mut: false });
    } else if (form === 3) {
      this.line(depth, `${xs}.sort()`, `${xs}.sort((a, b) => a - b);`);
    } else if (form === 4) {
      this.line(depth, `${xs}.reverse()`, `${xs}.reverse();`);
    } else if (form === 5) {
      // sort_by with a key, so the order is the same whatever the algorithm; equal keys keep their order.
      const a = this.fresh("a");
      const b = this.fresh("b");
      const c = this.pick([0, 5, 255, -1]);
      const m = this.pick([3, 7, 15, 255]);
      this.line(depth, `${xs}.sort_by(fn(${a}, ${b}) => ((${a} ^ ${c}) & ${m}) < ((${b} ^ ${c}) & ${m}))`, `${xs}.sort((p, q) => ((p ^ ${c}) & ${m}) - ((q ^ ${c}) & ${m}));`);
    } else if (form === 6) {
      const k = this.int(scope, 2);
      const e = this.int(scope, 2);
      this.line(depth, `${xs}[${k.i} % 9] = ${e.i}`, `lset(${xs}, ${k.j} % 9, ${e.j});`);
    } else if (form === 7) {
      const ys = this.fresh("ys");
      const x = this.int(scope, 2);
      const y = this.int(scope, 2);
      if (this.chance(0.5)) this.line(depth, `mut ${ys} = ${xs}[(${x.i} & 3)..(${x.i} & 3) + (${y.i} & 3)]`, `const ${ys} = lslice(${xs}, ${x.j} & 3, (${x.j} & 3) + (${y.j} & 3));`);
      else this.line(depth, `mut ${ys} = ${xs}[(${x.i} & 3)..]`, `const ${ys} = lslice(${xs}, ${x.j} & 3, ${xs}.length);`);
      scope.lists.push(ys);
      scope.pushable.push(ys);
    } else if (form === 8 && this.chance(0.3)) {
      this.line(depth, `${xs}.clear()`, `${xs}.length = 0;`);
    } else if (!flags.inHelper) {
      this.line(depth, `print(${xs})`, `print(showList(${xs}));`);
    } else return false;
    return true;
  },

  // A Set: made from values or a List, changed, combined, walked, printed.
  setStatement(scope, depth, flags) {
    const form = this.below(7);
    const mutSets = scope.mutSets;
    if (form === 0 || !scope.sets.length) {
      const s = this.fresh("st");
      if (scope.lists.length && this.chance(0.3)) {
        const xs = this.pick(scope.lists);
        this.line(depth, `mut ${s} = ${xs}.to_set()`, `const ${s} = new Set(${xs});`);
      } else {
        const items = Array.from({ length: this.below(4) }, () => this.int(scope, 2));
        this.line(depth, `mut ${s}: Set[i32] = [${items.map((x) => `${x.i} & 15`).join(", ")}]`, `const ${s} = new Set([${items.map((x) => `${x.j} & 15`).join(", ")}]);`);
      }
      scope.sets.push(s);
      mutSets.push(s);
      return true;
    }
    if (form <= 2 && mutSets.length) {
      const s = this.pick(mutSets);
      const e = this.int(scope, 2);
      const word = form === 1 ? "add" : "remove";
      this.line(depth, `${s}.${word}(${e.i} & 15)`, `${s}.${form === 1 ? "add" : "delete"}(${e.j} & 15);`);
      return true;
    }
    if (form === 3) {
      const s = this.fresh("st");
      const a = this.pick(scope.sets);
      const b = this.pick(scope.sets);
      const op = this.pick(["union", "intersect", "difference"]);
      this.line(depth, `mut ${s} = ${a}.${op}(${b})`, `const ${s} = ${op}(${a}, ${b});`);
      scope.sets.push(s);
      mutSets.push(s);
      return true;
    }
    if (form === 4 && depth < 3) {
      const s = this.pick(scope.sets);
      const v = this.fresh("sv");
      this.line(depth, `for ${v} in ${s}`, `for (const ${v} of [...${s}]) {`);
      const inner = { ...copyScopeLite(scope), mutSets: mutSets.filter((x) => x !== s) };
      inner.ints.push({ name: v, mut: false });
      this.block(inner, depth + 1, 1 + this.below(2), { ...flags, inLoop: true });
      this.line(depth, "", "}");
      this.indy.pop();
      return true;
    }
    if (flags.inHelper) return false;
    const s = this.pick(scope.sets);
    if (form === 5) this.line(depth, `print(${s})`, `print(showSet(${s}));`);
    else this.line(depth, `print(${s}.values())`, `print(showList([...${s}]));`);
    return true;
  },

  // catch_panic around a one-line lambda, or around a block lambda that
  // changes a variable it captures and then may panic: the change stays.
  catchStatement(scope, depth, flags) {
    const muts = scope.ints.filter((v) => v.mut);
    if (this.chance(0.5) || flags.inHelper) {
      const e = this.panickyInt(lambdaScope(scope, []), 2);
      const v = this.fresh("ok");
      const why = this.fresh("why");
      const t = this.fresh("t");
      const okFx = this.effect({ ...scope, ints: [...scope.ints] }, flags, { i: v, j: `${t}.v` });
      if (!okFx) return false;
      const errFx = flags.inHelper ? okFx : null;
      this.line(depth, `match catch_panic(fn() => ${e.i})`, `{ const ${t} = catchP(() => ${e.j});`);
      this.line(depth + 1, `Ok(${v}) => ${okFx.i}`, `if (${t}.ok) { ${okFx.j} }`);
      if (errFx) this.line(depth + 1, `Err(${why}) => ${errFx.i.replace(v, `${why}.len`)}`, `else { ${errFx.j.replace(`${t}.v`, `${t}.e.length`)} } }`);
      else this.line(depth + 1, `Err(${why}) => print("caught: " + ${why})`, `else print("caught: " + ${t}.e); }`);
      return true;
    }
    const g = this.fresh("risky");
    const target = muts.length ? this.pick(muts) : null;
    this.line(depth, `let ${g} = fn() -> i32`, `const ${g} = () => {`);
    if (target) {
      const e = this.int(lambdaScope(scope, []), 2);
      this.line(depth + 1, `${target.name} += ${e.i}`, `${target.name} = (${target.name} + ${e.j}) | 0;`);
    }
    const c = this.bool(lambdaScope(scope, []), 2);
    if (this.chance(0.5)) {
      const shown = target ? target.name : "0";
      this.line(depth + 1, `if ${c.i}`, `if (${c.j}) throw new Panic("stop " + ${shown});`);
      this.line(depth + 2, `panic("stop \\{${shown}}")`, null);
    } else {
      this.line(depth + 1, `assert(not (${c.i}))`, `if (${c.j}) throw new Panic("assertion failed");`);
    }
    const r = this.panickyInt(lambdaScope(scope, []), 2);
    this.line(depth + 1, r.i, `return ${r.j};`);
    this.line(depth, "", "};");
    this.indy.pop();
    const res = this.fresh("res");
    this.line(depth, `let ${res} = catch_panic(${g})`, `const ${res} = catchP(${g});`);
    if (this.chance(0.5)) this.line(depth, `print(${res})`, `print(showRes(${res}));`);
    else this.line(depth, `print(${res}.is_err())`, `print(!${res}.ok);`);
    if (target) this.line(depth, `print(${target.name})`, `print(${target.name});`);
    return true;
  },
};

const helpersColorName = (k) => ["Red", "Green", "Blue"][k];
const copyScopeLite = (scope) => Object.fromEntries(Object.entries(scope).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]));
