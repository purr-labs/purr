import type { Side } from "@purr/api-types";
import { findCurrentStart, type UiState, type CellIdentity } from "../store.ts";
import { findSegments } from "./find.ts";
import {
  occurrenceKeyForCell,
  occurrenceKeyForText,
  occurrenceSegmentsForKey,
} from "./selectionOccurrences.ts";
import type { Segment } from "./intraline.ts";
import { markRanges } from "./markRanges.ts";

export const EMPTY_SEGMENTS: readonly Segment[] = Object.freeze([]);

/**
 * Bounded LRU cache of `(slotKey, text) -> readonly Segment[]` shared by
 * `findSegments` and `occurrenceSegments` so repeated row renders reuse the
 * exact same frozen `Segment[]` reference (keying the `WeakMap` HTML caches
 * below) without unbounded memory growth.
 */
// Hoisted: the matchers import this factory and are also used by the cell composer.
export function createSegmentCache<SlotState>(
  initSlot: (slotKey: string) => SlotState,
  compute: (text: string, state: SlotState) => Segment[],
  maxSlots: number = 4,
): (slotKey: string, text: string) => readonly Segment[] {
  const slots = new Map<string, { state: SlotState; byText: Map<string, readonly Segment[]> }>();
  return (slotKey: string, text: string): readonly Segment[] => {
    let slot = slots.get(slotKey);
    if (slot) {
      slots.delete(slotKey);
      slots.set(slotKey, slot);
    } else {
      if (slots.size >= maxSlots) {
        const oldest = slots.keys().next().value;
        if (oldest !== undefined) slots.delete(oldest);
      }
      slot = { state: initSlot(slotKey), byText: new Map() };
      slots.set(slotKey, slot);
    }
    const hit = slot.byText.get(text);
    if (hit !== undefined) return hit;
    const found = compute(text, slot.state);
    const result = found.length === 0 ? EMPTY_SEGMENTS : Object.freeze(found);
    slot.byText.set(text, result);
    return result;
  };
}

const occurrenceCache = new WeakMap<readonly Segment[], Map<string, string>>();
const cache = new WeakMap<readonly Segment[], Map<string, Map<number, string>>>();

/**
 * Layers selection-occurrence `<mark class="occurrence">` tags over syntax-highlighted
 * (and intraline-marked) HTML. Cached by `(segments, baseHtml)`.
 */
export const occurrenceMarkedHtml = (baseHtml: string, segments: readonly Segment[]): string => {
  if (segments.length === 0) return baseHtml;

  let byHtml = occurrenceCache.get(segments);
  if (!byHtml) {
    byHtml = new Map();
    occurrenceCache.set(segments, byHtml);
  }

  const cached = byHtml.get(baseHtml);
  if (cached !== undefined) return cached;

  const result = markRanges(baseHtml, segments, "occurrence");
  byHtml.set(baseHtml, result);
  return result;
};

/**
 * Composes `baseHtml` -> occurrence marks -> find-match -> find-current mark tags.
 * Occurrence marks sit underneath find marks so ⌘F remains dominant.
 * Cached by `(segments, withOccurrences, currentStart)`.
 */
export const findMarkedHtml = (
  baseHtml: string,
  segments: readonly Segment[],
  currentStart: number,
  occurrenceSegments: readonly Segment[] = EMPTY_SEGMENTS,
): string => {
  const withOccurrences = occurrenceMarkedHtml(baseHtml, occurrenceSegments);
  if (segments.length === 0) return withOccurrences;

  let byHtml = cache.get(segments);
  if (!byHtml) {
    byHtml = new Map();
    cache.set(segments, byHtml);
  }

  let byStart = byHtml.get(withOccurrences);
  if (!byStart) {
    byStart = new Map();
    byHtml.set(withOccurrences, byStart);
  }

  const cached = byStart.get(currentStart);
  if (cached !== undefined) return cached;

  const matchHtml = markRanges(withOccurrences, segments, "find-match");
  const currentSeg = segments.find((s) => s.start === currentStart);
  const result = currentSeg
    ? markRanges(matchHtml, [currentSeg], "find-current", ' data-find="current"')
    : matchHtml;

  byStart.set(currentStart, result);
  return result;
};

export const cellMarksKey = (
  state: UiState,
  cell: CellIdentity,
  pane: string,
  path: string,
  side: Side,
  line: number | null,
  text: string,
): string => {
  const occ = state.occurrence;
  const f = state.find[pane];
  const findOpen = f !== undefined && f.open;
  if (occ === null && !findOpen) return "";
  const occKey =
    occ === null
      ? ""
      : occ.slotKey !== ""
        ? occurrenceKeyForText(occ, text)
        : occurrenceKeyForCell(occ, text, cell);
  if (!findOpen) return occKey;
  const start = line !== null ? findCurrentStart(state, pane, path, side, line) : -1;
  if (start === -1 && findSegments(text, f.query).length === 0) return occKey;
  return `${occKey}\n${start}\n${f.query}`;
};

export const renderMarkedCellHtml = (baseHtml: string, text: string, marksKey: string): string => {
  if (marksKey === "") return baseHtml;
  const nl = marksKey.indexOf("\n");
  if (nl === -1) {
    return occurrenceMarkedHtml(baseHtml, occurrenceSegmentsForKey(text, marksKey));
  }
  const nl2 = marksKey.indexOf("\n", nl + 1);
  const occKey = marksKey.slice(0, nl);
  const findStart = Number(marksKey.slice(nl + 1, nl2));
  const findQuery = marksKey.slice(nl2 + 1);
  return findMarkedHtml(
    baseHtml,
    findSegments(text, findQuery),
    findStart,
    occurrenceSegmentsForKey(text, occKey),
  );
};

export const hasFindCurrent = (marksKey: string): boolean => {
  const nl = marksKey.indexOf("\n");
  return nl !== -1 && !marksKey.startsWith("-1\n", nl + 1);
};

export const hasOccurrenceMark = (marksKey: string): boolean =>
  marksKey !== "" && marksKey[0] !== "\n";
