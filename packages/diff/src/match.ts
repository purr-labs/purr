/**
 * The sequence matcher the client's block diff and the server's
 * hidden-whitespace derivation share: which elements of `a` and `b` are the
 * same, as Myers' O(ND) diff aligns them, within an edit and a work budget.
 * Equal strings match; what the strings are (tokens, whitespace-free line
 * keys) is the caller's business.
 */

/** A matched pair of indexes: `[index in a, index in b]`. */
export type Match = readonly [number, number];

/** How much Myers may do before the matcher gives up. */
export interface MatchLimits {
  /** The most edit steps (D) explored. */
  maxEdits: number;
  /** The most `D × (n + m)` work. */
  maxWork: number;
}

/**
 * Walks Myers' saved frontiers back from the end, emitting the diagonal
 * (matched) steps. `trace[d]` is the frontier before step `d`, covering
 * diagonals -d-1..d+1 at index `k + d + 1`.
 */
const backtrack = (trace: Int32Array[], n: number, m: number, from: number): Match[] => {
  const out: Match[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    const frontier = trace[d]!;
    const at = (k: number): number => frontier[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      out.push([from + x, from + y]);
    }
    if (d > 0) {
      x = prevX;
      y = prevY;
    }
  }
  return out.toReversed();
};

/** Myers' O(ND) diff over `a[from..from+n)` and `b[from..from+m)`; null past the limits. */
const myers = (
  a: readonly string[],
  b: readonly string[],
  from: number,
  n: number,
  m: number,
  { maxEdits, maxWork }: MatchLimits,
): Match[] | null => {
  if (n === 0 || m === 0) return [];
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d += 1) {
    if (d > maxEdits || d * max > maxWork) return null;
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[from + x] === b[from + y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, n, m, from);
    }
  }
  return null;
};

/**
 * Matched index pairs, in order; null when Myers would exceed `limits`. The
 * shared prefix and suffix match without running Myers over them.
 */
export const matchSequences = (
  a: readonly string[],
  b: readonly string[],
  limits: MatchLimits,
): Match[] | null => {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const middle = myers(
    a,
    b,
    prefix,
    a.length - prefix - suffix,
    b.length - prefix - suffix,
    limits,
  );
  if (middle === null) return null;
  const matches: Match[] = [];
  for (let index = 0; index < prefix; index += 1) matches.push([index, index]);
  // Appended one by one: spreading a large middle into push() overflows the call stack.
  for (const match of middle) matches.push(match);
  for (let back = suffix; back > 0; back -= 1) matches.push([a.length - back, b.length - back]);
  return matches;
};
