/* xxHash32, seed taken from the first four key bytes. */
#include "compare.h"

#define P1 2654435761u
#define P2 2246822519u
#define P3 3266489917u
#define P4 668265263u
#define P5 374761393u

static inline u32 round32(u32 acc, u32 lane) {
  acc += lane * P2;
  acc = rotl32(acc, 13);
  return acc * P1;
}

EXPORT(run) void run(int len) {
  const u8 *p = input_buf;
  const u8 *end = p + len;
  u32 seed = load32_le(key_buf);
  u32 h;
  if (len >= 16) {
    u32 v1 = seed + P1 + P2, v2 = seed + P2, v3 = seed, v4 = seed - P1;
    const u8 *limit = end - 16;
    do {
      v1 = round32(v1, load32_le(p));
      v2 = round32(v2, load32_le(p + 4));
      v3 = round32(v3, load32_le(p + 8));
      v4 = round32(v4, load32_le(p + 12));
      p += 16;
    } while (p <= limit);
    h = rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18);
  } else {
    h = seed + P5;
  }
  h += (u32)len;
  while (p + 4 <= end) {
    h += load32_le(p) * P3;
    h = rotl32(h, 17) * P4;
    p += 4;
  }
  while (p < end) {
    h += (*p) * P5;
    h = rotl32(h, 11) * P1;
    p++;
  }
  h ^= h >> 15;
  h *= P2;
  h ^= h >> 13;
  h *= P3;
  h ^= h >> 16;
  store32_le(output_buf, h);
}
