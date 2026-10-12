import { afterEach, describe, expect, it } from "vitest";
import {
  clearFindTail,
  closeFindTail,
  noteSplitStrip,
  onSplitStrip,
  registerFindPane,
} from "./findGeometry.ts";

const noop = (): void => {};

const pane = (padding: number, scrollTop: number) => {
  const el = document.createElement("div");
  const doc = document.createElement("div");
  el.appendChild(doc);
  Object.defineProperty(el, "scrollTop", { value: scrollTop, configurable: true });
  doc.style.paddingBottom = `${padding}px`;
  return { el, doc };
};

describe("tail lifecycle", () => {
  let off = noop;
  afterEach(() => off());

  it("close copies the padding in effect, whatever the scroll position", () => {
    for (const scrollTop of [1900, 0]) {
      const { el, doc } = pane(290, scrollTop);
      off = registerFindPane("p", () => ({ pane: el, doc }));
      closeFindTail("p");
      expect(el.style.getPropertyValue("--find-tail")).toBe("290px");
      off();
    }
  });

  it("clear removes the tail", () => {
    const { el, doc } = pane(290, 1900);
    off = registerFindPane("p", () => ({ pane: el, doc }));
    closeFindTail("p");
    clearFindTail("p");
    expect(el.style.getPropertyValue("--find-tail")).toBe("");
  });
});

describe("split strip notices", () => {
  it("notifies listeners and unregisters cleanly", () => {
    let calls = 0;
    const unsub = onSplitStrip(() => {
      calls++;
    });
    noteSplitStrip();
    expect(calls).toBe(1);
    unsub();
    noteSplitStrip();
    expect(calls).toBe(1);
  });
});
