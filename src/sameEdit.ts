/**
 * The same edit in many places: which places of a diff swap names, which names, and which other
 * places have the same swaps and nothing else.
 *
 * It compares text, not a language's syntax, so it works for any file. Whatever is not certain
 * counts as different: another word, number, sign, space or line break, a name that is swapped in
 * one place of a line and not in the next, or a new name that was there before.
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

const NAME = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
const NUMBER = /\p{N}[\p{L}\p{N}_$]*/uy;

/** `line` cut into names, numbers and single other characters, spaces included. */
const wordsOf = (line: string): string[] => {
  const words: string[] = [];
  for (let at = 0; at < line.length;) {
    let word: string | undefined;
    for (const kind of [NAME, NUMBER]) {
      kind.lastIndex = at;
      word ??= kind.exec(line)?.[0];
    }
    word ??= String.fromCodePoint(line.codePointAt(at)!);
    words.push(word);
    at += word.length;
  }
  return words;
};

/** Words that look like names and say what the code does: a swap of one is no rename. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: words that are values, not names
const VALUES: ReadonlySet<string> = new Set("undefined NULL NaN Infinity TRUE FALSE".split(" "));

const isName = (word: string): boolean =>
  /^[\p{L}_$]/u.test(word) && !KEYWORDS.has(word) && !VALUES.has(word);

/** Whether `edit` has the shape a swap of names has: as many lines on both sides, and no more. */
const isLineForLine = ({ removed, added, hasLineEndChange }: Edit): boolean =>
  !hasLineEndChange &&
  removed.length > 0 &&
  removed.length <= MAX_LINES &&
  removed.length === added.length &&
  [...removed, ...added].every((line) => line.length <= MAX_LINE_CHARS);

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
  if (swaps.size === 0 || swaps.size > MAX_SWAPS) return null;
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
  const before = new Set(old.flat());
  const swapped = [...swaps].filter(([from]) => before.has(from)).map(([, to]) => to);
  if (swapped.some((to) => before.has(to)) || new Set(swapped).size < swapped.length) return false;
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
  return swaps.size === 0 || swaps.size > MAX_SWAPS ? null : swaps;
};

/**
 * What `edit` is to `swaps`: `same` when they are all it does, `near` when it has one of them and
 * does something else too, null when it has none.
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
  const old = new Set(edit.removed.flatMap(wordsOf));
  const now = new Set(edit.added.flatMap(wordsOf));
  // The old name is gone from it and the new one is there: a rename, with something else.
  const isNear = [...swaps].some(([from, to]) => old.has(from) && now.has(to) && !now.has(from));
  return isNear ? "near" : null;
};

export const swapList = (swaps: ReadonlyMap<string, string>): NameSwap[] =>
  [...swaps].map(([from, to]) => ({ from, to }));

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
