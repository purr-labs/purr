import type { MoveLocation } from "@purr/api-types";

export interface SplitPartialLineResult {
  isPartial: boolean;
  isStartPartial: boolean;
  isEndPartial: boolean;
  prefix: string;
  moved: string;
  suffix: string;
}

/**
 * Splits a line into surviving prefix, moved slice, and surviving suffix
 * based on 1-based inclusive startColumn and endColumn on boundary lines.
 */
export const splitLineForMove = (
  text: string,
  lineNumber: number,
  location: MoveLocation,
): SplitPartialLineResult => {
  const isStartPartial = lineNumber === location.startLine && location.startColumn !== undefined;
  const isEndPartial = lineNumber === location.endLine && location.endColumn !== undefined;

  if (!isStartPartial && !isEndPartial) {
    return {
      isPartial: false,
      isStartPartial: false,
      isEndPartial: false,
      prefix: "",
      moved: text,
      suffix: "",
    };
  }

  const len = text.length;
  // 1-based start column inclusive -> 0-based start index
  const startIdx = isStartPartial ? Math.max(0, Math.min(len, location.startColumn! - 1)) : 0;

  // 1-based end column inclusive -> 0-based slice end index (exclusive for .slice)
  const endIdx = isEndPartial ? Math.max(startIdx, Math.min(len, location.endColumn!)) : len;

  const prefix = text.slice(0, startIdx);
  const moved = text.slice(startIdx, endIdx);
  const suffix = text.slice(endIdx);

  return {
    isPartial: true,
    isStartPartial,
    isEndPartial,
    prefix,
    moved,
    suffix,
  };
};
