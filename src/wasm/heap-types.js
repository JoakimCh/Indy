import { typeName, unwrapNullable, reprType, tupleBoxName } from "../compiler/types.js";

export function heapTypeKey(type) {
  const inner = unwrapNullable(reprType(type));
  if (inner.kind === "struct") return `struct:${inner.name}`;
  if (inner.kind === "tuple") return `struct:${tupleBoxName(inner)}`;
  // A function value is a closure: a struct whose first field is the code.
  if (inner.kind === "func") return `struct:${closureName(inner)}`;
  if (inner.kind === "sigref") return `sig:${inner.key}`;
  if (inner.kind === "array") return `${inner.readonly ? "constarray" : "array"}:${typeName(inner.element)}`;
  return null;
}

/** The struct type every closure of this function type is a subtype of. */
export function closureName(funcType) {
  return `$closure:${typeName(funcType)}`;
}

/** The heap types a heap type names: its fields, element, parameters and results, and supertype. */
function referencedTypes(heap) {
  if (heap.kind === "struct") return heap.fields.map((field) => field.type);
  if (heap.kind === "func") return [...heap.params, ...heap.results];
  return [heap.element];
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
      for (const type of referencedTypes(heap)) {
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
