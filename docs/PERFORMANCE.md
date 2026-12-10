# Performance

Same kernels, one process, Node v26.14.0 on linux x64, 2026-12-10. Times are milliseconds per call after a short warmup. Lower is faster. The “× JS” columns divide that time by JavaScript’s time, so 0.50× means twice as fast as JavaScript and 2.00× means half as fast.

Indy is the compiled Wasm from `scripts/bench.mjs`. JavaScript is the same algorithm in ordinary Node. C is Clang `-O2` to `wasm32`, instantiated in that same Node. All three must return the same checksum or the run stops.

| Task | JS ms | Indy ms | Indy × JS | C ms | C × JS |
|---|---:|---:|---:|---:|---:|
| Recursive fib(32) | 24.310 | 7.340 | 0.30× | — | — |
| Sum 1..5,000,000 | 1.445 | 1.560 | 1.08× | — | — |
| Sieve of primes below 100,000 | 0.441 | 0.402 | 0.91× | — | — |
| Mandelbrot checksum 120×80, 40 iterations | 0.419 | 0.720 | 1.72× | — | — |

## What the numbers are saying

Indy and JavaScript land in the same order of magnitude on numeric work. On this machine a tight integer sum is about even (Indy 1.08× the JavaScript time). The sieve, which allocates a fresh array every call in both languages, is close (0.91×). The Mandelbrot escape loop is the slower one of the four: Indy takes 1.72× as long as JavaScript. That is still the same kind of time, not a different kind.

Recursive Fibonacci is the outlier: Indy takes 0.30× as long as JavaScript, about three times faster. That kernel is almost nothing but calls, and a Wasm call is cheaper here than a JavaScript call.

None of this is a frame of a game. It does not include painting pixels, calling back into the host, or waiting on the microphone. It is the cost of the computation once it is already inside one function.

The third language worth adding is C compiled to Wasm and run in this same Node, not another interpreter. That column is the ceiling for these kernels: same engine, a more mature compiler. Python would only show that an interpreter is slower, which we already know.

C was not measured on this machine. Clang is installed, but it wants `wasm-ld` (`lld`) to link Wasm, and that linker is not on the path. The harness already checks C against the same checksums. Install the linker and re-run to fill the column.

Re-run with `node scripts/bench.mjs`. `node scripts/bench.mjs --write docs/PERFORMANCE.md` refreshes this page.
