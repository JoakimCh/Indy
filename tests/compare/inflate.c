/*
 * Inflate (RFC 1951), as in zip, gzip and PNG. Codes of up to 10 bits are
 * looked up in one step, longer ones bit by bit. Output: the length, and from
 * byte 16 the data.
 */
#define OUTPUT_MAX ((1 << 20) + 128)
#include "compare.h"

#define FAST_BITS 10

typedef struct {
  u16 fast[1 << FAST_BITS]; /* symbol << 4 | length, or 0 */
  u16 count[16];
  u16 symbol[288];
} Codes;

static const u16 LEN_BASE[29] = {3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258};
static const u8 LEN_EXTRA[29] = {0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0};
static const u16 DIST_BASE[30] = {1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577};
static const u8 DIST_EXTRA[30] = {0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13};
static const u8 ORDER[19] = {16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15};

static Codes lit_codes, dist_codes;
static u8 lengths[320];

/* The bits not used yet, lowest first, and how many are counted. */
typedef struct {
  const u8 *ip;
  u64 buf;
  int count;
} Bits;

static inline void refill(Bits *b) {
  b->buf |= load64_le(b->ip) << b->count;
  b->ip += (63 - b->count) >> 3;
  b->count |= 56;
}

static inline u32 take(Bits *b, int n) {
  u32 v = (u32)b->buf & ((1u << n) - 1);
  b->buf >>= n;
  b->count -= n;
  return v;
}

static void build(Codes *c, const u8 *len, int n) {
  int next[16], offset[16];
  for (int i = 0; i < 16; i++) c->count[i] = 0;
  for (int i = 0; i < 1 << FAST_BITS; i++) c->fast[i] = 0;
  for (int i = 0; i < n; i++) c->count[len[i]]++;
  c->count[0] = 0;
  int code = 0, at = 0;
  for (int i = 1; i < 16; i++) {
    code = (code + c->count[i - 1]) << 1;
    next[i] = code;
    offset[i] = at;
    at += c->count[i];
  }
  for (int i = 0; i < n; i++) {
    int l = len[i];
    if (l == 0) continue;
    c->symbol[offset[l]++] = i;
    int k = next[l]++;
    if (l > FAST_BITS) continue;
    int r = 0;
    for (int j = 0; j < l; j++) r |= ((k >> j) & 1) << (l - 1 - j);
    for (; r < 1 << FAST_BITS; r += 1 << l) c->fast[r] = i << 4 | l;
  }
}

static int decode_slow(Bits *b, const Codes *c) {
  int code = 0, first = 0, index = 0;
  for (int l = 1; l < 16; l++) {
    code |= (int)(b->buf >> (l - 1)) & 1;
    int count = c->count[l];
    if (code - count < first) {
      take(b, l);
      return c->symbol[index + (code - first)];
    }
    index += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  return -1;
}

static inline int decode(Bits *b, const Codes *c) {
  int e = c->fast[b->buf & ((1 << FAST_BITS) - 1)];
  if (e == 0) return decode_slow(b, c);
  b->buf >>= e & 15;
  b->count -= e & 15;
  return e >> 4;
}

/* The symbols of one block, to its end. Gives where the output ends, or -1. */
static int block(Bits *state, u8 *out, int op, int cap) {
  Bits b = *state;
  for (;;) {
    refill(&b);
    int sym = decode(&b, &lit_codes);
    if (sym < 256) {
      if (sym < 0 || op >= cap) return -1;
      out[op++] = sym;
      continue;
    }
    if (sym == 256) break;
    sym -= 257;
    if (sym >= 29) return -1;
    int len = LEN_BASE[sym] + take(&b, LEN_EXTRA[sym]);
    int d = decode(&b, &dist_codes);
    if (d < 0 || d >= 30) return -1;
    int dist = DIST_BASE[d] + take(&b, DIST_EXTRA[d]);
    if (dist > op || len > cap - op) return -1;
    if (dist >= 8) {
      for (int i = 0; i < len; i += 8) store64_le(out + op + i, load64_le(out + op + i - dist));
    } else {
      for (int i = 0; i < len; i++) out[op + i] = out[op + i - dist];
    }
    op += len;
  }
  *state = b;
  return op;
}

static void fixed_codes(void) {
  for (int i = 0; i < 288; i++) lengths[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  build(&lit_codes, lengths, 288);
  for (int i = 0; i < 30; i++) lengths[i] = 5;
  build(&dist_codes, lengths, 30);
}

static int read_codes(Bits *b) {
  refill(b);
  int lits = take(b, 5) + 257, dists = take(b, 5) + 1, given = take(b, 4) + 4;
  for (int i = 0; i < 19; i++) lengths[i] = 0;
  for (int i = 0; i < given; i++) {
    refill(b);
    lengths[ORDER[i]] = take(b, 3);
  }
  build(&lit_codes, lengths, 19);
  int n = 0;
  while (n < lits + dists) {
    refill(b);
    int sym = decode(b, &lit_codes);
    if (sym < 0) return 0;
    if (sym < 16) {
      lengths[n++] = sym;
      continue;
    }
    int value = 0, times;
    if (sym == 16) {
      if (n == 0) return 0;
      value = lengths[n - 1];
      times = 3 + take(b, 2);
    } else if (sym == 17) {
      times = 3 + take(b, 3);
    } else {
      times = 11 + take(b, 7);
    }
    if (n + times > lits + dists) return 0;
    while (times-- > 0) lengths[n++] = value;
  }
  build(&dist_codes, lengths + lits, dists);
  build(&lit_codes, lengths, lits);
  return 1;
}

static int inflate(const u8 *in, u8 *out, int cap) {
  Bits b = {in, 0, 0};
  int op = 0;
  for (;;) {
    refill(&b);
    int last = take(&b, 1), kind = take(&b, 2);
    if (kind == 0) {
      /* Stored: from the next whole byte, a length twice and the bytes. */
      const u8 *p = b.ip - (b.count >> 3);
      int len = p[0] | p[1] << 8;
      p += 4;
      if (len > cap - op) return -1;
      __builtin_memcpy(out + op, p, len);
      op += len;
      b.ip = p + len;
      b.buf = 0;
      b.count = 0;
    } else {
      if (kind == 1) fixed_codes();
      else if (kind == 3 || !read_codes(&b)) return -1;
      op = block(&b, out, op, cap);
      if (op < 0) return -1;
    }
    if (last) return op;
  }
}

EXPORT(run) void run(int len) {
  (void)len;
  store32_le(output_buf, inflate(input_buf, output_buf + 16, INPUT_MAX));
}
