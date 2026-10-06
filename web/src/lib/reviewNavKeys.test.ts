import { describe, expect, it } from "vitest";

import { reviewNavKey, type ReviewNavKeyState } from "./reviewNavKeys.ts";

const open: ReviewNavKeyState = {
  activeModal: null,
  searchPanelOpen: false,
  hasPr: true,
  inCommitTab: false,
  activePanelKind: "diff",
};
const press = (
  key: string,
  over: Partial<{ defaultPrevented: boolean; isComposing: boolean }> = {},
) => ({
  key,
  defaultPrevented: false,
  isComposing: false,
  ...over,
});

describe("reviewNavKey", () => {
  it("names the four commands", () => {
    expect(reviewNavKey(press("n"), null, open)).toBe("next");
    expect(reviewNavKey(press("p"), null, open)).toBe("prev");
    expect(reviewNavKey(press("g"), null, open)).toBe("back");
    expect(reviewNavKey(press("G"), null, open)).toBe("forward");
    expect(reviewNavKey(press("N"), null, open)).toBeNull();
    expect(reviewNavKey(press("j"), null, open)).toBeNull();
  });

  it("leaves a handled or composing key alone", () => {
    expect(reviewNavKey(press("n", { defaultPrevented: true }), null, open)).toBeNull();
    expect(reviewNavKey(press("n", { isComposing: true }), null, open)).toBeNull();
  });

  it("is off under a modal or the search panel, with no PR, in a commit tab, and outside a diff panel", () => {
    expect(reviewNavKey(press("n"), null, { ...open, activeModal: "help" })).toBeNull();
    expect(reviewNavKey(press("n"), null, { ...open, searchPanelOpen: true })).toBeNull();
    expect(reviewNavKey(press("n"), null, { ...open, hasPr: false })).toBeNull();
    expect(reviewNavKey(press("g"), null, { ...open, inCommitTab: true })).toBeNull();
    expect(reviewNavKey(press("g"), null, { ...open, activePanelKind: "blob" })).toBeNull();
  });

  it("leaves n and p to the inbox, buttons included, while g and G still act there", () => {
    const inbox = document.createElement("div");
    inbox.dataset.inboxPanel = "";
    const button = document.createElement("button");
    inbox.append(button);
    expect(reviewNavKey(press("n"), inbox, open)).toBeNull();
    expect(reviewNavKey(press("p"), button, open)).toBeNull();
    expect(reviewNavKey(press("g"), button, open)).toBe("back");
    expect(reviewNavKey(press("G"), inbox, open)).toBe("forward");
  });
});
