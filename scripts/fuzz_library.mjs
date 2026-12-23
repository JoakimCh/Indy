/**
 * The library's functions against JavaScript's: one Indy program that calls
 * them, what JavaScript says each part of it should give, and small random
 * inputs. test_library.mjs runs it, and plant_bugs.mjs.
 */
import { instantiateIndy } from "../src/indy.js";

let state = 1;
const below = (n) => {
  state = (Math.imul(state, 1103515245) + 12345) >>> 0;
  return Math.floor(((state >>> 8) / 2 ** 24) * n);
};
const pick = (xs) => xs[below(xs.length)];
const many = (n, f) => Array.from({ length: below(n + 1) }, f);

// Tuples of two to eight values: how two of them compare.
const SIZES = [2, 3, 4, 5, 6, 7, 8];
const tupleSource = SIZES.map((n) => {
  const type = `(${Array(n).fill("i32").join(", ")})`;
  const value = (from) => `(${Array.from({ length: n }, (_, i) => `xs[${from + i}]`).join(", ")})`;
  return `
fn tuple${n}(xs: List[i32], out: List[string])
  let a: ${type} = ${value(0)}
  let b: ${type} = ${value(n)}
  let pair = [a, b].to_list()
  pair.sort()
  out.push("\\{a < b} \\{a <= b} \\{a > b} \\{a >= b} \\{a == b} \\{a != b} \\{[a, b].to_set().len} \\{pair[0] == a} \\{hash(a) == hash(b)} \\{order(a, b)} \\{alike(a, b)}")
`;
}).join("");

