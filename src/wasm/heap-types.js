import { typeName, unwrapNullable } from "../compiler/types.js";

export function heapTypeKey(type) {
  const inner = unwrapNullable(type);
  if (inner.kind === "struct") return `struct:${inner.name}`;
  if (inner.kind === "array") return `array:${typeName(inner.element)}`;
  return null;
}

export function heapTypeIndices(heapTypes) {
  return new Map(heapTypes.map((heap, index) => [
    heap.kind === "struct" ? heapTypeKey(heap) : heap.name,
    index,
  ]));
}

// Forward references must stay in the same Wasm recursion group. Keep existing
// type indices and merge only the ranges crossed by those references.
export function heapTypeGroups(heapTypes, indices = heapTypeIndices(heapTypes)) {
  const groups = [];
  for (let index = 0; index < heapTypes.length;) {
    const start = index;
    let end = index;
    for (; index <= end; index++) {
      const heap = heapTypes[index];
      const types = heap.kind === "struct" ? heap.fields.map((field) => field.type) : [heap.element];
      for (const type of types) {
        const key = heapTypeKey(type);
        if (key === null) continue;
        const target = indices.get(key);
        if (target === undefined) throw new Error(`Missing Wasm heap type '${key}'`);
        end = Math.max(end, target);
      }
    }
    groups.push(heapTypes.slice(start, index));
  }
  return groups;
}
