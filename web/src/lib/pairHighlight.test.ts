import { escapeHtml } from "@purr/highlight";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as intralineModule from "./intraline.ts";
import { clearPairHtmlCacheForTests, markedLineHtml, renderPairHtml } from "./pairHighlight.ts";

beforeEach(() => clearPairHtmlCacheForTests());
afterEach(() => vi.restoreAllMocks());

describe("renderPairHtml", () => {
  it("returns highlighted + marked HTML for both sides of a pair", () => {
    const { oldHtml, newHtml } = renderPairHtml(
      "foo(a b)",
      "foo(a, b)",
      escapeHtml("foo(a b)"),
      escapeHtml("foo(a, b)"),
    );
    expect(oldHtml).toBe("foo(a b)");
    expect(newHtml).toBe('foo(a<mark class="intraline">,</mark> b)');
  });

  it("an unchanged pair (a split-view context row) passes its HTML through without touching the memo", () => {
    // A changed pair, then far more identical pairs than the memo holds: a
    // Full-context split view renders one per context row. They must not
    // evict the changed pairs the memo exists for.
    const changed = renderPairHtml("const x = 1;", "const x = 2;", "const x = 1;", "const x = 2;");
    for (let line = 0; line < 3000; line++) {
      const text = `context line ${line}`;
      const pair = renderPairHtml(text, text, `<b>${text}</b>`, `<i>${text}</i>`);
      expect(pair).toEqual({ oldHtml: `<b>${text}</b>`, newHtml: `<i>${text}</i>` });
    }
    expect(renderPairHtml("const x = 1;", "const x = 2;", "const x = 1;", "const x = 2;")).toBe(
      changed,
    );
  });

  it("computes the pair only once across repeated calls with the same inputs (cache hit)", () => {
    const intralineSpy = vi.spyOn(intralineModule, "computeIntraline");

    renderPairHtml("foo(a b)", "foo(a, b)", "foo(a b)", "foo(a, b)");
    renderPairHtml("foo(a b)", "foo(a, b)", "foo(a b)", "foo(a, b)");
    renderPairHtml("foo(a b)", "foo(a, b)", "foo(a b)", "foo(a, b)");

    expect(intralineSpy).toHaveBeenCalledTimes(1);
  });

  it("treats unified's del-row lookup and add-row lookup of the same pair as the same cache entry", () => {
    const intralineSpy = vi.spyOn(intralineModule, "computeIntraline");
    const oldBase = '<span class="hljs-keyword">const</span> x = 1;';
    const newBase = '<span class="hljs-keyword">const</span> x = 2;';
    const fromDelRow = renderPairHtml("const x = 1;", "const x = 2;", oldBase, newBase);
    const fromAddRow = renderPairHtml("const x = 1;", "const x = 2;", oldBase, newBase);
    expect(fromDelRow).toBe(fromAddRow);
    expect(intralineSpy).toHaveBeenCalledTimes(1);
  });

  it("does not collide keys across different (oldText, newText) splits that would share a naive delimiter", () => {
    const first = renderPairHtml("a b", "c", "a b", "c");
    const second = renderPairHtml("a", "b c", "a", "b c");
    expect(first).not.toEqual(second);
  });

  it("keys separately per base even for identical text", () => {
    const asHighlighted = renderPairHtml(
      "true",
      "false",
      '<span class="hljs-literal">true</span>',
      '<span class="hljs-literal">false</span>',
    );
    const asPlain = renderPairHtml("true", "false", "true", "false");
    expect(asHighlighted).not.toEqual(asPlain);
  });

  it("evicts the oldest entry once the cache is full", () => {
    for (let i = 0; i < 2005; i += 1) renderPairHtml(`old${i}`, `new${i}`, `old${i}`, `new${i}`);
    const intralineSpy = vi.spyOn(intralineModule, "computeIntraline");
    renderPairHtml("old0", "new0", "old0", "new0");
    expect(intralineSpy).toHaveBeenCalledTimes(1);
  });
});

describe("markedLineHtml", () => {
  it("returns the base HTML when the line has no marks", () => {
    expect(markedLineHtml("<b>x</b>", undefined)).toBe("<b>x</b>");
    expect(markedLineHtml("<b>x</b>", [])).toBe("<b>x</b>");
  });

  it("wraps the marked text", () => {
    expect(markedLineHtml("foo(a, b)", [{ start: 5, end: 6 }])).toBe(
      'foo(a<mark class="intraline">,</mark> b)',
    );
  });

  it("re-marks when the base HTML changes (highlighting arrived)", () => {
    const segments = [{ start: 0, end: 3 }];
    expect(markedLineHtml("foo", segments)).toBe('<mark class="intraline">foo</mark>');
    expect(markedLineHtml('<span class="k">foo</span>', segments)).toBe(
      '<span class="k"><mark class="intraline">foo</mark></span>',
    );
  });
});
