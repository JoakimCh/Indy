/*
 * The last step of decoding a JPEG, n blocks of 8 by 8: each coefficient
 * times its entry of a table, the inverse cosine transform of the columns
 * and then the rows in whole numbers, and the pixels in 0 to 255. Input: 64
 * i16 for each block. Output: the length in bytes, and from byte 16 the pixels.
 */
#define OUTPUT_MAX ((1 << 19) + 128)
#include "compare.h"

typedef short i16;

static const u8 QUANT[64] = {
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
};

/* Eight values that are step apart, in place. */
static inline void transform(i32 *d, int step, int shift) {
  i32 d0 = d[0], d1 = d[step], d2 = d[2 * step], d3 = d[3 * step];
  i32 d4 = d[4 * step], d5 = d[5 * step], d6 = d[6 * step], d7 = d[7 * step];
  i32 mid = (d2 + d6) * 4433;
  i32 e2 = mid - d6 * 15137, e3 = mid + d2 * 6270;
  i32 e0 = (d0 + d4) * 8192, e1 = (d0 - d4) * 8192;
  i32 a0 = e0 + e3, a3 = e0 - e3, a1 = e1 + e2, a2 = e1 - e2;
  i32 z5 = (d7 + d3 + d5 + d1) * 9633;
  i32 z1 = (d7 + d1) * -7373, z2 = (d5 + d3) * -20995;
  i32 z3 = (d7 + d3) * -16069 + z5, z4 = (d5 + d1) * -3196 + z5;
  i32 b0 = d7 * 2446 + z1 + z3, b1 = d5 * 16819 + z2 + z4;
  i32 b2 = d3 * 25172 + z2 + z3, b3 = d1 * 12299 + z1 + z4;
  i32 half = 1 << (shift - 1);
  d[0] = (a0 + b3 + half) >> shift;
  d[7 * step] = (a0 - b3 + half) >> shift;
  d[step] = (a1 + b2 + half) >> shift;
  d[6 * step] = (a1 - b2 + half) >> shift;
  d[2 * step] = (a2 + b1 + half) >> shift;
  d[5 * step] = (a2 - b1 + half) >> shift;
  d[3 * step] = (a3 + b0 + half) >> shift;
  d[4 * step] = (a3 - b0 + half) >> shift;
}

static i32 work[64];

EXPORT(run) void run(int n) {
  for (int b = 0; b < n; b++) {
    const i16 *in = (const i16 *)input_buf + 64 * b;
    u8 *out = output_buf + 16 + 64 * b;
    for (int i = 0; i < 64; i++) work[i] = in[i] * QUANT[i];
    for (int i = 0; i < 8; i++) transform(work + i, 8, 11);
    for (int i = 0; i < 8; i++) transform(work + 8 * i, 1, 18);
    for (int i = 0; i < 64; i++) {
      i32 v = work[i] + 128;
      out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
  store32_le(output_buf, n * 64);
}
