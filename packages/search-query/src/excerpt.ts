/** The text shown around a match, cut the same way for every kind of result. */

import type { MatchSpan } from "./index.ts";

/** `start`/`end` index `text`. `partial`: the match is longer than the window, and only its beginning is here. */
export interface Excerpt {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly partial: boolean;
}

/** Lines around a match. The matched one is `lines[line - from]`, cut around the match, which `match` locates in it. */
export interface ArtifactContext {
  readonly from: number;
  readonly lines: readonly string[];
  readonly match: { start: number; end: number; partial: boolean };
}

const MAX_EXCERPT_LENGTH = 240;

/** The lines of a text whose lines end in `\n` or `\r\n`, without their endings. */
export const splitLines = (body: string): string[] => body.split(/\r?\n/);

/** Whether cutting `text` at `index` would cut a code point in two. */
const splitsCodePoint = (text: string, index: number): boolean =>
  index > 0 && index < text.length && text.codePointAt(index - 1)! > 0xffff;

/**
 * The part of `line` around `span`: at most `max` UTF-16 code units, of whole
 * code points. A match that doesn't fit shows from its beginning.
 */
export const excerptAround = (line: string, span: MatchSpan, max = MAX_EXCERPT_LENGTH): Excerpt => {
  // A regex can match half a code point: the other half is shown with it.
  const first = splitsCodePoint(line, span.start) ? span.start - 1 : span.start;
  const last = splitsCodePoint(line, span.end) ? span.end + 1 : span.end;
  const before = Math.max(0, Math.floor((max - (last - first)) / 2));
  let from = Math.max(0, Math.min(first - before, line.length - max));
  if (splitsCodePoint(line, from)) from += 1;
  let to = Math.min(line.length, from + max);
  if (splitsCodePoint(line, to)) to -= 1;
  return {
    text: line.slice(from, to),
    start: span.start - from,
    end: Math.min(span.end, to) - from,
    partial: span.end > to,
  };
};
