import type { Segment } from "./intraline.ts";
import { markRanges } from "./markRanges.ts";

export const EMPTY_SEGMENTS: readonly Segment[] = Object.freeze([]);

const DEFAULT_SLOTS = 4;

/**
 * Bounded LRU cache of `(slotKey, text) -> readonly Segment[]` shared by
 * `findSegments` and `occurrenceSegments` so repeated row renders reuse the
 * exact same frozen `Segment[]` reference (keying the `WeakMap` HTML caches
 * below) without unbounded memory growth.
 */
export const createSegmentCache = <SlotState>(
  initSlot: (slotKey: string) => SlotState,
  compute: (text: string, state: SlotState) => Segment[],
  maxSlots: number = DEFAULT_SLOTS,
): ((slotKey: string, text: string) => readonly Segment[]) => {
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
};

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
