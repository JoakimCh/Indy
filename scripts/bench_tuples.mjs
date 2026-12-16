#!/usr/bin/env node
/**
 * What a tuple costs where it is stored: n pairs built in a List and summed,
 * and sorted, against the same work on two parallel lists, on pairs packed
 * into one i64 each, and on an index list sorted by a key; JavaScript's
 * arrays of pairs and BigInt64Array for comparison.
 *
 *   node scripts/bench_tuples.mjs [n]       (default 200000)
 */
import { compile } from "../src/compiler/compile.js";
import { instantiateIndy } from "../src/indy.js";

const SOURCE = `fn next(s: i32) -> i32
  s * 1103515245 + 12345

# Build n pairs and sum them: the cost of a box per tuple.
export fn build_tuples(n: i32) -> i32
  let xs = List[(i32, i32)]()
  mut s = 1
  for i in 0..n
    s = next(s)
    xs.push(((s >> 8) & 0xffff, i))
  mut total = 0
  for (k, v) in xs
    total += k ^ v
  total

export fn build_parallel(n: i32) -> i32
  let keys = List[i32]()
  let vals = List[i32]()
  mut s = 1
  for i in 0..n
    s = next(s)
    keys.push((s >> 8) & 0xffff)
    vals.push(i)
  mut total = 0
  for i in 0..n
    total += keys[i] ^ vals[i]
  total

# Sort n pairs by key, then value.
export fn sort_tuples(n: i32) -> i32
  let xs = List[(i32, i32)]()
  mut s = 1
  for i in 0..n
    s = next(s)
    xs.push(((s >> 8) & 0xffff, i))
  xs.sort()
  xs[0].1 + xs[n / 2].1 * 3 + xs[n - 1].1 * 7

# The same order with each pair packed in one i64.
export fn sort_packed(n: i32) -> i32
  let xs = List[i64]()
  mut s = 1
  for i in 0..n
    s = next(s)
    xs.push(i64((s >> 8) & 0xffff) << 32 | i64(i))
  xs.sort()
  let v = fn(x: i64) => i32(x & 0xffffffff)
  v(xs[0]) + v(xs[n / 2]) * 3 + v(xs[n - 1]) * 7

# The same order as indices, sorted by a key read from a parallel list.
export fn sort_index(n: i32) -> i32
  let keys = List[i32]()
  mut s = 1
  for i in 0..n
    s = next(s)
    keys.push(((s >> 8) & 0xffff))
  let order = (0..n).to_list()
  order.sort_by_key(fn(i) => i64(keys[i]) << 32 | i64(i))
  order[0] + order[n / 2] * 3 + order[n - 1] * 7
`;

const n = Number(process.argv[2] ?? 200000);
const built = compile(SOURCE, { optimize: true });
const { exports: indy } = await instantiateIndy(built.bytes, () => {}, built.neededEnv);
const best = (f) => {
  let min = Infinity;
  let result;
  for (let r = 0; r < 15; r++) {
    const t = performance.now();
    result = f();
    min = Math.min(min, performance.now() - t);
  }
  return { ms: min, result };
};
const next = (s) => (Math.imul(s, 1103515245) + 12345) | 0;
const js = {
  build_tuples: () => {
    const xs = [];
    let s = 1;
    for (let i = 0; i < n; i++) {
      s = next(s);
      xs.push([(s >> 8) & 0xffff, i]);
    }
    let total = 0;
    for (const [k, v] of xs) total += k ^ v;
    return total | 0;
  },
  sort_tuples: () => {
    const xs = [];
    let s = 1;
    for (let i = 0; i < n; i++) {
      s = next(s);
      xs.push([(s >> 8) & 0xffff, i]);
    }
    xs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return xs[0][1] + xs[n >> 1][1] * 3 + xs[n - 1][1] * 7;
  },
  sort_packed: () => {
    const xs = new BigInt64Array(n);
    let s = 1;
    for (let i = 0; i < n; i++) {
      s = next(s);
      xs[i] = (BigInt((s >> 8) & 0xffff) << 32n) | BigInt(i);
    }
    xs.sort();
    const v = (x) => Number(x & 0xffffffffn);
    return v(xs[0]) + v(xs[n >> 1]) * 3 + v(xs[n - 1]) * 7;
  },
};
console.log(`${n} pairs, best of 15 runs:`);
for (const name of ["build_tuples", "build_parallel", "sort_tuples", "sort_packed", "sort_index"]) {
  const mine = best(() => indy[name](n));
  const theirs = js[name] ? best(js[name]) : null;
  if (theirs && theirs.result !== mine.result) throw new Error(`${name}: Indy gives ${mine.result}, JavaScript ${theirs.result}`);
  console.log(`${name.padEnd(15)} Indy ${mine.ms.toFixed(1).padStart(7)} ms${theirs ? `   JavaScript ${theirs.ms.toFixed(1).padStart(7)} ms` : ""}`);
}
