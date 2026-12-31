import { describe, expect, it } from "vitest";

import {
  blockScope,
  chunkId,
  createBlockHeights,
  layoutKey,
  prefsKey,
  sectionId,
  withWidth,
  type LayoutPrefs,
} from "./blockHeights.ts";

const base: LayoutPrefs = {
  view: "unified",
  context: 3,
  hideWhitespace: false,
  wrap: true,
  commentsMode: "open",
  showCiAnnotations: true,
  showDependencyInsights: true,
  markdownDiffMode: "rendered",
  svgDiffMode: "rendered",
  mermaidDiffMode: "rendered",
  imageZoom: "fit",
  blameGutterOpen: false,
  pinRoom: 0,
  splitRatio: 50,
  width: 800,
};

describe("layoutKey", () => {
  it("produces the same key for the same prefs", () => {
    expect(layoutKey(base)).toBe(layoutKey({ ...base }));
  });

  it("keeps heights with and without room above the hunks apart", () => {
    const heights = createBlockHeights();
    heights.set("a", layoutKey(base), 100);
    expect(heights.get("a", layoutKey({ ...base, pinRoom: 5 }))).toBeUndefined();
    heights.set("a", layoutKey({ ...base, pinRoom: 5 }), 200);
    expect(heights.get("a", layoutKey({ ...base, pinRoom: 2 }))).toBeUndefined();
    expect(heights.get("a", layoutKey(base))).toBe(100);
  });

  it("invalidates when the view changes", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, view: "split" }));
  });

  it("invalidates when the context changes", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, context: 12 }));
  });

  it("invalidates when hideWhitespace changes", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, hideWhitespace: true }));
  });

  it("invalidates when wrap changes", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, wrap: false }));
  });

  it("invalidates when commentsMode changes", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, commentsMode: "collapsed" }));
  });

  it("invalidates when showCiAnnotations changes", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, showCiAnnotations: false }));
  });

  it("invalidates when showDependencyInsights changes", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, showDependencyInsights: false }));
  });

  it("invalidates when markdownDiffMode, svgDiffMode, mermaidDiffMode, or imageZoom changes", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, markdownDiffMode: "raw" }));
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, svgDiffMode: "raw" }));
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, mermaidDiffMode: "raw" }));
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, imageZoom: "2x" }));
  });

  it("invalidates when blameGutterOpen changes", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, blameGutterOpen: true }));
  });

  it("invalidates when the split ratio changes", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, splitRatio: 60 }));
  });

  it("invalidates when the width changes, even by one exact px", () => {
    expect(layoutKey(base)).not.toBe(layoutKey({ ...base, width: 801 }));
  });
});

describe("prefsKey and withWidth", () => {
  // The place keeper reads the pane's width when it records a height, and
  // readers read the same width when they look one up: one width quantity,
  // the pane's exact px, joined to the prefs in one place.
  it("a layout key is its prefs key at the pane's width", () => {
    const { width, ...prefs } = base;
    expect(withWidth(prefsKey(prefs), width)).toBe(layoutKey(base));
  });

  it("the prefs key leaves the width out", () => {
    const { width: _width, ...prefs } = base;
    expect(withWidth(prefsKey(prefs), 640)).toBe(layoutKey({ ...base, width: 640 }));
  });
});

describe("block identities", () => {
  // A file's diff is a different document in another scope, or after a
  // push: its heights must not carry over.
  it("differ by scope and by the scope's base and head", () => {
    const head = blockScope("head", "base", "aaa");
    const commit = blockScope("c0ffee", "c0ffee^", "c0ffee");
    const pushed = blockScope("head", "base", "bbb");
    // A rebase onto a new base changes what the diff is, even at one head.
    const rebased = blockScope("head", "newbase", "aaa");
    expect(sectionId(head, "a.ts")).not.toBe(sectionId(rebased, "a.ts"));
    expect(chunkId(head, "a.ts", "0-40")).not.toBe(chunkId(commit, "a.ts", "0-40"));
    expect(chunkId(head, "a.ts", "0-40")).not.toBe(chunkId(pushed, "a.ts", "0-40"));
    expect(sectionId(head, "a.ts")).not.toBe(sectionId(commit, "a.ts"));
    expect(sectionId(head, "a.ts")).not.toBe(sectionId(pushed, "a.ts"));
  });

  it("are stable for the same scope, head, file and span", () => {
    expect(chunkId(blockScope("head", "base", "aaa"), "a.ts", "0-40")).toBe(
      chunkId(blockScope("head", "base", "aaa"), "a.ts", "0-40"),
    );
    expect(sectionId(blockScope("head", "base", "aaa"), "a.ts")).not.toBe(
      chunkId(blockScope("head", "base", "aaa"), "a.ts", "0-40"),
    );
  });
});

describe("createBlockHeights", () => {
  it("has no height for an id it has never seen", () => {
    const heights = createBlockHeights();
    expect(heights.get("a", "L1")).toBeUndefined();
  });

  it("returns a height once set, for that exact id and layout", () => {
    const heights = createBlockHeights();
    heights.set("a", "L1", 120);
    expect(heights.get("a", "L1")).toBe(120);
  });

  it("reuses the same key: a second write at the same id and layout overwrites, not duplicates", () => {
    const heights = createBlockHeights();
    heights.set("a", "L1", 100);
    heights.set("a", "L1", 140);
    expect(heights.get("a", "L1")).toBe(140);
  });

  it("keys on the layout too: a height set at one layout is not returned at another", () => {
    const heights = createBlockHeights();
    heights.set("a", "L1", 120);
    expect(heights.get("a", "L2")).toBeUndefined();
  });

  it("keys on the id too: a height set for one block is not returned for another", () => {
    const heights = createBlockHeights();
    heights.set("a", "L1", 120);
    expect(heights.get("b", "L1")).toBeUndefined();
  });

  it("evicts the oldest entry once the bound (5,000) is exceeded", () => {
    const heights = createBlockHeights();
    for (let i = 0; i < 5000; i++) heights.set(`id${i}`, "L", i);
    expect(heights.get("id0", "L")).toBe(0);
    heights.set("id5000", "L", 5000);
    expect(heights.get("id0", "L")).toBeUndefined();
    expect(heights.get("id1", "L")).toBe(1);
    expect(heights.get("id5000", "L")).toBe(5000);
  });
});
