/* FNV-1a, 32-bit. */
#include "compare.h"

EXPORT(run) void run(int len) {
  u32 h = 2166136261u;
  for (int i = 0; i < len; i++) {
    h ^= input_buf[i];
    h *= 16777619u;
  }
  store32_le(output_buf, h);
}
