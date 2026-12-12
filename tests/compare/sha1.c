/* SHA-1 (FIPS 180-4). */
#include "compare.h"

static u32 st[5];

static void block(const u8 *p) {
  u32 w[80];
  for (int i = 0; i < 16; i++) w[i] = load32_be(p + 4 * i);
  for (int i = 16; i < 80; i++) w[i] = rotl32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
  u32 a = st[0], b = st[1], c = st[2], d = st[3], e = st[4];
  for (int i = 0; i < 80; i++) {
    u32 f, k;
    if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
    else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
    else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
    else { f = b ^ c ^ d; k = 0xca62c1d6; }
    u32 t = rotl32(a, 5) + f + e + k + w[i];
    e = d;
    d = c;
    c = rotl32(b, 30);
    b = a;
    a = t;
  }
  st[0] += a; st[1] += b; st[2] += c; st[3] += d; st[4] += e;
}

EXPORT(run) void run(int len) {
  st[0] = 0x67452301; st[1] = 0xefcdab89; st[2] = 0x98badcfe; st[3] = 0x10325476; st[4] = 0xc3d2e1f0;
  int full = len & ~63;
  for (int i = 0; i < full; i += 64) block(input_buf + i);
  u8 tail[128] = {0};
  int rest = len - full;
  for (int i = 0; i < rest; i++) tail[i] = input_buf[full + i];
  tail[rest] = 0x80;
  int n = rest < 56 ? 64 : 128;
  store64_be(tail + n - 8, (u64)len * 8);
  block(tail);
  if (n == 128) block(tail + 64);
  for (int i = 0; i < 5; i++) store32_be(output_buf + 4 * i, st[i]);
}
