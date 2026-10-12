import type { Segment } from "./intraline.ts";

/** Sorts and merges touching/overlapping segments so no boundary sits exactly at another's — avoids emitting a spurious `</mark><mark>` pair at a shared edge. */
const normalizeSegments = (segments: readonly Segment[]): Segment[] => {
  const sorted = segments
    .filter((segment) => segment.end > segment.start)
    .toSorted((a, b) => a.start - b.start || a.end - b.end);
  const merged: Segment[] = [];
  for (const segment of sorted) {
    const last = merged[merged.length - 1];
    if (last && segment.start <= last.end) last.end = Math.max(last.end, segment.end);
    else merged.push({ ...segment });
  }
  return merged;
};

const ENTITY_RE = /&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/y;

/**
 * Wraps `segments` (char offsets into the PLAIN TEXT the HTML renders) in
 * `<mark class="{className}">` without disturbing any existing markup — used
 * to layer intraline emphasis on top of hljs's already-highlighted HTML.
 *
 * Walks `html` tracking a running plain-text offset: tags (`<...>`) are
 * copied verbatim and don't advance the offset; HTML entities (`&amp;`,
 * `&#39;`, …) advance it by exactly one (they decode to one character) but
 * are copied verbatim too — the input is never unescaped, so this is safe
 * against XSS even though the source is untrusted syntax-highlighted text.
 *
 * The mark's open/close tags are only ever emitted right before/after an
 * actual TEXT unit (a char or an entity) — never speculatively ahead of a
 * tag. That's the key invariant: whether a position is "inside a segment" is
 * evaluated lazily, exactly once, right when a text unit is about to be
 * written. Earlier drafts instead opened eagerly at a segment's start
 * offset and then immediately closed again on hitting a tag — which,
 * for a segment starting exactly at a tag boundary (e.g. a changed word
 * that's also its own hljs `<span>`), produced an empty `<mark></mark>`
 * followed by a second, truly-nested one: doubly-opened, invalid HTML.
 * Deferring the open until the next real text unit (whatever comes first,
 * inside this tag's content or the next) avoids that entirely and also
 * means a `<mark>` never straddles a tag — it always nests fully inside
 * whichever element(s) its text lives in. Text runs are copied by slice.
 */
export const markRanges = (
  html: string,
  segments: readonly Segment[],
  className = "intraline",
  attrs = "",
): string => {
  const sorted = normalizeSegments(segments);
  if (sorted.length === 0) return html;

  let out = "";
  let runStart = 0;
  let idx = 0;
  let textPos = 0;
  let segIdx = 0;
  let inMark = false;
  const n = html.length;

  // Whether `textPos` falls inside a segment — advances `segIdx` past any
  // segment that's already fully behind `textPos`, so this stays O(1)
  // amortized across the whole walk despite being called on every text unit.
  const isMarked = (): boolean => {
    while (segIdx < sorted.length && sorted[segIdx]!.end <= textPos) segIdx += 1;
    return segIdx < sorted.length && sorted[segIdx]!.start <= textPos;
  };

  while (idx < n) {
    const ch = html[idx]!;
    if (ch === "<") {
      // A tag never advances `textPos`. Closing the mark here (rather than
      // waiting) keeps it from straddling the tag; it reopens lazily, right
      // before whichever text unit comes next — inside this tag's own
      // content, or later, whichever is first — never speculatively here.
      if (inMark) {
        out += html.slice(runStart, idx);
        out += "</mark>";
        inMark = false;
        runStart = idx;
      }
      const close = html.indexOf(">", idx);
      idx = close === -1 ? n : close + 1;
      continue;
    }

    const marked = isMarked();
    if (marked && !inMark) {
      out += html.slice(runStart, idx);
      out += `<mark class="${className}"${attrs}>`;
      inMark = true;
      runStart = idx;
    } else if (!marked && inMark) {
      out += html.slice(runStart, idx);
      out += "</mark>";
      inMark = false;
      runStart = idx;
    }

    if (ch === "&") {
      ENTITY_RE.lastIndex = idx;
      const match = ENTITY_RE.exec(html);
      if (match) {
        idx += match[0].length;
        textPos += 1;
        continue;
      }
    }
    idx += 1;
    textPos += 1;
  }
  if (inMark) {
    out += html.slice(runStart, idx);
    out += "</mark>";
    runStart = idx;
  }
  out += html.slice(runStart, idx);

  return out;
};
