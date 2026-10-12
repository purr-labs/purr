import type { Segment } from "./intraline.ts";
import { markRanges } from "./markRanges.ts";

const cache = new WeakMap<readonly Segment[], Map<string, Map<number, string>>>();

/**
 * Layers find-match and find-current mark tags over syntax-highlighted (and intraline-marked) HTML.
 * Cached by (segments, baseHtml, currentStart).
 */
export const findMarkedHtml = (
  baseHtml: string,
  segments: readonly Segment[],
  currentStart: number,
): string => {
  if (segments.length === 0) return baseHtml;

  let byHtml = cache.get(segments);
  if (!byHtml) {
    byHtml = new Map();
    cache.set(segments, byHtml);
  }

  let byStart = byHtml.get(baseHtml);
  if (!byStart) {
    byStart = new Map();
    byHtml.set(baseHtml, byStart);
  }

  const cached = byStart.get(currentStart);
  if (cached !== undefined) return cached;

  const matchHtml = markRanges(baseHtml, segments, "find-match");
  const currentSeg = segments.find((s) => s.start === currentStart);
  const result = currentSeg
    ? markRanges(matchHtml, [currentSeg], "find-current", ' data-find="current"')
    : matchHtml;

  byStart.set(currentStart, result);
  return result;
};
