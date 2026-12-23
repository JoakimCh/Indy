/**
 * Paired C and Indy kernels in tests/compare, the references they are checked
 * against, and loaders for both sides.
 *
 * Every kernel exports `memory`, `key_ptr()`, `input_ptr()`, `output_ptr()`,
 * and `run(len)`. The harness writes the key and `len` input bytes, calls
 * `run`, then reads a digest from the output buffer or, for a cipher, the
 * input buffer it encrypted in place. PROGRAMS are the same, but each says
 * what its input is and what it passes to run.
 */
import { spawnSync } from "node:child_process";
import { createCipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { compile, instantiateIndy } from "../../src/indy.js";
import { blocks, compressLz4, countKeys, editDistance, fft, idct, matmul, nbody, queens, randomKeys, randomMatrices, randomNumbers, sampleText, similarTexts, waves } from "./programs.mjs";

export const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const compareDir = join(root, "tests/compare");
export const INPUT_MAX = 1 << 20;

const u32le = (n) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
};
const hash = (name) => (input) => new Uint8Array(createHash(name).update(input).digest());
const cipher = (name, keyLen) => (input, key) => {
  const c = createCipheriv(name, key.subarray(0, keyLen), key.subarray(keyLen, keyLen + 16));
  return new Uint8Array(Buffer.concat([c.update(input), c.final()]));
};

export function fnv1a32(input) {
  let h = 0x811c9dc5;
  for (const b of input) h = Math.imul(h ^ b, 16777619);
  return h >>> 0;
}

export function crc32(input) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(input) >>> 0;
  let c = ~0;
  for (const b of input) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return ~c >>> 0;
}

export function murmur3_32(input, seed) {
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const blocks = input.length >> 2;
  let h = seed | 0;
  const mixK = (k) => Math.imul((Math.imul(k, c1) << 15) | (Math.imul(k, c1) >>> 17), c2);
  for (let i = 0; i < blocks; i++) {
    h ^= mixK(view.getUint32(i * 4, true));
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  let k = 0;
  const t = blocks * 4;
  switch (input.length & 3) {
    case 3: k ^= input[t + 2] << 16; // fall through
    case 2: k ^= input[t + 1] << 8; // fall through
    case 1: k ^= input[t]; h ^= mixK(k);
  }
  h ^= input.length;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function xxh32(input, seed) {
  const P1 = 2654435761, P2 = 2246822519, P3 = 3266489917, P4 = 668265263, P5 = 374761393;
  const rotl = (x, r) => (x << r) | (x >>> (32 - r));
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const len = input.length;
  const round = (acc, lane) => Math.imul(rotl((acc + Math.imul(lane, P2)) | 0, 13), P1);
  let p = 0;
  let h;
  if (len >= 16) {
    let v1 = (seed + P1 + P2) | 0, v2 = (seed + P2) | 0, v3 = seed | 0, v4 = (seed - P1) | 0;
    for (; p + 16 <= len; p += 16) {
      v1 = round(v1, view.getUint32(p, true));
      v2 = round(v2, view.getUint32(p + 4, true));
      v3 = round(v3, view.getUint32(p + 8, true));
      v4 = round(v4, view.getUint32(p + 12, true));
    }
    h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) | 0;
  } else {
    h = (seed + P5) | 0;
  }
  h = (h + len) | 0;
  for (; p + 4 <= len; p += 4) {
    h = Math.imul(rotl((h + Math.imul(view.getUint32(p, true), P3)) | 0, 17), P4);
  }
  for (; p < len; p++) h = Math.imul(rotl((h + Math.imul(input[p], P5)) | 0, 11), P1);
  h ^= h >>> 15;
  h = Math.imul(h, P2);
  h ^= h >>> 13;
  h = Math.imul(h, P3);
  h ^= h >>> 16;
  return h >>> 0;
}

export function siphash24(input, key) {
  const M = (1n << 64n) - 1n;
  const rotl = (x, b) => ((x << b) | (x >> (64n - b))) & M;
  const kv = new DataView(key.buffer, key.byteOffset, 16);
  const k0 = kv.getBigUint64(0, true);
  const k1 = kv.getBigUint64(8, true);
  let v0 = k0 ^ 0x736f6d6570736575n;
  let v1 = k1 ^ 0x646f72616e646f6dn;
  let v2 = k0 ^ 0x6c7967656e657261n;
  let v3 = k1 ^ 0x7465646279746573n;
  const round = () => {
    v0 = (v0 + v1) & M; v1 = rotl(v1, 13n); v1 ^= v0; v0 = rotl(v0, 32n);
    v2 = (v2 + v3) & M; v3 = rotl(v3, 16n); v3 ^= v2;
    v0 = (v0 + v3) & M; v3 = rotl(v3, 21n); v3 ^= v0;
    v2 = (v2 + v1) & M; v1 = rotl(v1, 17n); v1 ^= v2; v2 = rotl(v2, 32n);
  };
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const full = input.length & ~7;
  for (let i = 0; i < full; i += 8) {
    const m = view.getBigUint64(i, true);
    v3 ^= m;
    round();
    round();
    v0 ^= m;
  }
  let b = BigInt(input.length & 0xff) << 56n;
  for (let i = 0; i < (input.length & 7); i++) b |= BigInt(input[full + i]) << BigInt(8 * i);
  v3 ^= b;
  round();
  round();
  v0 ^= b;
  v2 ^= 0xffn;
  for (let i = 0; i < 4; i++) round();
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, v0 ^ v1 ^ v2 ^ v3, true);
  return out;
}

