export function u32(n) {
  const out = [];
  let x = n >>> 0;
  while (true) {
    const b = x & 0x7f;
    x >>>= 7;
    if (x === 0) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}

/** An unsigned LEB128 of any size, for a 64-bit memory's limits. */
export function u64(n) {
  const out = [];
  let x = BigInt(n);
  do {
    const b = Number(x & 0x7fn);
    x >>= 7n;
    out.push(x === 0n ? b : b | 0x80);
  } while (x !== 0n);
  return out;
}

export function s32(n) {
  const out = [];
  let x = n | 0;
  while (true) {
    const b = x & 0x7f;
    x >>= 7;
    if ((x === 0 && (b & 0x40) === 0) || (x === -1 && (b & 0x40) !== 0)) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}

export function s64(n) {
  const out = [];
  let x = typeof n === "bigint" ? n : BigInt(n);
  while (true) {
    const b = Number(x & 0x7fn);
    x >>= 7n;
    if ((x === 0n && (b & 0x40) === 0) || (x === -1n && (b & 0x40) !== 0)) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}

export function f32(n) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, n, true);
  return [...new Uint8Array(buf)];
}

export function f64(n) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, n, true);
  return [...new Uint8Array(buf)];
}

export function bytes(...parts) {
  const out = [];
  for (const p of parts) {
    if (typeof p === "number") out.push(p);
    else if (p instanceof Uint8Array || Array.isArray(p)) append(out, p);
  }
  return out;
}

function append(out, data) {
  // Small encodings can use a bulk push. Large sections must avoid the argument limit.
  if (data.length < 4096) out.push(...data);
  else for (const byte of data) out.push(byte);
}

export function vec(items, encodeItem) {
  const out = u32(items.length);
  for (const it of items) append(out, encodeItem(it));
  return out;
}

const textEncoder = new TextEncoder();

export function name(str) {
  const enc = textEncoder.encode(str);
  return bytes(u32(enc.length), enc);
}

export function section(id, content) {
  return bytes(id, u32(content.length), content);
}

export function concatBytes(chunks) {
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}
