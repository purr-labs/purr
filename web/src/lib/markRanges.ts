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

const ENTITY_RE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/y;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

/**
 * Decodes an HTML fragment into plain text using the exact same tag-skipping and
 * entity-advancing rules as `markRanges` and `sliceHtml`, so `decodeHtmlText(h).length`
 * is always equal to `htmlTextLength(h)`.
 */
export const decodeHtmlText = (html: string): string => {
  let out = "";
  let idx = 0;
  const n = html.length;
  while (idx < n) {
    const ch = html[idx]!;
    if (ch === "<") {
      const close = findTagEnd(html, idx);
      idx = close === -1 ? n : close + 1;
      continue;
    }
    if (ch === "&") {
      ENTITY_RE.lastIndex = idx;
      const match = ENTITY_RE.exec(html);
      if (match) {
        idx += match[0].length;
        if (match[1] !== undefined) {
          const code = Number.parseInt(match[1], 10);
          out += code > 0 && code <= 0xffff ? String.fromCharCode(code) : "\uFFFD";
        } else if (match[2] !== undefined) {
          const code = Number.parseInt(match[2], 16);
          out += code > 0 && code <= 0xffff ? String.fromCharCode(code) : "\uFFFD";
        } else if (match[3] !== undefined) {
          out += NAMED_ENTITIES[match[3].toLowerCase()] ?? "\uFFFD";
        }
        continue;
      }
    }
    out += ch;
    idx += 1;
  }
  return out;
};

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/**
 * Finds the closing `>` of a tag starting at `openIdx`, skipping `>` characters
 * inside `"..."` or `'...'` attribute values.
 */
export const findTagEnd = (html: string, openIdx: number): number => {
  let quote: string | null = null;
  for (let i = openIdx + 1; i < html.length; i++) {
    const ch = html[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
};

/**
 * Returns the plain-text character length of `html` (tags add 0, entities add 1).
 */
export const htmlTextLength = (html: string): number => {
  let idx = 0;
  let textPos = 0;
  const n = html.length;
  while (idx < n) {
    const ch = html[idx]!;
    if (ch === "<") {
      const close = findTagEnd(html, idx);
      idx = close === -1 ? n : close + 1;
      continue;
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
  return textPos;
};

/**
 * Wraps `segments` (char offsets into the PLAIN TEXT the HTML renders) in
 * `<mark class="{className}">` without disturbing any existing markup — used
 * to layer intraline emphasis on top of already-highlighted HTML.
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
 * that's also its own syntax `<span>`), produced an empty `<mark></mark>`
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
  const openMark = `<mark${className ? ` class="${className}"` : ""}${attrs}>`;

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
      const close = findTagEnd(html, idx);
      idx = close === -1 ? n : close + 1;
      continue;
    }

    const marked = isMarked();
    if (marked && !inMark) {
      out += html.slice(runStart, idx);
      out += openMark;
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

/**
 * Cuts the plain-text slice `[start, end)` (0-based UTF-16 code-unit offsets
 * into the decoded text) out of `html`, preserving surrounding `<span>` markup
 * as a balanced HTML fragment and keeping HTML entities escaped.
 *
 * Open tags are tracked on a stack and emitted lazily on the first text unit
 * inside `[start, end)`, then closed when their matching closing tag is
 * reached or when the slice ends at `end`.
 */
export const sliceHtml = (html: string, start: number, end: number): string => {
  if (html.length === 0 || start > end || end < 0) return "";
  const totalTextLength = htmlTextLength(html);
  if (start > totalTextLength || (start === end && totalTextLength > 0)) return "";
  if (start <= 0 && end >= totalTextLength && totalTextLength > 0) return html;

  let out = "";
  let idx = 0;
  let textPos = 0;
  const n = html.length;
  const openStack: { openTag: string; closeTag: string; emitted: boolean }[] = [];

  const emitAncestors = (): void => {
    for (const entry of openStack) {
      if (!entry.emitted) {
        out += entry.openTag;
        entry.emitted = true;
      }
    }
  };

  while (idx < n) {
    const ch = html[idx]!;
    if (ch === "<") {
      const close = findTagEnd(html, idx);
      if (close === -1) break;
      const rawTag = html.slice(idx, close + 1);
      idx = close + 1;

      if (rawTag.startsWith("</")) {
        const top = openStack.pop();
        if (top?.emitted) {
          out += top.closeTag;
        } else if (
          top &&
          top.openTag.includes('class="color-swatch"') &&
          start <= textPos &&
          textPos < end
        ) {
          // Empty `<span class="color-swatch" ...></span>` precedes the color
          // literal starting at `textPos` (`@purr/highlight`), so it belongs to
          // whichever slice contains `textPos`.
          emitAncestors();
          out += top.openTag + top.closeTag;
        }
      } else if (rawTag.startsWith("<!")) {
        if (textPos >= start && textPos < end) {
          emitAncestors();
          out += rawTag;
        }
      } else {
        const nameMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(rawTag);
        const rawName = nameMatch?.[1] ?? "span";
        const tagName = rawName.toLowerCase();
        const isVoid = rawTag.endsWith("/>") || VOID_TAGS.has(tagName);
        if (!isVoid) {
          openStack.push({ openTag: rawTag, closeTag: `</${rawName}>`, emitted: false });
        } else {
          const shouldEmit =
            textPos < totalTextLength
              ? start <= textPos && textPos < end
              : end >= totalTextLength &&
                (totalTextLength === 0 ? start === 0 : start < totalTextLength);
          if (shouldEmit) {
            emitAncestors();
            out += rawTag;
          }
        }
      }
      continue;
    }

    if (textPos >= end) break;

    let unitLen = 1;
    if (ch === "&") {
      ENTITY_RE.lastIndex = idx;
      const match = ENTITY_RE.exec(html);
      if (match) {
        unitLen = match[0].length;
      }
    }

    if (textPos >= start) {
      emitAncestors();
      out += html.slice(idx, idx + unitLen);
    }

    idx += unitLen;
    textPos += 1;
  }

  for (let i = openStack.length - 1; i >= 0; i--) {
    if (openStack[i]!.emitted) {
      out += openStack[i]!.closeTag;
    }
  }

  return out;
};
