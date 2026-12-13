/**
 * The particle-life step of web_swarm.indy, written in plain JavaScript:
 * the same grid, the same counting sort, the same forces, one pair at a
 * time (JavaScript has no SIMD). It reads and writes the same Wasm memory
 * as the Indy step, so the page can switch engines in the middle of a run.
 */

const SPECIES = 6;
const BETA = 0.3;
const FORCE = 10;
const DT = 0.02;
const FRICTION = Math.SQRT1_2; // speed halves every 0.04 s

/** layout: { count, stride, world, stateOffset, matrixOffset }, from the Indy exports. */
export function createJsStep(memory, layout) {
  const { count: n, stride, world } = layout;
  const g = Math.floor(world);
  const scale = g / world;
  const cells = new Int32Array(g * g + 1);
  const cellOf = new Int32Array(n);
  const spare = new Float32Array(5 * stride);
  const m = new Float64Array(SPECIES * SPECIES);

  return function step() {
    const state = new Float32Array(memory.buffer, layout.stateOffset, 5 * stride);
    const x = state.subarray(0, stride);
    const y = state.subarray(stride, 2 * stride);
    const vx = state.subarray(2 * stride, 3 * stride);
    const vy = state.subarray(3 * stride, 4 * stride);
    const kind = state.subarray(4 * stride, 5 * stride);
    m.set(new Float32Array(memory.buffer, layout.matrixOffset, SPECIES * SPECIES));

    // Counting sort by cell.
    cells.fill(0);
    for (let i = 0; i < n; i++) {
      const c = Math.min((y[i] * scale) | 0, g - 1) * g + Math.min((x[i] * scale) | 0, g - 1);
      cellOf[i] = c;
      cells[c + 1]++;
    }
    for (let c = 0; c < g * g; c++) cells[c + 1] += cells[c];
    for (let i = 0; i < n; i++) {
      const j = cells[cellOf[i]]++;
      for (let k = 0; k < 5; k++) spare[k * stride + j] = state[k * stride + i];
    }
    state.set(spare);
    cells.copyWithin(1, 0, g * g);
    cells[0] = 0;

    // Forces from the particles in the 9 cells around each one.
    for (let i = 0; i < n; i++) {
      const xi = x[i];
      const yi = y[i];
      const row = (kind[i] | 0) * SPECIES;
      const cx = Math.min((xi * scale) | 0, g - 1);
      const cy = Math.min((yi * scale) | 0, g - 1);
      let fx = 0;
      let fy = 0;
      for (let oy = -1; oy <= 1; oy++) {
        // For a neighbor across the world's edge, move this particle by one world.
        const r = cy + oy;
        const py = yi + (r < 0 ? world : r >= g ? -world : 0);
        const rowStart = ((r + g) % g) * g;
        // The three cells of a row are one run, unless the row wraps.
        const wraps = cx === 0 || cx === g - 1;
        for (let piece = 0; piece < (wraps ? 3 : 1); piece++) {
          const c = cx + piece - 1;
          const px = xi + (!wraps ? 0 : c < 0 ? world : c >= g ? -world : 0);
          const first = wraps ? rowStart + ((c + g) % g) : rowStart + cx - 1;
          const end = cells[wraps ? first + 1 : rowStart + cx + 2];
          for (let j = cells[first]; j < end; j++) {
            const dx = x[j] - px;
            const dy = y[j] - py;
            const d2 = dx * dx + dy * dy;
            if (d2 < 1 && d2 > 0) {
              const d = Math.sqrt(d2);
              const f = d < BETA ? d / BETA - 1 : m[row + (kind[j] | 0)] * (1 - Math.abs(2 * d - 1 - BETA) / (1 - BETA));
              fx += (f * dx) / d;
              fy += (f * dy) / d;
            }
          }
        }
      }
      vx[i] = vx[i] * FRICTION + fx * FORCE * DT;
      vy[i] = vy[i] * FRICTION + fy * FORCE * DT;
    }

    // Move, and wrap around the world.
    for (let i = 0; i < n; i++) {
      let nx = x[i] + vx[i] * DT;
      if (nx >= world) nx -= world;
      else if (nx < 0) nx += world;
      x[i] = nx;
      let ny = y[i] + vy[i] * DT;
      if (ny >= world) ny -= world;
      else if (ny < 0) ny += world;
      y[i] = ny;
    }
  };
}
