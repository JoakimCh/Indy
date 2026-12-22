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
