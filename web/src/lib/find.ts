// Find in the pane: the one owner of "what matches" (spec 2026-10-11).
// Rows mark their own text with `findSegments`; the bar orders and counts
// with `buildFindIndex`. Both use the same fold, so a mark and its count
// never disagree.

import type { DiffFile, DiffHunk, DiffLine, Side } from "@purr/api-types";
import { effectiveView, hunkLayout, whitespaceMarks } from "./diff.ts";
import type { Segment } from "./intraline.ts";

export const FIND_CAP = 10_000;

/**
 * Case folding that keeps every offset: each UTF-16 code unit is lowercased
 * alone, and kept as is when lowercasing would change its length ("İ").
 * An ASCII-only fast path uses whole-string `toLowerCase()`.
 */
export const foldCase = (text: string): string => {
  let isAscii = true;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x80) {
      isAscii = false;
      break;
    }
  }
  if (isAscii) return text.toLowerCase();

  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const unit = text[i]!;
    const lower = unit.toLowerCase();
    out.push(lower.length === 1 ? lower : unit);
  }
  return out.join("");
};

// Per query, the segments of each text. A few queries stay live at once (one
// per panel's bar), so the oldest is evicted past QUERY_SLOTS rather than
// clearing on every new query, which made two bars evict each other.
// At most 4 query slots, each holding the distinct line texts seen in the open panels.
interface QuerySlot {
  needle: string;
  byText: Map<string, readonly Segment[]>;
}

const QUERY_SLOTS = 4;
const segmentCache = new Map<string, QuerySlot>();
const EMPTY: readonly Segment[] = Object.freeze([]);

/** Every occurrence of `query` in `text`, case-insensitively, as plain-text offsets. Reference-stable per (query, text). */
export const findSegments = (text: string, query: string): readonly Segment[] => {
  if (query === "") return EMPTY;
  let slot = segmentCache.get(query);
  if (slot) {
    segmentCache.delete(query);
    segmentCache.set(query, slot);
  } else {
    if (segmentCache.size >= QUERY_SLOTS) {
      const oldest = segmentCache.keys().next().value;
      if (oldest !== undefined) segmentCache.delete(oldest);
    }
    slot = { needle: foldCase(query), byText: new Map() };
    segmentCache.set(query, slot);
  }
  const hit = slot.byText.get(text);
  if (hit) return hit;
  const haystack = foldCase(text);
  const needle = slot.needle;
  const found: Segment[] = [];
  for (
    let at = haystack.indexOf(needle);
    at !== -1;
    at = haystack.indexOf(needle, at + needle.length)
  ) {
    found.push({ start: at, end: at + needle.length });
  }
  const result = found.length === 0 ? EMPTY : Object.freeze(found);
  slot.byText.set(text, result);
  return result;
};

export interface FindFile {
  path: string;
  hunks: readonly DiffHunk[];
  whitespace: DiffFile["whitespace"];
}

export interface FindMatch {
  section: string;
  side: Side;
  line: number;
  start: number;
  end: number;
  /** The document row ordinal (file order, then row). */
  row: number;
}

export interface FindIndex {
  matches: readonly FindMatch[];
  capped: boolean;
  /** The row of a `SIDE:n` key in `section`, for the reader's anchor. */
  rowOfKey: (section: string, key: string) => number | undefined;
}

interface Cell {
  side: Side;
  line: number;
  text: string;
}

/** A file's rows as the view renders them: each row's cells, in order. */
const rowsOf = (file: FindFile, view: "unified" | "split"): Cell[][] => {
  const effective = effectiveView(view, file);
  const rows: Cell[][] = [];
  for (const hunk of file.hunks) {
    if (effective === "unified") {
      for (const l of hunk.lines) {
        if (l.type === "meta") continue;
        const side: Side = l.type === "del" ? "LEFT" : "RIGHT";
        const n = l.type === "del" ? l.oldNumber : l.newNumber;
        if (n === null) continue;
        rows.push([{ side, line: n, text: l.text }]);
      }
    } else {
      const layout = hunkLayout(hunk.lines, whitespaceMarks({ whitespace: file.whitespace }));
      for (const pair of layout.pairs) {
        const cells: Cell[] = [];
        const left: DiffLine | null = pair.left;
        const right: DiffLine | null = pair.right;
        if (left && left.oldNumber !== null)
          cells.push({ side: "LEFT", line: left.oldNumber, text: left.text });
        if (right && right.newNumber !== null)
          cells.push({ side: "RIGHT", line: right.newNumber, text: right.text });
        rows.push(cells);
      }
    }
  }
  return rows;
};

/** Keys a row answers to: a unified context row carries both sides' keys. */
const keysOf = (hunkLine: DiffLine): string[] => [
  ...(hunkLine.oldNumber !== null && hunkLine.type !== "add" ? [`LEFT:${hunkLine.oldNumber}`] : []),
  ...(hunkLine.newNumber !== null && hunkLine.type !== "del"
    ? [`RIGHT:${hunkLine.newNumber}`]
    : []),
];

type BuiltRows = { cells: Cell[][]; keys: Map<string, number> };

const perFile = new WeakMap<
  readonly DiffHunk[],
  Map<string, Map<DiffFile["whitespace"], BuiltRows>>
>();

