/**
 * The same edit in many places: which places of a diff swap names, which names, and which other
 * places have the same swaps and nothing else.
 *
 * It compares text, not a language's syntax, so it works for any file. Whatever is not certain
 * counts as different: another word, number, sign, space or line break, a name that is swapped in
 * one place of a line and not in the next, a new name that was there before, a name in other than
 * plain letters, which may not be the one it looks like, or a name in quotes or beside a hyphen, which may be a value or a part of a
 * longer one, where the other is not.
 *
 * Pure.
 */

import type { DiffFile, DiffLine, LineRange, NameSwap, SameEditPlace, Side } from "@purr/api-types";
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
/** `10`, `0xff`, `1.5f` and `1.e3`, each a whole, and with it a name it may only touch (`0..n`). */
const NUMBER = /\p{N}[\p{ID_Continue}$.\u200c\u200d]*/uy;
/** `\n`, `\u{41}`, `&lt;`, `#fff` and the end of `/x/gi` are values, each a whole. */
const ESCAPE =
  /\\(?:\p{ID_Continue}+(?:\{[^{}]*\})?|.)|&#?[\p{L}\p{N}]+;|#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})(?!\p{ID_Continue})|\/[dgimnsuvxy]+(?!\p{ID_Continue})/iuy;
/** `%d`, `%-8.*lf`, `%(name)s`, in quotes, with the letters after it: which are its own is not clear. */
const FORMAT = /%(?:\([^()]*\))?[-+ #'*.$\d]*\p{ID_Continue}+/uy;
/** Whether `wordsOf` cut `word` as one of these three. */
const isValue = (word: string): boolean => word.length > 1 && /^[\p{N}\\&#/%]/u.test(word);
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
  `all any some every none unknown never distinct select insert replace upsert merge update delete get
post put patch head options group order partition union intersect except inner outer left right full
cross natural eq ne neq lt lte le gt gte ge min max sum avg count first last primary unique foreign cascade restrict commit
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
  !(word.startsWith(QUOTED) && /^.\p{M}*$/u.test(bare(word)));

const isRename = (from: string, to: string): boolean =>
  isName(from) &&
  isName(to) &&
  !(CHOICES.has(bare(from).toLowerCase()) && CHOICES.has(bare(to).toLowerCase()));

/**
 * A name in letters that are read as what they are. Those of other alphabets can look like them, or
 * like each other, and a reader is told of a swap by its two names alone.
 */
const CLEAR_NAME = /^[\w$]+$/;
const isClear = ({ from, to }: NameSwap): boolean => CLEAR_NAME.test(from) && CLEAR_NAME.test(to);

/**
 * What a line can have in it that is not seen for what it is: what git's output has in place of
 * bytes that are no text, where two may be different ones, characters that are not drawn, and
 * spaces of other kinds. Between two names they can pass for one.
 */
const UNSEEN = /[\uFFFD\p{Default_Ignorable_Code_Point}\p{Cf}]|(?!\t|\r$)\p{Cc}|(?! )\p{Z}/u;

/** Whether `edit` has the shape a swap of names has: as many lines on both sides, and no more. */
const isLineForLine = ({ removed, added, hasLineEndChange }: Edit): boolean =>
  !hasLineEndChange &&
  removed.length > 0 &&
  removed.length <= MAX_LINES &&
  removed.length === added.length &&
  [...removed, ...added].every((line) => line.length <= MAX_LINE_CHARS && !UNSEEN.test(line));

export interface SideLine {
  side: Side;
  line: number;
}

/** A changed line, by its old number on the left and its new one on the right. */
export interface EditLine extends SideLine {
  text: string;
  /** The line of the other side that stands for it, where both have as many; null where not. */
  twin: SideLine | null;
}

/** The lines of `edit`, those it removes first. */
export const linesOf = ({ before, after, removed, added }: Edit): EditLine[] => {
  const [old, now] = [before?.start ?? 0, after?.start ?? 0];
  const isEven = removed.length === added.length;
  const rows = (side: Side, texts: readonly string[], start: number, other: number): EditLine[] =>
    texts.map((text, at) => {
      const twin: SideLine = { side: side === "LEFT" ? "RIGHT" : "LEFT", line: other + at };
      return { side, line: start + at, text, twin: isEven ? twin : null };
    });
  return [...rows("LEFT", removed, old, now), ...rows("RIGHT", added, now, old)];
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
 * one: then the code may mean something else, as two arguments that trade places do. Nor when a name
 * may not be what it looks like: nobody would see what they mark.
 */
const hasOnly = (
  old: readonly (readonly string[])[],
  now: readonly (readonly string[])[],
  swaps: ReadonlyMap<string, string>,
): boolean => {
  const there = new Set(old.flat());
  const swapped = swapList(new Map([...swaps].filter(([from]) => there.has(from))));
  const isThere = namesIn(old);
  const isLeft = namesIn(now);
  if (swapped.some((swap) => isThere(swap.to) || !isClear(swap))) return false;
  if (swapList(swaps).some(({ from }) => isLeft(from))) return false;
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
 * What `edit` is to `swaps`: `same` when they are all it does, `near` when it is not and has the old
 * name of one before and the new one after, null for any other.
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
  const wasThere = namesIn(edit.removed.map(wordsOf));
  const isThere = namesIn(edit.added.map(wordsOf));
  const isIn = (swap: NameSwap): boolean =>
    isClear(swap) && wasThere(swap.from) && isThere(swap.to);
  return swapList(swaps).some(isIn) ? "near" : null;
};

/** Whether a name is in `lines`, or may be: in a value too, as in `\nuser` and `App\User`. */
const namesIn = (lines: readonly (readonly string[])[]): ((name: string) => boolean) => {
  const words = new Set(lines.flat().map(bare));
  const values = [...words].filter(isValue);
  return (name) => words.has(name) || values.some((value) => value.includes(name));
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

/** `edit` as a page is told of it: where it is, and `goal`, the line of it to go to. */
export const placeOf = (
  { path, before, after }: Edit,
  { side, line, text }: EditLine,
): SameEditPlace => ({
  path,
  before,
  after,
  at: { side, line, text: text.trim().slice(0, MAX_EXCERPT_CHARS) },
});
