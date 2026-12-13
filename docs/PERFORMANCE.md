# Performance

Same kernels, one process, Node v22.23.5 on linux x64, 2026-12-13. Times are milliseconds per call after a short warmup. Lower is faster. The “× JS” columns divide that time by JavaScript’s time, so 0.50× means twice as fast as JavaScript and 2.00× means half as fast.

Indy is the compiled Wasm from `scripts/bench.mjs`. JavaScript is the same algorithm in ordinary Node. C is Clang `-O3` to `wasm32`, instantiated in that same Node. All three must return the same checksum or the run stops.

| Task | JS ms | Indy ms | Indy × JS | C ms | C × JS |
|---|---:|---:|---:|---:|---:|
| Recursive fib(32) | 40.099 | 10.871 | 0.27× | 10.764 | 0.27× |
| Integer mix, 5,000,000 steps | 7.374 | 5.592 | 0.76× | 1.145 | 0.16× |
| Sieve of primes below 100,000 | 0.621 | 0.610 | 0.98× | 0.170 | 0.27× |
| Mandelbrot checksum 120×80, 40 iterations | 0.495 | 0.423 | 0.86× | 0.452 | 0.91× |

## What the numbers are saying

Indy and JavaScript land in the same order of magnitude on numeric work. On this machine the tight integer loop takes Indy 0.76× as long as JavaScript, and C 0.16×. The sieve, which allocates a fresh array every call in Indy and JavaScript, is 0.98× for Indy and 0.27× for C, which only clears a static buffer. The Mandelbrot escape loop takes Indy 0.86× as long as JavaScript, and C 0.91×.

Recursive Fibonacci is where Wasm pulls ahead of JavaScript: Indy takes 0.27× as long, C 0.27×. That kernel is almost nothing but calls, and a Wasm call is cheaper here than a JavaScript call. Both compilers turn the second call, `fib(n - 1) + fib(n - 2)`, into a loop that adds into an accumulator, so only half the calls remain.

The integer mix is where C stays ahead. Each step is `s = s * 33 + i`, so every step waits for the one before it. Clang rewrites the recurrence algebraically to compute several steps at once from `33^k` and partial sums of `i`. That breaks the dependency chain. Indy keeps the steps in order and is bound by the latency of one multiply and one add per step. The [hash and cipher comparison](COMPARE.md) is closer to real code: there Indy and C are within a few percent of each other.

None of this is a frame of a game. It does not include painting pixels, calling back into the host, or waiting on the microphone. It is the cost of the computation once it is already inside one function.

The third language worth adding is C compiled to Wasm and run in this same Node, not another interpreter. That column is the ceiling for these kernels: same engine, a more mature compiler. Python would only show that an interpreter is slower, which we already know.

Re-run with `node scripts/bench.mjs`. `node scripts/bench.mjs --write docs/PERFORMANCE.md` refreshes this page.
