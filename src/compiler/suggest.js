// "Did you mean ...?" for names the compiler does not know: the closest name
// that is there, when one is close enough to be a typo.

/** Edits between two names: insertions, deletions, changes, and swaps of neighbors. */
export function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** Names from other languages that mean an Indy one. */
const FAMILIAR = {
  println: "print",
  printf: "print",
  puts: "print",
  echo: "print",
  length: "len",
  size: "len",
  append: "push",
  add: "push",
  toString: "str",
  to_string: "str",
};

/** The candidate closest to name, or null when none is close enough to be a typo. */
export function closest(name, candidates) {
  const seen = [...new Set(candidates)].filter((c) => c && c !== name && !c.startsWith("$") && !c.startsWith("_"));
  // length, or a typo of it, for len.
  for (const [other, indy] of Object.entries(FAMILIAR)) {
    if (seen.includes(indy) && editDistance(name.toLowerCase(), other.toLowerCase()) <= (other.length > 4 ? 1 : 0)) return indy;
  }
  const lower = name.toLowerCase();
  const sameLetters = seen.find((c) => c.toLowerCase() === lower);
  if (sameLetters) return sameLetters;
  const limit = name.length <= 3 ? 1 : name.length <= 6 ? 2 : 3;
  let best = null;
  let bestDistance = limit + 1;
  for (const c of seen) {
    if (Math.abs(c.length - name.length) > limit) continue;
    const distance = editDistance(lower, c.toLowerCase());
    if (distance < bestDistance) {
      best = c;
      bestDistance = distance;
    }
  }
  return best;
}

/** "; did you mean 'x'?" for the closest candidate, or "". */
export function didYouMean(name, candidates, show = (c) => `'${c}'`) {
  const hit = closest(name, candidates);
  return hit ? `; did you mean ${show(hit)}?` : "";
}
