#!/usr/bin/env node
/**
 * Fuzzing of addresses: loads and stores at sums of masked, shifted and
 * looped-over values and constants, many of them near 2^32, where a sum
 * wraps and an offset in the instruction does not. The plain, fast and small
 * builds must read the same bytes, or stop, on the same arguments.
 *
 *   node scripts/test_address_fuzz.mjs                (the fixed seeds CI runs)
 *   node scripts/test_address_fuzz.mjs --seeds 2000   (more, from seed 1)
 *   node scripts/test_address_fuzz.mjs --start 500    (from another seed)
 */
import { parseArgs } from "node:util";
import { compile } from "../src/indy.js";

const { values } = parseArgs({ options: { seeds: { type: "string" }, start: { type: "string" } } });

const FUNCTIONS = 5;
const EDGES = [0, 1, 2, 3, 4, 7, 8, 16, 255, 256, 1000, 4096, 65535, 0x7fffffff, 0x7ffffff8, 0x80000000, 0xffff0000, 0xfffff000, 0xffffff00, 0xfffffff0, 0xffffffff];
const SMALL = [0, 1, 3, 7, 15, 255, 1023, 4095, 65535];

function randomFrom(seed) {
  let s = Math.imul(seed, 0x9e3779b1) >>> 0;
  const below = (n) => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return (s >>> 8) % n;
  };
  return { below, pick: (xs) => xs[below(xs.length)] };
}

/** A u32 expression of the parameters a and b, and of the local m if there is one. */
function value(r, depth, names) {
  if (depth <= 0) return r.below(4) ? r.pick(names) : `u32(${r.pick(SMALL)})`;
  const x = () => value(r, depth - 1, names);
  switch (r.below(13)) {
    case 0: case 1: case 2: return `(${x()} & ${r.pick(SMALL)})`;
    case 3: return `(${x()} >> ${r.below(32)})`;
    case 4: return `(${x()} << ${r.below(6)})`;
    case 5: return `(${x()} * ${r.pick([2, 3, 4, 12, 65536])})`;
    case 6: return `(${x()} | ${x()})`;
    case 7: return `(${x()} ^ ${r.pick(SMALL)})`;
    case 8: return `(${x()} % ${1 + r.pick(SMALL)})`;
    case 9: return `(${x()} / ${1 + r.pick(SMALL)})`;
    case 10: return `load_u8(i32(${x()} & 65535))`;
    case 11: return `(if ${x()} < ${x()} then ${x()} else ${x()})`;
    default: return `(${x()} + ${x()})`;
  }
}

function programOf(seed) {
  const r = randomFrom(seed);
  const low = (names) => `(${value(r, 1, names)} & ${r.pick(SMALL)})`;
  const address = (names) => {
    const part = r.below(3) ? low(names) : value(r, 2, names);
    const k = r.below(4) ? r.pick(SMALL) : r.pick(EDGES);
    return `i32(${r.pick([`${part} + ${k}`, `${k} + ${part}`, `(${part} + ${k}) + ${r.pick(EDGES)}`])})`;
  };
  let out = `memory 1

export fn fill()
  for i in 0..65536
    store_u8(i, u32(i * 31 + (i >> 7)))
`;
  for (let k = 0; k < FUNCTIONS; k++) {
    const size = r.pick(["u8", "u8", "u16", "u32"]);
    const all = ["a", "b", "m", "m"];
    out += `
export fn f${k}(a, b: u32) -> u32
  mut m: u32 = ${r.pick(SMALL)}
  mut sum: u32 = 0
  for _ in 0..4
    sum = sum * 31 + load_${size}(${address(all)})
    m = ${r.pick([low(all), value(r, 2, all), "m + a", "m << 8 | 255", `a << ${r.below(6)}`, `a >> ${r.below(4)} << ${r.below(5)}`, `(m & ${r.pick(SMALL)}) + a`, `load_u32(i32(a & 1023))`])}
    sum ^= load_${size}(i32(m + ${r.pick(EDGES)}))
    store_${size}(i32(m + ${r.pick(SMALL)}), sum)
    sum += load_${size}(i32(m * 4 + ${r.pick(SMALL)}))
${r.below(3) ? "" : `    store_u32(i32(b & 1020), a)
    sum ^= load_u32(i32(b & 1020))
    sum += load_u8(i32(load_u32(i32(b & 1020)) + ${r.pick(SMALL)}))
`}  sum
`.replace("\n\n", "\n");
  }
  return out;
}

/** An argument: often one that a constant or a shift takes just past 2^32. */
function argument(r) {
  const near = -r.pick(SMALL) + r.below(40);
  return r.pick([0, 1, -1, r.pick(EDGES) | 0, r.below(1000000), near, near, (near >>> r.below(6)) | 0]);
}

function outcome(exports, name, a, b) {
  try {
    return exports[name](a, b);
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError || /index out of range/.test(error.message)) return "stopped";
    throw error;
  }
}

const count = Number(values.seeds ?? 150);
const first = Number(values.start ?? 1);
let failed = 0;
let read = 0;
let stopped = 0;
for (let seed = first; seed < first + count; seed++) {
  const source = programOf(seed);
  const builds = [false, true, "size"].map((optimize) => {
    const { bytes } = compile(source, { optimize });
    const env = new Proxy({}, { get: () => () => 0 });
    return new WebAssembly.Instance(new WebAssembly.Module(bytes), { env }).exports;
  });
  for (const x of builds) x.fill();
  const r = randomFrom(seed + 1000000);
  const wrong = new Set();
  for (let k = 0; k < FUNCTIONS; k++) {
    for (let t = 0; t < 20; t++) {
      const [a, b] = [argument(r), argument(r)];
      const [want, ...got] = builds.map((x) => outcome(x, `f${k}`, a, b));
      if (want === "stopped") stopped++;
      else read++;
      if (got.every((g) => g === want) || wrong.has(k)) continue;
      wrong.add(k);
      failed++;
      console.log(`FAIL seed ${seed}: f${k}(${a}, ${b}) gives ${want} plain, ${got[0]} fast, ${got[1]} small\n${source.split("\n\n")[k + 2]}`);
    }
    // What a build stored must not carry a difference into the next function.
    for (const x of builds) x.fill();
  }
}
console.log(failed ? `${failed} functions differ` : `all ${read + stopped} calls agree in the plain, fast and small builds (${stopped} stop outside memory)`);
process.exit(failed ? 1 : 0);
