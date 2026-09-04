import { beforeEach, describe, expect, it, vi } from "vitest";

import { mirror, readStored } from "./prepaintMirror.ts";

const KEY = "purr.test-mirror";

/** A minimal two-value pref, just to exercise the guard. */
type FakePref = "a" | "b";
const isFakePref = (value: string): value is FakePref => value === "a" || value === "b";

describe("prepaintMirror", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  describe("mirror", () => {
    it("writes the value under the key", () => {
      mirror(KEY, "a");
      expect(localStorage.getItem(KEY)).toBe("a");
    });

    it("skips the write when the stored value is already unchanged", () => {
      localStorage.setItem(KEY, "a");
      const setItem = vi.spyOn(Storage.prototype, "setItem");
      mirror(KEY, "a");
      expect(setItem).not.toHaveBeenCalled();
      setItem.mockRestore();
    });

    it("overwrites when the stored value differs", () => {
      localStorage.setItem(KEY, "a");
      mirror(KEY, "b");
      expect(localStorage.getItem(KEY)).toBe("b");
    });

    it("swallows a throwing setItem — a blocked/full localStorage costs a flash, nothing else", () => {
      const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("quota exceeded");
      });
      expect(() => mirror(KEY, "a")).not.toThrow();
      setItem.mockRestore();
    });
  });

  describe("readStored", () => {
    it("the store value wins over the mirror", () => {
      localStorage.setItem(KEY, "b");
      expect(readStored("a", KEY, isFakePref, "b")).toBe("a");
    });

    it("falls through to the mirror when the store is empty and the mirror passes the guard", () => {
      localStorage.setItem(KEY, "b");
      expect(readStored(undefined, KEY, isFakePref, "a")).toBe("b");
    });

    it("falls back when the mirror fails the guard", () => {
      localStorage.setItem(KEY, "garbage");
      expect(readStored(undefined, KEY, isFakePref, "a")).toBe("a");
    });

    it("falls back when the mirror is absent", () => {
      expect(readStored(undefined, KEY, isFakePref, "a")).toBe("a");
    });

    it("falls back when localStorage.getItem throws", () => {
      const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      expect(readStored(undefined, KEY, isFakePref, "a")).toBe("a");
      getItem.mockRestore();
    });

    it("falls back when localStorage itself is missing", () => {
      vi.stubGlobal("localStorage", undefined);
      expect(readStored(undefined, KEY, isFakePref, "a")).toBe("a");
      vi.unstubAllGlobals();
    });
  });
});
