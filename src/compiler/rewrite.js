// Type-directed rewrites. The checker calls these when an expression's type
// decides what it means: [1, 2] where a List is wanted builds a List, xs[i] on
// a struct calls its get method, a == b on a struct with eq calls eq. Each rule
// turns the node into the plainer form in place, so every pass after the
// checker sees only that form. The checker then types the node again.

/** Replaces every key of the node with those of the replacement, in place. */
export function replaceNode(node, replacement) {
  for (const key of Object.keys(node)) delete node[key];
  return Object.assign(node, replacement);
}

function member(object, name, span) {
  return { kind: "Member", object, name, span };
}

/** object.name(...args), in place of the node. */
export function becomeMethodCall(node, object, name, args) {
  const span = node.span;
  return replaceNode(node, { kind: "Call", callee: member(object, name, span), args, span });
}

/** [1, 2, 3] where a Set is wanted: the List of them, then to_set(). */
export function arrayToSet(node, listType) {
  const span = node.span;
  const object = { kind: "ArrayLit", elements: node.elements, span };
  replaceNode(node, { kind: "Call", callee: { ...member(object, "to_set", span), listType }, args: [], span });
  return object;
}

/** [1, 2, 3] where a List is wanted: List(_items: [1, 2, 3], len: 3). */
export function arrayToList(node, listName) {
  const span = node.span;
  const items = { kind: "ArrayLit", elements: node.elements, span };
  return replaceNode(node, {
    kind: "StructNew",
    name: listName,
    internal: true,
    args: [
      { kind: "LabeledArg", name: "_items", value: items, span },
      { kind: "LabeledArg", name: "len", value: { kind: "IntLit", value: items.elements.length, span }, span },
    ],
    span,
  });
}

/** xs.to_list() on an array: List[T]().__with_array(xs), which copies it. */
export function arrayToListCall(node, listName) {
  const { span } = node;
  const array = node.callee.object;
  const list = { kind: "StructNew", name: listName, internal: true, args: [], span };
  return replaceNode(node, { kind: "Call", callee: { ...member(list, "__with_array", span), internal: true }, args: [array], span });
}

/** Some(3), a std variant written alone: Option.Some(3). */
export function qualifyVariant(node, enumName, variant = node.name) {
  const { args, span } = node;
  return becomeMethodCall(node, { kind: "Ident", name: enumName, span }, variant, args);
}

/** largest[Point]: a type given to a generic function, not an index. */
export function indexToTypeArgs(node, type) {
  const { object, span } = node;
  return replaceNode(node, { ...object, typeArgs: [type], span });
}

/** xs[a..b] on a List or string is xs.slice(a, b); xs[a..] is xs.slice_from(a). */
export function rangeToSlice(node) {
  const { object, start, end } = node;
  return becomeMethodCall(node, object, end ? "slice" : "slice_from", end ? [start, end] : [start]);
}

/** __same(a, b) on values without eq: a == b. */
export function becomeEquals(node, left, right) {
  return replaceNode(node, { kind: "Binary", op: "==", left, right, span: node.span });
}

/** a != b on a struct with eq: not a.eq(b). */
export function becomeNotEq(node) {
  const { left, right, span } = node;
  return replaceNode(node, { kind: "Unary", op: "not", expr: { kind: "Call", callee: member(left, "eq", span), args: [right], span }, span });
}

/** a < b on a struct with cmp: a.cmp(b) < 0. */
export function compareByCmp(node) {
  const span = node.span;
  node.left = { kind: "Call", callee: member(node.left, "cmp", span), args: [node.right], span };
  node.right = { kind: "IntLit", value: 0, raw: "0", span };
  return node;
}
