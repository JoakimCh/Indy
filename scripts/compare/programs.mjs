/** Inputs and plain JavaScript references for the PROGRAMS in cases.mjs. */

/** Whole numbers from 0 to below n, the same on every run. */
function random(seed) {
  let x = seed >>> 0;
  return (n) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % n;
  };
}

/** Text that compresses about as well as prose: common words, now and then a rare one, and lines that come back. */
export function sampleText(length) {
  const next = random(0x1234567);
  const letters = "etaoinshrdlucmfwypvbgkjqxz";
  const word = () => Array.from({ length: 2 + next(8) }, () => letters[Math.min(next(26), next(26))]).join("");
  const words = Array.from({ length: 4000 }, word);
  const lines = [];
  const out = [];
  let size = 0;
  while (size < length) {
    let line;
    if (lines.length > 20 && next(8) === 0) line = lines[next(lines.length)];
    else {
      line = Array.from({ length: 4 + next(12) }, () => words[Math.floor(4000 * (next(1000) / 1000) ** 3)]).join(" ");
      if (next(10) === 0) line += "-".repeat(next(40));
      if (next(5) === 0) line += ` ${next(100000)}`;
      line += "\n";
      lines.push(line);
    }
    out.push(line);
    size += line.length;
  }
  return new TextEncoder().encode(out.join("").slice(0, length));
}

/** An LZ4 block. The last match starts 12 bytes before the end or earlier, and the last 5 bytes are literals, as the format asks. */
export function compressLz4(data) {
  const out = [];
  const seen = new Map();
  const length = (n) => {
    for (; n >= 255; n -= 255) out.push(255);
    out.push(n);
  };
  const sequence = (from, to, offset, match) => {
    const lit = to - from;
    out.push((Math.min(lit, 15) << 4) | (offset ? Math.min(match - 4, 15) : 0));
    if (lit >= 15) length(lit - 15);
    for (let i = from; i < to; i++) out.push(data[i]);
    if (!offset) return;
    out.push(offset & 255, offset >> 8);
    if (match - 4 >= 15) length(match - 4 - 15);
  };
  let start = 0;
  let i = 0;
  while (i + 12 < data.length) {
    const key = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
    const at = seen.get(key);
    seen.set(key, i);
    if (at === undefined || i - at > 65535) {
      i++;
      continue;
    }
    let match = 4;
    while (i + match < data.length - 5 && data[at + match] === data[i + match]) match++;
    sequence(start, i, i - at, match);
    i += match;
    start = i;
  }
  sequence(start, data.length, 0, 0);
  return Uint8Array.from(out);
}

