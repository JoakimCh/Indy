/*
 * How many letters must be changed, added or taken out to turn one text into
 * another (Levenshtein). Input: the two texts, each half of it.
 */
#include "compare.h"

static i32 row[INPUT_MAX / 2 + 1];

EXPORT(run) void run(int len) {
  int n = len / 2;
  const u8 *a = input_buf, *b = input_buf + n;
  for (int j = 0; j <= n; j++) row[j] = j;
  for (int i = 0; i < n; i++) {
    i32 corner = row[0], left = i + 1;
    row[0] = left;
    u8 letter = a[i];
    for (int j = 0; j < n; j++) {
      i32 up = row[j + 1];
      i32 best = corner + (letter != b[j]);
      if (up + 1 < best) best = up + 1;
      if (left + 1 < best) best = left + 1;
      row[j + 1] = best;
      left = best;
      corner = up;
    }
  }
  store32_le(output_buf, row[n]);
}
