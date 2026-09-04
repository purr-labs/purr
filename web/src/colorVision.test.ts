import { beforeEach, describe, expect, it } from "vitest";

import {
  COLOR_VISION_STORAGE_KEY,
  initColorVision,
  setColorVisionPref,
  useColorVision,
} from "./colorVision.ts";

describe("colorVision", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-color-vision");
  });

  it("defaults to 'default' and applies data-color-vision when nothing is stored", () => {
    initColorVision();
    expect(useColorVision.getState()).toEqual({ pref: "default" });
    expect(document.documentElement.dataset.colorVision).toBe("default");
  });

  it("resolves a stored 'colorblind' pref and applies data-color-vision", () => {
    localStorage.setItem(COLOR_VISION_STORAGE_KEY, "colorblind");
    initColorVision();
    expect(useColorVision.getState()).toEqual({ pref: "colorblind" });
    expect(document.documentElement.dataset.colorVision).toBe("colorblind");
  });

  it("falls back to 'default' for a stored value that isn't a valid pref", () => {
    localStorage.setItem(COLOR_VISION_STORAGE_KEY, "garbage");
    initColorVision();
    expect(useColorVision.getState().pref).toBe("default");
  });

  it("setColorVisionPref persists the choice and reapplies data-color-vision", () => {
    initColorVision();
    setColorVisionPref("colorblind");
    expect(localStorage.getItem(COLOR_VISION_STORAGE_KEY)).toBe("colorblind");
    expect(useColorVision.getState().pref).toBe("colorblind");
    expect(document.documentElement.dataset.colorVision).toBe("colorblind");

    setColorVisionPref("default");
    expect(localStorage.getItem(COLOR_VISION_STORAGE_KEY)).toBe("default");
    expect(document.documentElement.dataset.colorVision).toBe("default");
  });
});
