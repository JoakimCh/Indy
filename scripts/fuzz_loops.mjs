/**
 * The programs of test_loop_fuzz.mjs, and what running one gives.
 */
/** One program of loops over memory. */
export function loopProgram(seed) {
  let x = Math.imul(seed, 2654435761) >>> 0 || 1;
  const next = (n) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % n;
  };
  const pick = (list) => list[next(list.length)];
  let names = 0;
  const TYPES = { bytes: "u32", ints: "i32", longs: "i64", floats: "f64" };
  // An i32 from the names in scope.
  const int = (scope, depth) => {
    if (depth <= 0 || next(3) === 0) return next(4) === 0 ? String(pick([0, 1, 2, 3, 7, 8, 24, 100, 4096, -1, -5])) : pick(scope);
    const a = int(scope, depth - 1);
    const b = int(scope, depth - 1);
    return pick([`(${a} + ${b})`, `(${a} + ${b})`, `(${a} - ${b})`, `(${a} * ${b})`, `(${a} * ${pick([2, 3, 4, 8, 24])})`, `(${a} << ${next(5)})`, `(${a} ^ ${b})`, `(${a} & ${b})`, `min(${a}, ${b})`, `(if ${a} < ${b} then 1 else 0)`, `(if ${a} == ${b} or ${a} > 3 then 0 else 1)`, `(if ${a} < ${b} then ${next(6)} else ${next(3)})`]);
  };
  const place = (scope) => `(${int(scope, 3)}) & 255`;
  const value = (scope, type) => {
    const n = int(scope, 2);
    const at = place(scope);
    if (type === "f64") return pick([`f64(${n})`, `floats[${at}]`, `floats[${at}] * 0.5 + f64(${n})`, `f64(${pick(scope)}) * f64(${pick(scope)})`]);
    if (type === "i64") return pick([`i64(${n})`, `longs[${at}]`, `longs[${at}] * 3 + i64(${n})`, `rotl(longs[${at}] ^ i64(${n}), 7)`]);
    if (type === "u32") return pick([`u32(${n})`, `bytes[${at}]`, `bytes[${at}] + 1`]);
    return pick([n, `ints[${at}]`, `ints[${at}] + ${n}`, `ints[${at}] / ((${n}) | 1)`, `i32(bytes[${at}])`]);
  };
  // A read of a table of 8, behind a test that keeps the index in it. Now and
  // then the test is one off, and the read must stop the program.
  const guarded = (scope, pad) => {
    const d = `d${names++}`;
    const off = next(12) === 0 ? 1 : 0;
    const [low, high] = pick([[`${d} >= 0`, `${d} < ${8 + off}`], [`0 <= ${d}`, `${7 + off} >= ${d}`], [`${d} > -1`, `not (${d} > ${7 + off})`], [`(${d} > 0 or ${d} == 0)`, `${8 + off} > ${d}`]]);
    const [under, over] = pick([[`${d} < 0`, `${d} >= ${8 + off}`], [`${d} <= -1`, `${7 + off} < ${d}`], [`not (${d} >= 0)`, `not (${d} < ${8 + off})`]]);
    const read = `ints[${place(scope)}] = K[${d}] / ${1 + next(4)} + ${d} % 4`;
    if (next(4) === 0) {
      // Reads that look guarded and are not.
      const at = pick([d, `${d} - 1`, `${d} + 1`]);
      const bare = `ints[${place(scope)}] = K[${at}]`;
      const from = pick([int(scope, 1), `i32(bytes[${place(scope)}])`, `(${int(scope, 2)}) & 7`]);
      return pick([
        [`${pad}let ${d} = ${from}`, `${pad}if ${low} and ${high}`, `${pad}  ${bare}`, `${pad}else`, `${pad}  ints[1] = ${d}`, ...(next(2) ? [`${pad}  ${bare}`] : [])],
        [`${pad}let ${d} = ${from}`, `${pad}if ${low}`, `${pad}  if ${high}`, `${pad}    ints[1] += 1`, `${pad}  ${bare}`],
        [`${pad}let ${d} = ${from}`, `${pad}if ${low} and ${high}`, `${pad}  ints[1] += 1`, `${pad}${bare}`],
        [`${pad}mut ${d} = ${from}`, `${pad}if ${low} and ${high}`, `${pad}  ${d} += ${1 + next(3)}`, `${pad}  ${bare}`],
      ]);
    }
    return [`${pad}let ${d} = ${pick([int(scope, 2), `(${int(scope, 2)}) & 15`, `i32(bytes[${place(scope)}]) - ${next(9)}`])}`].concat(
      pick([
        [`${pad}if ${low} and ${high}`, `${pad}  ${read}`],
        [`${pad}if ${under} or ${over}`, `${pad}  ints[${d} & 7] = ${d}`, `${pad}else`, `${pad}  ${read}`],
        [`${pad}if ${low}`, `${pad}  if ${high}`, `${pad}    ${read}`],
        [`${pad}ints[${place(scope)}] = if ${low} and ${high} then K[${d}] else ${d}`],
        [`${pad}if ${low} and ${high} and K[${d}] > ${next(9)}`, `${pad}  ints[3] = ${d}`],
        [`${pad}ints[2] = guard(${d})`],
      ]),
    );
  };
  const block = (scope, vars, indent, depth) => {
    const pad = "  ".repeat(indent);
    const inside = [...scope];
    const out = [];
    if (next(4) === 0) out.push(...guarded(inside, pad));
    for (let i = 1 + next(depth > 0 ? 4 : 5); i > 0; i--) {
      const what = next(12);
      if (what < 3) {
        const name = `t${names++}`;
        const near = vars.length && next(2) ? pick(vars) : null;
        out.push(`${pad}let ${name} = ${near ? `${near} + ${1 + next(9)}` : value(inside, "i32")}`);
        // The variable moves on, and the name keeps what it was.
        if (near && next(2)) out.push(`${pad}${near} += ${1 + next(9)}`, `${pad}ints[(${name} * 4 + m * n) & 255] = ${name}`);
        inside.push(name);
      } else if (what < 8) {
        const view = pick(Object.keys(TYPES));
        out.push(`${pad}${view}[${place(inside)}] ${next(3) === 0 && view !== "bytes" ? "+=" : "="} ${value(inside, TYPES[view])}`);
      } else if (what === 8 && vars.length) {
        out.push(`${pad}${pick(vars)} ${pick(["=", "+=", "^="])} ${value(inside, "i32")}`);
      } else if (what === 9 && depth > 0) {
        out.push(`${pad}if ${int(inside, 1)} > ${int(inside, 1)}`, ...block(inside, vars, indent + 1, depth - 1));
      } else if (depth > 0) {
        const name = `i${names++}`;
        const from = pick(["0", "0", "0", "1", "n - 3", "m", "-2"]);
        const to = pick(["n", "n", "m", "n - 1", "m + 1", "3", "9"]);
        const by = pick(["", "", "", " by 3", " by 2", " by -2", " by m"]);
        out.push(`${pad}for ${name} in ${from}..${next(4) ? "" : "="}${to}${by}`, ...(next(2) ? block([...inside, name], vars, indent + 1, depth - 1) : block([...inside, name], [], indent + 1, 0)));
      }
    }
    if (out.length === 0) out.push(`${pad}ints[${place(inside)}] = ${int(inside, 1)}`);
    return out;
  };
  // Reads and writes close to a few names that may be below zero, all in one
  // small region, so that most meet another at the same or a near address.
  const VIEWS = ["B", "B", "S", "W", "W", "L"];
  const NUMBER = { B: "u32", S: "u32", W: "i32", L: "i64" };
  const near = () => pick(["p", "p", "q", "p + 1", "p + 1", "p - 1", "p + 2", "p - 3", "q + 1", "p + q", "p * 2", "p * 2 + 1", "(p + 1) * 2", "p - q", "q - p + 1", "p & 7", "2"]);
  const cell = () => {
    if (next(6) === 0) return [`load_i32(${pick(["p * 4 + 512", "512 + (p + 1) * 4", "q * 4 + 516", "520", "at", "at + 4", "at - 4"])})`, "i32"];
    const v = pick(VIEWS);
    // Now and then a part of the i32 at p, or the i64 that has it.
    if (next(3) === 0) return pick([[`B[p * 4 + ${next(5)}]`, "u32"], [`S[p * 2 + ${next(3)}]`, "u32"], [`W[p + ${next(2)}]`, "i32"], [`load_i64(512 + p * 4 - ${pick([0, 4])})`, "i64"]]);
    return [`${v}[${near()}]`, NUMBER[v]];
  };
  const read = () => {
    const [text, type] = cell();
    return type === "i32" ? text : `i32(${text})`;
  };
  const test = () => {
    const one = () => pick([`${read()} & 1 == 0`, "p > q", "p != 0", "sum & 2 != 0", `${read()} > ${read()}`]);
    return pick([one(), one(), `${one()} and ${one()}`, `${one()} or ${one()}`, `not (${one()} and ${one()})`, `(${one()} or ${one()}) and ${one()}`]);
  };
  // A loop that looks for something, and then code that asks how it ended.
  const search = (indent, depth) => {
    const pad = "  ".repeat(indent);
    const k = `k${names++}`;
    const end = pick(["6", "7", "p + 3"]);
    const most = `${k} < ${end}`;
    const hit = pick([`W[${k}] & 3 == 1`, `B[${k}] > 99`, `W[${k}] == ${k}`, `${k} != q`, `${k} * 2 > sum`, `S[${k}] & 1 == 0`]);
    const step = [`${k} += 1`, ...(next(3) === 0 ? [pick([`sum += ${k}`, `W[${k}] += 5`, "q += 1", ...(end === "p + 3" ? [] : [`p = ${k}`])])] : [])];
    const lines = pick([
      [`while ${most} and not (${hit})`, ...step.map((x) => `  ${x}`)],
      [`while ${most}`, `  if ${hit}`, "    break", ...step.map((x) => `  ${x}`)],
      ["while true", `  if not (${most})`, "    break", ...(next(2) ? [`  ${step.at(-1).startsWith("k") ? "sum += 1" : step.at(-1)}`] : []), `  if ${hit}`, ...(next(2) ? ["    sum += 3"] : []), "    break", ...step.map((x) => `  ${x}`)],
      ["while true", ...step.map((x) => `  ${x}`), `  if not (${pick([most, hit])}) or ${k} > 20`, "    break"],
      ["while true", ...step.map((x) => `  ${x}`), `  if not (${most})`, "    break"],
      ["while true", `  if ${most} and not (${hit})`, ...step.map((x) => `    ${x}`), "    continue", `  ${pick([`W[${k}] += 5`, "q += 1", `sum += touch(${k})`])}`, "  break"],
      [`for i${k} in ${k}..${end}`, `  ${k} = i${k}`, `  if ${hit}`, "    break"],
    ]);
    // Now and then by another name, or with a change in between.
    const name = next(3) === 0 ? `at${k}` : k;
    const between = [...(name === k ? [] : [`let ${name} = ${k}`]), ...(next(4) === 0 ? [pick([`W[${name}] = 1`, "q += 1", "p += 1", `${k} += 1`, `sum += touch(${k})`])] : [])];
    const ask = pick([most, most, hit, hit, `not (${most})`, `not (${hit})`, `${most} and ${hit}`]).replaceAll(k, name);
    const body = (d) => (d > 0 && next(2) ? close(indent + 1, d - 1) : [`${pad}  sum = sum * 7 + ${next(2) ? name : read()}`]);
    return [`mut ${k} = ${pick(["0", "p & 7", "q & 3", "-1"])}`, ...lines, ...between, `if ${ask}`].map((x) => pad + x).concat(body(depth), next(2) ? [`${pad}else`, ...body(depth)] : [], [`${pad}sum += ${name}`]);
  };
  const close = (indent, depth) => {
    const pad = "  ".repeat(indent);
    const out = [];
    for (let n = 2 + next(5); n > 0; n--) {
      const what = next(16);
      if (next(9) === 0) out.push(...search(indent, depth));
      else if (next(12) === 0) out.push(`${pad}if p >= 0`, `${pad}  sum += i32(load_u8(p))`, `${pad}sum += ${pick(["i32(B[p])", "i32(B[p + 1])", "W[p]"])}`);
      else if (what < 5) out.push(`${pad}sum = sum * 31 + ${read()}`);
      else if (what < 8) {
        const [text, type] = cell();
        const by = pick(["sum", `${read()}`, `${next(300)}`]);
        if (text.startsWith("load")) out.push(`${pad}store${text.slice(4, -1)}, ${type === "i32" ? by : `i64(${by})`})`);
        else out.push(`${pad}${text} ${pick(["=", "+="])} ${type === "i32" ? by : `${type}(${by})`}`);
      } else if (what === 8) out.push(`${pad}p = ${pick(["(p + 1) % 9", "q - 1", "(p * 3 + q) % 7", `${read()} % 6`])}`);
      else if (what === 9) out.push(`${pad}q = ${pick(["p", "p + 1", "-q", "(q + 2) % 5"])}`);
      else if (what === 10) out.push(`${pad}at = ${pick(["512 + p * 4", "at", "516 + q * 4"])}`);
      else if (what === 11) out.push(`${pad}sum += ${pick(["touch(p)", "touch(q)", "touch(p + 1)"])}`);
      else if (depth === 0) continue;
      else if (what < 14) out.push(`${pad}if ${test()}`, ...close(indent + 1, depth - 1), ...(next(2) ? [`${pad}else`, ...close(indent + 1, depth - 1)] : []));
      else if (what === 14) out.push(`${pad}for _ in 0..${1 + next(4)}`, ...close(indent + 1, depth - 1), ...(next(2) ? [`${pad}  if ${test()}`, `${pad}    ${pick(["break", "continue"])}`] : []));
      else out.push(`${pad}while ${test()}`, ...close(indent + 1, depth - 1), `${pad}  turns += 1`, `${pad}  if turns > 9`, `${pad}    break`);
    }
    return out.length ? out : [`${pad}sum += ${read()}`];
  };
  // h = h * 31 + x and its like, of which the optimizer does several passes
  // at a time; and some that look like it and are not.
  const recurrence = (k) => {
    const type = pick(["i32", "i32", "u32", "i64", "u64"]);
    const long = type.endsWith("64");
    const over = pick(["range", "range", "range", "array", "list", "slice", "table"]);
    const scope = [over === "range" ? "i" : "x", "a", ...(over !== "range" && next(2) ? ["i"] : [])];
    // Any number, or one that depends on the pass; now and then it stops the program.
    const one = () => {
      const v = pick(scope);
      return pick([v, v, `${v} * ${pick(scope)}`, `(${v} ^ 77)`, `popcnt(${v})`, `rotl(${v}, 3)`, `xs[${v} & 7]`, "i32(load_u8(1024 + (a & 7)))", ...(next(6) ? [] : [`xs[${v}]`, `100 / (${v} - 9)`])]);
    };
    const term = () => (type === "i32" ? one() : `${type}(${one()})`);
    const times = () => pick(["31", "33", "3", "2", "1", "0", "16777619", "65599", ...(type === "i32" ? ["MANY"] : []), ...(long ? ["1099511628211", "6364136223846793005"] : []), ...(type[0] === "i" ? ["-1", "-7"] : [])]);
    const linear = (d) => {
      if (d === 0) return "h";
      const e = linear(d - 1);
      return pick([`(${e}) * ${times()}`, `${times()} * (${e})`, `((${e}) << ${next(9)})`, `(${e} + ${term()})`, `(${term()} + ${e})`, `(${e} - ${term()})`, `(${term()} - ${e})`, `(${e} + ${linear(d - 1)})`, `(${e} - ${linear(d - 1)})`, ...(type[0] === "i" ? [`-(${e})`] : []), ...(next(5) ? [] : [`(${e} ^ ${term()})`, `(${e}) * (${term()})`, `(${e} >> 1)`, `(${times()} << (${e}))`])]);
    };
    const head = { range: pick(["for i in from..to", "for i in from..to", "for i in to - len..=to - 2", "for i in 1..=19", "for i in 2147483630..=2147483647", "for i in -3..16"]), array: "in xs", list: "in list", slice: "in part", table: "in K" }[over];
    const out = [`  mut h${k}: ${type} = ${pick(["0", "1", "5381"])}`, over === "range" ? `  ${head}` : `  for ${scope.includes("i") ? "i, x" : "x"} ${head}`];
    if (next(3) === 0) {
      out.push(`    let t = ${next(6) || type !== "i32" ? one() : linear(1)}`);
      scope.push("t");
    }
    for (let n = pick([1, 1, 1, 2, 3]); n > 0; n--) {
      out.push(`    ${pick([`h = ${linear(1 + next(3))}`, `h = h * ${times()} + ${term()}`, `h *= ${times()}`, `h += ${term()}`, `h -= ${term()}`, `h <<= ${next(5)}`, ...(next(8) ? [] : [`h += ${linear(1)}`, `h -= ${linear(1)}`, "h *= h"]), ...(next(8) ? [] : [`h ^= ${term()}`, "a += 1"])])}`);
    }
    return out.map((line) => line.replace(/\bh\b/g, `h${k}`));
  };
  return `memory 1

const MANY = 1000003

# In front of K, so that a read before K finds something.
const FIRST: i32[] = [77, 88, 99]
const K: i32[] = [3, 1, 4, 1, 5, 9, 2, 6]

fn first(d: i32) -> i32 => FIRST[d & 1]

fn guard(d: i32) -> i32
  if ${pick(["d < 0", "0 > d", "d <= -1", "not (d >= 0)"])}
    return d % 5
  let e = d ${pick(["- 0", "- 2", "+ 1", "* 1"])}
  if ${pick(["e >= 8 or e < 0", "e < 0 or 7 < e", "not (e < 8 and e >= 0)"])}
    return -1
  K[e] + e / 2

fn work(n, m, base: i32) -> i32
  # They overlap, so the order of reads and writes shows.
  let bytes = view_u8(1024 + base), ints = view_i32(1024 + base * 4), longs = view_i64(1536), floats = view_f64(2048 + base * 8)
  mut a = first(m), b = m
${block(["n", "m", "base", "a", "b"], ["a", "b"], 1, 3).join("\n")}
  for turn in 0..n
${block(["n", "m", "base", "a", "b", "turn"], ["a", "b"], 2, 2).join("\n")}
  a ^ b

export fn run(n, m, base: i32) -> i32
  for i in 0..2048
    store_i32(i * 4, i * 40503)
  work(n, m, base)

# The ends of the i32 range as bounds.
export fn edges(from, to: i32) -> i32
  mut passes = 0
  for i in from..to
    passes += 1
    if passes > 20
      break
  for i in from..to
    store_i32(4096 + (i & 7) * 4, load_i32(4096 + ((i + 1) & 7) * 4) + i)
  mut seen = 0
  for i in from..to by 1000000007
    seen = seen * 31 + i
  for i in to..=from by -1000000007
    seen = seen * 31 + i
  passes + seen

# Changes memory, and is too long to be copied into its caller every time.
fn touch(x: i32) -> i32
  let W = view_i32(512)
  mut sum = 0
  for i in -2..3
    W[x + i] ^= (x + 3) * 77 + i
    sum = sum * 3 + W[i]
  sum

# Copied into close, which gets cleaned before the later passes for it.
fn mix(sum, x: i32) -> i32 => sum * 31 + x

export fn close(from, to, start: i32) -> i32
  let B = view_u8(512), S = view_u16(512), W = view_i32(512), L = view_i64(512)
  mut p = from, q = to, sum = start, turns = 0, at = 512
${close(1, 3).join("\n")}
  sum = mix(sum, p * 5 + q)
  sum + turns

export fn sums(from, to, len: i32) -> i32
  let xs = i32[len]
  for i in 0..len
    xs[i] = i * 77 - 100
  let list = xs.to_list(), part = slice_i32(1024, len)
  mut a = from
${[0, 1, 2, 3].map((k) => recurrence(k).join("\n")).join("\n")}
  i32(h0) ^ i32(h1) ^ i32(h2) ^ i32(h3) ^ a
`;
}

