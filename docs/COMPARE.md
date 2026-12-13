# Indy and C on the same hashes and ciphers

Node v22.23.5 on linux x64, 2026-12-12. Both sides compile straight to V8's optimizing tier (`--no-liftoff`). Each kernel processes 1,048,576 bytes per call. Throughput is the fastest of fifteen samples taken after a warmup, alternating Indy and C so both see the same machine load. C is Clang `-O3 -mbulk-memory` for `wasm32`, run in the same Node. “Indy / C” divides Indy's time by C's, so 1.00× is a tie and 2.00× means Indy takes twice as long.

Before timing, both results must match the reference: `node:crypto`, `zlib`, or a JavaScript version checked against published vectors. `node scripts/test_compare.mjs` checks many more lengths.

| Kernel | Indy MB/s | C MB/s | Indy / C | Indy bytes | C bytes |
|---|---:|---:|---:|---:|---:|
| FNV-1a 32 | 807 | 807 | 1.00× | 191 | 573 |
| CRC-32 | 1238 | 1193 | 0.96× | 692 | 1,076 |
| MurmurHash3 x86_32 | 3003 | 2810 | 0.94× | 497 | 624 |
| xxHash32 | 6237 | 6191 | 0.99× | 709 | 923 |
| SipHash-2-4 | 2236 | 2370 | 1.06× | 975 | 1,166 |
| MD5 | 486 | 473 | 0.97× | 1,233 | 1,785 |
| SHA-1 | 397 | 323 | 0.81× | 4,534 | 2,211 |
| SHA-256 | 323 | 242 | 0.75× | 17,838 | 2,747 |
| SHA-512 | 363 | 338 | 0.93× | 9,744 | 4,380 |
| SHA3-256 | 417 | 441 | 1.06× | 2,246 | 2,616 |
| BLAKE2s-256 | 556 | 479 | 0.86× | 10,249 | 2,398 |
| ChaCha20 | 622 | 663 | 1.06× | 1,663 | 1,917 |
| AES-128-CTR | 296 | 259 | 0.88× | 6,188 | 2,752 |

## What lets Indy keep up

Each Indy kernel is written in plain Indy, and the C twin in plain portable C. No intrinsics or SIMD are used on either side. These language features and optimizations close most of the gap:

- **Integer builtins.** `rotl`, `rotr`, `bswap`, `>>>`, and the unsigned operations are single instructions or short sequences, not calls.
- **Wide memory access.** `load_i64`, `store_i64`, `view_u16`, and `view_i64` read a whole word at once.
- **`const` arrays.** Round constants and S-boxes are immutable tables. When the index is known, the entry is folded into a literal.
- **`mut` parameters.** A quarter round or mixing step can update the caller's locals directly. An optimized build copies a small one into the call site, so 16 cipher words stay in Wasm locals instead of an array.
- **Full unrolling.** A `for` loop with constant bounds is copied once per step when the counter selects a table entry, a view slot, or an address. Then table reads become literals and addresses become fixed instruction offsets.
- **Address folding.** A constant part of an address, such as `base + 16`, moves into the load or store instruction's offset.
- **Rotated loops.** `while` and `for` test the condition at the bottom, which saves a branch per iteration.

Before these changes, SHA-3 took 3.7× as long as C, BLAKE2s 2.5×, and ChaCha20 4.5×. Where Indy now runs ahead, as on SHA-256 and BLAKE2s, it has unrolled round loops that Clang keeps rolled. The cost is size: compare the byte columns. Both sides run on the same V8 backend, so the differences come from the Wasm each compiler hands it.

The sources are in [tests/compare](../tests/compare). Re-run with `node scripts/bench_compare.mjs`, or add `--write docs/COMPARE.md` to refresh this page. To see why one side is faster, `node scripts/compare_wat.mjs` writes both modules as WAT to `dist/wat` and counts their instructions, locals, loads, stores, branches, and calls.
