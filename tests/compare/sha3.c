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
static u64 A[25];

/* One permutation over 25 local lanes, lane x + 5y in a<x + 5y>. */
static void keccak(void) {
  u64 a0 = A[0], a1 = A[1], a2 = A[2], a3 = A[3], a4 = A[4], a5 = A[5], a6 = A[6], a7 = A[7], a8 = A[8], a9 = A[9], a10 = A[10], a11 = A[11], a12 = A[12], a13 = A[13], a14 = A[14], a15 = A[15], a16 = A[16], a17 = A[17], a18 = A[18], a19 = A[19], a20 = A[20], a21 = A[21], a22 = A[22], a23 = A[23], a24 = A[24];
  for (int round = 0; round < 24; round++) {
    u64 c0 = a0 ^ a5 ^ a10 ^ a15 ^ a20;
    u64 c1 = a1 ^ a6 ^ a11 ^ a16 ^ a21;
    u64 c2 = a2 ^ a7 ^ a12 ^ a17 ^ a22;
    u64 c3 = a3 ^ a8 ^ a13 ^ a18 ^ a23;
    u64 c4 = a4 ^ a9 ^ a14 ^ a19 ^ a24;
    u64 d0 = c4 ^ rotl64(c1, 1);
    u64 d1 = c0 ^ rotl64(c2, 1);
    u64 d2 = c1 ^ rotl64(c3, 1);
    u64 d3 = c2 ^ rotl64(c4, 1);
    u64 d4 = c3 ^ rotl64(c0, 1);
    u64 b0 = a0 ^ d0;
    u64 b1 = rotl64(a6 ^ d1, 44);
    u64 b2 = rotl64(a12 ^ d2, 43);
    u64 b3 = rotl64(a18 ^ d3, 21);
    u64 b4 = rotl64(a24 ^ d4, 14);
    u64 b5 = rotl64(a3 ^ d3, 28);
    u64 b6 = rotl64(a9 ^ d4, 20);
    u64 b7 = rotl64(a10 ^ d0, 3);
    u64 b8 = rotl64(a16 ^ d1, 45);
    u64 b9 = rotl64(a22 ^ d2, 61);
    u64 b10 = rotl64(a1 ^ d1, 1);
    u64 b11 = rotl64(a7 ^ d2, 6);
    u64 b12 = rotl64(a13 ^ d3, 25);
    u64 b13 = rotl64(a19 ^ d4, 8);
    u64 b14 = rotl64(a20 ^ d0, 18);
    u64 b15 = rotl64(a4 ^ d4, 27);
    u64 b16 = rotl64(a5 ^ d0, 36);
    u64 b17 = rotl64(a11 ^ d1, 10);
    u64 b18 = rotl64(a17 ^ d2, 15);
    u64 b19 = rotl64(a23 ^ d3, 56);
    u64 b20 = rotl64(a2 ^ d2, 62);
    u64 b21 = rotl64(a8 ^ d3, 55);
    u64 b22 = rotl64(a14 ^ d4, 39);
    u64 b23 = rotl64(a15 ^ d0, 41);
    u64 b24 = rotl64(a21 ^ d1, 2);
    a0 = b0 ^ (~b1 & b2);
    a1 = b1 ^ (~b2 & b3);
    a2 = b2 ^ (~b3 & b4);
    a3 = b3 ^ (~b4 & b0);
    a4 = b4 ^ (~b0 & b1);
    a5 = b5 ^ (~b6 & b7);
    a6 = b6 ^ (~b7 & b8);
    a7 = b7 ^ (~b8 & b9);
    a8 = b8 ^ (~b9 & b5);
    a9 = b9 ^ (~b5 & b6);
    a10 = b10 ^ (~b11 & b12);
    a11 = b11 ^ (~b12 & b13);
    a12 = b12 ^ (~b13 & b14);
    a13 = b13 ^ (~b14 & b10);
    a14 = b14 ^ (~b10 & b11);
    a15 = b15 ^ (~b16 & b17);
    a16 = b16 ^ (~b17 & b18);
    a17 = b17 ^ (~b18 & b19);
    a18 = b18 ^ (~b19 & b15);
    a19 = b19 ^ (~b15 & b16);
    a20 = b20 ^ (~b21 & b22);
    a21 = b21 ^ (~b22 & b23);
    a22 = b22 ^ (~b23 & b24);
    a23 = b23 ^ (~b24 & b20);
    a24 = b24 ^ (~b20 & b21);
    a0 ^= RC[round];
  }
  A[0] = a0;
  A[1] = a1;
  A[2] = a2;
  A[3] = a3;
  A[4] = a4;
  A[5] = a5;
  A[6] = a6;
  A[7] = a7;
  A[8] = a8;
  A[9] = a9;
  A[10] = a10;
  A[11] = a11;
  A[12] = a12;
  A[13] = a13;
  A[14] = a14;
  A[15] = a15;
  A[16] = a16;
  A[17] = a17;
  A[18] = a18;
  A[19] = a19;
  A[20] = a20;
  A[21] = a21;
  A[22] = a22;
  A[23] = a23;
  A[24] = a24;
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
