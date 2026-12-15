// Threads: Node worker threads running one module over a shared memory.
// Atomic adds must not lose an update, a barrier built from wait and
// notify must hold every thread until all arrive, and a panic in one
// worker must come back as an error without stopping the pool.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compile, instantiateIndy } from "../src/indy.js";
import { startThreads } from "../src/indy-threads.js";
import { sharedMemoryLimits } from "../src/indy-runtime.js";

const source = `memory 1..4 shared

const COUNTER: i32 = 1024
const BARRIER: i32 = 1088
const SLOTS: i32 = 1152

# Every thread adds one to the counter n times.
export fn count_up(index: i32, n: i32) -> i32
  for i in 0..n
    atomic_add_i32(COUNTER, 1)
  index

export fn counter() -> i32
  atomic_load_i32(COUNTER)

# The last thread to arrive starts the next generation and wakes the rest.
fn barrier(threads: i32)
  let generation = atomic_load_i32(BARRIER + 4)
  if atomic_add_i32(BARRIER, 1) == threads - 1
    atomic_store_i32(BARRIER, 0)
    atomic_add_i32(BARRIER + 4, 1)
    atomic_notify(BARRIER + 4, threads)
  else
    while atomic_load_i32(BARRIER + 4) == generation
      atomic_wait_i32(BARRIER + 4, generation, -1)

# Each round every thread writes its slot, waits for all, then reads its
# neighbor's: without the barrier it would read last round's value.
export fn rounds(index: i32, threads: i32, n: i32) -> i32
  let slots = slice_i32(SLOTS, threads)
  mut sum = 0
  for r in 0..n
    slots[index] = r * 100 + index
    barrier(threads)
    sum += slots[(index + 1) % threads]
    barrier(threads)
  sum

export fn picky(index: i32, bad: i32) -> i32
  if index == bad
    panic("thread \\{index} gives up")
  index * 10
`;

const THREADS = 4;
for (const optimize of [false, true]) {
  const { bytes, wat } = compile(source, { optimize });
  assert.match(wat, /\(import "indy:thread" "memory" \(memory 1 4 shared\)\)/);
  assert.deepEqual(sharedMemoryLimits(bytes), { name: "memory", initial: 1, maximum: 4, shared: true });
  const main = await instantiateIndy(bytes, () => {});
  const memory = main.exports.memory;
  assert.ok(memory.buffer instanceof SharedArrayBuffer);

  const pool = await startThreads(bytes, { memory, count: THREADS });
  try {
    assert.deepEqual(await pool.run("count_up", 20000), [0, 1, 2, 3]);
    assert.equal(main.exports.counter(), THREADS * 20000, "atomic adds lost an update");

    const n = 50;
    const sums = await pool.run("rounds", THREADS, n);
    sums.forEach((sum, i) => assert.equal(sum, (100 * n * (n - 1)) / 2 + n * ((i + 1) % THREADS), `thread ${i} read a slot too early`));

    await assert.rejects(pool.run("picky", 2), /worker 2: panic: thread 2 gives up/);
    assert.deepEqual(await pool.run("picky", -1), [0, 10, 20, 30]);
    await assert.rejects(pool.run("nothing"), /exports no function nothing/);
  } finally {
    pool.close();
  }
}

// The swarm example on 3 threads: each particle's forces are found the same
// way on any thread, so a threaded step equals the single-threaded one exactly.
{
  const swarm = readFileSync(new URL("../examples/lab/web_swarm.indy", import.meta.url), "utf8");
  for (const optimize of [false, true]) {
    const { bytes } = compile(swarm, { optimize, sharedMemory: true });
    const { exports: e } = await instantiateIndy(bytes, () => {});
    const pool = await startThreads(bytes, { memory: e.memory, count: 2 });
    try {
      for (const n of [1001, 5000]) {
        const s = e.create(n, 3);
        for (let t = 0; t < 5; t++) e.step(s);
        const view = () => new Float32Array(e.memory.buffer, e.state_offset(s), 5 * e.stride(s));
        const start = view().slice();
        e.step(s);
        const single = view().slice();
        view().set(start);
        const header = e.begin_step(s);
        for (const phase of ["coefficients", "forces"]) {
          const others = pool.run(phase, header);
          e[phase](2, header);
          await others;
        }
        e.end_step(s);
        assert.ok(view().every((v, i) => Object.is(v, single[i])), `a threaded swarm step of ${n} differs`);
      }
    } finally {
      pool.close();
    }
  }
}

// A shared named memory: workers count into it with its own atomics, and
// the main instance, which shares it, sees every count; the unshared named
// memory stays each instance's own.
{
  const source = `memory 1..2 shared
memory counts 1..2 shared
memory own 1

export fn tally(thread: i32, n: i32) -> i32
  let slots = counts.view_i32(0)
  for i in 0..n
    counts.atomic_add_i32(4 * (i % 8), 1)
    own.store_i32(0, own.load_i32(0) + 1)
  slots[0] + 0 * thread

export fn total() -> i32
  mut sum = 0
  for i in 0..8
    sum += counts.atomic_load_i32(4 * i)
  sum

export fn mine() -> i32
  own.load_i32(0)
`;
  for (const optimize of [false, true]) {
    const bytes = compile(source, { optimize }).bytes;
    const { exports: e } = await instantiateIndy(bytes, () => {});
    assert.ok(e.counts.buffer instanceof SharedArrayBuffer, "a shared named memory is shared");
    assert.ok(!(e.own.buffer instanceof SharedArrayBuffer), "an unshared named memory is not");
    const pool = await startThreads(bytes, { memory: e.memory, memories: { counts: e.counts }, count: THREADS });
    try {
      await pool.run("tally", 4000);
      assert.equal(e.total(), THREADS * 4000, "no count lost in the shared named memory");
      assert.equal(e.mine(), 0, "the main instance's own memory is its own");
    } finally {
      pool.close();
    }
  }
  assert.throws(() => compile("memory 1..2\nmemory counts 1..2 shared\n\nfn main()\n  print(1)\n"), /the main memory must be too/);
}

// A shared memory must say how far it may grow.
assert.throws(() => compile("memory 1 shared\n\nfn main()\n  print(1)\n"), /shared memory needs a maximum/);
console.log("all thread checks passed: atomics, wait and notify, and panics across workers");
