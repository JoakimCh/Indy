import assert from "node:assert/strict";
import { compile, instantiateIndy, COMPILE_OPTIONS } from "../src/indy.js";

const entry = "/generated/app.indy";
const lib = "/generated/support.indy";
const support = `
pub struct Box
  value: i32

pub fn Box.read(self) -> i32
  self.value

pub fn value(n: i32, omit: bool) -> Box?
  if omit
    return null
  Box(n)
`;

function sourceOf({ bias, divisor, limit, offset }) {
  return `
import support as dep
extern fn note(n: i32) -> i32

module policy
  pub fn hidden(n: i32) -> bool
    n % ${divisor} == 0

export fn run() -> i32
  let total = ${bias}
  mut result = total
  for i in 0..${limit}
    let total = i + ${offset}
    let item = dep.value(total, policy.hidden(i))
    if let total = item
      result += total.read()
    else
      let total = note(i)
      result -= total
    if i % 2 == 0 or note(i * 2) > 0
      result += 1
  result + total
`;
}

let seed = 0x1435ab;
function random(max) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed % max;
}

for (let index = 0; index < 64; index++) {
  const params = { bias: random(31) - 15, divisor: 2 + random(7), limit: random(23), offset: random(17) };
  const source = sourceOf(params);
  const trace = [];
  let expected = params.bias;
  for (let i = 0; i < params.limit; i++) {
    if (i % params.divisor === 0) {
      trace.push(i);
      expected -= i;
    } else {
      expected += i + params.offset;
    }
    if (i % 2 !== 0) trace.push(i * 2);
    expected++;
  }
  expected += params.bias;

  for (const optimize of [true, false]) {
    const label = `case ${index}, optimize=${optimize}\n${source}`;
    const { bytes, neededEnv } = compile(source, {
      file: entry,
      readFile(path) {
        if (path === lib) return support;
        throw new Error(`unexpected file: ${path}`);
      },
      optimize,
    });
    assert(WebAssembly.validate(bytes, COMPILE_OPTIONS), label);
    const seen = [];
    const instance = await instantiateIndy(bytes, null, neededEnv, {
      note(n) {
        seen.push(n);
        return n;
      },
    });
    assert.equal(instance.exports.run(), expected, label);
    assert.deepEqual(seen, trace, label);
  }
}
console.log("all 64 generated programs passed in both compiler modes");