export const fileRows = (file: FindFile, view: "unified" | "split") => {
  const effective = effectiveView(view, file);
  let byView = perFile.get(file.hunks);
  if (!byView) {
    byView = new Map();
    perFile.set(file.hunks, byView);
  }
  let byWhitespace = byView.get(effective);
  if (!byWhitespace) {
    byWhitespace = new Map();
    byView.set(effective, byWhitespace);
  }
  const hit = byWhitespace.get(file.whitespace);
  if (hit) return hit;
  const cells = rowsOf(file, effective);
  const keys = new Map<string, number>();
  if (effective === "split") {
    cells.forEach((row, i) => row.forEach((cell) => keys.set(`${cell.side}:${cell.line}`, i)));
  } else {
    let i = 0;
    for (const hunk of file.hunks) {
      for (const l of hunk.lines) {
        if (l.type === "meta") continue;
        const n = l.type === "del" ? l.oldNumber : l.newNumber;
        if (n === null) continue;
        for (const key of keysOf(l)) keys.set(key, i);
        i++;
      }
    }
  }
  const built = { cells, keys };
  byWhitespace.set(file.whitespace, built);
  return built;
};

interface LocalMatch {
  side: Side;
  line: number;
  start: number;
  end: number;
  /** The row within its file. */
  local: number;
}

// Per built rows, each displayed cell's text by its `SIDE:n` key: the cells
// the index searches, for validating a target without a rebuild.
const cellTexts = new WeakMap<BuiltRows, Map<string, string>>();

/**
 * The text of the cell `side:line` as `view` renders `file` (unified shows a
 * context line once, as RIGHT; split shows both sides), or undefined when the
 * view has no such cell. The same row model `buildFindIndex` searches.
 */
export const cellText = (
  file: FindFile,
  view: "unified" | "split",
  side: Side,
  line: number,
): string | undefined => {
  const built = fileRows(file, view);
  let byKey = cellTexts.get(built);
  if (!byKey) {
    byKey = new Map();
    for (const row of built.cells)
      for (const cell of row) byKey.set(`${cell.side}:${cell.line}`, cell.text);
    cellTexts.set(built, byKey);
  }
  return byKey.get(`${side}:${line}`);
};

/** A file's matches for one query: at most `limit`, and whether more exist. */
export interface FileMatches {
  readonly matches: readonly LocalMatch[];
  /** At least one more match exists past `matches`. */
  readonly more: boolean;
}

// Per built rows (one file at one view and whitespace), the current query's
// matches: a rebuild rescans only files whose rows changed. One query per
// rows (an old query's matches are dropped), bounded like the rows.
const perRows = new WeakMap<BuiltRows, { query: string; limit: number; result: FileMatches }>();

/**
 * `file`'s matches for `query` in `view`, at most `limit` (default `FIND_CAP`),
 * cached: the same file, view, whitespace, query and limit return the same object.
 */
export const fileMatches = (
  file: FindFile,
  view: "unified" | "split",
  query: string,
  limit: number = FIND_CAP,
): FileMatches => {
  const built = fileRows(file, view);
  const hit = perRows.get(built);
  if (hit && hit.query === query && hit.limit === limit) return hit.result;
  const matches: LocalMatch[] = [];
  let more = false;
  outer: for (let i = 0; i < built.cells.length; i++) {
    for (const cell of built.cells[i]!) {
      for (const seg of findSegments(cell.text, query)) {
        if (matches.length >= limit) {
          more = true;
          break outer;
        }
        matches.push({
          side: cell.side,
          line: cell.line,
          start: seg.start,
          end: seg.end,
          local: i,
        });
      }
    }
  }
  const result = { matches, more };
  perRows.set(built, { query, limit, result });
  return result;
};

export const buildFindIndex = (
  files: readonly FindFile[],
  view: "unified" | "split",
  query: string,
  cap: number = FIND_CAP,
): FindIndex => {
  const matches: FindMatch[] = [];
  const offsets = new Map<string, { base: number; keys: Map<string, number> }>();
  let base = 0;
  let capped = false;
  for (const file of files) {
    const built = fileRows(file, view);
    offsets.set(file.path, { base, keys: built.keys });
    if (!capped && query !== "") {
      const local = fileMatches(file, view, query, cap);
      const room = cap - matches.length;
      const take = Math.min(room, local.matches.length);
      for (let k = 0; k < take; k++) {
        const m = local.matches[k]!;
        matches.push({
          section: file.path,
          side: m.side,
          line: m.line,
          start: m.start,
          end: m.end,
          row: base + m.local,
        });
      }
      // Capped only when a match exists past the cap, never when exactly full.
      if (local.matches.length > room || local.more) capped = true;
    }
    base += built.cells.length;
  }
  return {
    matches,
    capped,
    rowOfKey: (section, key) => {
      const entry = offsets.get(section);
      const local = entry?.keys.get(key);
      return entry && local !== undefined ? entry.base + local : undefined;
    },
  };
};

/** The ordinal of the first match on or after `row`, wrapping to the first; -1 with no matches. */
export const firstAtOrAfterRow = (index: FindIndex, row: number): number => {
  const matches = index.matches;
  if (matches.length === 0) return -1;
  let low = 0;
  let high = matches.length - 1;
  let ans = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (matches[mid]!.row >= row) {
      ans = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return ans === -1 ? 0 : ans;
};

export const indexOfCurrent = (
  index: FindIndex,
  current: { section: string; side: Side; line: number; start: number } | null,
): number =>
  current === null
    ? -1
    : index.matches.findIndex(
        (m) =>
          m.section === current.section &&
          m.side === current.side &&
          m.line === current.line &&
          m.start === current.start,
      );
