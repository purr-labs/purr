import { describe, expect, it } from "vitest";

import { isMiddleClick, isSplitClick } from "./clicks.ts";

const plain = { ctrlKey: false, metaKey: false, button: 0 };

describe("isSplitClick", () => {
  it("is false for a plain left click", () => {
    expect(isSplitClick(plain)).toBe(false);
  });

  it("is true for a ctrl-click", () => {
    expect(isSplitClick({ ...plain, ctrlKey: true })).toBe(true);
  });

  it("is true for a ⌘-click", () => {
    expect(isSplitClick({ ...plain, metaKey: true })).toBe(true);
  });

  it("is false for a middle-click (button 1), even with no modifier held — that's isMiddleClick's job, checked on auxclick, not click", () => {
    expect(isSplitClick({ ...plain, button: 1 })).toBe(false);
  });

  it("is false for a right-click (button 2) with no modifier", () => {
    expect(isSplitClick({ ...plain, button: 2 })).toBe(false);
  });

  it("is false for a ctrl+right-click (button 2, ctrlKey) — macOS's secondary-click gesture, which must only open the context menu", () => {
    expect(isSplitClick({ ...plain, button: 2, ctrlKey: true })).toBe(false);
  });

  it("is false for a ⌘+right-click (button 2, metaKey)", () => {
    expect(isSplitClick({ ...plain, button: 2, metaKey: true })).toBe(false);
  });
});

describe("isMiddleClick", () => {
  it("is false for a plain left click", () => {
    expect(isMiddleClick(plain)).toBe(false);
  });

  it("is true for a middle click", () => {
    expect(isMiddleClick({ ...plain, button: 1 })).toBe(true);
  });

  it("is true for a middle click even with a modifier held", () => {
    expect(isMiddleClick({ ...plain, button: 1, ctrlKey: true })).toBe(true);
  });

  it("is false for a right-click (button 2), modified or not — auxclick fires for it too, and it must only open the context menu", () => {
    expect(isMiddleClick({ ...plain, button: 2 })).toBe(false);
    expect(isMiddleClick({ ...plain, button: 2, ctrlKey: true })).toBe(false);
  });
});
