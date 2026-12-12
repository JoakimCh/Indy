/* SipHash-2-4 with a 128-bit key, 64-bit output. */
#include "compare.h"

#define SIPROUND                                   \
  do {                                             \
    v0 += v1; v1 = rotl64(v1, 13); v1 ^= v0; v0 = rotl64(v0, 32); \
    v2 += v3; v3 = rotl64(v3, 16); v3 ^= v2;       \
    v0 += v3; v3 = rotl64(v3, 21); v3 ^= v0;       \
    v2 += v1; v1 = rotl64(v1, 17); v1 ^= v2; v2 = rotl64(v2, 32); \
  } while (0)

EXPORT(run) void run(int len) {
  u64 k0 = load64_le(key_buf), k1 = load64_le(key_buf + 8);
  u64 v0 = k0 ^ 0x736f6d6570736575ull;
  u64 v1 = k1 ^ 0x646f72616e646f6dull;
  u64 v2 = k0 ^ 0x6c7967656e657261ull;
  u64 v3 = k1 ^ 0x7465646279746573ull;
  const u8 *p = input_buf;
  int full = len & ~7;
  for (int i = 0; i < full; i += 8) {
    u64 m = load64_le(p + i);
    v3 ^= m;
    SIPROUND;
    SIPROUND;
    v0 ^= m;
  }
  u64 b = (u64)len << 56;
  for (int i = 0; i < (len & 7); i++) b |= (u64)p[full + i] << (8 * i);
  v3 ^= b;
  SIPROUND;
  SIPROUND;
  v0 ^= b;
  v2 ^= 0xff;
  SIPROUND;
  SIPROUND;
  SIPROUND;
  SIPROUND;
  store64_le(output_buf, v0 ^ v1 ^ v2 ^ v3);
}