/** The energy of the Sun and four planets before and after n steps. */
export function nbody(n) {
  const mass = 4 * Math.PI * Math.PI;
  const days = 365.24;
  const row = (x, y, z, vx, vy, vz, m) => ({ x, y, z, vx: vx * days, vy: vy * days, vz: vz * days, mass: m * mass });
  const all = [
    row(0, 0, 0, 0, 0, 0, 1),
    row(4.8414314424647209, -1.16032004402742839, -0.103622044471123109, 0.00166007664274403694, 0.00769901118419740425, -0.0000690460016972063023, 0.000954791938424326609),
    row(8.34336671824457987, 4.12479856412430479, -0.403523417114321381, -0.00276742510726241, 0.00499852801234917238, 0.0000230417297573763929, 0.000285885980666130812),
    row(12.894369562139131, -15.1111514016986312, -0.223307578892655734, 0.00296460137564761618, 0.0023784717395948095, -0.0000296589568540237556, 0.0000436624404335156298),
    row(15.3796971148509165, -25.9193146099879641, 0.179258772950371181, 0.00268067772490389322, 0.00162824170038242295, -0.000095159225451971587, 0.0000515138902046611451),
  ];
  const energy = () => {
    let e = 0;
    all.forEach((a, i) => {
      e += 0.5 * a.mass * (a.vx * a.vx + a.vy * a.vy + a.vz * a.vz);
      for (const b of all.slice(i + 1)) {
        const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
        e -= (a.mass * b.mass) / Math.sqrt(dx * dx + dy * dy + dz * dz);
      }
    });
    return e;
  };
  let px = 0, py = 0, pz = 0;
  for (const b of all) {
    px += b.vx * b.mass;
    py += b.vy * b.mass;
    pz += b.vz * b.mass;
  }
  Object.assign(all[0], { vx: -px / mass, vy: -py / mass, vz: -pz / mass });
  const before = energy();
  for (let step = 0; step < n; step++) {
    for (let i = 0; i < 5; i++) {
      const a = all[i];
      for (let j = i + 1; j < 5; j++) {
        const b = all[j];
        const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        const mag = 0.01 / (d2 * Math.sqrt(d2));
        a.vx -= dx * b.mass * mag;
        a.vy -= dy * b.mass * mag;
        a.vz -= dz * b.mass * mag;
        b.vx += dx * a.mass * mag;
        b.vy += dy * a.mass * mag;
        b.vz += dz * a.mass * mag;
      }
    }
    for (const b of all) {
      b.x += 0.01 * b.vx;
      b.y += 0.01 * b.vy;
      b.z += 0.01 * b.vz;
    }
  }
  return Float64Array.of(before, energy());
}

export function randomMatrices(n) {
  const next = random(77);
  return Float64Array.from({ length: 2 * n * n }, () => next(20001) / 1000 - 10);
}

export function matmul(input, n) {
  const c = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) for (let k = 0; k < n; k++) c[i * n + j] += input[i * n + k] * input[n * n + k * n + j];
  return c;
}

/** Numbers of every size, a tenth of them from a small range so that some are equal. */
export function randomNumbers(n) {
  const next = random(4242);
  return Int32Array.from({ length: n }, () => (next(10) === 0 ? next(50) : (next(65536) << 16) ^ next(65536)));
}

/** A text of n / 2 letters, and the same with about one letter in six changed, added or left out. */
export function similarTexts(n) {
  const next = random(99);
  const letter = () => 97 + next(4);
  const half = n >> 1;
  const a = Array.from({ length: half }, letter);
  const b = [];
  for (let i = 0; b.length < half; i++) {
    const what = next(18);
    if (what === 0) b.push(letter());
    else if (what === 1) b.push(letter(), letter());
    else if (what > 2) b.push(a[i] ?? letter());
  }
  return Uint8Array.from([...a, ...b.slice(0, half)]);
}

export function editDistance(input) {
  const n = input.length >> 1;
  let row = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 0; i < n; i++) {
    const below = [i + 1];
    for (let j = 0; j < n; j++) below.push(Math.min(row[j] + (input[i] === input[n + j] ? 0 : 1), row[j + 1] + 1, below[j] + 1));
    row = below;
  }
  return row[n];
}

/** Keys of which about half come more than once. */
export function randomKeys(n) {
  const next = random(5150);
  return Uint32Array.from({ length: n }, () => Math.imul(next(Math.max(n, 4)) + 1, 0x01000193));
}

/** What is left after every third key is taken out, and a sum over the counts of all. */
export function countKeys(input) {
  const counts = new Map();
  for (const key of input) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (let i = 0; i < input.length; i += 3) counts.delete(input[i]);
  let sum = 0;
  for (const key of input) sum = (Math.imul(sum, 31) + (counts.get(key) ?? 0)) >>> 0;
  return Uint32Array.of(counts.size, sum);
}

/** n complex numbers, and the n / 2 turns that their transform takes. */
export function waves(n) {
  const next = random(31337);
  const out = Array.from({ length: 2 * n }, () => next(20001) / 10000 - 1);
  for (let k = 0; k < n >> 1; k++) out.push(Math.cos((-2 * Math.PI * k) / n), Math.sin((-2 * Math.PI * k) / n));
  return Float64Array.from(out);
}

