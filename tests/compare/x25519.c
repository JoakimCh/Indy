/* X25519 (RFC 7748) with ten limbs of 26 and 25 bits. The input is a scalar
   and a point; run(n) does the RFC's iteration n times: k, u = X25519(k, u), k. */
#include "compare.h"

typedef long long i64;
typedef i32 fe[10];

static void reduce(fe h, i64 h0, i64 h1, i64 h2, i64 h3, i64 h4, i64 h5, i64 h6, i64 h7, i64 h8, i64 h9) {
  i64 c;
  c = (h0 + ((i64)1 << 25)) >> 26; h1 += c; h0 -= c << 26;
  c = (h4 + ((i64)1 << 25)) >> 26; h5 += c; h4 -= c << 26;
  c = (h1 + ((i64)1 << 24)) >> 25; h2 += c; h1 -= c << 25;
  c = (h5 + ((i64)1 << 24)) >> 25; h6 += c; h5 -= c << 25;
  c = (h2 + ((i64)1 << 25)) >> 26; h3 += c; h2 -= c << 26;
  c = (h6 + ((i64)1 << 25)) >> 26; h7 += c; h6 -= c << 26;
  c = (h3 + ((i64)1 << 24)) >> 25; h4 += c; h3 -= c << 25;
  c = (h7 + ((i64)1 << 24)) >> 25; h8 += c; h7 -= c << 25;
  c = (h4 + ((i64)1 << 25)) >> 26; h5 += c; h4 -= c << 26;
  c = (h8 + ((i64)1 << 25)) >> 26; h9 += c; h8 -= c << 26;
  c = (h9 + ((i64)1 << 24)) >> 25; h0 += 19 * c; h9 -= c << 25;
  c = (h0 + ((i64)1 << 25)) >> 26; h1 += c; h0 -= c << 26;
  h[0] = (i32)h0; h[1] = (i32)h1; h[2] = (i32)h2; h[3] = (i32)h3; h[4] = (i32)h4; h[5] = (i32)h5; h[6] = (i32)h6; h[7] = (i32)h7; h[8] = (i32)h8; h[9] = (i32)h9;
}

static void mul(fe h, const fe f, const fe g) {
  i32 f0 = f[0], f1 = f[1], f2 = f[2], f3 = f[3], f4 = f[4], f5 = f[5], f6 = f[6], f7 = f[7], f8 = f[8], f9 = f[9];
  i32 g0 = g[0], g1 = g[1], g2 = g[2], g3 = g[3], g4 = g[4], g5 = g[5], g6 = g[6], g7 = g[7], g8 = g[8], g9 = g[9];
  i32 f1_2 = 2 * f1, f3_2 = 2 * f3, f5_2 = 2 * f5, f7_2 = 2 * f7, f9_2 = 2 * f9, g1_19 = 19 * g1, g2_19 = 19 * g2, g3_19 = 19 * g3, g4_19 = 19 * g4, g5_19 = 19 * g5, g6_19 = 19 * g6, g7_19 = 19 * g7, g8_19 = 19 * g8, g9_19 = 19 * g9;
  i64 h0 = (i64)f0 * g0 + (i64)f1_2 * g9_19 + (i64)f2 * g8_19 + (i64)f3_2 * g7_19 + (i64)f4 * g6_19 + (i64)f5_2 * g5_19 + (i64)f6 * g4_19 + (i64)f7_2 * g3_19 + (i64)f8 * g2_19 + (i64)f9_2 * g1_19;
  i64 h1 = (i64)f0 * g1 + (i64)f1 * g0 + (i64)f2 * g9_19 + (i64)f3 * g8_19 + (i64)f4 * g7_19 + (i64)f5 * g6_19 + (i64)f6 * g5_19 + (i64)f7 * g4_19 + (i64)f8 * g3_19 + (i64)f9 * g2_19;
  i64 h2 = (i64)f0 * g2 + (i64)f1_2 * g1 + (i64)f2 * g0 + (i64)f3_2 * g9_19 + (i64)f4 * g8_19 + (i64)f5_2 * g7_19 + (i64)f6 * g6_19 + (i64)f7_2 * g5_19 + (i64)f8 * g4_19 + (i64)f9_2 * g3_19;
  i64 h3 = (i64)f0 * g3 + (i64)f1 * g2 + (i64)f2 * g1 + (i64)f3 * g0 + (i64)f4 * g9_19 + (i64)f5 * g8_19 + (i64)f6 * g7_19 + (i64)f7 * g6_19 + (i64)f8 * g5_19 + (i64)f9 * g4_19;
  i64 h4 = (i64)f0 * g4 + (i64)f1_2 * g3 + (i64)f2 * g2 + (i64)f3_2 * g1 + (i64)f4 * g0 + (i64)f5_2 * g9_19 + (i64)f6 * g8_19 + (i64)f7_2 * g7_19 + (i64)f8 * g6_19 + (i64)f9_2 * g5_19;
  i64 h5 = (i64)f0 * g5 + (i64)f1 * g4 + (i64)f2 * g3 + (i64)f3 * g2 + (i64)f4 * g1 + (i64)f5 * g0 + (i64)f6 * g9_19 + (i64)f7 * g8_19 + (i64)f8 * g7_19 + (i64)f9 * g6_19;
  i64 h6 = (i64)f0 * g6 + (i64)f1_2 * g5 + (i64)f2 * g4 + (i64)f3_2 * g3 + (i64)f4 * g2 + (i64)f5_2 * g1 + (i64)f6 * g0 + (i64)f7_2 * g9_19 + (i64)f8 * g8_19 + (i64)f9_2 * g7_19;
  i64 h7 = (i64)f0 * g7 + (i64)f1 * g6 + (i64)f2 * g5 + (i64)f3 * g4 + (i64)f4 * g3 + (i64)f5 * g2 + (i64)f6 * g1 + (i64)f7 * g0 + (i64)f8 * g9_19 + (i64)f9 * g8_19;
  i64 h8 = (i64)f0 * g8 + (i64)f1_2 * g7 + (i64)f2 * g6 + (i64)f3_2 * g5 + (i64)f4 * g4 + (i64)f5_2 * g3 + (i64)f6 * g2 + (i64)f7_2 * g1 + (i64)f8 * g0 + (i64)f9_2 * g9_19;
  i64 h9 = (i64)f0 * g9 + (i64)f1 * g8 + (i64)f2 * g7 + (i64)f3 * g6 + (i64)f4 * g5 + (i64)f5 * g4 + (i64)f6 * g3 + (i64)f7 * g2 + (i64)f8 * g1 + (i64)f9 * g0;
  reduce(h, h0, h1, h2, h3, h4, h5, h6, h7, h8, h9);
}

