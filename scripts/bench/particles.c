#define COUNT 32768

static float x[COUNT], y[COUNT], vx[COUNT], vy[COUNT];

int create(void) {
  for (int i = 0; i < COUNT; i++) {
    x[i] = i & 1023;
    y[i] = (i * 3) & 1023;
    vx[i] = ((i & 7) - 4) * 0.25f;
    vy[i] = (((i >> 3) & 7) - 4) * 0.25f;
  }
  return 0;
}

void step(int handle) {
  (void)handle;
  for (int i = 0; i < COUNT; i++) {
    float next_x = x[i] + vx[i];
    float next_y = y[i] + vy[i];
    if (next_x < 0.0f) next_x += 1024.0f;
    else if (next_x >= 1024.0f) next_x -= 1024.0f;
    if (next_y < 0.0f) next_y += 1024.0f;
    else if (next_y >= 1024.0f) next_y -= 1024.0f;
    x[i] = next_x;
    y[i] = next_y;
  }
}

double checksum(int handle) {
  (void)handle;
  double total = 0;
  for (int i = 0; i < COUNT; i++) total += (double)x[i] + 3.0 * (double)y[i];
  return total;
}
