/* Decompresses an LZ4 block. Output: its length, and from byte 16 the data. */
#define OUTPUT_MAX ((1 << 20) + 128)
#include "compare.h"

/* Copies n bytes, 8 at a time: up to 7 more are written. */
static inline void copy8(u8 *to, const u8 *from, int n) {
  for (int i = 0; i < n; i += 8) store64_le(to + i, load64_le(from + i));
}

static int decompress(const u8 *in, int len, u8 *out, int cap) {
  int ip = 0, op = 0;
  while (ip < len) {
    int token = in[ip++];
    int lit = token >> 4;
    if (lit == 15) {
      int b;
      do {
        b = in[ip++];
        lit += b;
      } while (b == 255);
    }
    if (lit > cap - op || lit > len - ip) return -1;
    copy8(out + op, in + ip, lit);
    ip += lit;
    op += lit;
    /* The last sequence is only literals. */
    if (ip >= len) break;
    int offset = in[ip] | in[ip + 1] << 8;
    ip += 2;
    if (offset == 0 || offset > op) return -1;
    int match = token & 15;
    if (match == 15) {
      int b;
      do {
        b = in[ip++];
        match += b;
      } while (b == 255);
    }
    match += 4;
    if (match > cap - op) return -1;
    if (offset >= 8) {
      copy8(out + op, out + op - offset, match);
    } else {
      for (int i = 0; i < match; i++) out[op + i] = out[op + i - offset];
    }
    op += match;
  }
  return op;
}

EXPORT(run) void run(int len) {
  store32_le(output_buf, decompress(input_buf, len, output_buf + 16, INPUT_MAX));
}
