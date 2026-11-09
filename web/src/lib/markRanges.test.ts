import { describe, expect, it } from "vitest";

import { markRanges, sliceHtml } from "./markRanges.ts";
import type { Segment } from "./intraline.ts";

const seg = (start: number, end: number): Segment => ({ start, end });

describe("markRanges", () => {
  it("returns the input unchanged when there are no segments", () => {
    expect(markRanges("plain text", [])).toBe("plain text");
  });

  it("drops zero-length segments without touching the HTML", () => {
    expect(markRanges("abcdef", [seg(2, 2)])).toBe("abcdef");
  });

  it("wraps a plain-text range with no markup at all", () => {
    expect(markRanges("foo, bar", [seg(3, 4)])).toBe('foo<mark class="intraline">,</mark> bar');
  });

  it("wraps a range that falls entirely inside one syntax span", () => {
    const html = '<span class="hl-string">"hello world"</span>';
    // "hello world" plain text is: "hello world" (13 chars incl quotes) —
    // mark just the word "world" (offsets 7..12 of the *plain text*).
    const out = markRanges(html, [seg(7, 12)]);
    expect(out).toBe('<span class="hl-string">"hello <mark class="intraline">world</mark>"</span>');
  });

  it("wraps a range that spans across a span boundary without breaking it", () => {
    // Plain text: "foo bar" (indices 0..6) where "foo " is inside a span and
    // "bar" is not. Marking [2, 6) covers "o ba" — split into two <mark>s
    // (one inside the span, one outside) rather than one straddling both.
    const html = '<span class="hl-keyword">foo </span>bar';
    const out = markRanges(html, [seg(2, 6)]);
    expect(out).toBe(
      '<span class="hl-keyword">fo<mark class="intraline">o </mark></span><mark class="intraline">ba</mark>r',
    );
  });

  it("wraps a range spanning two adjacent sibling spans as two adjoining marks", () => {
    const html = '<span class="a">ab</span><span class="b">cd</span>';
    const out = markRanges(html, [seg(1, 3)]); // "bc"
    expect(out).toBe(
      '<span class="a">a<mark class="intraline">b</mark></span><span class="b"><mark class="intraline">c</mark>d</span>',
    );
  });

  it("counts an HTML entity as exactly one plain-text character and copies it verbatim", () => {
    // Plain text is: a & b  (the "&" is encoded as &amp;)
    const html = "a &amp; b";
    const out = markRanges(html, [seg(2, 3)]); // just the entity char
    expect(out).toBe('a <mark class="intraline">&amp;</mark> b');
  });

  it("treats a raw ampersand that is not an entity as one plain-text character", () => {
    expect(markRanges("a & b", [seg(2, 3)])).toBe('a <mark class="intraline">&</mark> b');
  });

  it("never decodes an entity even when wrapping around it", () => {
    const html = "&lt;script&gt;";
    // plain text: "<script>" (8 chars) — mark the whole thing.
    const out = markRanges(html, [seg(0, 8)]);
    expect(out).toBe('<mark class="intraline">&lt;script&gt;</mark>');
    expect(out).not.toContain("<script>");
  });

  it("supports multiple disjoint segments", () => {
    const out = markRanges("abcdefgh", [seg(0, 1), seg(4, 5), seg(7, 8)]);
    expect(out).toBe(
      '<mark class="intraline">a</mark>bcd<mark class="intraline">e</mark>fg<mark class="intraline">h</mark>',
    );
  });

  it("merges adjacent segments into one continuous mark with no gap", () => {
    const out = markRanges("abcdef", [seg(1, 3), seg(3, 5)]);
    expect(out).toBe('a<mark class="intraline">bcde</mark>f');
  });

  it("marks a segment reaching the very end of the text", () => {
    const out = markRanges("abc", [seg(1, 3)]);
    expect(out).toBe('a<mark class="intraline">bc</mark>');
  });

  it("marks a segment starting at position zero", () => {
    const out = markRanges("abc", [seg(0, 2)]);
    expect(out).toBe('<mark class="intraline">ab</mark>c');
  });

  it("respects a custom class name and bare <mark> when className is empty", () => {
    expect(markRanges("abc", [seg(0, 1)], "custom")).toBe('<mark class="custom">a</mark>bc');
    expect(markRanges('<span class="hl-keyword">const</span> x', [seg(0, 5)], "")).toBe(
      '<span class="hl-keyword"><mark>const</mark></span> x',
    );
  });

  it("handles numeric and hex character references as single units", () => {
    // "&#39;" is one apostrophe; "&#x27;" is also one apostrophe.
    const html = "it&#39;s &#x27;ok&#x27;";
    // plain text: it's 'ok' — mark just "'ok'" i.e. positions 5..9
    const out = markRanges(html, [seg(5, 9)]);
    expect(out).toBe('it&#39;s <mark class="intraline">&#x27;ok&#x27;</mark>');
  });

  it("does not split a self-closing/void tag", () => {
    const html = "a<br/>b";
    const out = markRanges(html, [seg(0, 2)]); // "ab" — the two text chars around <br/>
    expect(out).toBe('<mark class="intraline">a</mark><br/><mark class="intraline">b</mark>');
  });

  it("handles an unterminated tag without breaking prior marks", () => {
    expect(markRanges("ab<span", [seg(0, 2)])).toBe('<mark class="intraline">ab</mark><span');
  });

  describe("a segment starting exactly at a tag boundary", () => {
    // Reviewer-reported bug: opening the mark eagerly at the segment's start
    // offset, then immediately closing it again on hitting the tag right
    // after, produced an empty `<mark></mark>` followed by a second, truly
    // nested one — double-opened, invalid HTML. This is the common case in
    // practice: a changed WORD is very often also its own syntax `<span>`
    // (e.g. `true` → `false`, both keyword tokens), so the segment's start
    // lines up with the span's start.

    it("does not double-open when the segment starts right where a span starts (reviewer's exact repro)", () => {
      const html = 'foo<span class="hl-keyword">bar</span> baz';
      const out = markRanges(html, [seg(3, 6)]);
      expect(out).toBe('foo<span class="hl-keyword"><mark class="intraline">bar</mark></span> baz');
      // Exactly one open, one close — no empty `<mark></mark>` and no doubly
      // nested pair.
      expect(out.match(/<mark class="intraline">/g)).toHaveLength(1);
      expect(out.match(/<\/mark>/g)).toHaveLength(1);
    });

    it("does not double-open for a segment starting at a tag boundary mid-line", () => {
      const html = 'a=<span class="hl-attr">1</span>, b=<span class="hl-attr">2</span>;';
      // Plain text is "a=1, b=2;" (indices 0..9) — mark just the "2" at
      // index 7, whose start coincides exactly with the second span's
      // opening tag.
      const out = markRanges(html, [seg(7, 8)]);
      expect(out).toBe(
        'a=<span class="hl-attr">1</span>, b=<span class="hl-attr"><mark class="intraline">2</mark></span>;',
      );
      expect(out.match(/<mark class="intraline">/g)).toHaveLength(1);
      expect(out.match(/<\/mark>/g)).toHaveLength(1);
    });

    it("does not double-open for a segment starting at a tag boundary at position 0", () => {
      const html = '<span class="hl-keyword">abc</span>def';
      const out = markRanges(html, [seg(0, 3)]);
      expect(out).toBe('<span class="hl-keyword"><mark class="intraline">abc</mark></span>def');
      expect(out.match(/<mark class="intraline">/g)).toHaveLength(1);
      expect(out.match(/<\/mark>/g)).toHaveLength(1);
    });

    it("round-trips through the DOM as balanced markup with no empty marks", () => {
      const cases: Array<{ html: string; segments: Segment[] }> = [
        { html: 'foo<span class="hl-keyword">bar</span> baz', segments: [seg(3, 6)] },
        {
          html: 'a=<span class="hl-attr">1</span>, b=<span class="hl-attr">2</span>;',
          segments: [seg(7, 8)],
        },
        { html: '<span class="hl-keyword">abc</span>def', segments: [seg(0, 3)] },
        {
          html: '<span class="a">ab</span><span class="b">cd</span>',
          segments: [seg(1, 3)],
        },
      ];
      for (const { html, segments } of cases) {
        const out = markRanges(html, segments);
        const container = document.createElement("div");
        container.innerHTML = out;
        // A DOMParser/innerHTML round-trip silently "fixes" unbalanced
        // markup rather than erroring, so the real assertion is on the
        // parsed STRUCTURE: every mark actually contains text (never an
        // empty, pointless pair)…
        const marks = [...container.querySelectorAll("mark.intraline")];
        expect(marks.length).toBeGreaterThan(0);
        for (const mark of marks) expect(mark.textContent).not.toBe("");
        // …and re-serializing what the DOM parsed back out matches what we
        // produced, character for character — if the input had been
        // unbalanced (e.g. a stray extra `<mark>` the parser had to close
        // early), innerHTML would differ from `out` after the round-trip.
        expect(container.innerHTML).toBe(out);
      }
    });
  });
});

