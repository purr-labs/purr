// Which lines of a rewritten hunk nothing took the place of. A diff puts a
// deletion next to an edit in one hunk, so "the hunk's new lines" is not by
// itself what replaced each old line.

const WORD = /[\p{L}\p{N}_$]+/gu;
const STRUCTURE = /^[\s()[\]{},;]*$/;
const EMPTY_STATEMENT = /^[\s;]*;\s*$/;

/**
 * A blank line, or brackets and separators alone: nothing a reviewer reads on
 * its own. A `;` by itself is a statement: it can be the whole body of an `if`.
 */
export const isStructural = (line: string): boolean =>
  STRUCTURE.test(line) && !EMPTY_STATEMENT.test(line);

/** A line's words; an operator alone on its line (`&&`, `!`) is one. */
const wordsOf = (line: string): string[] =>
  isStructural(line) ? [] : (line.match(WORD) ?? [line.trim()]);

/**
 * The indices of `gone` lines that `arrived` has nothing for. A line is
 * carried over when more than `share` of its words are among the arrived ones, each
 * arrived word standing in once, so a wrapped or joined line still counts.
 * New lines merely being there replace nothing: a check removed beside an
 * unrelated addition is dropped. A structural line is never dropped on its own.
 */
export const droppedLines = (
  gone: readonly string[],
  arrived: readonly string[],
  share = 0.5,
): ReadonlySet<number> => {
  const left = new Map<string, number>();
  for (const word of arrived.flatMap(wordsOf)) left.set(word, (left.get(word) ?? 0) + 1);
  /** Each word of `words` that is left, once per time it is. */
  const carriedOf = (words: readonly string[]): string[] => {
    const taken = new Map<string, number>();
    return words.filter((word) => {
      const n = (taken.get(word) ?? 0) + 1;
      if (n > (left.get(word) ?? 0)) return false;
      taken.set(word, n);
      return true;
    });
  };
  const lines = gone
    .map((line, at) => ({ at, words: wordsOf(line) }))
    .filter(({ words }) => words.length > 0)
    .map((line) => ({ ...line, share: carriedOf(line.words).length / line.words.length }))
    // The closest lines choose first; `toSorted` keeps equal ones in file order.
    .toSorted((x, y) => y.share - x.share);
  const dropped = new Set<number>();
  for (const { at, words } of lines) {
    const carried = carriedOf(words);
    if (carried.length <= words.length * share) dropped.add(at);
    else for (const word of carried) left.set(word, left.get(word)! - 1);
  }
  return dropped;
};
