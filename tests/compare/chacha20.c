/* ChaCha20 (RFC 8439 layout: 32-bit counter, 96-bit nonce), in place. */
#include "compare.h"

#define QR(a, b, c, d)                     \
  do {                                     \
    a += b; d ^= a; d = rotl32(d, 16);     \
    c += d; b ^= c; b = rotl32(b, 12);     \
    a += b; d ^= a; d = rotl32(d, 8);      \
    c += d; b ^= c; b = rotl32(b, 7);      \
  } while (0)

/* key_buf: 32-byte key, then a 16-byte IV (counter, then nonce) as in OpenSSL. */
EXPORT(run) void run(int len) {
  u32 in[16];
  in[0] = 0x61707865; in[1] = 0x3320646e; in[2] = 0x79622d32; in[3] = 0x6b206574;
  for (int i = 0; i < 8; i++) in[4 + i] = load32_le(key_buf + 4 * i);
  for (int i = 0; i < 4; i++) in[12 + i] = load32_le(key_buf + 32 + 4 * i);
  for (int pos = 0; pos < len; pos += 64) {
    u32 x[16];
    for (int i = 0; i < 16; i++) x[i] = in[i];
    for (int r = 0; r < 10; r++) {
      QR(x[0], x[4], x[8], x[12]);
      QR(x[1], x[5], x[9], x[13]);
      QR(x[2], x[6], x[10], x[14]);
      QR(x[3], x[7], x[11], x[15]);
      QR(x[0], x[5], x[10], x[15]);
      QR(x[1], x[6], x[11], x[12]);
      QR(x[2], x[7], x[8], x[13]);
      QR(x[3], x[4], x[9], x[14]);
    }
    u8 *p = input_buf + pos;
    if (len - pos >= 64) {
      for (int i = 0; i < 16; i++) store32_le(p + 4 * i, load32_le(p + 4 * i) ^ (x[i] + in[i]));
    } else {
      u8 ks[64];
      for (int i = 0; i < 16; i++) store32_le(ks + 4 * i, x[i] + in[i]);
      for (int i = 0; i < len - pos; i++) p[i] ^= ks[i];
    }
    in[12] += 1;
  }
}
