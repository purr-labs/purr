import { describe, expect, it } from "vitest";

import {
  DISPLAY_PREF_NAMES,
  displayPrefsChange,
  displayPrefsKey,
  type DisplayPrefs,
} from "./displayPrefs.ts";
import { LAYOUT_CORRECTION_MS } from "./readerPlace.ts";
import { CONTEXT_CORRECTION_MS } from "./useReaderPlace.ts";

const base: DisplayPrefs = {
  context: 3,
  view: "split",
  wrap: true,
  hideWhitespace: false,
  commentsMode: "open",
  showCiAnnotations: true,
  showDependencyInsights: true,
  markdownDiffMode: "rendered",
  svgDiffMode: "rendered",
  mermaidDiffMode: "rendered",
  imageZoom: "fit",
  pinOpeningLines: true,
};

/** `base` with one preference moved to a different value. */
const flipped = (name: keyof DisplayPrefs): DisplayPrefs => {
  switch (name) {
    case "context":
      return { ...base, context: 12 };
    case "view":
      return { ...base, view: "unified" };
    case "wrap":
      return { ...base, wrap: false };
    case "hideWhitespace":
      return { ...base, hideWhitespace: true };
    case "commentsMode":
      return { ...base, commentsMode: "collapsed" };
    case "showCiAnnotations":
      return { ...base, showCiAnnotations: false };
    case "showDependencyInsights":
      return { ...base, showDependencyInsights: false };
    case "markdownDiffMode":
      return { ...base, markdownDiffMode: "raw" };
    case "svgDiffMode":
      return { ...base, svgDiffMode: "raw" };
    case "mermaidDiffMode":
      return { ...base, mermaidDiffMode: "raw" };
    case "imageZoom":
      return { ...base, imageZoom: "2x" };
    case "pinOpeningLines":
      return { ...base, pinOpeningLines: false };
    default: {
      const unhandled: never = name;
      throw new Error(`no flip for ${String(unhandled)}`);
    }
  }
};

describe("display preferences", () => {
  it("no change is no change", () => {
    expect(displayPrefsChange(base, { ...base })).toBeNull();
  });

  it.each(DISPLAY_PREF_NAMES)(
    "a change to %s is a change, and moves the scroll-memory key",
    (name) => {
      expect(displayPrefsChange(base, flipped(name))).not.toBeNull();
      expect(displayPrefsKey(flipped(name))).not.toBe(displayPrefsKey(base));
    },
  );

  it("context and whitespace refetch their rows, on the long window", () => {
    for (const name of ["context", "hideWhitespace"] as const) {
      expect(displayPrefsChange(base, flipped(name))).toEqual({
        windowMs: CONTEXT_CORRECTION_MS,
        refetches: true,
      });
    }
  });

  it("a view switch rebuilds the table, whose rows keep arriving: the long window", () => {
    expect(displayPrefsChange(base, flipped("view"))).toEqual({
      windowMs: CONTEXT_CORRECTION_MS,
      refetches: false,
    });
  });

  it("wrap, collapse-all, image zoom, and rendered/raw toggles re-lay out at once: the short window", () => {
    for (const name of [
      "wrap",
      "commentsMode",
      "markdownDiffMode",
      "svgDiffMode",
      "mermaidDiffMode",
      "imageZoom",
      "pinOpeningLines",
    ] as const) {
      expect(displayPrefsChange(base, flipped(name))).toEqual({
        windowMs: LAYOUT_CORRECTION_MS,
        refetches: false,
      });
    }
  });

  it("showing CI annotations waits on line maps; hiding them re-lays out at once", () => {
    const hidden = { ...base, showCiAnnotations: false };
    expect(displayPrefsChange(hidden, base)?.windowMs).toBe(CONTEXT_CORRECTION_MS);
    expect(displayPrefsChange(base, hidden)?.windowMs).toBe(LAYOUT_CORRECTION_MS);
  });

  it("showing dependency insights arrives; hiding them re-lays out at once", () => {
    expect(DISPLAY_PREF_NAMES).toContain("showDependencyInsights");
    const hidden = { ...base, showDependencyInsights: false };
    expect(displayPrefsChange(hidden, base)?.windowMs).toBe(CONTEXT_CORRECTION_MS);
    expect(displayPrefsChange(base, hidden)?.windowMs).toBe(LAYOUT_CORRECTION_MS);
  });

  it("several changes at once take the longest window, and refetch if any does", () => {
    expect(displayPrefsChange(base, { ...base, wrap: false, context: 12 })).toEqual({
      windowMs: CONTEXT_CORRECTION_MS,
      refetches: true,
    });
  });
});
