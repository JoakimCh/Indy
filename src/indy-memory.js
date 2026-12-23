/**
 * Helpers for Indy shared linear memory (`memory N` → exports.memory).
 *
 *   const mem = memViews(exports);
 *   mem.f32.set(timeDomainSamples, 0);
 *   exports.analyze(width);
 *   // pixels at byte offset PIXEL_OFF:
 *   img.data.set(mem.u8.subarray(PIXEL_OFF, PIXEL_OFF + width * 4));
 *
 * After `memory_grow`, call `mem.refresh()` — old ArrayBuffers detach.
 */

export function memViews(exportsOrMemory) {
  const memory =
    exportsOrMemory instanceof WebAssembly.Memory
      ? exportsOrMemory
      : exportsOrMemory.memory;
  if (!memory) {
    throw new Error("memViews: module has no exported memory (add `memory N` in Indy)");
  }

  const views = {
    memory,
    u8: null,
    u32: null,
    f32: null,
    f64: null,
    refresh() {
      views.u8 = new Uint8Array(memory.buffer);
      views.u32 = new Uint32Array(memory.buffer);
      views.f32 = new Float32Array(memory.buffer);
      views.f64 = new Float64Array(memory.buffer);
      return views;
    },
    bytes() {
      return memory.buffer.byteLength;
    },
    pages() {
      return memory.buffer.byteLength / 65536;
    },
  };
  return views.refresh();
}