const SOURCE = `
export fn text(s, part: string, n, m: i32) -> string
  let out = List[string]()
  out.push("\\{s.starts_with(part)} \\{s.ends_with(part)} \\{s.contains(part)} \\{s.find(part)} \\{s.find_from(part, n)} \\{s.find_last(part)}")
  out.push("\\{s < part} \\{s <= part} \\{s > part} \\{s >= part} \\{s == part} \\{s.at(n)} \\{s.at(-1)} \\{s.at(s.len)}")
  out.push(s.trim() + "|" + s.trim_start() + "|" + s.trim_end())
  out.push("\\{s.lines()}")
  out.push("\\{s.split(if part == "" then "," else part)}")
  out.push(s.replace(if part == "" then "a" else part, "<>"))
  out.push("\\{s.count(if part == "" then "a" else part)}")
  out.push(s.strip_prefix(part) + "|" + s.strip_suffix(part))
  out.push(s.pad_start(n) + "|" + s.pad_end(n) + "|" + s.pad_start(n, "xy") + "|" + s.pad_end(n, "xyz"))
  out.push(s.reverse() + "|" + s.repeat(m))
  out.push(match s.split_once(if part == "" then "a" else part)
    Some((a, b)) => a + "|" + b
    None => "none"
  )
  out.push("\\{s.chars()} \\{s.utf8()} \\{s.utf8_len()}")
  out.push("\\{s.chars().map(fn(c) => c in part)}")
  for c in s
    out.push("\\{c.is_digit()} \\{c.is_alpha()} \\{c.is_alnum()} \\{c.is_upper()} \\{c.is_lower()} \\{c.is_space()}")
  out.push("\\{s.len == 0 or s.to_set_of_units().len > 0}")
  out.join("\\n")

fn order[T: Ord](a, b: T) -> i32 => a.cmp(b)

fn alike[T: Eq](a, b: T) -> bool => a.eq(b)

fn string.to_set_of_units(self) -> Set[i32] => self.chars().to_set()

export fn number(s: string) -> string
  let a = if let Ok(x) = s.parse_i32() then "\\{x}" else "no"
  let b = if let Ok(x) = s.parse_u32() then "\\{x}" else "no"
  let c = if let Ok(x) = s.parse_i64() then "\\{x}" else "no"
  "\\{a} \\{b} \\{c}"

export fn shown(n: i32, x: f64) -> string
  "\\{n:x} \\{n:8} \\{n:<8}| \\{n:08} \\{u32(n):X} \\{u32(n):b} \\{x:.2} \\{x:10.1} \\{x}"

fn ints(s: string) -> List[i32]
  if s == "" then List() else s.split(",").map(fn(p) => p.parse_i32().unwrap())

export fn lists(s, other: string, n: i32) -> string
  let xs = ints(s)
  let ys = ints(other)
  let out = List[string]()
  out.push("\\{xs == ys} \\{xs == xs.copy()} \\{xs.index_of(n)} \\{xs.contains(n)} \\{xs.sum()} \\{xs.count(fn(x) => x > n)}")
  out.push("\\{xs.sorted()} \\{xs.reversed()} \\{xs.sorted_by(fn(a, b) => a > b)} \\{xs.sorted_by_key(fn(x) => x % 3)}")
  out.push("\\{xs.take(n)} \\{xs.skip(n)} \\{xs.take_while(fn(x) => x < n)} \\{xs.skip_while(fn(x) => x < n)} \\{xs.repeat(2)}")
  out.push("\\{xs + ys} \\{xs.zip(ys)} \\{xs.enumerate()} \\{xs.to_set()} \\{xs.group_by(fn(x) => x % 2)}")
  out.push("\\{xs.find(fn(x) => x > n)} \\{xs.find_index(fn(x) => x > n)} \\{xs.any(fn(x) => x == n)} \\{xs.all(fn(x) => x == n)}")
  out.push("\\{xs.filter_map(fn(x) => if x > n then Some(x * 2) else None)} \\{xs.flat_map(fn(x) => [x, n].to_list())}")
  if xs.len > 0
    out.push("\\{xs.min()} \\{xs.max()} \\{xs.min_by_key(fn(x) => abs(x - n))} \\{xs.max_by_key(fn(x) => x % 4)} \\{xs.first()} \\{xs.last()} \\{xs.get_or(n, 99)}")
    out.push("\\{xs.map(fn(x) => f64(x)).max()} \\{xs.map(fn(x) => str(x)).min()} \\{xs.map(fn(x) => str(x)).sorted()}")
  if n > 0
    out.push("\\{xs.chunks(n)} \\{xs.windows(n)}")
  let (yes, no) = xs.partition(fn(x) => x > n)
  out.push("\\{yes} \\{no}")
  let sorted = xs.sorted()
  let at = sorted.binary_search(n)
  out.push("\\{if at < 0 then not xs.contains(n) else sorted[at] == n}")
  sorted.dedup()
  out.push("\\{sorted}")
  let zs = xs.copy()
  zs.reverse()
  zs.retain(fn(x) => x != n)
  zs.extend(ys)
  zs.extend(zs)
  zs.insert(min(max(n, 0), zs.len), 99)
  out.push("\\{zs}")
  let gone = zs.remove(min(max(n, 0), zs.len - 1))
  zs.truncate(zs.len / 2)
  out.push("\\{gone} \\{zs} \\{zs.try_pop()} \\{zs}")
  out.join("\\n")
${tupleSource}
export fn tuples(s: string) -> string
  let xs = ints(s)
  let out = List[string]()
${SIZES.map((n) => `  tuple${n}(xs, out)`).join("\n")}
  out.join("\\n")

# Each number is a step: what to do, and with which key.
export fn maps(s, other: string) -> string
  let m = Map[i32, i32]()
  let t = Map[string, i32]()
  let set = Set[i32]()
  let out = List[string]()
  for i, step in ints(s)
    let k = step % 10
    match step / 10
      0
        m[k] = i
        t["k\\{k}"] = i
        out.push("\\{set.add(k)}")
      1 => out.push("\\{m.remove(k)} \\{t.remove("k\\{k}")} \\{set.remove(k)}")
      2 => out.push("\\{m.find(k)} \\{m.has(k)} \\{t.get_or("k\\{k}", -1)} \\{set.has(k)}")
      3 => out.push("\\{m.get_or_add(k, 7)} \\{t.get_or_add("k\\{k}", 7)}")
      4 => out.push("\\{m.update(k, 100, fn(v) => v + 1)}")
      _
        m.clear()
        t.clear()
        set.clear()
  out.push("\\{m} \\{t} \\{set} \\{m.len} \\{t.len} \\{set.len}")
  out.push("\\{m.keys()} \\{m.values()} \\{m.entries()}")
  out.push("\\{m.any(fn(k, v) => k > v)} \\{m.all(fn(k, v) => k > v)} \\{m.count(fn(k, v) => k > v)}")
  out.push("\\{set.any(fn(k) => k > 4)} \\{set.all(fn(k) => k > 4)} \\{set.count(fn(k) => k > 4)} \\{set.find(fn(k) => k > 4)}")
  let with = ints(other).map(fn(x) => x % 10).to_set()
  out.push("\\{set.union(with)} \\{set.intersect(with)} \\{set.difference(with)} \\{set == with} \\{set == set.copy()}")
  let twin = m.copy()
  out.push("\\{twin == m}")
  for k in with
    twin[k] = 0
  out.push("\\{twin == m} \\{m == twin}")
  for k in with
    twin.remove(k)
  for k in with
    if let v = m.find(k)
      twin[k] = v
  out.push("\\{twin == m} \\{twin}")
  let moved = Map[i32, i32]()
  for k, v in m
    moved[(k + 1) % 10] = v
  out.push("\\{moved == m} \\{alike(m.len > 2, set.len > 2)} \\{order(f64(m.len), f64(set.len))}")
  out.join("\\n")

fn range_text(r: Range, n: i32) -> string
  "\\{r.len} \\{r.to_list()} \\{r.rev().to_list()} \\{r.contains(n)} \\{r.sum()} \\{r.find(fn(x) => x > n)} \\{r.take_while(fn(x) => x != n).to_list()} \\{r.count(fn(x) => x > n)} \\{r.any(fn(x) => x == n)} \\{r.all(fn(x) => x > n)}"

export fn ranges(a, b, step, n: i32) -> string
  let r = a..b by step
  let q = a..=b by step
  "\\{range_text(r, n)}\\n\\{range_text(q, n)}\\n\\{r == q} \\{r.to_list() == q.to_list()}"

export fn bytes(s, name: string, n: i32) -> string
  let out = List[string]()
  let b = Bytes()
  b.push(n)
  b.push_uleb(n)
  b.push_sleb(n)
  b.push_uleb64(i64(n) * 1000003)
  b.push_sleb64(i64(n) * 1000003)
  b.push_u16_le(n)
  b.push_u32_le(n)
  b.push_u64_le(i64(n) * 1000003)
  b.push_utf8(s)
  out.push("\\{b.to_list()}")
  let c = Bytes()
  for i in 0..n & 7
    c.push(i)
  c.push_bytes(b)
  c.push_bytes(b)
  c.set(c.len - 1, 77)
  out.push("\\{c.to_list()} \\{b == c} \\{c.get(0)}")
  let d = Bytes()
  d.push_bytes(c)
  let same = d == c
  d.set(n & 7, d.get(n & 7) ^ 1)
  out.push("\\{same} \\{d == c}")
  let names = Names()
  let ids = List[i32]()
  for part in s.split("")
    ids.push(names.intern(part))
    ids.push(names.intern(part + name))
  for i in 0..s.len
    ids.push(names.intern_part(s, i, min(i + 2, s.len)))
  out.push("\\{ids} \\{ids.map(fn(i) => names[i])} \\{names.len} \\{names.find(name)}")
  out.join("\\n")

export fn outside(s: string, i: i32, what: i32) -> string
  let b = Bytes()
  b.push_utf8(s)
  let xs = s.chars()
  let names = Names()
  for c in xs
    names.intern(chr(c))
  let r = catch_panic(fn() => match what
    0 => b.get(i)
    1 => xs[i]
    2 => (0..xs.len).get(i)
    3 => s[i]
    4 => names[i].len
    5 => xs.remove(i)
    6 => xs[i..].len
    7 => xs[..i].len
    8
      b.set(i, 300)
      b.get(i)
    _ => s[i..].len
  )
  if let Ok(n) = r then "\\{n}" else "outside"
`;

