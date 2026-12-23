/* Poly1305 (RFC 8439) with five limbs of 26 bits. The key is r, then s. */
#include "compare.h"

EXPORT(run) void run(int len) {
  const u32 mask = 0x3ffffff;
  u32 r0 = load32_le(key_buf) & 0x3ffffff;
  u32 r1 = (load32_le(key_buf + 3) >> 2) & 0x3ffff03;
  u32 r2 = (load32_le(key_buf + 6) >> 4) & 0x3ffc0ff;
  u32 r3 = (load32_le(key_buf + 9) >> 6) & 0x3f03fff;
  u32 r4 = (load32_le(key_buf + 12) >> 8) & 0x00fffff;
  u32 s1 = r1 * 5, s2 = r2 * 5, s3 = r3 * 5, s4 = r4 * 5;
  u32 h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0;

  for (int pos = 0; pos < len; pos += 16) {
    const u8 *m = input_buf + pos;
    u32 top = 1 << 24;
    u8 last[16];
    if (len - pos < 16) {
      for (int i = 0; i < 16; i++) last[i] = 0;
      for (int i = 0; i < len - pos; i++) last[i] = m[i];
      last[len - pos] = 1;
      m = last;
      top = 0;
    }
    h0 += load32_le(m) & mask;
    h1 += (load32_le(m + 3) >> 2) & mask;
    h2 += (load32_le(m + 6) >> 4) & mask;
    h3 += (load32_le(m + 9) >> 6) & mask;
    h4 += (load32_le(m + 12) >> 8) | top;

    u64 d0 = (u64)h0 * r0 + (u64)h1 * s4 + (u64)h2 * s3 + (u64)h3 * s2 + (u64)h4 * s1;
    u64 d1 = (u64)h0 * r1 + (u64)h1 * r0 + (u64)h2 * s4 + (u64)h3 * s3 + (u64)h4 * s2;
    u64 d2 = (u64)h0 * r2 + (u64)h1 * r1 + (u64)h2 * r0 + (u64)h3 * s4 + (u64)h4 * s3;
    u64 d3 = (u64)h0 * r3 + (u64)h1 * r2 + (u64)h2 * r1 + (u64)h3 * r0 + (u64)h4 * s4;
    u64 d4 = (u64)h0 * r4 + (u64)h1 * r3 + (u64)h2 * r2 + (u64)h3 * r1 + (u64)h4 * r0;

    d1 += d0 >> 26; h0 = (u32)d0 & mask;
    d2 += d1 >> 26; h1 = (u32)d1 & mask;
    d3 += d2 >> 26; h2 = (u32)d2 & mask;
    d4 += d3 >> 26; h3 = (u32)d3 & mask;
    h0 += (u32)(d4 >> 26) * 5; h4 = (u32)d4 & mask;
    h1 += h0 >> 26; h0 &= mask;
  }

  u32 c = h1 >> 26; h1 &= mask;
  h2 += c; c = h2 >> 26; h2 &= mask;
  h3 += c; c = h3 >> 26; h3 &= mask;
  h4 += c; c = h4 >> 26; h4 &= mask;
  h0 += c * 5; c = h0 >> 26; h0 &= mask;
  h1 += c;

  /* h - p, taken instead of h when it is not negative. */
  u32 g0 = h0 + 5; c = g0 >> 26; g0 &= mask;
  u32 g1 = h1 + c; c = g1 >> 26; g1 &= mask;
  u32 g2 = h2 + c; c = g2 >> 26; g2 &= mask;
  u32 g3 = h3 + c; c = g3 >> 26; g3 &= mask;
  u32 g4 = h4 + c - (1 << 26);
  if (g4 >> 31 == 0) {
    h0 = g0; h1 = g1; h2 = g2; h3 = g3; h4 = g4;
  }

  u64 f = (u64)(h0 | h1 << 26) + load32_le(key_buf + 16);
  store32_le(output_buf, (u32)f);
  f = (f >> 32) + (h1 >> 6 | h2 << 20) + load32_le(key_buf + 20);
  store32_le(output_buf + 4, (u32)f);
  f = (f >> 32) + (h2 >> 12 | h3 << 14) + load32_le(key_buf + 24);
  store32_le(output_buf + 8, (u32)f);
  f = (f >> 32) + (h3 >> 18 | h4 << 8) + load32_le(key_buf + 28);
  store32_le(output_buf + 12, (u32)f);
}
