// Which lines of a rewritten hunk nothing took the place of. A diff puts a
// deletion next to an edit in one hunk, so "the hunk's new lines" is not by
// itself what replaced each old line.

const WORD = /[\p{L}\p{N}_$]+/gu;
const wordsOf = (line: string): string[] => line.match(WORD) ?? [];

/** False for a blank line or one of brackets and punctuation alone. */
export const hasWords = (line: string): boolean => wordsOf(line).length > 0;

/**
 * The indices of `gone` lines that `arrived` has nothing for: a line is
 * carried over when more than half its words are among the arrived ones, each
 * arrived word standing in once, so a wrapped or joined line still counts.
 * Lines left over are replaced as well when as many arrived lines are left
 * over; otherwise they were dropped. A line without words (blank, brackets)
 * is never dropped on its own.
 */
export const droppedLines = (
  gone: readonly string[],
  arrived: readonly string[],
): ReadonlySet<number> => {
  // Each arrived word → the lines that still hold one to give, first line first.
  const holders = new Map<string, number[]>();
  const unused = new Set<number>();
  arrived.forEach((line, at) => {
    for (const word of wordsOf(line)) {
      unused.add(at);
      const lines = holders.get(word);
      if (lines) lines.push(at);
      else holders.set(word, [at]);
    }
  });
  const candidates = gone
    .map((line, at) => {
      const words = wordsOf(line);
      return { at, words, share: words.filter((w) => holders.has(w)).length / words.length };
    })
    .filter((line) => line.words.length > 0)
    // The closest lines choose first; `toSorted` keeps equal ones in file order.
    .toSorted((x, y) => y.share - x.share);
  const next = new Map<string, number>();
  const dropped = new Set<number>();
  for (const { at, words } of candidates) {
    const taken = new Map<string, number>();
    const from: number[] = [];
    for (const word of words) {
      const i = (next.get(word) ?? 0) + (taken.get(word) ?? 0);
      const holder = holders.get(word)?.[i];
      if (holder === undefined) continue;
      from.push(holder);
      taken.set(word, (taken.get(word) ?? 0) + 1);
    }
    if (from.length * 2 <= words.length) {
      dropped.add(at);
      continue;
    }
    for (const [word, n] of taken) next.set(word, (next.get(word) ?? 0) + n);
    for (const holder of from) unused.delete(holder);
  }
  return dropped.size <= unused.size ? new Set() : dropped;
};