// JavaScript's own version of each, showing values as Indy does.
const show = (v) => (Array.isArray(v) ? `[${v.map(show).join(", ")}]` : v?.tuple ? `(${v.tuple.map(show).join(", ")})` : v === null ? "None" : v?.some !== undefined ? `Some(${show(v.some)})` : v instanceof Map ? `{${[...v].map(([k, x]) => `${show(k)}: ${show(x)}`).join(", ")}}` : v instanceof Set ? `{${[...v].map(show).join(", ")}}` : String(v));
const tuple = (...xs) => ({ tuple: xs });
const some = (v) => (v === undefined ? null : { some: v });
const line = (...xs) => xs.map(show).join(" ");
const sum = (xs) => xs.reduce((a, b) => (a + b) | 0, 0);
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const utf8 = (s) => [...new TextEncoder().encode(s)];
const isSpace = (c) => c === 32 || (c >= 9 && c <= 13);

const models = {
  text(s, part, n, m) {
    const sep = part || "a";
    const out = [];
    out.push(line(s.startsWith(part), s.endsWith(part), s.includes(part), s.indexOf(part), s.indexOf(part, n), s.lastIndexOf(part)));
    out.push(line(s < part, s <= part, s > part, s >= part, s === part, n >= 0 && n < s.length ? s.charCodeAt(n) : -1, -1, -1));
    out.push([s.trim(), s.trimStart(), s.trimEnd()].join("|"));
    out.push(show(s === "" ? [] : (s.endsWith("\n") ? s.slice(0, -1) : s).split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l))));
    out.push(show(s.split(part || ",")));
    out.push(s.split(sep).join("<>"));
    out.push(show(s.split(sep).length - 1));
    out.push(`${part && s.startsWith(part) ? s.slice(part.length) : s}|${part && s.endsWith(part) ? s.slice(0, s.length - part.length) : s}`);
    out.push([s.padStart(n), s.padEnd(n), s.padStart(n, "xy"), s.padEnd(n, "xyz")].join("|"));
    out.push(`${[...s].reverse().join("")}|${s.repeat(m)}`);
    out.push(s.includes(sep) ? `${s.slice(0, s.indexOf(sep))}|${s.slice(s.indexOf(sep) + sep.length)}` : "none");
    const chars = [...s].map((c) => c.codePointAt(0));
    out.push(line(chars, utf8(s), utf8(s).length));
    // A lone half is in a text that holds the pair, as a unit.
    out.push(show([...s].map((c) => part.includes(c))));
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      const is = (re) => re.test(s[i]);
      out.push(line(is(/[0-9]/), is(/[a-zA-Z]/), is(/[a-zA-Z0-9]/), is(/[A-Z]/), is(/[a-z]/), isSpace(c)));
    }
    out.push("true");
    return out.join("\n");
  },
  number(s) {
    const found = /^[ \t-\r]*([+-]?)(?:0[xX]([0-9a-fA-F]+(?:_[0-9a-fA-F]+)*)|0[bB]([01]+(?:_[01]+)*)|0[oO]([0-7]+(?:_[0-7]+)*)|([0-9]+(?:_[0-9]+)*))[ \t-\r]*$/.exec(s);
    if (!found) return "no no no";
    const [, sign, hex, binary, octal, decimal] = found;
    const digits = (hex ?? binary ?? octal ?? decimal).replaceAll("_", "");
    const size = BigInt((hex ? "0x" : binary ? "0b" : octal ? "0o" : "") + digits);
    const v = sign === "-" ? -size : size;
    const within = (lo, hi) => (v >= lo && v <= hi ? String(v) : "no");
    return line(within(-(2n ** 31n), 2n ** 31n - 1n), within(0n, 2n ** 32n - 1n), within(-(2n ** 63n), 2n ** 63n - 1n));
  },
  shown(n, x) {
    const u = n >>> 0;
    const zeros = n < 0 ? `-${String(-n).padStart(7, "0")}` : String(n).padStart(8, "0");
    return `${n.toString(16)} ${String(n).padStart(8)} ${String(n).padEnd(8)}| ${zeros} ${u.toString(16).toUpperCase()} ${u.toString(2)} ${x.toFixed(2)} ${x.toFixed(1).padStart(10)} ${x}`;
  },
  lists(s, other, n) {
    const read = (t) => (t === "" ? [] : t.split(",").map(Number));
    const xs = read(s);
    const ys = read(other);
    const up = (a, b) => a - b;
    const out = [];
    const until = (test) => (xs.findIndex((x) => !test(x)) + 1 || xs.length + 1) - 1;
    out.push(line(show(xs) === show(ys), true, xs.indexOf(n), xs.includes(n), sum(xs), xs.filter((x) => x > n).length));
    out.push(line(xs.toSorted(up), xs.toReversed(), xs.toSorted((a, b) => b - a), xs.toSorted((a, b) => (a % 3) - (b % 3))));
    const cut = Math.max(0, n);
    out.push(line(xs.slice(0, cut), xs.slice(cut), xs.slice(0, until((x) => x < n)), xs.slice(until((x) => x < n)), [...xs, ...xs]));
    out.push(line([...xs, ...ys], xs.slice(0, ys.length).map((x, i) => tuple(x, ys[i])), xs.map((x, i) => tuple(i, x)), new Set(xs), Map.groupBy(xs, (x) => x % 2)));
    out.push(line(some(xs.find((x) => x > n)), xs.findIndex((x) => x > n), xs.includes(n), xs.every((x) => x === n)));
    out.push(line(xs.filter((x) => x > n).map((x) => x * 2), xs.flatMap((x) => [x, n])));
    const best = (key, wins) => xs.reduce((a, b) => (wins(key(b), key(a)) ? b : a));
    if (xs.length) {
      out.push(line(Math.min(...xs), Math.max(...xs), best((x) => Math.abs(x - n), (a, b) => a < b), best((x) => x % 4, (a, b) => a > b), xs[0], xs.at(-1), xs[n] ?? 99));
      const words = xs.map(String).sort(order);
      out.push(line(Math.max(...xs), words[0], words));
    }
    if (n > 0) {
      const chunks = Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
      out.push(line(chunks, Array.from({ length: Math.max(0, xs.length - n + 1) }, (_, i) => xs.slice(i, i + n))));
    }
    out.push(line(xs.filter((x) => x > n), xs.filter((x) => x <= n)));
    out.push("true");
    out.push(show([...new Set(xs)].sort(up)));
    let zs = [...xs.toReversed().filter((x) => x !== n), ...ys];
    zs = [...zs, ...zs];
    zs.splice(Math.min(cut, zs.length), 0, 99);
    out.push(show(zs));
    const [gone] = zs.splice(Math.min(cut, zs.length - 1), 1);
    zs.length = zs.length >> 1;
    out.push(line(gone, [...zs], some(zs.pop()), zs));
    return out.join("\n");
  },
  tuples(s) {
    const xs = s.split(",").map(Number);
    return SIZES.map((n) => {
      const a = xs.slice(0, n);
      const b = xs.slice(n, 2 * n);
      const at = a.findIndex((x, i) => x !== b[i]);
      const o = at < 0 ? 0 : a[at] - b[at];
      return line(o < 0, o <= 0, o > 0, o >= 0, o === 0, o !== 0, o === 0 ? 1 : 2, o <= 0, o === 0, Math.sign(o), o === 0);
    }).join("\n");
  },
  maps(s, other) {
    const read = (t) => (t === "" ? [] : t.split(",").map(Number));
    const m = new Map();
    const t = new Map();
    const set = new Set();
    const out = [];
    read(s).forEach((step, i) => {
      const k = step % 10;
      const key = `k${k}`;
      const what = Math.floor(step / 10);
      if (what === 0) {
        m.set(k, i);
        t.set(key, i);
        out.push(show(!set.has(k)));
        set.add(k);
      } else if (what === 1) out.push(line(m.delete(k), t.delete(key), set.delete(k)));
      else if (what === 2) out.push(line(some(m.get(k)), m.has(k), t.get(key) ?? -1, set.has(k)));
      else if (what === 3) out.push(line(m.getOrInsert(k, 7), t.getOrInsert(key, 7)));
      else if (what === 4) out.push(show(m.set(k, (m.get(k) ?? 100) + 1).get(k)));
      else for (const x of [m, t, set]) x.clear();
    });
    out.push(line(m, t, set, m.size, t.size, set.size));
    out.push(line([...m.keys()], [...m.values()], [...m].map((e) => tuple(...e))));
    const over = [...m].filter(([k, v]) => k > v).length;
    out.push(line(over > 0, over === m.size, over));
    const big = [...set].filter((k) => k > 4);
    out.push(line(big.length > 0, big.length === set.size, big.length, some(big[0])));
    const others = new Set(read(other).map((x) => x % 10));
    const same = set.size === others.size && [...set].every((x) => others.has(x));
    out.push(line(set.union(others), new Set([...set].filter((x) => others.has(x))), set.difference(others), same, true));
    out.push("true");
    const kept = [...others].every((k) => m.get(k) === 0);
    out.push(line(kept, kept));
    const last = new Map([...m].filter(([k]) => !others.has(k)));
    for (const k of others) if (m.has(k)) last.set(k, m.get(k));
    out.push(line(true, last));
    const moved = new Map([...m].map(([k, v]) => [(k + 1) % 10, v]));
    out.push(line([...moved].every(([k, v]) => m.get(k) === v), m.size > 2 === set.size > 2, Math.sign(m.size - set.size)));
    return out.join("\n");
  },
  ranges(a, b, step, n) {
    const numbers = (inclusive) => {
      const out = [];
      for (let x = a; step > 0 ? x < b || (inclusive && x === b) : x > b || (inclusive && x === b); x += step) out.push(x);
      return out;
    };
    const text = (xs) => {
      const at = xs.indexOf(n);
      return line(xs.length, xs, xs.toReversed(), at >= 0, sum(xs), some(xs.find((x) => x > n)), at < 0 ? xs : xs.slice(0, at), xs.filter((x) => x > n).length, at >= 0, xs.every((x) => x > n));
    };
    const [r, q] = [numbers(false), numbers(true)];
    return `${text(r)}\n${text(q)}\n${line(show(r) === show(q), show(r) === show(q))}`;
  },
  bytes(s, name, n) {
    const uleb = (v, bits) => {
      const out = [];
      let x = BigInt.asUintN(bits, BigInt(v));
      do out.push(Number(x & 127n) | (x > 127n ? 128 : 0));
      while ((x >>= 7n));
      return out;
    };
    const sleb = (v) => {
      const out = [];
      for (let x = BigInt(v); ; ) {
        const byte = Number(x & 127n);
        x >>= 7n;
        if ((x === 0n && byte < 64) || (x === -1n && byte > 63)) return [...out, byte];
        out.push(byte | 128);
      }
    };
    const le = (v, size) => Array.from({ length: size }, (_, i) => Number((BigInt(v) >> BigInt(8 * i)) & 255n));
    const wide = BigInt(n) * 1000003n;
    const b = [n & 255, ...uleb(n, 32), ...sleb(n), ...uleb(wide, 64), ...sleb(wide), ...le(n, 2), ...le(n, 4), ...le(wide, 8), ...utf8(s)];
    const c = [...Array(n & 7).keys(), ...b, ...b];
    c[c.length - 1] = 77;
    const out = [show(b), line(c, false, c[0]), "true false"];
    const names = [];
    const intern = (t) => (names.includes(t) ? names.indexOf(t) : names.push(t) - 1);
    const ids = s.split("").flatMap((p) => [intern(p), intern(p + name)]);
    for (let i = 0; i < s.length; i++) ids.push(intern(s.slice(i, i + 2)));
    out.push(line(ids, ids.map((i) => names[i]), names.length, names.includes(name) ? { some: names.indexOf(name) } : null));
    return out.join("\n");
  },
  outside(s, i, what) {
    const chars = [...s].map((c) => c.codePointAt(0));
    const names = [...new Set([...s])];
    const found = [utf8(s)[i], chars[i], i < chars.length ? i : undefined, s.charCodeAt(i), names[i]?.length, chars[i], i <= chars.length ? chars.length - i : undefined, i <= chars.length ? i : undefined, i < utf8(s).length ? 44 : undefined, i <= s.length ? s.length - i : undefined][what];
    return i < 0 || found === undefined || Number.isNaN(found) ? "outside" : show(found);
  },
};

