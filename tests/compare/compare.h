/*
 * Shared protocol for the C side of tests/compare. Each kernel exports its
 * Wasm memory, three buffer offsets, and run(len). The harness writes the key
 * and the input, calls run, and reads the digest (or the input buffer, for
 * ciphers that encrypt in place). The Indy twin exports the same names.
 */
#ifndef INDY_COMPARE_H
#define INDY_COMPARE_H

typedef unsigned char u8;
typedef unsigned short u16;
typedef int i32;
typedef double f64;
typedef unsigned int u32;
typedef unsigned long long u64;
typedef unsigned long usize;

#define EXPORT(name) __attribute__((export_name(#name)))
#define INPUT_MAX (1 << 20)
#ifndef OUTPUT_MAX
#define OUTPUT_MAX 64
#endif

static u8 key_buf[64] __attribute__((aligned(16)));
static u8 output_buf[OUTPUT_MAX] __attribute__((aligned(16)));
static u8 input_buf[INPUT_MAX + 64] __attribute__((aligned(16)));

EXPORT(key_ptr) int key_ptr(void) { return (int)(usize)key_buf; }
EXPORT(output_ptr) int output_ptr(void) { return (int)(usize)output_buf; }
EXPORT(input_ptr) int input_ptr(void) { return (int)(usize)input_buf; }

static inline u32 load32_le(const u8 *p) { u32 v; __builtin_memcpy(&v, p, 4); return v; }
static inline u64 load64_le(const u8 *p) { u64 v; __builtin_memcpy(&v, p, 8); return v; }
static inline void store32_le(u8 *p, u32 v) { __builtin_memcpy(p, &v, 4); }
static inline void store64_le(u8 *p, u64 v) { __builtin_memcpy(p, &v, 8); }
static inline u32 load32_be(const u8 *p) { return __builtin_bswap32(load32_le(p)); }
static inline u64 load64_be(const u8 *p) { return __builtin_bswap64(load64_le(p)); }
static inline void store32_be(u8 *p, u32 v) { store32_le(p, __builtin_bswap32(v)); }
static inline void store64_be(u8 *p, u64 v) { store64_le(p, __builtin_bswap64(v)); }
static inline u32 rotl32(u32 x, int n) { return (x << n) | (x >> (32 - n)); }
static inline u32 rotr32(u32 x, int n) { return (x >> n) | (x << (32 - n)); }
static inline u64 rotl64(u64 x, int n) { return (x << n) | (x >> (64 - n)); }
static inline u64 rotr64(u64 x, int n) { return (x >> n) | (x << (64 - n)); }

#endif
