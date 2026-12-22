/*
 * A hash table with open addressing, as an array of keys and one of counts.
 * Counts n keys, takes every third one out again, and looks each up. Output:
 * how many keys are left, and a sum over what the lookups found.
 */
#include "compare.h"

#define BITS 17
#define SLOTS (1 << BITS)
#define MASK (SLOTS - 1)

/* A count of 0 is an empty slot. */
static u32 keys[SLOTS], counts[SLOTS];

static inline u32 home(u32 key) { return (key * 0x9E3779B1u) >> (32 - BITS); }

/* The slot that has the key, or the empty one where it would go. */
static inline u32 find(u32 key) {
  u32 at = home(key);
  while (counts[at] != 0 && keys[at] != key) at = (at + 1) & MASK;
  return at;
}

/* Empties a slot, and moves back those after it that it kept from home. */
static void take_out(u32 at) {
  u32 hole = at, next = at;
  for (;;) {
    next = (next + 1) & MASK;
    if (counts[next] == 0) break;
    u32 from_home = (next - home(keys[next])) & MASK;
    if (from_home >= ((next - hole) & MASK)) {
      keys[hole] = keys[next];
      counts[hole] = counts[next];
      hole = next;
    }
  }
  counts[hole] = 0;
}

EXPORT(run) void run(int n) {
  const u32 *input = (const u32 *)input_buf;
  u32 used = 0, sum = 0;
  __builtin_memset(counts, 0, sizeof counts);
  for (int i = 0; i < n; i++) {
    u32 key = input[i], at = find(key);
    if (counts[at] == 0) {
      keys[at] = key;
      used++;
    }
    counts[at]++;
  }
  for (int i = 0; i < n; i += 3) {
    u32 at = find(input[i]);
    if (counts[at] != 0) {
      take_out(at);
      used--;
    }
  }
  for (int i = 0; i < n; i++) sum = sum * 31 + counts[find(input[i])];
  store32_le(output_buf, used);
  store32_le(output_buf + 4, sum);
}
