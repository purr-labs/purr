/**
 * The same edit in many places: which places of a diff swap names, which names, and which other
 * places have the same swaps and nothing else.
 *
 * It compares text, not a language's syntax, so it works for any file. Whatever is not certain
 * counts as different: another word, number, sign, space or line break, a name that is swapped in
 * one place of a line and not in the next, a new name that was there before, or a name in quotes
 * or beside a hyphen, which may be a value or a part of a longer one, where the other is not.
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

/** A name, with the marks and joiners a letter can have. */
const NAME = /[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*/uy;
const NUMBER = /\p{N}[\p{ID_Continue}$\u200c\u200d]*/uy;
/** `\n`, `\u{41}` and `&lt;` are values, each a whole. */
const ESCAPE = /\\(?:\p{ID_Continue}+(?:\{[^{}]*\})?|.)|&(?:#\w+|lt|gt|amp|quot|apos|nbsp);/uy;
/** `%d`, `%-8.*lf`, `%(name)s`, in quotes: outside of them it is a remainder. */
const FORMAT = /%(?:\([^()]*\))?[-+ #*.$\d]*\p{ID_Continue}+/uy;
const QUOTES = "\"'`";

/**
 * Before a name in quotes, and before one that may be a part of something longer (`user-page`,
 * `%s`): so it is another word than the same name by itself.
 */
const QUOTED = '"';
const JOINED = "-";
const PLACED_NAME = /^["-]+(?=[\p{ID_Start}_$])/u;
const bare = (word: string): string => word.replace(PLACED_NAME, "");

/** A hyphen or a percent sign right before `at`, or a hyphen right after it and more after that. */
const isJoined = (line: string, from: number, to: number): boolean =>
  /[-%]/.test(line.charAt(from - 1)) || /^-[\p{ID_Continue}$]/u.test(line.slice(to, to + 3));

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
    const word: string =
      name ??
      matchAt(NUMBER, at) ??
      matchAt(ESCAPE, at) ??
      (quote === null ? undefined : matchAt(FORMAT, at)) ??
      String.fromCodePoint(line.codePointAt(at)!);
    if (name === undefined) words.push(word);
    else {
      const joined = isJoined(line, at, at + name.length) ? JOINED : "";
      words.push((quote === null ? "" : QUOTED) + joined + name);
    }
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
/**
 * Of these one for another is a choice between them, as a left join for a right one, though each is
 * a common name too.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: words of SQL and of functions
const CHOICES: ReadonlySet<string> = new Set(
  `all any some every none select insert update delete union intersect except inner outer left right
full cross natural min max sum avg count first last primary unique foreign cascade restrict commit
rollback grant revoke true false on off yes no`.split(/\s+/),
);
/** `i32`, `uint8_t`, `float64`. */
const SIZED_TYPE = /^(?:[iuf]|u?int|float)(?:8|16|32|64|128)(?:_t)?$/;

/** A keyword as it is written, or in capitals, as in SQL. */
const isReserved = (word: string): boolean => {
  const lower = word.toLowerCase();
  if (KEYWORDS.has(word) || RESERVED.has(lower) || SIZED_TYPE.test(lower)) return true;
  return word === word.toUpperCase() && KEYWORDS.has(lower);
};

/** One letter in quotes is most likely a value: a character, or how something is written out. */
const isName = (word: string): boolean =>
  /^[\p{ID_Start}_$]/u.test(bare(word)) &&
  !isReserved(bare(word)) &&
  !(word.startsWith(QUOTED) && bare(word).length === 1);

const isRename = (from: string, to: string): boolean =>
  isName(from) &&
  isName(to) &&
  !(CHOICES.has(bare(from).toLowerCase()) && CHOICES.has(bare(to).toLowerCase()));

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

type IsMarked = (side: "before" | "after", line: number) => boolean;

/** Which lines of `range` are marked, in their order. */
const markedIn = (range: LineRange | null, isMarked: (line: number) => boolean): boolean[] =>
  range === null
    ? []
    : Array.from({ length: range.end - range.start + 1 }, (_, at) => isMarked(range.start + at));

/**
 * What of `edit` is marked, and whether that is all. Lines with one that stands for them on the
 * other side go with it, whichever of the two is marked; others stay together.
 */
export const markedOf = (
  edit: Edit,
  isMarked: IsMarked,
): { part: Edit | null; isWhole: boolean } => {
  const { removed, added } = edit;
  const before = markedIn(edit.before, (line) => isMarked("before", line));
  const after = markedIn(edit.after, (line) => isMarked("after", line));
  if (before.length !== after.length) {
    const all = [...before, ...after];
    return { part: all.includes(true) ? edit : null, isWhole: !all.includes(false) };
  }
  const pairs = before.map((one, at) => one || after[at] === true);
  if (!pairs.includes(true)) return { part: null, isWhole: false };
  const isIn = (_: string, at: number): boolean => pairs[at] === true;
  const part = { ...edit, removed: removed.filter(isIn), added: added.filter(isIn) };
  return { part, isWhole: !pairs.includes(false) };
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
      if (!isRename(word, to)) return null;
      if ((swaps.get(word) ?? to) !== to) return null;
      swaps.set(word, to);
    }
  }
  if (swaps.size === 0 || swapList(swaps).length > MAX_SWAPS) return null;
  return hasOnly(old, now, swaps) ? swaps : null;
};

/**
 * Whether `now` is `old` with each name of `swaps` replaced wherever it stands, and nothing else.
 * Not when a new name was there before, an old one is left, in quotes for one, or two names become
 * one: then the code may mean something else, as two arguments that trade places do.
 */
const hasOnly = (
  old: readonly (readonly string[])[],
  now: readonly (readonly string[])[],
  swaps: ReadonlyMap<string, string>,
): boolean => {
  const there = new Set(old.flat());
  const before = new Set([...there].map(bare));
  const swapped = swapList(new Map([...swaps].filter(([from]) => there.has(from))));
  const after = new Set(now.flat().map(bare));
  if (swapped.some(({ to }) => before.has(to))) return false;
  if (swapList(swaps).some(({ from }) => after.has(from))) return false;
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
  const isNear = swapList(swaps).some(({ from, to }) => {
    const [fromOld, toNow] = [old.get(from) ?? 0, now.get(to) ?? 0];
    if (fromOld === 0 || toNow === 0) return false;
    return (now.get(from) ?? 0) < fromOld || (old.get(to) ?? 0) < toNow;
  });
  return isNear || hasOneInPlace(edit, swaps) ? "near" : null;
};

/**
 * Whether a name of `swaps` became its new one where it stands, though both were there before.
 * Spaces do not count: this only says that the place is worth a look.
 */
const hasOneInPlace = ({ removed, added }: Edit, swaps: ReadonlyMap<string, string>): boolean => {
  const names = new Map([...swaps].map(([from, to]) => [bare(from), bare(to)]));
  return removed.some((line, at) => {
    const next = visibleWordsOf(added[at] ?? "");
    return visibleWordsOf(line).some((word, index) => {
      const to = names.get(word);
      return to !== undefined && next[index] === to;
    });
  });
};

const visibleWordsOf = (line: string): string[] =>
  wordsOf(line)
    .filter((word) => word.trim() !== "")
    .map(bare);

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
