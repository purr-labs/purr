import { beforeEach, describe, expect, it } from "vitest";

import {
  INTRALINE_STYLE_STORAGE_KEY,
  initIntralineStyle,
  setIntralineStylePref,
  useIntralineStyle,
} from "./intralineStyle.ts";
import { persistGlobal, readGlobal } from "./lib/uiState.ts";

describe("intralineStyle", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-intraline");
  });

  it("defaults to 'background' and applies data-intraline when nothing is stored", () => {
    initIntralineStyle();
    expect(useIntralineStyle.getState()).toEqual({ pref: "background" });
    expect(document.documentElement.dataset.intraline).toBe("background");
  });

  it("resolves a stored 'outline' pref and applies data-intraline", () => {
    localStorage.setItem(INTRALINE_STYLE_STORAGE_KEY, "outline");
    initIntralineStyle();
    expect(useIntralineStyle.getState()).toEqual({ pref: "outline" });
    expect(document.documentElement.dataset.intraline).toBe("outline");
  });

  it("falls back to 'background' for a stored value that isn't a valid pref", () => {
    localStorage.setItem(INTRALINE_STYLE_STORAGE_KEY, "garbage");
    initIntralineStyle();
    expect(useIntralineStyle.getState().pref).toBe("background");
    expect(document.documentElement.dataset.intraline).toBe("background");
  });

  it("setIntralineStylePref persists to the durable store, mirrors it, and reapplies the style", () => {
    initIntralineStyle();
    setIntralineStylePref("outline");
    expect(readGlobal().intralineStyle).toBe("outline");
    expect(localStorage.getItem(INTRALINE_STYLE_STORAGE_KEY)).toBe("outline");
    expect(useIntralineStyle.getState().pref).toBe("outline");
    expect(document.documentElement.dataset.intraline).toBe("outline");

    setIntralineStylePref("background");
    expect(readGlobal().intralineStyle).toBe("background");
    expect(localStorage.getItem(INTRALINE_STYLE_STORAGE_KEY)).toBe("background");
    expect(document.documentElement.dataset.intraline).toBe("background");
  });

  it("the durable store outranks the localStorage mirror", () => {
    localStorage.setItem(INTRALINE_STYLE_STORAGE_KEY, "background");
    persistGlobal({ intralineStyle: "outline" });
    initIntralineStyle();
    expect(useIntralineStyle.getState().pref).toBe("outline");
    expect(document.documentElement.dataset.intraline).toBe("outline");
  });

  it("re-mirrors the stored pref at boot, so the NEXT load paints it before first paint", () => {
    persistGlobal({ intralineStyle: "outline" });
    initIntralineStyle();
    expect(localStorage.getItem(INTRALINE_STYLE_STORAGE_KEY)).toBe("outline");
  });
});
