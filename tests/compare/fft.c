/*
 * The Fourier transform of n complex numbers, n a power of two: radix 2, in
 * place. Input: the numbers, and then n / 2 turns, each a cosine and a sine.
 * Output: the length in bytes, and from byte 16 the numbers.
 */
#define OUTPUT_MAX ((1 << 19) + 128)
#include "compare.h"

EXPORT(run) void run(int n) {
  const f64 *in = (const f64 *)input_buf;
  const f64 *turns = in + 2 * n;
  f64 *a = (f64 *)(output_buf + 16);
  /* Each number to the place whose bits are its own reversed. */
  for (int i = 0, j = 0; i < n; i++) {
    a[2 * j] = in[2 * i];
    a[2 * j + 1] = in[2 * i + 1];
    int bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j |= bit;
  }
  for (int half = 1; half < n; half *= 2) {
    int stride = n / (2 * half);
    for (int start = 0; start < n; start += 2 * half) {
      for (int k = 0; k < half; k++) {
        f64 wr = turns[2 * k * stride], wi = turns[2 * k * stride + 1];
        int p = 2 * (start + k), q = p + 2 * half;
        f64 re = a[q] * wr - a[q + 1] * wi, im = a[q] * wi + a[q + 1] * wr;
        a[q] = a[p] - re;
        a[q + 1] = a[p + 1] - im;
        a[p] += re;
        a[p + 1] += im;
      }
    }
  }
  store32_le(output_buf, n * 16);
}