// Small sets of letters and numbers, so that parts are found and keys meet.
const UNITS = ["a", "b", "a", "ab", "Z", "z", "0", "9", " ", ",", "\n", "\r\n", "\t", "\u{7f}", "\u{80}", "é", "\u{7ff}", "\u{800}", "語", "\u{ffff}", "😀", "\u{10000}", "\u{10ffff}", "@", "[", "`", "{", "/", ":"];
const HALVES = ["\ud800", "\udbff", "\udc00", "\udfff"];
const word = (n) => many(n, () => (below(12) ? pick(UNITS) : pick(HALVES))).join("");
const numeral = () => {
  if (!below(4)) return pick(["2147483647", "2147483648", "-2147483648", "-2147483649", "4294967295", "4294967296", "9223372036854775807", "9223372036854775808", "-9223372036854775808", "-9223372036854775809", "18446744073709551616", "0x7fffffff", "0xffffffffffffffff", "-0x80000000", "0b", "0x", "-", "+", "", " ", "0xg", "0b2", "0o8", "00", "-0"]);
  const digits = many(9, () => pick(["0", "1", "7", "8", "9", "a", "F", "_", "1", "0"])).join("");
  return pick(["", "", " ", "\n", "\t "]) + pick(["", "", "-", "+"]) + pick(["", "", "", "0x", "0b", "0o", "0X"]) + digits + pick(["", "", "", " ", "\r", "x"]);
};
const few = (n, high = 6) => many(n, () => below(high) - 1).join(",");
const anInt = () => pick([below(10), below(10), -below(10), below(300), -below(70000), 2147483647, -2147483648, 1 << below(31)]);
const inputs = {
  text: () => {
    const s = word(8);
    const at = below(s.length + 1);
    return [s, below(3) ? s.slice(at, at + 1 + below(3)) : word(2), below(12), below(4)];
  },
  number: () => [numeral()],
  shown: () => [anInt(), (below(20001) - 10000) / 64],
  lists: () => [few(9), few(4), below(8) - 1],
  tuples: () => {
    const xs = Array.from({ length: 16 }, () => 0);
    // Mostly the same, for each size: b is like a but for a value or two.
    const base = Array.from({ length: 8 }, () => below(3));
    const n = 2 + below(7);
    for (let i = 0; i < n; i++) xs[i] = xs[n + i] = base[i];
    for (let k = below(3); k > 0; k--) xs[below(2 * n)] = below(3);
    return [xs.join(",")];
  },
  maps: () => [many(40, () => (below(60) ? below(50) : 50)).join(","), many(6, () => below(10)).join(",")],
  ranges: () => [below(12) - 6, below(12) - 6, pick([1, 1, 2, 3, 5, -1, -1, -2, -3]), below(14) - 7],
  bytes: () => [word(5).toWellFormed(), pick(["", "a", "b"]), anInt()],
  outside: () => [word(4).toWellFormed(), below(7) - 1, below(10)],
};

export const PARTS = Object.keys(inputs);

/** Where the library that `compile` gives programs differs from JavaScript: one message for each part that does. */
export async function disagreements(compile, { seed = 1, rounds = 1500, builds = [true, false, "size"] } = {}) {
  state = seed;
  const found = [];
  for (const optimize of builds) {
    const { bytes, neededEnv } = compile(SOURCE, { optimize });
    const { exports } = await instantiateIndy(bytes, () => {}, neededEnv);
    for (const name of PARTS) {
      for (let k = 0; k < rounds; k++) {
        const args = inputs[name]();
        const wanted = models[name](...args).split("\n");
        let given;
        try {
          given = exports[name](...args).split("\n");
        } catch (error) {
          given = [`stopped: ${error.message}`];
        }
        const at = wanted.findIndex((line, i) => line !== given[i]);
        if (at < 0) continue;
        found.push(`${name}(${args.map((a) => JSON.stringify(a)).join(", ")}), optimize: ${optimize}\n  Indy:       ${given[at]}\n  JavaScript: ${wanted[at]}`);
        break;
      }
    }
  }
  return found;
}
