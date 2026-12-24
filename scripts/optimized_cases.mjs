/**
 * What the optimizer must do, not only leave right: small programs, each with
 * instructions that the plain build has and the optimized one must not (gone),
 * or that it may not have at all (never), or must have so many times (times).
 * A part
 * of the optimizer that stops working still gives right answers, so nothing
 * else notices.
 */
const POINT = "struct P\n  x: f64\n  y: f64\n\n";
export const CASES = [
  {
    name: "structs passed to a function",
    source: `${POINT}fn far(a, b: P) -> f64
  mut n = a.x
  for i in 0..9
    n = n * b.x + a.y / b.y + sqrt(n)
    if n > 100.0
      n -= a.x * b.y - sqrt(a.y)
  n

export fn run(n: f64) -> f64 => far(P(n, 1.0), P(2.0, n)) + far(P(3.0, n), P(n, n))`,
    gone: ["struct.new", "struct.get"],
  },
  {
    name: "a struct that changes in a loop",
    source: `${POINT}export fn run(n: f64) -> f64
  mut p = P(n, 0.0)
  for i in 0..100
    p = P(p.y + 1.0, p.x * 0.5)
  p.x + p.y`,
    gone: ["struct.new", "struct.get"],
  },
  {
    name: "a struct from either side of an if",
    source: `${POINT}export fn run(n: f64) -> f64
  mut p = P(n, 0.0)
  for i in 0..100
    p = if p.x > 5.0 then P(p.y, 1.0) else P(p.x + 1.0, p.y)
  p.x + p.y`,
    gone: ["struct.new", "struct.get"],
  },
  {
    name: "a struct a function returns",
    source: `${POINT}fn next(p: P, k: f64) -> P
  mut n = k
  for i in 0..9
    n = n * 1.5 + sqrt(n)
    if n > 100.0
      n -= p.x * p.y - sqrt(p.y)
  P(p.y + n, p.x)

export fn run(n: f64) -> f64
  mut p = P(n, 0.0)
  for i in 0..100
    p = next(next(p, n), 2.0)
  p.x + p.y`,
    gone: ["struct.new", "struct.get"],
  },
  {
    name: "struct operators",
    source: `${POINT}fn P.add(self, o: P) -> P => P(self.x + o.x, self.y + o.y)
fn P.scale(self, k: f64) -> P => P(self.x * k, self.y * k)

export fn run(n: f64) -> f64
  mut p = P(n, 0.0)
  let v = P(0.5, 0.25)
  for i in 0..100
    p += v.scale(n) + p.scale(0.5)
  p.x + p.y`,
    gone: ["struct.new", "struct.get", "call "],
  },
  {
    name: "an optional number",
    source: `fn half(n: i32) -> i32? => if n % 2 == 0 then n / 2 else null

export fn run(n: i32) -> i32
  mut sum = 0
  for i in 0..n
    sum += half(i) ?? 7
  sum`,
    gone: ["struct.new", "call "],
  },
  {
    name: "a tuple",
    source: `fn both(a, b: i32) -> (i32, i32) => (b, a + b)

export fn run(n: i32) -> i32
  mut a = 0, b = 1
  for i in 0..n
    (a, b) = both(a, b)
  a`,
    gone: ["call "],
  },
  {
    name: "lambdas given to library methods",
    source: `export fn run(n: i32) -> i32
  let k = n * 3
  let xs = [n, 2, 3].to_list()
  xs.map(fn(x) => x * k).filter(fn(x) => x > n).sum()`,
    gone: ["call_ref", "ref.func"],
  },
  {
    name: "a call to itself at the end",
    source: `fn down(n, sum: i32) -> i32
  if n == 0
    return sum
  down(n - 1, sum + n)

export fn run(n: i32) -> i32 => down(n, 0)`,
    gone: ["return_call"],
  },
  {
    name: "a rotate",
    source: "export fn run(n: i32) -> i32 => (n << 7) | (n >>> 25)",
    gone: ["i32.shl", "i32.shr_u", "i32.or"],
  },
  {
    name: "numbers known when compiling",
    source: `export fn run() -> i32
  let a = 6
  let b = a * 7
  if b == 42 then b + 1 else a - b`,
    gone: ["i32.mul", "i32.add", "i32.sub", "if"],
  },
  {
    name: "multiplying and dividing by a power of two",
    source: `export fn run(n: i32) -> i32
  mut sum = 0
  for i in 0..n
    sum += i * 8 + i / 4 + i % 16
  sum`,
    gone: ["i32.mul", "i32.div_s", "i32.rem_s"],
  },
  {
    name: "a slice read inside its length",
    source: `memory 1

export fn run() -> i32
  let s = arena_i32(12)
  mut sum = 0
  for i in 0..s.len
    sum += s[i]
  for i in 0..s.len - 2
    sum += s[i + 2]
  for i in 0..s.len / 3
    sum += s[i * 3 + 1]
  sum`,
    gone: ["call $$std.__slice_index_failed"],
  },
  {
    name: "a table read inside its length",
    source: `const T: i32[] = [3, 1, 4, 1, 5, 9, 2, 6]

export fn run(n: i32) -> i32
  let top = n >>> 29
  mut sum = T[n & 7] + T[top]
  for i in 0..80
    sum = sum * n + T[i % 8]
  sum`,
    gone: [],
    never: ["select", "i32.lt_u"],
  },
  {
    name: "a loop that rotates three variables",
    source: `export fn run(n: i32) -> i32
  mut a = n, b = 1, c = 2
  for i in 0..99
    let t = a * 1000003 + i
    a = b
    b = c
    c = t
  a ^ b ^ c`,
    gone: ["i32.ge_s"],
    never: ["i32.lt_s"],
    times: { "i32.mul": 3 },
  },
  {
    name: "a short loop over a table",
    source: `const T: i32[] = [3, 1, 4, 1]

export fn run(n: i32) -> i32
  mut sum = n
  for i in 0..4
    sum = sum * n + T[i]
  sum`,
    gone: ["loop"],
  },
  {
    name: "an address with a constant part",
    source: `memory 1

export fn run(p: i32) -> i32
  let v = view_i32(p)
  let first = load_i32(p)
  let x = v[0]
  first + load_i32(p + 12) + x + v[2] + load_i32((p & 255) + 16)`,
    gone: ["i32.const 12", "i32.const 16"],
  },
  {
    name: "a test of a range",
    source: `export fn run(n: i32) -> i32
  if n >= 10 and n <= 20
    return 1
  0`,
    gone: ["i32.ge_s", "i32.le_s"],
  },
  {
    name: "1 or 0 for a comparison",
    source: `export fn run(n, m: i32) -> i32
  n + (if n != m then 1 else 0)`,
    gone: ["if", "else"],
    never: ["select"],
  },
  {
    name: "the part of an address that a loop never changes",
    source: `memory 1

export fn run(n, m: i32)
  let a = view_f64(1024)
  mut j = 0
  while j < n
    a[m * n + j] = sqrt(a[m * n + j + 1])
    j += 1`,
    gone: [],
    times: { "i32.mul": 1 },
  },
  {
    name: "two passes at a time",
    source: `memory 1

export fn run(n: i32)
  let a = view_f64(1024)
  for i in 0..n
    a[i] = a[i] * 0.5`,
    gone: [],
    times: { "f64.mul": 3 },
  },
  {
    name: "two passes at a time with a call",
    source: `memory 1

export fn run(n: i32)
  let a = view_f64(1024)
  for i in 0..n
    a[i] = sqrt(a[i])`,
    gone: [],
    times: { "f64.sqrt": 3 },
  },
  {
    name: "four passes of a recurrence at a time",
    source: `export fn run(n: i32) -> i32
  mut h = 7
  for i in 0..n
    h = h * 1000003 + i
  h`,
    gone: [],
    // The factor three times, its fourth power, and it for the passes left over.
    times: { "i32.mul": 5 },
  },
  {
    name: "values worked out where they are used",
    source: `export fn run(a, b: i32) -> i32
  let x = a * 3 + b
  let y = b * 5 ^ a
  let z = (a | b) - 7
  z ^ x & y`,
    gone: ["local.set"],
    never: ["local.tee $x", "local.tee $y", "local.tee $z"],
  },
  {
    name: "a table read that a test keeps in range",
    source: `const K: i32[] = [10, 20, 30, 40]

export fn run(d: i32) -> i32
  if d < 0 or d >= 4
    return -1
  K[d]`,
    gone: [],
    never: ["select"],
  },
  {
    name: "a loop that leaves at its end",
    source: `memory 1

export fn run(p: i32) -> i32
  mut n = 0
  while true
    n += 1
    if load_u8(p + n) == 0
      break
  n`,
    gone: ["if", "br 0"],
    times: { br_if: 1 },
  },
  {
    name: "neighbors in memory share an address",
    source: `memory 1

export fn run(p, q: i32) -> i32
  let a = view_i32(1024)
  a[p + q * 3] + a[p + q * 3 + 1]`,
    gone: [],
    times: { "i32.shl": 2 },
  },
  {
    name: "memory read twice",
    source: `memory 1

export fn run(p: i32)
  let a = view_i32(1024), b = view_i32(2048)
  if a[p] == 0
    b[p] = 1
  a[p] += 1`,
    gone: [],
    times: { "i32.load": 1 },
  },
  {
    name: "a jump on both of two tests",
    source: `memory 1

export fn run(p: i32) -> i32
  mut at = p
  while load_u8(at) != 0 and load_u8(at + 1) != 9
    at += 1
  at`,
    gone: ["if (result i32)", "else"],
  },
  {
    name: "a search that ends knowing its answer",
    source: `memory 1

export fn run(from, n: i32) -> i32
  mut k = load_i32(from)
  while k < n
    if load_u8(k) == 9
      return k
    k += 1
  if k < n
    store_i32(0, k)
    return 7
  -1`,
    gone: [],
    times: { "i32.const 7": 0 },
  },
  {
    name: "an update of a view",
    source: `memory 1

export fn run(p, n: i32)
  let v = view_u32(1024)
  let at = p * 3
  if v[at] == 0
    store_i32(4, 1)
  v[at] += u32(n)`,
    gone: ["local.set"],
    // The address is worked out once, and kept in one local.
    times: { "local.tee": 1, "i32.mul": 0 },
  },
  {
    name: "arguments of a copied function are used where they were",
    source: `fn wide(a, b: i32) -> i64 => i64(a) * i64(b)

export fn run(a, b, c, d: i32) -> i64 => wide(a + 1, b * 3) + wide(b * 5, c - 1) + wide(c + 4, d) + wide(d * 7, a)`,
    gone: ["call"],
    never: ["local.set", "local.tee"],
  },
  {
    name: "the constant of an address that cannot wrap",
    source: `memory 1
export fn run(x: u32) -> u32
  let a = view_u32(8192)
  mut at = i32(x >> 20)
  while a[at] != x
    at = at + 1 & 4095
  a[at]`,
    gone: ["i32.const 8192"],
  },
  {
    name: "a small function every pass of a loop calls",
    source: `memory 1
fn find(key: u32) -> i32
  mut at = i32(key >> 22)
  while load_u32(at * 4) != 0 and load_u32(at * 4 + 4096) != key
    at = at + 1 & 1023
  at

export fn run(n: i32) -> i32
  mut sum = 0
  for i in 0..n
    sum += find(u32(i))
  for i in 0..n
    sum ^= find(u32(i * 3))
  for i in 0..n
    sum -= find(u32(i * 5))
  sum`,
    gone: ["call"],
  },
  {
    name: "a value that nothing reads",
    source: `export fn run(n: i32) -> i32
  let waste = n * n
  let _ = waste
  n + 1`,
    gone: ["i32.mul"],
  },
];

/** The first way that compile falls short of a case, or null. */
export function shortfall(compile, only) {
  for (const { name, source, gone, never = [], times = {} } of only ? [only] : CASES) {
    const [plain, best] = [false, true].map((optimize) => compile(`${source}\n`, { optimize }).wat.split("\n").map((l) => l.trim()));
    for (const op of gone) {
      const has = (lines) => lines.some((l) => l.startsWith(op) || l.includes(`(${op}`));
      if (!has(plain)) return `${name}: the plain build has no ${op.trim()}, so this checks nothing`;
      if (has(best)) return `${name}: the optimized build still has ${op.trim()}`;
    }
    for (const [op, n] of Object.entries(times)) if (best.filter((l) => l.startsWith(op)).length !== n) return `${name}: the optimized build has not ${op} ${n} times`;
    for (const op of never) if (best.some((l) => l.startsWith(op))) return `${name}: the optimized build has ${op}`;
  }
  return null;
}
