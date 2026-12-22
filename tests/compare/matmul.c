/*
 * Multiplies two n by n matrices of f64, row by row. Input: one matrix and
 * then the other. Output: the length in bytes, and from byte 16 the product.
 */
#define OUTPUT_MAX ((1 << 19) + 128)
#include "compare.h"

EXPORT(run) void run(int n) {
  const f64 *a = (const f64 *)input_buf;
  const f64 *b = a + n * n;
  f64 *c = (f64 *)(output_buf + 16);
  for (int i = 0; i < n; i++) {
    for (int j = 0; j < n; j++) c[i * n + j] = 0;
    for (int k = 0; k < n; k++) {
      f64 x = a[i * n + k];
      for (int j = 0; j < n; j++) c[i * n + j] += x * b[k * n + j];
    }
  }
  store32_le(output_buf, n * n * 8);
}
