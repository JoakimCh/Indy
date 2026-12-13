# Indy and C on the same hashes and ciphers

Node v22.23.5 on linux x64, 2026-12-13. Both sides compile straight to V8's optimizing tier (`--no-liftoff`). Each kernel processes 1,048,576 bytes per call. Throughput is the fastest of fifteen samples taken after a warmup, alternating Indy and C so both see the same machine load. C is Clang `-O3 -mbulk-memory` for `wasm32`, run in the same Node. “Indy / C” divides Indy's time by C's, so 1.00× is a tie and 2.00× means Indy takes twice as long.

Before timing, both results must match the reference: `node:crypto`, `zlib`, or a JavaScript version checked against published vectors. `node scripts/test_compare.mjs` checks many more lengths.

| Kernel | Indy MB/s | C MB/s | Indy / C | Indy bytes | C bytes |
|---|---:|---:|---:|---:|---:|
| FNV-1a 32 | 695 | 698 | 1.00× | 169 | 573 |
| CRC-32 | 893 | 864 | 0.97× | 525 | 1,076 |
| MurmurHash3 x86_32 | 2564 | 2435 | 0.95× | 366 | 624 |
| xxHash32 | 5478 | 5263 | 0.96× | 535 | 923 |
| SipHash-2-4 | 1860 | 1865 | 1.00× | 806 | 1,166 |
| MD5 | 355 | 360 | 1.01× | 1,154 | 1,785 |
| SHA-1 | 310 | 259 | 0.84× | 3,772 | 2,211 |
| SHA-256 | 232 | 188 | 0.81× | 14,085 | 2,747 |
| SHA-512 | 307 | 273 | 0.89× | 8,580 | 4,380 |
| SHA3-256 | 320 | 305 | 0.95× | 1,971 | 2,616 |
| BLAKE2s-256 | 408 | 346 | 0.85× | 7,736 | 2,398 |
| ChaCha20 | 481 | 520 | 1.08× | 1,383 | 1,917 |
| AES-128-CTR | 206 | 181 | 0.88× | 4,097 | 2,752 |

## What lets Indy keep up

Each Indy kernel is written in plain Indy, and the C twin in plain portable C. No intrinsics or SIMD are used on either side. These language features and optimizations close most of the gap:

- **Integer builtins.** `rotl`, `rotr`, `bswap`, `>>>`, and the unsigned operations are single instructions or short sequences, not calls.
- **Wide memory access.** `load_i64`, `store_i64`, `view_u16`, and `view_i64` read a whole word at once.
- **`const` arrays.** Round constants and S-boxes are immutable tables. When the index is known, the entry is folded into a literal.
- **`mut` parameters.** A quarter round or mixing step can update the caller's locals directly. An optimized build copies a small one into the call site, so 16 cipher words stay in Wasm locals instead of an array.
- **Full unrolling.** A `for` loop with constant bounds is copied once per step when the counter selects a table entry, a view slot, or an address. Then table reads become literals and addresses become fixed instruction offsets.
- **Address folding.** A constant part of an address, such as `base + 16`, moves into the load or store instruction's offset.
- **Rotated loops.** `while` and `for` test the condition at the bottom, which saves a branch per iteration.
- **Cleanup after inlining and unrolling.** A counter that unrolling made constant folds into the code around it, so `if i & 3 == 0` in an unrolled loop disappears where it is false. Values nobody reads, code that cannot run, blocks nothing branches to, and unused locals are dropped.
- **Inlining.** Small functions are copied into their callers. A function called from one place moves there and is dropped, unless it is large and that place is a loop, where V8 runs the call faster.

Before these changes, SHA-3 took 3.7× as long as C, BLAKE2s 2.5×, and ChaCha20 4.5×. Where Indy now runs ahead, as on SHA-256 and BLAKE2s, it has unrolled round loops that Clang keeps rolled. The cost is size: compare the byte columns. Both sides run on the same V8 backend, so the differences come from the Wasm each compiler hands it.

The sources are in [tests/compare](../tests/compare). Re-run with `node scripts/bench_compare.mjs`, or add `--write docs/COMPARE.md` to refresh this page. To see why one side is faster, `node scripts/compare_wat.mjs` writes both modules as WAT to `dist/wat` and counts their instructions, locals, loads, stores, branches, and calls.
