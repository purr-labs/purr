/**
 * The same edit in many places: which places of a diff swap names, which names, and which other
 * places have the same swaps and nothing else.
 *
 * It compares text, not a language's syntax, so it works for any file. Whatever is not certain
 * counts as different: another word, number, sign, space or line break, a name that is swapped in
 * one place of a line and not in the next, a new name that was there before, or a name in quotes,
 * which may be a value, where the other is not.
 *
 * Pure.
 */

import type { DiffFile, DiffLine, LineRange, NameSwap, SameEditPlace } from "@purr/api-types";
import { KEYWORDS } from "./lineCorrespondence.ts";

/** One run of changed rows, without a row between them that both sides have. */
export interface Edit {
  path: string;
  /** The lines it removes, by their old numbers; null for none. */
  before: LineRange | null;
  /** The lines it adds, by their new numbers; null for none. */
  after: LineRange | null;
  removed: readonly string[];
  added: readonly string[];
  /** Whether it also adds or takes away the line end at the end of the file. */
  hasLineEndChange: boolean;
}

/** The most names one place may swap, and all the places marked at once. */
export const MAX_SWAPS = 6;
/** Longer than this is no edit of names, and costs too much to compare. */
const MAX_LINES = 200;
const MAX_LINE_CHARS = 5000;

/** Every edit of `file`, in its order. */
export const editsOf = (file: Pick<DiffFile, "path" | "oldPath" | "hunks">): Edit[] => {
  const path = file.path ?? file.oldPath;
  if (path === null) return [];
  const edits: Edit[] = [];
  for (const hunk of file.hunks) {
    let run: DiffLine[] = [];
    for (const row of hunk.lines) {
      if (row.type !== "context") {
        run.push(row);
        continue;
      }
      if (run.length > 0) edits.push(editOf(path, run));
      run = [];
    }
    if (run.length > 0) edits.push(editOf(path, run));
  }
  return edits;
};

const editOf = (path: string, run: readonly DiffLine[]): Edit => {
  const removed = run.filter(({ type }) => type === "del");
  const added = run.filter(({ type }) => type === "add");
  return {
    path,
    before: spanOf(removed.map(({ oldNumber }) => oldNumber)),
    after: spanOf(added.map(({ newNumber }) => newNumber)),
    removed: removed.map(({ text }) => text),
    added: added.map(({ text }) => text),
    hasLineEndChange: run.some(({ type }) => type === "meta"),
  };
};

/** From the first of `numbers` to the last; the lines one run changes on a side have no gap. */
const spanOf = (numbers: readonly (number | null)[]): LineRange | null => {
  const [start, end] = [numbers[0] ?? null, numbers.at(-1) ?? null];
  return start === null || end === null ? null : { start, end };
};

