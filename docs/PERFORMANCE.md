# Performance

Same kernels, one process, Node v26.14.0 on linux x64, 2026-12-10. Times are milliseconds per call after a short warmup. Lower is faster. The “× JS” columns divide that time by JavaScript’s time, so 0.50× means twice as fast as JavaScript and 2.00× means half as fast.

Indy is the compiled Wasm from `scripts/bench.mjs`. JavaScript is the same algorithm in ordinary Node. C is Clang `-O2` to `wasm32`, instantiated in that same Node. All three must return the same checksum or the run stops.

| Task | JS ms | Indy ms | Indy × JS | C ms | C × JS |
|---|---:|---:|---:|---:|---:|
| Recursive fib(32) | 29.107 | 7.586 | 0.26× | 8.855 | 0.30× |
| Integer mix, 5,000,000 steps | 5.452 | 4.852 | 0.89× | 0.914 | 0.17× |
| Sieve of primes below 100,000 | 0.453 | 0.404 | 0.89× | 0.149 | 0.33× |
| Mandelbrot checksum 120×80, 40 iterations | 0.420 | 0.740 | 1.76× | 0.393 | 0.94× |

## What the numbers are saying

Indy and JavaScript land in the same order of magnitude on numeric work. On this machine the tight integer loop takes Indy 0.89× as long as JavaScript, and C 0.17×. The sieve, which allocates a fresh array every call in Indy and JavaScript, is 0.89× for Indy and 0.33× for C, which only clears a static buffer. The Mandelbrot escape loop takes Indy 1.76× as long as JavaScript, and C 0.94×.

Recursive Fibonacci is where Wasm pulls ahead of JavaScript: Indy takes 0.26× as long, C 0.30×. That kernel is almost nothing but calls, and a Wasm call is cheaper here than a JavaScript call.

None of this is a frame of a game. It does not include painting pixels, calling back into the host, or waiting on the microphone. It is the cost of the computation once it is already inside one function.

The third language worth adding is C compiled to Wasm and run in this same Node, not another interpreter. That column is the ceiling for these kernels: same engine, a more mature compiler. Python would only show that an interpreter is slower, which we already know.

Re-run with `node scripts/bench.mjs`. `node scripts/bench.mjs --write docs/PERFORMANCE.md` refreshes this page.
