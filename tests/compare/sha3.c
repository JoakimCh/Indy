/* SHA3-256: Keccak-f[1600] sponge, rate 136 bytes. */
#include "compare.h"

static const u64 RC[24] = {
  0x0000000000000001ull, 0x0000000000008082ull, 0x800000000000808aull, 0x8000000080008000ull,
  0x000000000000808bull, 0x0000000080000001ull, 0x8000000080008081ull, 0x8000000000008009ull,
  0x000000000000008aull, 0x0000000000000088ull, 0x0000000080008009ull, 0x000000008000000aull,
  0x000000008000808bull, 0x800000000000008bull, 0x8000000000008089ull, 0x8000000000008003ull,
  0x8000000000008002ull, 0x8000000000000080ull, 0x000000000000800aull, 0x800000008000000aull,
  0x8000000080008081ull, 0x8000000000008080ull, 0x0000000080000001ull, 0x8000000080008008ull,
};
static const int ROT[25] = {
  0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14,
};

static u64 A[25];

static void keccak(void) {
  for (int round = 0; round < 24; round++) {
    u64 C[5], D[5], B[25];
    for (int x = 0; x < 5; x++) C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
    for (int x = 0; x < 5; x++) D[x] = C[(x + 4) % 5] ^ rotl64(C[(x + 1) % 5], 1);
    for (int i = 0; i < 25; i++) A[i] ^= D[i % 5];
    /* rho and pi: B[y, 2x + 3y] = rot(A[x, y]) */
    for (int x = 0; x < 5; x++) {
      for (int y = 0; y < 5; y++) {
        int r = ROT[x + 5 * y];
        u64 v = A[x + 5 * y];
        B[y + 5 * ((2 * x + 3 * y) % 5)] = r ? rotl64(v, r) : v;
      }
    }
    for (int y = 0; y < 5; y++) {
      for (int x = 0; x < 5; x++) {
        A[x + 5 * y] = B[x + 5 * y] ^ (~B[(x + 1) % 5 + 5 * y] & B[(x + 2) % 5 + 5 * y]);
      }
    }
    A[0] ^= RC[round];
  }
}

static void absorb(const u8 *p) {
  for (int i = 0; i < 17; i++) A[i] ^= load64_le(p + 8 * i);
  keccak();
}

EXPORT(run) void run(int len) {
  for (int i = 0; i < 25; i++) A[i] = 0;
  int pos = 0;
  for (; pos + 136 <= len; pos += 136) absorb(input_buf + pos);
  u8 tail[136] = {0};
  int rest = len - pos;
  for (int i = 0; i < rest; i++) tail[i] = input_buf[pos + i];
  tail[rest] ^= 0x06;
  tail[135] ^= 0x80;
  absorb(tail);
  for (int i = 0; i < 4; i++) store64_le(output_buf + 8 * i, A[i]);
}
