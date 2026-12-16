# Performance

Four benchmarks, each run in Node. C is compiled by Clang to `wasm32` and run in the same Node, so both languages reach the same V8 backend, and the differences come from the Wasm each compiler hands it.

- [Hashes and ciphers against C](#hashes-and-ciphers-against-c): thirteen real kernels, written the same way in Indy and in C, each in Indy's fast and small builds and Clang's `-O3` and `-Os`.
- [Small kernels against JavaScript and C](#small-kernels-against-javascript-and-c): four loops, one of them almost nothing but calls.
- [Particles: layout and SIMD](#particles-layout-and-simd): one simulation step, in several data layouts and with SIMD.
- [Swarm: Indy, JavaScript, and a shader](#swarm-indy-javascript-and-a-shader): particle life with a neighbor grid, against the same code in JavaScript and an all-pairs WebGL2 shader.

The first two sections are written by their scripts, between the comments that mark them. Compile time is measured on its own, with `node scripts/bench_compile.mjs`.

<!-- begin: bench_compare -->
## Hashes and ciphers against C

Node v22.23.5 on linux x64, 2026-12-16. Every module compiles straight to V8's optimizing tier (`--no-liftoff`). Each kernel processes 1,048,576 bytes per call. Four builds of each kernel run in turn, so all see the same machine load, and each keeps the fastest of fifteen samples taken after a warmup:

- **Indy fast** is the default optimized build (`indy compile`).
- **Indy small** is the build for small code (`indy compile --small`, or `optimize: "size"`).
- **C -O3** and **C -Os** are Clang `-O3 -mbulk-memory` and `-Os -mbulk-memory` for `wasm32`, run in the same Node.

Before timing, every result must match the reference: `node:crypto`, `zlib`, or a JavaScript version checked against published vectors. `node scripts/test_compare.mjs` checks many more lengths.

Throughput in MB/s, higher is better. The fastest build of each kernel is in bold, with any build within 1% of it, which is within the noise.

| Kernel | Indy fast | Indy small | C -O3 | C -Os |
|---|---:|---:|---:|---:|
| FNV-1a 32 | 710 | **719** | 710 | 710 |
| CRC-32 | **965** | **966** | 902 | 901 |
| MurmurHash3 x86_32 | **2676** | **2668** | 2464 | 2468 |
| xxHash32 | **5651** | **5670** | **5658** | **5653** |
| SipHash-2-4 | 1940 | **1964** | **1948** | 1940 |
| MD5 | **384** | **387** | 378 | 374 |
| SHA-1 | **324** | 263 | 262 | 217 |
| SHA-256 | **248** | 188 | 192 | 191 |
| SHA-512 | **346** | 285 | 287 | 294 |
| SHA3-256 | **349** | 343 | 339 | 335 |
| BLAKE2s-256 | **424** | 342 | 351 | 326 |
| ChaCha20 | 509 | 508 | **536** | 471 |
| AES-128-CTR | **233** | 184 | 190 | 187 |

Module size in bytes, lower is better; the smallest build of each kernel is in bold.

| Kernel | Indy fast | Indy small | C -O3 | C -Os |
|---|---:|---:|---:|---:|
| FNV-1a 32 | **169** | **169** | 573 | 405 |
| CRC-32 | 531 | **494** | 1,076 | 792 |
| MurmurHash3 x86_32 | **366** | **366** | 624 | 624 |
| xxHash32 | **535** | **535** | 923 | 835 |
| SipHash-2-4 | 806 | **779** | 1,166 | 1,045 |
| MD5 | **964** | **964** | 1,785 | 1,598 |
| SHA-1 | 3,769 | **904** | 2,211 | 1,307 |
| SHA-256 | 13,886 | **1,307** | 2,747 | 1,677 |
| SHA-512 | 8,374 | **1,821** | 4,380 | 2,246 |
| SHA3-256 | 1,967 | **1,642** | 2,616 | 2,128 |
| BLAKE2s-256 | 7,729 | **1,755** | 2,398 | 2,131 |
| ChaCha20 | **1,383** | **1,383** | 1,917 | 1,463 |
| AES-128-CTR | 3,713 | **1,708** | 2,752 | 2,517 |

Each Indy build against each C build, as the geometric mean over the kernels of Indy's time, or bytes, divided by C's. 1.00× is a tie, and below 1.00× Indy is faster, or smaller.

| | Time vs C -O3 | Time vs C -Os | Bytes vs C -O3 | Bytes vs C -Os |
|---|---:|---:|---:|---:|
| Indy fast | 0.91× | 0.88× | 0.97× | 1.26× |
| Indy small | 0.99× | 0.96× | 0.53× | 0.69× |

### What lets Indy keep up

Each Indy kernel is written in plain Indy, and the C twin in plain portable C. No intrinsics or SIMD are used on either side. These language features and optimizations close most of the gap:

- **Integer builtins.** `rotl`, `rotr`, `bswap`, `>>>`, and the unsigned operations are single instructions or short sequences, not calls.
- **Wide memory access.** `load_i64`, `store_i64`, `view_u16`, and `view_i64` read a whole word at once.
- **`const` arrays.** Round constants and S-boxes are immutable tables, stored in linear memory in the narrowest width that holds every entry, as C stores them. When the index is known, the entry is folded into a literal. When the compiler can prove the index in range, as with a loop counter or a masked value, the read is a single load; otherwise one compare guards it.
- **`mut` parameters.** A quarter round or mixing step can update the caller's locals directly. An optimized build copies a small one into the call site, so 16 cipher words stay in Wasm locals instead of an array.
- **Full unrolling.** A `for` loop with constant bounds is copied once per step when the counter selects a table entry, a view slot, or an address. Then table reads become literals and addresses become fixed instruction offsets.
- **Address folding.** A constant part of an address, such as `base + 16`, moves into the load or store instruction's offset. An index cut from a word, `te[(x >> 16) & 255]`, takes the entry size into its shift and mask, `(x >> 14) & 1020`, as Clang does.
- **Bit algebra.** `(a & b) ^ (a & c)` reads `a` once, as `a & (b ^ c)`, which takes an operation out of every SHA-2 round and SHA-1's middle twenty.
- **Rotated loops.** `while` and `for` test the condition at the bottom, which saves a branch per iteration.
- **Cleanup after inlining and unrolling.** A counter that unrolling made constant folds into the code around it, so `if i & 3 == 0` in an unrolled loop disappears where it is false. Values nobody reads, code that cannot run, blocks nothing branches to, and unused locals are dropped. Locals whose values are never live at the same time share one slot, so an unrolled SHA-256 needs 14 locals rather than hundreds.
- **Tests without branches.** `lo <= x and x <= hi` on a name with constant bounds is one unsigned compare, `(x - lo) <=u (hi - lo)`. Comparisons of names and constants join with `i32.and` and `i32.or` rather than an `if`, and `not` of a comparison is the opposite comparison.
- **Inlining.** Small functions are copied into their callers, and one of a dozen instructions or fewer always is, however much the caller has already grown. A function called from one place moves there and is dropped, unless it is large and that place is a loop, where V8 runs the call faster.

Before these changes, SHA-3 took 3.7× as long as C, BLAKE2s 2.5×, and ChaCha20 4.5×. Where the fast build runs ahead, as on SHA-1, SHA-256 and BLAKE2s, it has unrolled round loops that Clang keeps rolled; the cost is size. The small build unrolls no loops, and copies a function into its callers only where that makes the module smaller, or where the function is small and the call sits in a loop: there a call costs more time than the copy costs bytes. All four builds run on the same V8 backend, so the differences come from the Wasm each compiler hands it.

The sources are in [tests/compare](../tests/compare). Re-run with `node scripts/bench_compare.mjs`, or add `--write docs/PERFORMANCE.md` to refresh this section. To see why one side is faster, `node scripts/compare_wat.mjs` writes both modules as WAT to `dist/wat` and counts their instructions, locals, loads, stores, branches, and calls.
<!-- end: bench_compare -->

<!-- begin: bench -->
## Small kernels against JavaScript and C

Same kernels, one process, Node v22.23.5 on linux x64, 2026-12-13. Times are milliseconds per call after a short warmup. Lower is faster. The “× JS” columns divide that time by JavaScript’s time, so 0.50× means twice as fast as JavaScript and 2.00× means half as fast.

Indy is the compiled Wasm from `scripts/bench.mjs`. JavaScript is the same algorithm in ordinary Node. C is Clang `-O3` to `wasm32`, instantiated in that same Node. All three must return the same checksum or the run stops.

| Task | JS ms | Indy ms | Indy × JS | C ms | C × JS |
|---|---:|---:|---:|---:|---:|
| Recursive fib(32) | 26.160 | 10.718 | 0.41× | 11.118 | 0.43× |
| Integer mix, 5,000,000 steps | 7.428 | 5.651 | 0.76× | 1.380 | 0.19× |
| Sieve of primes below 100,000 | 0.772 | 0.795 | 1.03× | 0.250 | 0.32× |
| Mandelbrot checksum 120×80, 40 iterations | 0.545 | 0.457 | 0.84× | 0.504 | 0.93× |

### What the numbers are saying

Indy and JavaScript land in the same order of magnitude on numeric work. On this machine the tight integer loop takes Indy 0.76× as long as JavaScript, and C 0.19×. The sieve, which allocates a fresh array every call in Indy and JavaScript, is 1.03× for Indy and 0.32× for C, which only clears a static buffer. The Mandelbrot escape loop takes Indy 0.84× as long as JavaScript, and C 0.93×.

Recursive Fibonacci is where Wasm pulls ahead of JavaScript: Indy takes 0.41× as long, C 0.43×. That kernel is almost nothing but calls, and a Wasm call is cheaper here than a JavaScript call. Both compilers turn the second call, `fib(n - 1) + fib(n - 2)`, into a loop that adds into an accumulator, so only half the calls remain.

The integer mix is where C stays ahead. Each step is `s = s * 33 + i`, so every step waits for the one before it. Clang rewrites the recurrence algebraically to compute several steps at once from `33^k` and partial sums of `i`. That breaks the dependency chain. Indy keeps the steps in order and is bound by the latency of one multiply and one add per step. The [hashes and ciphers](#hashes-and-ciphers-against-c) above are closer to real code.

None of this is a frame of a game. It does not include painting pixels, calling back into the host, or waiting on the microphone. It is the cost of the computation once it is already inside one function.

Re-run with `node scripts/bench.mjs`, or add `--write docs/PERFORMANCE.md` to refresh this section.
<!-- end: bench -->

## Particles: layout and SIMD

`node scripts/bench_particles.mjs` moves 32,768 particles per step and checks that every layout ends with the same checksum. It separates the cost of the data layout from the cost of the arithmetic. One run on Node v22.23.5 with Clang 18, 880 steps per variant, 2026-12-13:

| Build | Wasm bytes | Median time per step |
|---|---:|---:|
| Indy, checked `f32` slices | 1,275 | 0.090 ms |
| Indy, packed `f32` slices | 971 | 0.073 ms |
| Indy, packed `f64` slices | 1,011 | 0.077 ms |
| Indy, raw `f64` views | 1,094 | 0.063 ms |
| Indy, GC `f64` arrays | 882 | 0.089 ms |
| Indy, explicit SIMD over `f32` | 1,401 | 0.030 ms |
| Clang `-O3`, scalar `f32` | 727 | 0.081 ms |
| Clang `-O3`, SIMD `f32` | 923 | 0.028 ms |

Packed `f64` slices keep up with GC arrays. With `f32` arithmetic, the packed `f32` loop is as fast as the `f64` one and a little ahead of Clang's scalar build. Before Indy had a scalar `f32`, each access converted to and from `f64`, and that loop took 0.102 ms. Explicit four-lane SIMD is about two and a half times as fast as the scalar loop and level with Clang's own vectorized build.

`--c-simd` adds Clang's SIMD build. Every Indy number comes from Indy's own compiler and optimizer; no other tool rewrites its output.

These are times for the simulation kernel alone. A frame in the browser also includes drawing, scheduling, and moving data into the host.

## Swarm: Indy, JavaScript, and a shader

[`examples/lab/web_swarm`](../examples/lab/web_swarm.html) is particle life: six species that attract or repel each other within a radius of 1. Each step sorts the particles into a grid of unit cells with a counting sort, then each particle visits only the 3×3 cells around it. Indy compares four neighbors at a time with `f32x4`, branch-free. [`web_swarm.js`](../examples/lab/web_swarm.js) is the same algorithm in plain JavaScript over the same Wasm memory, one pair at a time, so the page can switch engines mid-run.

`node scripts/bench_swarm.mjs` warms a swarm up, checks that one step of each lands in the same place, and times the median of 40 steps. One run on Node v22.23.5, 2026-12-13:

| Particles | Indy | JavaScript | JavaScript / Indy |
|---:|---:|---:|---:|
| 4,096 | 0.76 ms | 2.28 ms | 3.0× |
| 16,384 | 3.44 ms | 12.25 ms | 3.6× |
| 32,768 | 6.26 ms | 23.82 ms | 3.8× |
| 65,536 | 12.34 ms | 38.04 ms | 3.1× |

The JavaScript times vary by a fifth from run to run on this machine. Indy's are steadier, and about a fifth lower than before the swarm's force math moved to `f32`.

`node scripts/bench_swarm.mjs --threads 4` also builds the swarm over shared memory and runs each step on four threads: three workers and the main thread. The main thread sorts and moves the particles; the threads fill the coefficient table and find the forces between them, taking 64 particles at a time from an atomic counter. It checks that a threaded step equals a single-threaded one bit for bit. One run on the same 4-thread machine, 2026-12-14:

| Particles | One thread | Four threads | Speedup |
|---:|---:|---:|---:|
| 4,096 | 0.81 ms | 0.50 ms | 1.6× |
| 16,384 | 3.16 ms | 1.34 ms | 2.4× |
| 32,768 | 8.60 ms | 2.90 ms | 3.0× |
| 65,536 | 16.43 ms | 5.44 ms | 3.0× |

This machine's times vary by a third between runs, so compare within a row. The sort and the move stay on one thread, about a fifth of the step, which caps four threads at about 3×. A small swarm gains less, since each phase costs a message to every worker and back.

The page also has a WebGL2 engine. A fragment shader can only write its own pixel, so it cannot scatter particles into grid cells; it compares every pair, n² work against Indy's n. Its time depends on the GPU, so the page measures it live: press "Race them all". On small swarms a fast GPU can keep up. Each doubling of the swarm makes the shader's work four times as large, and Indy's twice.