static void square(fe h, const fe f) {
  i32 f0 = f[0], f1 = f[1], f2 = f[2], f3 = f[3], f4 = f[4], f5 = f[5], f6 = f[6], f7 = f[7], f8 = f[8], f9 = f[9];
  i32 f0_2 = 2 * f0, f1_2 = 2 * f1, f2_2 = 2 * f2, f3_2 = 2 * f3, f4_2 = 2 * f4, f5_2 = 2 * f5, f6_2 = 2 * f6, f7_2 = 2 * f7, f8_2 = 2 * f8, f9_2 = 2 * f9, f1_4 = 4 * f1, f3_4 = 4 * f3, f5_4 = 4 * f5, f7_4 = 4 * f7, f5_19 = 19 * f5, f6_19 = 19 * f6, f7_19 = 19 * f7, f8_19 = 19 * f8, f9_19 = 19 * f9;
  i64 h0 = (i64)f0 * f0 + (i64)f1_4 * f9_19 + (i64)f2_2 * f8_19 + (i64)f3_4 * f7_19 + (i64)f4_2 * f6_19 + (i64)f5_2 * f5_19;
  i64 h1 = (i64)f0_2 * f1 + (i64)f2_2 * f9_19 + (i64)f3_2 * f8_19 + (i64)f4_2 * f7_19 + (i64)f5_2 * f6_19;
  i64 h2 = (i64)f0_2 * f2 + (i64)f1_2 * f1 + (i64)f3_4 * f9_19 + (i64)f4_2 * f8_19 + (i64)f5_4 * f7_19 + (i64)f6 * f6_19;
  i64 h3 = (i64)f0_2 * f3 + (i64)f1_2 * f2 + (i64)f4_2 * f9_19 + (i64)f5_2 * f8_19 + (i64)f6_2 * f7_19;
  i64 h4 = (i64)f0_2 * f4 + (i64)f1_4 * f3 + (i64)f2 * f2 + (i64)f5_4 * f9_19 + (i64)f6_2 * f8_19 + (i64)f7_2 * f7_19;
  i64 h5 = (i64)f0_2 * f5 + (i64)f1_2 * f4 + (i64)f2_2 * f3 + (i64)f6_2 * f9_19 + (i64)f7_2 * f8_19;
  i64 h6 = (i64)f0_2 * f6 + (i64)f1_4 * f5 + (i64)f2_2 * f4 + (i64)f3_2 * f3 + (i64)f7_4 * f9_19 + (i64)f8 * f8_19;
  i64 h7 = (i64)f0_2 * f7 + (i64)f1_2 * f6 + (i64)f2_2 * f5 + (i64)f3_2 * f4 + (i64)f8_2 * f9_19;
  i64 h8 = (i64)f0_2 * f8 + (i64)f1_4 * f7 + (i64)f2_2 * f6 + (i64)f3_4 * f5 + (i64)f4 * f4 + (i64)f9_2 * f9_19;
  i64 h9 = (i64)f0_2 * f9 + (i64)f1_2 * f8 + (i64)f2_2 * f7 + (i64)f3_2 * f6 + (i64)f4_2 * f5;
  reduce(h, h0, h1, h2, h3, h4, h5, h6, h7, h8, h9);
}

