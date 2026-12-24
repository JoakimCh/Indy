# Performance

Four benchmarks, each run in Node. C is compiled by Clang to `wasm32` and run in the same Node, so both languages reach the same V8 backend, and the differences come from the Wasm each compiler hands it.

- [Hashes and ciphers against C](#hashes-and-ciphers-against-c): fourteen real kernels, written the same way in Indy and in C, each in Indy's fast and small builds and Clang's `-O3` and `-Os`.
- [Small kernels against JavaScript and C](#small-kernels-against-javascript-and-c): four loops, one of them almost nothing but calls.
- [Particles: layout and SIMD](#particles-layout-and-simd): one simulation step, in several data layouts and with SIMD.
- [Swarm: Indy, JavaScript, and a shader](#swarm-indy-javascript-and-a-shader): particle life with a neighbor grid, against the same code in JavaScript and an all-pairs WebGL2 shader.

The first two sections are written by their scripts, between the comments that mark them. Compile time is measured on its own, with `node scripts/bench_compile.mjs`.

<!-- begin: bench_compare -->
## Hashes and ciphers against C

Node v26.15.1 on linux x64, 2026-12-24. Every module compiles straight to V8's optimizing tier (`--no-liftoff`). Each kernel processes 1,048,576 bytes per call. Four builds of each kernel run in turn, so all see the same machine load, and each keeps the fastest of fifteen samples taken after a warmup:

- **Indy fast** is the default optimized build (`indy compile`).
- **Indy small** is the build for small code (`indy compile --small`, or `optimize: "size"`).
- **C -O3** and **C -Os** are Clang `-O3 -mbulk-memory` and `-Os -mbulk-memory` for `wasm32`, run in the same Node.

Before timing, every result must match the reference: `node:crypto`, `zlib`, or a JavaScript version checked against published vectors. `node scripts/test_compare.mjs` checks many more lengths.

Throughput in MB/s, higher is better. The fastest build of each kernel is in bold, with any build within 1% of it, which is within the noise.

| Kernel | Indy fast | Indy small | C -O3 | C -Os |
|---|---:|---:|---:|---:|
| FNV-1a 32 | 931 | 930 | **958** | 910 |
| CRC-32 | **1192** | 1136 | 1170 | 1167 |
| MurmurHash3 x86_32 | **3768** | 3095 | 2895 | 2890 |
| xxHash32 | **8020** | 7951 | **8052** | **7983** |
| SipHash-2-4 | **2207** | **2207** | 1997 | 2000 |
| MD5 | **530** | 450 | 381 | 389 |
| SHA-1 | **451** | 344 | 302 | 278 |
| SHA-256 | **311** | 256 | 214 | 220 |
| SHA-512 | **509** | 442 | 369 | 358 |
| SHA3-256 | 498 | 489 | **515** | 503 |
| BLAKE2s-256 | **521** | 470 | 455 | 403 |
| Poly1305 | **1839** | 1820 | 1769 | 1726 |
| ChaCha20 | **692** | **695** | **698** | 610 |
| AES-128-CTR | **325** | 320 | 260 | 259 |

Module size in bytes, lower is better; the smallest build of each is in bold.

| Kernel | Indy fast | Indy small | C -O3 | C -Os |
|---|---:|---:|---:|---:|
| FNV-1a 32 | **169** | **169** | 573 | 405 |
| CRC-32 | 515 | **493** | 1,076 | 792 |
| MurmurHash3 x86_32 | 366 | **361** | 624 | 624 |
| xxHash32 | **530** | **530** | 923 | 835 |
| SipHash-2-4 | 704 | **695** | 1,166 | 1,045 |
| MD5 | 1,581 | **950** | 1,785 | 1,598 |
| SHA-1 | 3,814 | **880** | 2,211 | 1,307 |
| SHA-256 | 5,499 | **1,245** | 2,747 | 1,677 |
| SHA-512 | 7,849 | **1,761** | 4,380 | 2,246 |
| SHA3-256 | 1,854 | **1,593** | 2,616 | 2,128 |
| BLAKE2s-256 | 5,468 | **1,490** | 2,398 | 2,131 |
| Poly1305 | 1,032 | **1,012** | 1,528 | 1,376 |
| ChaCha20 | 1,259 | **1,196** | 1,917 | 1,463 |
| AES-128-CTR | 3,389 | **1,701** | 2,752 | 2,517 |

Each Indy build against each C build, as the geometric mean of Indy's time, or bytes, divided by C's. 1.00× is a tie, and below 1.00× Indy is faster, or smaller.

| | Time vs C -O3 | Time vs C -Os | Bytes vs C -O3 | Bytes vs C -Os |
|---|---:|---:|---:|---:|
| Indy fast | 0.86× | 0.83× | 0.87× | 1.11× |
| Indy small | 0.93× | 0.90× | 0.52× | 0.66× |

### Programs against C

The same four builds of programs of other kinds: copying bytes, reading bits, arithmetic with `f64` and with whole numbers, comparing and swapping, looking up keys, calling itself. Milliseconds per run, lower is better.

| Kernel | Indy fast | Indy small | C -O3 | C -Os |
|---|---:|---:|---:|---:|
| LZ4 decompress, 1 MB of text | 1.12 | **1.08** | 1.12 | 1.16 |
| Inflate, 1 MB of text | **2.01** | 2.10 | 3.16 | 2.48 |
| N-body, 10,000 steps | **0.532** | 0.629 | 0.596 | 0.591 |
| N-body with structs | **0.437** | **0.436** | 0.469 | 0.463 |
| Matrix multiply, 200 × 200 | **3.53** | 4.28 | 3.83 | 4.31 |
| Quicksort, 100,000 numbers | **6.55** | **6.55** | 6.68 | **6.51** |
| Edit distance, 2 × 2,000 letters | **4.14** | **4.15** | 4.20 | 4.19 |
| Hash table, 100,000 keys | 1.62 | 1.68 | **1.51** | **1.52** |
| FFT, 16,384 points | 0.311 | **0.273** | 0.283 | 0.295 |
| JPEG blocks (IDCT), 512 × 512 pixels | **0.527** | 0.638 | 0.555 | 0.583 |
| X25519, 20 key exchanges | **1.43** | 1.49 | 1.44 | 1.53 |
| 10 queens | 0.166 | 0.165 | 0.165 | **0.163** |

Module size in bytes, lower is better; the smallest build of each is in bold.

| Kernel | Indy fast | Indy small | C -O3 | C -Os |
|---|---:|---:|---:|---:|
| LZ4 decompress, 1 MB of text | 666 | **555** | 1,258 | 886 |
| Inflate, 1 MB of text | 4,375 | **2,427** | 5,815 | 2,998 |
| N-body, 10,000 steps | 3,798 | **1,293** | 2,740 | 1,767 |
| N-body with structs | **1,567** | **1,567** | 2,748 | 1,775 |
| Matrix multiply, 200 × 200 | 535 | **376** | 881 | 572 |
| Quicksort, 100,000 numbers | **687** | **687** | 911 | 902 |
| Edit distance, 2 × 2,000 letters | **368** | **368** | 778 | 616 |
| Hash table, 100,000 keys | 729 | **617** | 1,072 | 1,072 |
| FFT, 16,384 points | **517** | **517** | 747 | 745 |
| JPEG blocks (IDCT), 512 × 512 pixels | 3,986 | **871** | 1,567 | 1,487 |
| X25519, 20 key exchanges | 5,950 | **3,688** | 12,100 | 4,762 |
| 10 queens | **235** | **235** | 482 | 482 |

Each Indy build against each C build, as the geometric mean of Indy's time, or bytes, divided by C's. 1.00× is a tie, and below 1.00× Indy is faster, or smaller.

| | Time vs C -O3 | Time vs C -Os | Bytes vs C -O3 | Bytes vs C -Os |
|---|---:|---:|---:|---:|
| Indy fast | 0.95× | 0.95× | 0.72× | 0.97× |
| Indy small | 0.99× | 0.99× | 0.50× | 0.67× |

N-body is there twice. The first keeps the bodies in linear memory, as the C does; the second has an Indy struct for each, against the same C.

### What lets Indy keep up

Each Indy kernel is written in plain Indy, and the C twin in plain portable C. No intrinsics or SIMD are used on either side. These language features and optimizations close most of the gap:

- **Integer builtins.** `rotl`, `rotr`, `bswap`, `>>>`, and the unsigned operations are single instructions or short sequences, not calls.
- **Wide memory access.** `load_i64`, `store_i64`, `view_u16`, and `view_i64` read a whole word at once.
- **`const` arrays.** Round constants and S-boxes are immutable tables, stored in linear memory in the narrowest width that holds every entry, as C stores them. When the index is known, the entry is folded into a literal. When the compiler can prove the index in range, as with a loop counter, a masked value, or a test such as `if i >= 30` that has returned, the read is a single load; otherwise one compare guards it.
- **`mut` parameters.** A quarter round or mixing step can update the caller's locals directly. An optimized build copies a small one into the call site, so 16 cipher words stay in Wasm locals instead of an array.
- **Full unrolling.** A `for` loop with constant bounds is copied once per step when the counter selects a table entry, a view slot, or an address. Then table reads become literals and addresses become fixed instruction offsets.
- **Unrolling as far as the variables rotate.** The rounds of a hash hand their variables on: `h = g`, `g = f` and so on. After as many rounds as there are variables, each is back in its place, so the body is copied that many times, the moves go away, and the loop stays. SHA-256 is as fast this way as unrolled in full, at half the size.
- **Two passes at a time.** A loop with bounds known only at run time does two passes per turn when they do not wait for each other, as in the inner loop of a matrix multiply. A last one over is done after it.
- **Recurrences in chunks.** In `h = h * 31 + x`, as in a polynomial hash, every pass waits for the multiplication of the one before. The fast build works four passes out on their own, from zero, and then does `h = h * 31⁴ + part`, so the chunks overlap in the processor. Such a loop runs two to three times as fast.
- **Moving work out of loops.** In `c[i * n + j]`, a loop over `j` never changes `i * n * 8`, so that goes in a local before the loop. It took a quarter off the matrix multiply.
- **Working values out where they are used.** `let d = c ^ rotl(e, 1)` runs right before the first use of `d`, not where it is written, when nothing in between can tell. Fewer values wait at one time, so more of them stay in registers. It made SHA-3 a third faster and BLAKE2s a fifth smaller.
- **Neighbors share an address.** `a[q]`, `a[q + 1]` and `a[p + half]`, where that is `q`, work their address out once, and the rest is in the instructions. What was just read and cannot have changed is not read again. It made the FFT a tenth faster and N-body a sixth smaller.
- **Address folding.** A constant part of an address, such as `base + 16`, moves into the load or store instruction's offset. An index cut from a word, `te[(x >> 16) & 255]`, takes the entry size into its shift and mask, `(x >> 14) & 1020`, as Clang does.
- **Bit algebra.** `(a & b) ^ (a & c)` reads `a` once, as `a & (b ^ c)`, which takes an operation out of every SHA-2 round and SHA-1's middle twenty.
- **Rotated loops.** `while` and `for` test the condition at the bottom, which saves a branch per iteration.
- **Tests asked once.** A search loop ends because it found something or ran out, and the code after it asks which. Where the way out already says, it goes straight to the right branch.
- **Cleanup after inlining and unrolling.** A counter that unrolling made constant folds into the code around it, so `if i & 3 == 0` in an unrolled loop disappears where it is false. Values nobody reads, code that cannot run, blocks nothing branches to, and unused locals are dropped. Locals whose values are never live at the same time share one slot, so an unrolled SHA-256 needs 14 locals rather than hundreds.
- **Inlining.** Small functions are copied into their callers. A function called from one place moves there and is dropped, unless it is large and that place is a loop, where V8 runs the call faster.

Clang can prove that two arrays in linear memory never overlap, which Indy cannot, as a view is only an address. Where it matters, read the value into a variable before the loop.

Before these changes, SHA-3 took 3.7× as long as C, BLAKE2s 2.5×, and ChaCha20 4.5×. Where the fast build runs ahead, as on SHA-1, SHA-256 and BLAKE2s, it has unrolled round loops that Clang keeps rolled; the cost is size. The small build unrolls no loops, and copies a function into its callers only where that makes the module smaller, or where the function is small and the call sits in a loop: there a call costs more time than the copy costs bytes. All four builds run on the same V8 backend, so the differences come from the Wasm each compiler hands it.

The sources are in [tests/compare](../tests/compare). Re-run with `node scripts/bench_compare.mjs`, or add `--write docs/PERFORMANCE.md` to refresh this section. To see why one side is faster, `node scripts/compare_wat.mjs` writes both modules as WAT to `dist/wat` and counts their instructions, locals, loads, stores, branches, and calls.
<!-- end: bench_compare -->

<!-- begin: bench -->
## Small kernels against JavaScript and C

Same kernels, one process, Node v26.15.1 on linux x64, 2026-12-24. Times are milliseconds per call after a short warmup. Lower is faster. The “× JS” columns divide that time by JavaScript’s time, so 0.50× means twice as fast as JavaScript and 2.00× means half as fast.

Indy is the compiled Wasm from `scripts/bench.mjs`. JavaScript is the same algorithm in ordinary Node. C is Clang `-O3` to `wasm32`, instantiated in that same Node. All three must return the same checksum or the run stops.

| Task | JS ms | Indy ms | Indy × JS | C ms | C × JS |
|---|---:|---:|---:|---:|---:|
| Recursive fib(32) | 17.788 | 3.988 | 0.22× | 8.069 | 0.45× |
| Integer mix, 5,000,000 steps | 6.090 | 1.749 | 0.29× | 1.118 | 0.18× |
| Sieve of primes below 100,000 | 0.410 | 0.315 | 0.77× | 0.137 | 0.34× |
| Mandelbrot checksum 120×80, 40 iterations | 0.356 | 0.347 | 0.98× | 0.302 | 0.85× |

### What the numbers are saying

Indy and JavaScript land in the same order of magnitude on numeric work. On this machine the tight integer loop takes Indy 0.29× as long as JavaScript, and C 0.18×. The sieve, which allocates a fresh array every call in Indy and JavaScript, is 0.77× for Indy and 0.34× for C, which only clears a static buffer. The Mandelbrot escape loop takes Indy 0.98× as long as JavaScript, and C 0.85×.

Recursive Fibonacci is where Wasm pulls ahead of JavaScript: Indy takes 0.22× as long, C 0.45×. That kernel is almost nothing but calls, and a Wasm call is cheaper here than a JavaScript call. Both compilers turn the second call, `fib(n - 1) + fib(n - 2)`, into a loop that adds into an accumulator, so only half the calls remain.

The integer mix is a chain: each step is `s = s * 33 + i`, so every step waits for the one before it. Clang and Indy both rewrite it to do several steps at once with a power of 33, which breaks the chain. The [hashes and ciphers](#hashes-and-ciphers-against-c) above are closer to real code.

None of this is a frame of a game. It does not include painting pixels, calling back into the host, or waiting on the microphone. It is the cost of the computation once it is already inside one function.

Re-run with `node scripts/bench.mjs`, or add `--write docs/PERFORMANCE.md` to refresh this section.
<!-- end: bench -->

## Particles: layout and SIMD

`node scripts/bench_particles.mjs` moves 32,768 particles per step and checks that every layout ends with the same checksum. It separates the cost of the data layout from the cost of the arithmetic. One run on Node v26.15.1 with Clang 18, 880 steps per variant, 2026-12-22:

| Build | Wasm bytes | Median time per step |
|---|---:|---:|
| Indy, checked `f32` slices | 1,710 | 0.084 ms |
| Indy, packed `f32` slices | 940 | 0.068 ms |
| Indy, packed `f64` slices | 980 | 0.068 ms |
| Indy, raw `f64` views | 1,067 | 0.061 ms |
| Indy, GC `f64` arrays | 880 | 0.080 ms |
| Indy, explicit SIMD over `f32` | 1,858 | 0.027 ms |
| Clang `-O3`, scalar `f32` | 727 | 0.078 ms |
| Clang `-O3`, SIMD `f32` | 923 | 0.034 ms |

Packed `f64` slices are ahead of GC arrays. With `f32` arithmetic, the packed `f32` loop is as fast as the `f64` one and a little ahead of Clang's scalar build. Before Indy had a scalar `f32`, each access converted to and from `f64`, and that loop took 0.102 ms. Explicit four-lane SIMD is about two and a half times as fast as the scalar loop and a little ahead of Clang's own vectorized build.

`--c-simd` adds Clang's SIMD build. Every Indy number comes from Indy's own compiler and optimizer; no other tool rewrites its output.

These are times for the simulation kernel alone. A frame in the browser also includes drawing, scheduling, and moving data into the host.

## Swarm: Indy, JavaScript, and a shader

[`examples/lab/web_swarm`](../examples/lab/web_swarm.html) is particle life: six species that attract or repel each other within a radius of 1. Each step sorts the particles into a grid of unit cells with a counting sort, then each particle visits only the 3×3 cells around it. Indy compares four neighbors at a time with `f32x4`, branch-free. [`web_swarm.js`](../examples/lab/web_swarm.js) is the same algorithm in plain JavaScript over the same Wasm memory, one pair at a time, so the page can switch engines mid-run.

`node scripts/bench_swarm.mjs` warms a swarm up, checks that one step of each lands in the same place, and times the median of 40 steps. One run on Node v26.15.1, 2026-12-22:

| Particles | Indy | JavaScript | JavaScript / Indy |
|---:|---:|---:|---:|
| 4,096 | 0.77 ms | 2.21 ms | 2.9× |
| 16,384 | 2.98 ms | 9.05 ms | 3.0× |
| 65,536 | 11.92 ms | 35.85 ms | 3.0× |

The JavaScript times vary by a fifth from run to run on this machine. Indy's are steadier, and about a fifth lower than before the swarm's force math moved to `f32`.

`node scripts/bench_swarm.mjs --threads 4` also builds the swarm over shared memory and runs each step on four threads: three workers and the main thread. The main thread sorts and moves the particles; the threads fill the coefficient table and find the forces between them, taking 64 particles at a time from an atomic counter. It checks that a threaded step equals a single-threaded one bit for bit. The same run, on a machine with 4 threads:

| Particles | One thread | Four threads | Speedup |
|---:|---:|---:|---:|
| 4,096 | 0.77 ms | 0.36 ms | 2.1× |
| 16,384 | 2.98 ms | 1.16 ms | 2.6× |
| 65,536 | 11.92 ms | 4.26 ms | 2.8× |

This machine's times vary by a third between runs, so compare within a row. The sort and the move stay on one thread, about a fifth of the step, which caps four threads at about 3×. A small swarm gains less, since each phase costs a message to every worker and back.

The page also has a WebGL2 engine. A fragment shader can only write its own pixel, so it cannot scatter particles into grid cells; it compares every pair, n² work against Indy's n. Its time depends on the GPU, so the page measures it live: press "Race them all". On small swarms a fast GPU can keep up. Each doubling of the swarm makes the shader's work four times as large, and Indy's twice.
