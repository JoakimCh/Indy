/* Same kernels as scripts/bench.mjs. Freestanding Wasm, no libc. */

__attribute__((export_name("fib")))
int fib(int n) {
  if (n < 2) return n;
  return fib(n - 1) + fib(n - 2);
}

__attribute__((export_name("sum")))
int mix(int n) {
  /* Wrapping multiply-add, so the compiler cannot replace the loop with a formula. */
  unsigned s = 1;
  unsigned i = 1;
  unsigned limit = (unsigned)n;
  while (i <= limit) {
    s = s * 33u + i;
    i += 1;
  }
  return (int)s;
}

__attribute__((export_name("sieve")))
int sieve(int n) {
  static unsigned char mark[200001];
  for (int i = 0; i < n; i++) mark[i] = 0;
  for (int i = 2; i * i < n; i++) {
    if (mark[i] == 0) {
      for (int j = i * i; j < n; j += i) mark[j] = 1;
    }
  }
  int count = 0;
  for (int i = 2; i < n; i++) {
    if (mark[i] == 0) count += 1;
  }
  return count;
}

__attribute__((export_name("mandelbrot")))
int mandelbrot(int w, int h, int maxn) {
  int sum = 0;
  const double scale = 3.2;
  const double cx = -0.5;
  const double cy = 0.0;
  for (int y = 0; y < h; y++) {
    for (int x = 0; x < w; x++) {
      double cr = cx + ((double)x / (double)w - 0.5) * scale;
      double ci = cy + ((double)y / (double)h - 0.5) * scale * ((double)h / (double)w);
      double zr = 0.0;
      double zi = 0.0;
      int n = 0;
      while (n < maxn) {
        double zr2 = zr * zr - zi * zi + cr;
        double zi2 = 2.0 * zr * zi + ci;
        zr = zr2;
        zi = zi2;
        if (zr * zr + zi * zi > 4.0) break;
        n += 1;
      }
      sum += n;
    }
  }
  return sum;
}
