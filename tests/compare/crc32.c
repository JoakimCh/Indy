/* CRC-32 (IEEE, reflected, as in zlib), slicing-by-4 tables. */
#include "compare.h"

static u32 table[4][256];
static int ready;

static void init(void) {
  for (u32 n = 0; n < 256; n++) {
    u32 c = n;
    for (int k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320u ^ (c >> 1) : c >> 1;
    table[0][n] = c;
  }
  for (u32 n = 0; n < 256; n++) {
    u32 c = table[0][n];
    for (int t = 1; t < 4; t++) {
      c = table[0][c & 0xff] ^ (c >> 8);
      table[t][n] = c;
    }
  }
  ready = 1;
}

EXPORT(run) void run(int len) {
  if (!ready) init();
  const u8 *p = input_buf;
  u32 c = 0xffffffffu;
  int i = 0;
  for (; i + 4 <= len; i += 4) {
    c ^= load32_le(p + i);
    c = table[3][c & 0xff] ^ table[2][(c >> 8) & 0xff] ^ table[1][(c >> 16) & 0xff] ^ table[0][c >> 24];
  }
  for (; i < len; i++) c = table[0][(c ^ p[i]) & 0xff] ^ (c >> 8);
  store32_le(output_buf, c ^ 0xffffffffu);
}