const decodeHtml = (fragment: string): string => {
  const el = document.createElement("div");
  el.innerHTML = fragment;
  return el.textContent ?? "";
};

describe("sliceHtml", () => {
  it("returns empty string for empty or reversed ranges", () => {
    const html = '<span class="hl-keyword">const</span> x = 1;';
    expect(sliceHtml(html, 0, 0)).toBe("");
    expect(sliceHtml(html, 5, 5)).toBe("");
    expect(sliceHtml(html, 5, 2)).toBe("");
    expect(sliceHtml("", 0, 5)).toBe("");
  });

  it("cuts prefix, moved, and suffix across span boundaries as balanced HTML", () => {
    // Plain text: 'const arr = [{ foo: 1 }];' (25 chars)
    const html =
      '<span class="hl-keyword">const</span> arr = [{ <span class="hl-attr">foo</span>: <span class="hl-attr">1</span> }];';
    const prefix = sliceHtml(html, 0, 12); // "const arr = "
    const moved = sliceHtml(html, 12, 23); // "[{ foo: 1 }"
    const suffix = sliceHtml(html, 23, 25); // "];"

    expect(prefix).toBe('<span class="hl-keyword">const</span> arr = ');
    expect(moved).toBe('[{ <span class="hl-attr">foo</span>: <span class="hl-attr">1</span> }');
    expect(suffix).toBe("];");
  });

  it("closes and re-opens a span when slicing mid-token without emitting empty spans", () => {
    // Plain text: '"hello world"' (13 chars)
    const html = '<span class="hl-string">"hello world"</span>';
    const prefix = sliceHtml(html, 0, 6); // '"hello'
    const moved = sliceHtml(html, 6, 12); // ' world'
    const suffix = sliceHtml(html, 12, 13); // '"'

    expect(prefix).toBe('<span class="hl-string">"hello</span>');
    expect(moved).toBe('<span class="hl-string"> world</span>');
    expect(suffix).toBe('<span class="hl-string">"</span>');
  });

  it("preserves nested spans across mid-span split boundaries", () => {
    const html = '<span class="hl-tag"><span class="hl-keyword">import</span> x</span>';
    expect(sliceHtml(html, 0, 3)).toBe(
      '<span class="hl-tag"><span class="hl-keyword">imp</span></span>',
    );
    expect(sliceHtml(html, 3, 6)).toBe(
      '<span class="hl-tag"><span class="hl-keyword">ort</span></span>',
    );
    expect(sliceHtml(html, 6, 8)).toBe('<span class="hl-tag"> x</span>');
  });

  it("counts HTML entities as one plain-text character and keeps them escaped", () => {
    // Plain text: 'a < b && c > \'d\'' (16 chars)
    const html = 'a &lt; b &amp;&amp; <span class="hl-string">&#39;d&#x27;</span>';
    // Plain text of html: "a < b && 'd'" (12 chars)
    const prefix = sliceHtml(html, 0, 3); // "a <"
    const moved = sliceHtml(html, 3, 10); // " b && '"
    const suffix = sliceHtml(html, 10, 12); // "d'"

    expect(prefix).toBe("a &lt;");
    expect(moved).toBe(' b &amp;&amp; <span class="hl-string">&#39;</span>');
    expect(suffix).toBe('<span class="hl-string">d&#x27;</span>');
    expect(decodeHtml(prefix) + decodeHtml(moved) + decodeHtml(suffix)).toBe("a < b && 'd'");
  });

  it("preserves void elements at internal, trailing, and image-only boundaries and quoted > attributes (Review Focus #1)", () => {
    // Trailing void element (at textPos === totalTextLength = 4) belongs to the last slice:
    expect(sliceHtml('<p>See <img src="x.png" alt="a > b"></p>', 0, 2)).toBe("<p>Se</p>");
    expect(sliceHtml('<p>See <img src="x.png" alt="a > b"></p>', 2, 4)).toBe(
      '<p>e <img src="x.png" alt="a > b"></p>',
    );
    // Internal boundary (at textPos = 1 < totalTextLength = 2) belongs to the following slice [1, 2):
    expect(sliceHtml('<p>A<img src="x.png">B</p>', 0, 1)).toBe("<p>A</p>");
    expect(sliceHtml('<p>A<img src="x.png">B</p>', 1, 2)).toBe('<p><img src="x.png">B</p>');
    // Leading void element (at textPos = 0 < totalTextLength = 9) belongs to [0, 4):
    expect(
      sliceHtml('<input class="task-list-item-checkbox" type="checkbox" disabled> Buy milk', 0, 4),
    ).toBe('<input class="task-list-item-checkbox" type="checkbox" disabled> Buy');
    // Image-only (zero-text, totalTextLength = 0) document emits on [0, 0):
    expect(sliceHtml('<p><img src="x.png"></p>', 0, 0)).toBe('<p><img src="x.png"></p>');
    // Quoted > inside attribute in markRanges:
    expect(
      markRanges('<a href="https://x.test" title="a > b">word</a>', [{ start: 0, end: 4 }]),
    ).toBe('<a href="https://x.test" title="a > b"><mark class="intraline">word</mark></a>');
  });
});
