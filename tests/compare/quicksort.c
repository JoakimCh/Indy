/*
 * Sorts n whole numbers: quicksort with the median of three, and insertion
 * sort for short stretches. Output: the length in bytes, and from byte 16 the
 * sorted numbers.
 */
#define OUTPUT_MAX ((1 << 20) + 128)
#include "compare.h"

static void insertion(i32 *a, int lo, int hi) {
  for (int i = lo + 1; i <= hi; i++) {
    i32 v = a[i];
    int j = i - 1;
    while (j >= lo && a[j] > v) {
      a[j + 1] = a[j];
      j--;
    }
    a[j + 1] = v;
  }
}

static i32 median(i32 a, i32 b, i32 c) {
  if (a < b) return b < c ? b : a < c ? c : a;
  return a < c ? a : b < c ? c : b;
}

static void sort(i32 *a, int lo, int hi) {
  while (hi - lo > 16) {
    i32 pivot = median(a[lo], a[lo + ((hi - lo) >> 1)], a[hi]);
    int i = lo, j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) {
        i32 t = a[i];
        a[i] = a[j];
        a[j] = t;
        i++;
        j--;
      }
    }
    /* The shorter side by a call, so the stack stays small. */
    if (j - lo < hi - i) {
      sort(a, lo, j);
      lo = i;
    } else {
      sort(a, i, hi);
      hi = j;
    }
  }
  insertion(a, lo, hi);
}

EXPORT(run) void run(int n) {
  i32 *a = (i32 *)(output_buf + 16);
  __builtin_memcpy(a, input_buf, n * 4);
  sort(a, 0, n - 1);
  store32_le(output_buf, n * 4);
}
