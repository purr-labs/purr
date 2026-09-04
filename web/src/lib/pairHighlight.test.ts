import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as highlightModule from "../highlight.ts";
import * as intralineModule from "./intraline.ts";
import { clearPairHtmlCacheForTests, renderPairHtml } from "./pairHighlight.ts";

beforeEach(() => clearPairHtmlCacheForTests());
afterEach(() => vi.restoreAllMocks());

describe("renderPairHtml", () => {
  it("returns highlighted + marked HTML for both sides of a pair", () => {
    const { oldHtml, newHtml } = renderPairHtml("foo(a b)", "foo(a, b)", null);
    expect(oldHtml).toBe("foo(a b)");
    expect(newHtml).toBe('foo(a<mark class="intraline">,</mark> b)');
  });

  it("computes the pair only once across repeated calls with the same inputs (cache hit)", () => {
    const intralineSpy = vi.spyOn(intralineModule, "computeIntraline");
    const highlightSpy = vi.spyOn(highlightModule, "highlight");

    renderPairHtml("foo(a b)", "foo(a, b)", "typescript");
    renderPairHtml("foo(a b)", "foo(a, b)", "typescript");
    renderPairHtml("foo(a b)", "foo(a, b)", "typescript");

    expect(intralineSpy).toHaveBeenCalledTimes(1);
    // Once per side, on the first call only — the two later calls are pure
    // cache hits and never touch hljs again.
    expect(highlightSpy).toHaveBeenCalledTimes(2);
  });

  it("treats unified's del-row lookup and add-row lookup of the same pair as the same cache entry", () => {
    const intralineSpy = vi.spyOn(intralineModule, "computeIntraline");
    // UnifiedRows looks the pair up once from the del row (wanting
    // oldHtml) and once from the add row (wanting newHtml) — both calls
    // pass the same (oldText, newText, language) triple.
    const fromDelRow = renderPairHtml("const x = 1;", "const x = 2;", "typescript");
    const fromAddRow = renderPairHtml("const x = 1;", "const x = 2;", "typescript");
    expect(fromDelRow).toBe(fromAddRow);
    expect(intralineSpy).toHaveBeenCalledTimes(1);
  });

  it("does not collide keys across different (oldText, newText) splits that would share a naive delimiter", () => {
    // With a plain space (or any other printable) delimiter, ("a b", "c")
    // and ("a", "b c") would join to the same string. The NUL delimiter
    // must keep them distinct.
    const first = renderPairHtml("a b", "c", null);
    const second = renderPairHtml("a", "b c", null);
    expect(first).not.toEqual(second);
  });

  it("keys separately per language even for identical text", () => {
    const asTs = renderPairHtml("true", "false", "typescript");
    const asPlain = renderPairHtml("true", "false", null);
    // Only plain text has no hljs spans; a different language could tokenize
    // differently, so the cache must not conflate the two.
    expect(asTs).not.toEqual(asPlain);
  });

  it("evicts the oldest entry once the cache is full", () => {
    // Fill well past a small window to be sure any bookkeeping wraps
    // correctly, without hardcoding the exact configured capacity — depend
    // only on "eviction happens eventually, oldest-first."
    for (let i = 0; i < 2005; i += 1) renderPairHtml(`old${i}`, `new${i}`, null);
    const intralineSpy = vi.spyOn(intralineModule, "computeIntraline");
    // The very first entry inserted should have been evicted by now — a
    // fresh lookup for it recomputes rather than hitting a stale cache slot.
    renderPairHtml("old0", "new0", null);
    expect(intralineSpy).toHaveBeenCalledTimes(1);
  });
});