const seedOf = (key) => new DataView(key.buffer, key.byteOffset, 4).getUint32(0, true);

/** Each case: the file stem, how to read the result, and an independent reference. */
export const CASES = [
  { name: "fnv1a", title: "FNV-1a 32", digest: 4, ref: (input) => u32le(fnv1a32(input)) },
  { name: "crc32", title: "CRC-32", digest: 4, ref: (input) => u32le(crc32(input)) },
  { name: "murmur3", title: "MurmurHash3 x86_32", digest: 4, key: 4, ref: (input, key) => u32le(murmur3_32(input, seedOf(key))) },
  { name: "xxh32", title: "xxHash32", digest: 4, key: 4, ref: (input, key) => u32le(xxh32(input, seedOf(key))) },
  { name: "siphash", title: "SipHash-2-4", digest: 8, key: 16, ref: siphash24 },
  { name: "md5", title: "MD5", digest: 16, ref: hash("md5") },
  { name: "sha1", title: "SHA-1", digest: 20, ref: hash("sha1") },
  { name: "sha256", title: "SHA-256", digest: 32, ref: hash("sha256") },
  { name: "sha512", title: "SHA-512", digest: 64, ref: hash("sha512") },
  { name: "sha3", title: "SHA3-256", digest: 32, ref: hash("sha3-256") },
  { name: "blake2s", title: "BLAKE2s-256", digest: 32, ref: hash("blake2s256") },
  { name: "poly1305", title: "Poly1305", digest: 16, key: 32, ref: poly1305 },
  { name: "chacha20", title: "ChaCha20", inPlace: true, key: 48, ref: cipher("chacha20", 32) },
  { name: "aes128ctr", title: "AES-128-CTR", inPlace: true, key: 32, ref: cipher("aes-128-ctr", 16) },
];

/** RFC 8439's Poly1305, with BigInts. */
function poly1305(input, key) {
  const number = (bytes) => BigInt(`0x${hex(bytes.toReversed()) || 0}`);
  const p = (1n << 130n) - 5n;
  const r = number(key.slice(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  let sum = 0n;
  for (let at = 0; at < input.length; at += 16) {
    const block = input.slice(at, at + 16);
    sum = ((sum + number(block) + (1n << BigInt(8 * block.length))) * r) % p;
  }
  sum += number(key.slice(16, 32));
  return Uint8Array.from({ length: 16 }, (_, i) => Number((sum >> BigInt(8 * i)) & 255n));
}

/** RFC 7748's test: k, u = X25519(k, u), k, n times. */
function x25519(k, u, n) {
  const secret = (raw) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), raw]), format: "der", type: "pkcs8" });
  const point = (raw) => createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), raw]), format: "der", type: "spki" });
  for (let i = 0; i < n; i++) [k, u] = [new Uint8Array(diffieHellman({ privateKey: secret(k), publicKey: point(u) })), k];
  return new Uint8Array(k);
}

const bytesOf = (array) => new Uint8Array(array.buffer, array.byteOffset, array.byteLength);

/**
 * Programs that are not hashes or ciphers. Each has the sizes to test at, the
 * size to time, and job(n), which gives the input, what run is called with,
 * and the right result. sized: the output starts with its length in bytes, and
 * the data starts at byte 16. c names the C twin, if its name is another.
 */