static void mul_small(fe h, const fe f, i32 n) {
  reduce(h, (i64)f[0] * n, (i64)f[1] * n, (i64)f[2] * n, (i64)f[3] * n, (i64)f[4] * n, (i64)f[5] * n, (i64)f[6] * n, (i64)f[7] * n, (i64)f[8] * n, (i64)f[9] * n);
}

static void copy(fe h, const fe f) { for (int i = 0; i < 10; i++) h[i] = f[i]; }
static void set(fe h, i32 n) { h[0] = n; for (int i = 1; i < 10; i++) h[i] = 0; }
static void add(fe h, const fe f, const fe g) { for (int i = 0; i < 10; i++) h[i] = f[i] + g[i]; }
static void sub(fe h, const fe f, const fe g) { for (int i = 0; i < 10; i++) h[i] = f[i] - g[i]; }

/* Swaps f and g when swap is 1, in the same time either way. */
static void swap_if(fe f, fe g, i32 swap) {
  for (int i = 0; i < 10; i++) {
    i32 x = -swap & (f[i] ^ g[i]);
    f[i] ^= x;
    g[i] ^= x;
  }
}

static void squares(fe h, const fe f, int n) {
  square(h, f);
  for (int i = 1; i < n; i++) square(h, h);
}

/* z to the power p - 2. */
static void invert(fe out, const fe z) {
  fe a, b, c, t;
  square(a, z);
  squares(t, a, 2);
  mul(b, z, t);
  mul(a, a, b);
  square(t, a);
  mul(b, b, t);
  squares(t, b, 5);
  mul(b, t, b);
  squares(t, b, 10);
  mul(c, t, b);
  squares(t, c, 20);
  mul(t, t, c);
  squares(t, t, 10);
  mul(b, t, b);
  squares(t, b, 50);
  mul(c, t, b);
  squares(t, c, 100);
  mul(t, t, c);
  squares(t, t, 50);
  mul(t, t, b);
  squares(t, t, 5);
  mul(out, t, a);
}

static void unpack(fe h, const u8 *s) {
  int bit = 0;
  for (int i = 0; i < 10; i++) {
    int size = i & 1 ? 25 : 26;
    int at = bit >> 3 > 28 ? 28 : bit >> 3;
    h[i] = (load32_le(s + at) >> (bit - 8 * at)) & ((1 << size) - 1);
    bit += size;
  }
}

static void pack(u8 *s, const fe f) {
  fe h;
  copy(h, f);
  i32 q = (19 * h[9] + (1 << 24)) >> 25;
  for (int i = 0; i < 10; i++) q = (h[i] + q) >> (i & 1 ? 25 : 26);
  h[0] += 19 * q;
  for (int i = 0; i < 9; i++) {
    int size = i & 1 ? 25 : 26;
    i32 c = h[i] >> size;
    h[i + 1] += c;
    h[i] -= c << size;
  }
  h[9] &= (1 << 25) - 1;
  u64 held = 0;
  int bits = 0, at = 0;
  for (int i = 0; i < 10; i++) {
    held |= (u64)(u32)h[i] << bits;
    bits += i & 1 ? 25 : 26;
    if (bits >= 32) {
      store32_le(s + at, (u32)held);
      at += 4;
      held >>= 32;
      bits -= 32;
    }
  }
  store32_le(s + at, (u32)held);
}

static void scalar_mult(u8 *out, const u8 *k, const u8 *u) {
  u8 e[32];
  fe x1, x2, z2, x3, z3, a, b, c, d;
  for (int i = 0; i < 32; i++) e[i] = k[i];
  e[0] &= 248;
  e[31] = (e[31] & 127) | 64;
  unpack(x1, u);
  set(x2, 1);
  set(z2, 0);
  copy(x3, x1);
  set(z3, 1);
  i32 swap = 0;
  for (int pos = 254; pos >= 0; pos--) {
    i32 bit = (load32_le(e + (pos >> 5) * 4) >> (pos & 31)) & 1;
    swap ^= bit;
    swap_if(x2, x3, swap);
    swap_if(z2, z3, swap);
    swap = bit;
    sub(a, x3, z3);
    sub(b, x2, z2);
    add(x2, x2, z2);
    add(z2, x3, z3);
    mul(z3, a, x2);
    mul(z2, z2, b);
    square(a, b);
    square(b, x2);
    add(x3, z3, z2);
    sub(z2, z3, z2);
    mul(x2, b, a);
    sub(b, b, a);
    square(z2, z2);
    mul_small(c, b, 121666);
    square(x3, x3);
    add(a, a, c);
    mul(z3, x1, z2);
    mul(z2, b, a);
  }
  swap_if(x2, x3, swap);
  swap_if(z2, z3, swap);
  invert(d, z2);
  mul(d, x2, d);
  pack(out, d);
}

EXPORT(run) void run(int n) {
  u8 next[32];
  u8 *k = input_buf, *u = input_buf + 32;
  for (int i = 0; i < n; i++) {
    scalar_mult(next, k, u);
    for (int j = 0; j < 32; j++) u[j] = k[j];
    for (int j = 0; j < 32; j++) k[j] = next[j];
  }
  for (int j = 0; j < 32; j++) output_buf[j] = k[j];
}