const RUNS = [[0, 0, 0], [1, 2, 1], [5, 4, 2], [8, 7, 3], [-3, 11, 0]];
const LOW = -2147483648;
const HIGH = 2147483647;
const CLOSE = [[0, 0, 0], [1, 2, 1], [-3, 4, 2], [5, -4, 7], [-6, -5, 3]];
const EDGES = [[HIGH, LOW], [HIGH - 1, HIGH], [HIGH - 2, HIGH], [HIGH - 5, HIGH], [LOW, LOW], [LOW, LOW + 1], [LOW, LOW + 4], [LOW, LOW + 7]];

const SUMS = [[0, 0, 0], [0, 3, 3], [-2, 2, 4], [0, 8, 8], [-9, 0, 9], [3, 26, 23], [HIGH - 6, HIGH, 11], [LOW, LOW + 13, 12]];

/** What every function of a loop program gives, and leaves in memory. */
export function loopResults(exports) {
  const seen = [];
  const note = (name, args) => {
    let got;
    try {
      got = exports[name](...args);
    } catch (e) {
      got = e.constructor.name;
    }
    let sum = 0;
    // NaNs may differ in their bits, so a NaN counts as one value.
    const f = new Float64Array(exports.memory.buffer);
    const u = new Int32Array(exports.memory.buffer);
    for (let i = 0; i < 2048; i++) sum = Math.imul(sum ^ (Number.isNaN(f[i >> 1]) ? 7 : u[i]), 16777619);
    seen.push(`${name}(${args}) ${got} ${sum}`);
  };
  for (const args of RUNS) note("run", args);
  for (const args of CLOSE) note("close", args);
  for (const args of SUMS) note("sums", args);
  for (const args of EDGES) note("edges", args);
  return seen;
}