export const PROGRAMS = [
  {
    name: "lz4", title: "LZ4 decompress, 1 MB of text", sized: true, bench: INPUT_MAX,
    sizes: [0, 1, 5, 12, 13, 20, 100, 1000, 70000, INPUT_MAX],
    job(n) {
      const text = sampleText(n);
      const input = compressLz4(text);
      return { input, arg: input.length, want: text };
    },
  },
  {
    name: "inflate", title: "Inflate, 1 MB of text", sized: true, bench: INPUT_MAX,
    // Below 100 a stored block, below 1000 the fixed codes.
    sizes: [0, 1, 50, 99, 100, 500, 1000, 70000, INPUT_MAX],
    job(n) {
      const text = sampleText(n);
      const input = zlib.deflateRawSync(text, n < 100 ? { level: 0 } : n < 1000 ? { strategy: zlib.constants.Z_FIXED } : {});
      return { input, arg: input.length, want: text };
    },
  },
  { name: "nbody", title: "N-body, 10,000 steps", digest: 16, bench: 10000, sizes: [0, 1, 1000], job: (n) => ({ input: new Uint8Array(0), arg: n, want: bytesOf(nbody(n)) }) },
  { name: "nbody_structs", c: "nbody", title: "N-body with structs", digest: 16, bench: 10000, sizes: [0, 1, 1000], job: (n) => ({ input: new Uint8Array(0), arg: n, want: bytesOf(nbody(n)) }) },
  {
    name: "matmul", title: "Matrix multiply, 200 × 200", sized: true, bench: 200, sizes: [0, 1, 2, 3, 7, 64, 200],
    job(n) {
      const input = randomMatrices(n);
      return { input: bytesOf(input), arg: n, want: bytesOf(matmul(input, n)) };
    },
  },
  {
    name: "quicksort", title: "Quicksort, 100,000 numbers", sized: true, bench: 100000, sizes: [0, 1, 2, 3, 16, 17, 18, 19, 40, 1000, 100000],
    job(n) {
      const input = randomNumbers(n);
      return { input: bytesOf(input), arg: n, want: bytesOf(input.slice().sort()) };
    },
  },
  {
    name: "edit_distance", title: "Edit distance, 2 × 2,000 letters", digest: 4, bench: 4000, sizes: [0, 2, 4, 20, 500, 4000],
    job(n) {
      const input = similarTexts(n);
      return { input, arg: n, want: u32le(editDistance(input)) };
    },
  },
  {
    name: "hashtable", title: "Hash table, 100,000 keys", digest: 8, bench: 100000, sizes: [0, 1, 2, 3, 100, 5000, 100000],
    job(n) {
      const input = randomKeys(n);
      return { input: bytesOf(input), arg: n, want: bytesOf(countKeys(input)) };
    },
  },
  {
    name: "fft", title: "FFT, 16,384 points", sized: true, bench: 16384, sizes: [1, 2, 4, 8, 256, 16384],
    job(n) {
      const input = waves(n);
      return { input: bytesOf(input), arg: n, want: bytesOf(fft(input, n)) };
    },
  },
  {
    name: "idct", title: "JPEG blocks (IDCT), 512 × 512 pixels", sized: true, bench: 4096, sizes: [0, 1, 2, 50, 4096],
    job(n) {
      const input = blocks(n);
      return { input: bytesOf(input), arg: n, want: idct(input) };
    },
  },
  {
    name: "x25519", title: "X25519, 20 key exchanges", digest: 32, bench: 20, sizes: [0, 1, 2, 20],
    job(n) {
      const nine = Uint8Array.from({ length: 32 }, (_, i) => (i ? 0 : 9));
      return { input: new Uint8Array([...nine, ...nine]), arg: n, want: x25519(nine, nine, n) };
    },
  },
  { name: "queens", title: "10 queens", digest: 4, bench: 10, sizes: [1, 2, 3, 4, 6, 8, 10], job: (n) => ({ input: new Uint8Array(0), arg: n, want: u32le(queens(n)) }) },
];

/** The input for a case at a size, what to call run with, and the right result. */
export function jobOf(c, n, key) {
  if (c.job) return c.job(n);
  const input = testBytes(INPUT_MAX).subarray(0, n);
  return { input, arg: n, want: c.ref(input, key) };
}

/** A deterministic byte stream (xorshift32), so failures reproduce. */
export function testBytes(length, seed = 0x9e3779b9) {
  const out = new Uint8Array(length);
  let x = seed >>> 0;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x >>> 24;
  }
  return out;
}

/**
 * Key bytes 0, 1, 2, .... ChaCha20's block counter starts at 1. The AES-CTR
 * counter starts 16 blocks before a carry crosses its low 32 bits.
 */
export function testKey(c) {
  const key = new Uint8Array(64);
  for (let i = 0; i < 64; i++) key[i] = i;
  if (c.name === "chacha20") key.set([1, 0, 0, 0], 32);
  if (c.name === "aes128ctr") key.set([0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xfb, 0xff, 0xff, 0xff, 0xf0], 16);
  return key;
}

