/* MurmurHash3 x86_32, seed taken from the first four key bytes. */
#include "compare.h"

EXPORT(run) void run(int len) {
  const u32 c1 = 0xcc9e2d51u, c2 = 0x1b873593u;
  u32 h = load32_le(key_buf);
  const u8 *p = input_buf;
  int blocks = len / 4;
  for (int i = 0; i < blocks; i++) {
    u32 k = load32_le(p + i * 4);
    k *= c1;
    k = rotl32(k, 15);
    k *= c2;
    h ^= k;
    h = rotl32(h, 13);
    h = h * 5 + 0xe6546b64u;
  }
  const u8 *tail = p + blocks * 4;
  u32 k = 0;
  switch (len & 3) {
    case 3: k ^= (u32)tail[2] << 16; /* fall through */
    case 2: k ^= (u32)tail[1] << 8; /* fall through */
    case 1:
      k ^= tail[0];
      k *= c1;
      k = rotl32(k, 15);
      k *= c2;
      h ^= k;
  }
  h ^= (u32)len;
  h ^= h >> 16;
  h *= 0x85ebca6bu;
  h ^= h >> 13;
  h *= 0xc2b2ae35u;
  h ^= h >> 16;
  store32_le(output_buf, h);
}
