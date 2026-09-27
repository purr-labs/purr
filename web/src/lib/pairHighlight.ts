import { computeIntraline } from "./intraline.ts";
import { markRanges } from "./markRanges.ts";

export interface PairHtml {
  /** Highlighted + intraline-marked HTML for the del side. */
  oldHtml: string;
  /** Highlighted + intraline-marked HTML for the add side. */
  newHtml: string;
}

/**
 * Caps the memo below so a long review session (many files, many distinct
 * lines) doesn't grow it unboundedly. Not a real LRU, just "evict whatever
 * was inserted first" via a plain Map's insertion order; this path isn't
 * hot enough to justify more.
 */
const MAX_CACHE_ENTRIES = 2000;

const cache = new Map<string, PairHtml>();

/**
 * A plain space (or any other printable separator) joining the key
 * parts could let two DIFFERENT (oldText, newText) pairs collide onto the
 * same key, e.g. ("a b", "c") and ("a", "b c") would both join to "a b c".
 * A NUL character can't appear in a diff line's text (git blobs, and hljs's
 * own tokenizer upstream, already treat an embedded NUL as binary), so it's
 * a safe, unambiguous delimiter here.
 */
const KEY_SEP = String.fromCharCode(0);

/**
 * Highlighted + intraline-marked HTML for BOTH sides of one del/add pair, in
 * a single memoized call.
 *
 * Both `UnifiedRows` (which renders the del line and the add line on
 * separate rows, each independently looking up the same pair) and
 * `SplitRows` (which renders both sides of the same pair together) end up
 * calling this with identical `(oldText, newText, oldBase, newBase)`; the cache
 * means `computeIntraline` and the two `markRanges` passes run
 * ONCE per distinct pair, not twice per pair per view. It also means a
 * row's unrelated re-renders (focus change, composer open/close, a hover
 * effect elsewhere on the page) - which recreate the same text pair every
 * time - hit the cache instead of redoing the LCS work.
 */
export const renderPairHtml = (
  oldText: string,
  newText: string,
  oldBase: string,
  newBase: string,
): PairHtml => {
  // An unchanged pair has no intraline marks (see `computeIntraline`). Split
  // view asks for one per context row, so at Full context most calls are this:
  // building a four-line key for each allocated on every row mount, and the
  // entries evicted the changed pairs the memo is for.
  if (oldText === newText) return { oldHtml: oldBase, newHtml: newBase };
  const key = [oldBase, newBase, oldText, newText].join(KEY_SEP);
  const cached = cache.get(key);
  if (cached) return cached;

  const { oldSegments, newSegments } = computeIntraline(oldText, newText);
  const result: PairHtml = {
    oldHtml: oldSegments.length === 0 ? oldBase : markRanges(oldBase, oldSegments),
    newHtml: newSegments.length === 0 ? newBase : markRanges(newBase, newSegments),
  };

  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, result);
  return result;
};

/** Test-only: clears the memo so hit/miss assertions start from empty. */
export const clearPairHtmlCacheForTests = (): void => cache.clear();