function wrap(exports, c, kind) {
  const required = ["memory", "key_ptr", "input_ptr", "output_ptr", "run"];
  for (const name of required) {
    if (!(name in exports)) throw new Error(`${kind} ${c.name}: missing export '${name}'`);
  }
  const bytes = () => new Uint8Array(exports.memory.buffer);
  const input = exports.input_ptr();
  const output = exports.output_ptr();
  const keyAt = exports.key_ptr();
  return {
    kind,
    exports,
    setKey(key) {
      bytes().set(key.subarray(0, c.key ?? 0), keyAt);
    },
    setInput(data) {
      bytes().set(data, input);
    },
    run(len) {
      exports.run(len);
    },
    result(len) {
      if (c.sized) {
        const size = new DataView(exports.memory.buffer).getInt32(output, true);
        return bytes().slice(output + 16, output + 16 + size);
      }
      const at = c.inPlace ? input : output;
      return bytes().slice(at, at + (c.inPlace ? len : c.digest));
    },
    digest(data, key, arg = data.length) {
      this.setKey(key);
      this.setInput(data);
      this.run(arg);
      return this.result(arg);
    },
  };
}

export async function loadIndy(c, options = {}) {
  const file = join(compareDir, `${c.name}.indy`);
  const source = readFileSync(file, "utf8");
  const result = compile(source, { file, readFile: (p) => readFileSync(p, "utf8"), ...options });
  const instance = await instantiateIndy(result.bytes, () => {}, result.neededEnv);
  const mod = wrap(instance.exports, c, "Indy");
  mod.size = result.bytes.length;
  mod.wasm = result.bytes;
  mod.wat = result.wat;
  return mod;
}

export const C_FLAGS = ["-O3", "-mbulk-memory"];

/** Returns null when clang or wasm-ld is not installed. */
export function buildC(c, flags = C_FLAGS) {
  const dir = mkdtempSync(join(tmpdir(), "indy-compare-"));
  try {
    const out = join(dir, `${c.name}.wasm`);
    const r = spawnSync("clang", [
      "--target=wasm32-unknown-unknown", ...flags, "-nostdlib", "-ffreestanding",
      "-Wl,--no-entry", "-o", out, join(compareDir, `${c.c ?? c.name}.c`),
    ], { encoding: "utf8" });
    if (r.error?.code === "ENOENT") return null;
    if (r.status !== 0) {
      if (/wasm-ld|unable to execute|invalid linker/.test(r.stderr)) return null;
      throw new Error(`clang ${c.name}.c failed:\n${r.stderr}`);
    }
    return readFileSync(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function loadC(c, flags = C_FLAGS) {
  const bytes = buildC(c, flags);
  if (!bytes) return null;
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes));
  const mod = wrap(exports, c, "C");
  mod.size = bytes.length;
  mod.wasm = bytes;
  return mod;
}

export const hex = (b) => Buffer.from(b).toString("hex");

let wabt;
/**
 * The text form of a Wasm binary, printed by WABT's wasm2wat so that the C
 * and the Indy module read the same way. Null when the wabt package is not
 * installed (npm install).
 */
export async function toWat(bytes) {
  if (wabt === undefined) {
    try {
      wabt = await (await import("wabt")).default();
    } catch {
      wabt = null;
    }
  }
  if (!wabt) return null;
  // A copy: a small Node Buffer is a view into a shared pool, and WABT reads
  // the whole backing store.
  const mod = wabt.readWasm(new Uint8Array(bytes), {
    readDebugNames: true, bulk_memory: true, simd: true, multi_value: true, reference_types: true, multi_memory: true, tail_call: true,
  });
  try {
    mod.generateNames();
    mod.applyNames();
    return mod.toText({ foldExprs: false, inlineExport: true });
  } finally {
    mod.destroy();
  }
}

/**
 * Null when WABT parses and validates the text (or cannot judge it: it is not
 * installed, or the module uses GC types it does not read); else the error.
 */
export async function watProblem(text) {
  if (!(await toWat(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))) || /\((array|struct|sub|rec)\b/.test(text)) return null;
  let mod;
  try {
    const features = { bulk_memory: true, simd: true, multi_value: true, reference_types: true, multi_memory: true, tail_call: true };
    mod = wabt.parseWat("indy.wat", text, features);
    mod.validate(features);
    return null;
  } catch (e) {
    return e.message.split("\n").slice(0, 3).join(" ");
  } finally {
    mod?.destroy();
  }
}
