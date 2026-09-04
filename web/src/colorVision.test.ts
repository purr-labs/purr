import { beforeEach, describe, expect, it } from "vitest";

import {
  COLOR_VISION_STORAGE_KEY,
  initColorVision,
  setColorVisionPref,
  useColorVision,
} from "./colorVision.ts";
import { persistGlobal, readGlobal } from "./lib/uiState.ts";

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

  it("setColorVisionPref persists to the durable store, mirrors it, and reapplies the palette", () => {
    initColorVision();
    setColorVisionPref("colorblind");
    // The durable store is the truth; localStorage is only the pre-paint mirror.
    expect(readGlobal().colorVision).toBe("colorblind");
    expect(localStorage.getItem(COLOR_VISION_STORAGE_KEY)).toBe("colorblind");
    expect(useColorVision.getState().pref).toBe("colorblind");
    expect(document.documentElement.dataset.colorVision).toBe("colorblind");

    setColorVisionPref("default");
    expect(readGlobal().colorVision).toBe("default");
    expect(localStorage.getItem(COLOR_VISION_STORAGE_KEY)).toBe("default");
    expect(document.documentElement.dataset.colorVision).toBe("default");
  });

  it("the durable store outranks the localStorage mirror", () => {
    // What a relaunch on a new port looks like once the mirror is stale: the
    // server knows the real pref, the browser's copy is from another origin.
    localStorage.setItem(COLOR_VISION_STORAGE_KEY, "default");
    persistGlobal({ colorVision: "colorblind" });
    initColorVision();
    expect(useColorVision.getState().pref).toBe("colorblind");
    expect(document.documentElement.dataset.colorVision).toBe("colorblind");
  });

  it("re-mirrors the stored pref at boot, so the NEXT load paints it before first paint", () => {
    // A relaunch on a fresh origin: the store has the pref, localStorage is empty.
    persistGlobal({ colorVision: "colorblind" });
    initColorVision();
    expect(localStorage.getItem(COLOR_VISION_STORAGE_KEY)).toBe("colorblind");
  });
});
