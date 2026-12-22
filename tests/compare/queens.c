/* In how many ways n queens fit on an n by n board, none in reach of another. */
#include "compare.h"

/* Bits for the columns that are taken, and those the two diagonals reach. */
static int place(u32 all, u32 columns, u32 left, u32 right) {
  if (columns == all) return 1;
  int ways = 0;
  u32 open = all & ~(columns | left | right);
  while (open != 0) {
    u32 spot = open & -open;
    open ^= spot;
    ways += place(all, columns | spot, (left | spot) << 1, (right | spot) >> 1);
  }
  return ways;
}

EXPORT(run) void run(int n) { store32_le(output_buf, place((1u << n) - 1, 0, 0, 0)); }