/** The transform by halves: the even numbers, the odd ones, and the two joined. */
export function fft(input, n) {
  const part = (first, step, count) => {
    if (count === 1) return [input[2 * first], input[2 * first + 1]];
    const even = part(first, step * 2, count / 2);
    const odd = part(first + step, step * 2, count / 2);
    const out = new Array(count * 2);
    for (let k = 0; k < count / 2; k++) {
      const wr = input[2 * n + 2 * k * step], wi = input[2 * n + 2 * k * step + 1];
      const re = odd[2 * k] * wr - odd[2 * k + 1] * wi, im = odd[2 * k] * wi + odd[2 * k + 1] * wr;
      out[2 * k] = even[2 * k] + re;
      out[2 * k + 1] = even[2 * k + 1] + im;
      out[count + 2 * k] = even[2 * k] - re;
      out[count + 2 * k + 1] = even[2 * k + 1] - im;
    }
    return out;
  };
  return Float64Array.from(part(0, 1, n));
}

const QUANT = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68,
  109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

/** Coefficients as in a photo: a mean for each block, and the finer the detail the less there is of it. */
export function blocks(n) {
  const next = random(8088);
  const out = new Int16Array(64 * n);
  for (let b = 0; b < n; b++) {
    out[64 * b] = next(120) - 60;
    for (let i = 1; i < 64; i++) {
      const fine = (i >> 3) + (i & 7);
      if (next(fine * fine) < 3) out[64 * b + i] = Math.trunc((next(41) - 20) / fine);
    }
  }
  return out;
}

/** libjpeg's jidctint, in the order of its own steps. */
export function idct(input) {
  const out = new Uint8Array(input.length);
  const pass = (d, at, step, shift) => {
    const v = (k) => d[at + k * step];
    let t0 = v(7), t1 = v(5), t2 = v(3), t3 = v(1);
    const z = (v(2) + v(6)) * 4433;
    const low = z - v(6) * 15137, high = z + v(2) * 6270;
    const sum = (v(0) + v(4)) * 8192, difference = (v(0) - v(4)) * 8192;
    const even = [sum + high, difference + low, difference - low, sum - high];
    const z5 = (t0 + t2 + t1 + t3) * 9633;
    const z1 = (t0 + t3) * -7373, z2 = (t1 + t2) * -20995, z3 = (t0 + t2) * -16069 + z5, z4 = (t1 + t3) * -3196 + z5;
    t0 = t0 * 2446 + z1 + z3;
    t1 = t1 * 16819 + z2 + z4;
    t2 = t2 * 25172 + z2 + z3;
    t3 = t3 * 12299 + z1 + z4;
    [t3, t2, t1, t0].forEach((odd, k) => {
      d[at + k * step] = Math.floor((even[k] + odd) / 2 ** shift + 0.5);
      d[at + (7 - k) * step] = Math.floor((even[k] - odd) / 2 ** shift + 0.5);
    });
  };
  for (let b = 0; b < input.length; b += 64) {
    const d = Array.from({ length: 64 }, (_, i) => input[b + i] * QUANT[i]);
    for (let i = 0; i < 8; i++) pass(d, i, 8, 11);
    for (let i = 0; i < 8; i++) pass(d, 8 * i, 1, 18);
    d.forEach((x, i) => (out[b + i] = Math.min(255, Math.max(0, x + 128))));
  }
  return out;
}

/** Placed row by row, with each earlier queen looked at. */
export function queens(n) {
  const at = [];
  const from = (row) => {
    if (row === n) return 1;
    let ways = 0;
    for (let c = 0; c < n; c++) {
      if (at.slice(0, row).some((x, r) => x === c || Math.abs(x - c) === row - r)) continue;
      at[row] = c;
      ways += from(row + 1);
    }
    return ways;
  };
  return from(0);
}