/** A name, whole: with the marks and joiners a letter can have, and `user-page` as one. */
const NAME =
  /[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*(?:-[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*)*/uy;
const NUMBER = /\p{N}[\p{ID_Continue}$\u200c\u200d]*/uy;
/** `\n` and `%d` are values, and what follows them can be a part of one, as in `\x41`. */
const ESCAPE = /\\(?:\p{ID_Continue}+|.)|%\p{ID_Continue}+/uy;
const QUOTES = "\"'`";

/** Before a name in quotes, so that it is another word than the same name outside of them. */
const QUOTED = '"';
const isQuoted = (word: string): boolean => word.length > 1 && word.startsWith(QUOTED);
const bare = (word: string): string => (isQuoted(word) ? word.slice(QUOTED.length) : word);

/**
 * `line` cut into names, numbers, escapes and single other characters, spaces included. Quotes are
 * followed within the line only; an apostrophe counts as one.
 */
const wordsOf = (line: string): string[] => {
  const words: string[] = [];
  let quote: string | null = null;
  const matchAt = (kind: RegExp, at: number): string | undefined => {
    kind.lastIndex = at;
    return kind.exec(line)?.[0];
  };
  for (let at = 0; at < line.length;) {
    const name = matchAt(NAME, at);
    const word =
      name ??
      matchAt(NUMBER, at) ??
      matchAt(ESCAPE, at) ??
      String.fromCodePoint(line.codePointAt(at)!);
    words.push(name !== undefined && quote !== null ? QUOTED + name : word);
    if (quote === word) quote = null;
    else if (quote === null && QUOTES.includes(word)) quote = word;
    at += word.length;
  }
  return words;
};

/**
 * Words that look like names and say what the code does, beside the keywords: a swap of one is no
 * rename. In capitals a keyword is one too, as in SQL.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: words that are values, not names
const RESERVED: ReadonlySet<string> = new Set(
  `undefined nan inf infinity nothing iota checked unchecked fixed lock mutable noexcept restrict
sealed weak unowned lazy suspend and or not is in xor div andalso orelse isnot like ilike between exists
asc desc string str number integer decimal size_t usize isize`.split(/\s+/),
);
/** Those which are common names too when they are not in capitals. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: words of SQL
const IN_CAPITALS: ReadonlySet<string> = new Set(
  `all any some select insert update set into values join inner outer left right full cross on by
group order having limit offset distinct intersect grant revoke cascade restrict commit rollback
min max sum avg count first last primary unique begin end`.split(/\s+/),
);
/** `i32`, `uint8_t`, `float64`. */
const SIZED_TYPE = /^(?:[iuf]|u?int|float)(?:8|16|32|64|128)(?:_t)?$/;

const isReserved = (word: string): boolean => {
  const lower = word.toLowerCase();
  if (KEYWORDS.has(word) || RESERVED.has(lower) || SIZED_TYPE.test(lower)) return true;
  return word === word.toUpperCase() && (KEYWORDS.has(lower) || IN_CAPITALS.has(lower));
};

const isName = (word: string): boolean =>
  /^[\p{ID_Start}_$]/u.test(bare(word)) && !bare(word).split("-").some(isReserved);

/** What git's output has in place of bytes that are no text: two of them may be different ones. */
const UNREADABLE = "\uFFFD";

/** Whether `edit` has the shape a swap of names has: as many lines on both sides, and no more. */
const isLineForLine = ({ removed, added, hasLineEndChange }: Edit): boolean =>
  !hasLineEndChange &&
  removed.length > 0 &&
  removed.length <= MAX_LINES &&
  removed.length === added.length &&
  [...removed, ...added].every(
    (line) => line.length <= MAX_LINE_CHARS && !line.includes(UNREADABLE),
  );

/**
 * The lines of `edit` for which `isMarked`, each with the one it stands for on the other side; null
 * for none. Lines that have no such other one stay together.
 */
export const partOf = (
  edit: Edit,
  isMarked: (side: "before" | "after", line: number) => boolean,
): Edit | null => {
  const { before, after, removed, added } = edit;
  const marked = (side: "before" | "after", index: number): boolean => {
    const range = side === "before" ? before : after;
    return (
      range !== null && range.start + index <= range.end && isMarked(side, range.start + index)
    );
  };
  const indexes = Array.from({ length: Math.max(removed.length, added.length) }, (_, at) => at);
  const isIn = indexes.map((at) => marked("before", at) || marked("after", at));
  if (!isIn.includes(true)) return null;
  if (removed.length !== added.length || !isIn.includes(false)) return edit;
  return {
    ...edit,
    removed: removed.filter((_, at) => isIn[at]),
    added: added.filter((_, at) => isIn[at]),
  };
};

/** The names `edit` swaps, old to new; null when it does anything else too. */
export const swapsOf = (edit: Edit): ReadonlyMap<string, string> | null => {
  if (!isLineForLine(edit)) return null;
  const swaps = new Map<string, string>();
  const old = edit.removed.map(wordsOf);
  const now = edit.added.map(wordsOf);
  for (const [line, words] of old.entries()) {
    const next = now[line]!;
    if (words.length !== next.length) return null;
    for (const [at, word] of words.entries()) {
      const to = next[at]!;
      if (word === to) continue;
      if (!isName(word) || !isName(to)) return null;
      if ((swaps.get(word) ?? to) !== to) return null;
      swaps.set(word, to);
    }
  }
  if (swaps.size === 0 || swapList(swaps).length > MAX_SWAPS) return null;
  return hasOnly(old, now, swaps) ? swaps : null;
};

/**
 * Whether `now` is `old` with each name of `swaps` replaced wherever it stands, and nothing else.
 * Not when a new name was there before, or two names become one: then the code may mean something
 * else, as two arguments that trade places do.
 */
const hasOnly = (
  old: readonly (readonly string[])[],
  now: readonly (readonly string[])[],
  swaps: ReadonlyMap<string, string>,
): boolean => {
  const there = new Set(old.flat());
  const before = new Set([...there].map(bare));
  const swapped = swapList(new Map([...swaps].filter(([from]) => there.has(from))));
  if (swapped.some(({ to }) => before.has(to))) return false;
  if (new Set(swapped.map(({ to }) => to)).size < swapped.length) return false;
  return old.every((words, line) => {
    const next = now[line]!;
    return (
      words.length === next.length &&
      words.every((word, at) => (swaps.get(word) ?? word) === next[at])
    );
  });
};

/**
 * The names all of `edits` swap between them, of those that do nothing else. A name that becomes
 * two different ones is left out; null when there is none, or more than one or a few.
 */
export const commonSwaps = (edits: readonly Edit[]): ReadonlyMap<string, string> | null => {
  const swaps = new Map<string, string>();
  const unclear = new Set<string>();
  for (const edit of edits) {
    for (const [from, to] of swapsOf(edit) ?? []) {
      if ((swaps.get(from) ?? to) !== to) unclear.add(from);
      swaps.set(from, to);
    }
  }
  for (const from of unclear) swaps.delete(from);
  return swaps.size === 0 || swapList(swaps).length > MAX_SWAPS ? null : swaps;
};

/**
 * What `edit` is to `swaps`: `same` when they are all it does, `near` when it has one of them
 * somewhere and does something else too or leaves the old name elsewhere, null when it has none.
 */
export const compareEdit = (
  edit: Edit,
  swaps: ReadonlyMap<string, string>,
): "same" | "near" | null => {
  if (isLineForLine(edit)) {
    const old = edit.removed.map(wordsOf);
    const now = edit.added.map(wordsOf);
    const hasSwap = old.some((words) => words.some((word) => swaps.has(word)));
    if (hasSwap && hasOnly(old, now, swaps)) return "same";
  }
  const lines = [...edit.removed, ...edit.added];
  if (lines.some((line) => line.length > MAX_LINE_CHARS)) return null;
  const old = countsOf(edit.removed);
  const now = countsOf(edit.added);
  const isFewer = (name: string): boolean => (now.get(name) ?? 0) < (old.get(name) ?? 0);
  const isMore = (name: string): boolean => (now.get(name) ?? 0) > (old.get(name) ?? 0);
  return swapList(swaps).some(({ from, to }) => isFewer(from) && isMore(to)) ? "near" : null;
};

/** How often each word is in `lines`, in quotes or not. */
const countsOf = (lines: readonly string[]): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();
  for (const word of lines.flatMap(wordsOf).map(bare))
    counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
};

/** The swaps as a reader is told of them: one that is in quotes and outside of them once. */
export const swapList = (swaps: ReadonlyMap<string, string>): NameSwap[] => {
  const list = new Map<string, NameSwap>();
  for (const [word, other] of swaps) {
    const [from, to] = [bare(word), bare(other)];
    list.set(JSON.stringify([from, to]), { from, to });
  }
  return [...list.values()];
};

const MAX_EXCERPT_CHARS = 200;
const excerpt = (line: string | undefined): string | null =>
  line === undefined ? null : line.trim().slice(0, MAX_EXCERPT_CHARS);

/** `edit` as a page is told of it: where it is, and the first line that differs. */
export const placeOf = ({ path, before, after, removed, added }: Edit): SameEditPlace => {
  const at = Math.max(
    0,
    removed.findIndex((line, index) => line !== added[index]),
  );
  return { path, before, after, was: excerpt(removed[at]), now: excerpt(added[at]) };
};
