import { describe, expect, it } from "vitest";

import { makeThread } from "../test/fixtures.tsx";
import {
  isCommentsMode,
  isThreadCollapsed,
  pruneCollapseOverrides,
  type CommentsMode,
} from "./threadCollapse.ts";

const open = makeThread({ id: "T_OPEN" });
const resolved = makeThread({ id: "T_RESOLVED", isResolved: true });

describe("isThreadCollapsed", () => {
  it("open mode folds resolved threads only", () => {
    expect(isThreadCollapsed(open, "open", {})).toBe(false);
    expect(isThreadCollapsed(resolved, "open", {})).toBe(true);
  });

  it("collapsed mode folds every thread", () => {
    expect(isThreadCollapsed(open, "collapsed", {})).toBe(true);
    expect(isThreadCollapsed(resolved, "collapsed", {})).toBe(true);
  });

  it("a thread's own override wins over every mode", () => {
    const modes: CommentsMode[] = ["open", "collapsed"];
    for (const mode of modes) {
      for (const thread of [open, resolved]) {
        expect(isThreadCollapsed(thread, mode, { [thread.id]: true })).toBe(true);
        expect(isThreadCollapsed(thread, mode, { [thread.id]: false })).toBe(false);
      }
    }
  });

  it("another thread's override does not apply", () => {
    expect(isThreadCollapsed(open, "open", { T_OTHER: true })).toBe(false);
  });
});

describe("pruneCollapseOverrides", () => {
  it("drops overrides for threads no longer in the review", () => {
    expect(pruneCollapseOverrides({ A: true, B: false, C: true }, ["A", "C"])).toEqual({
      A: true,
      C: true,
    });
  });

  it("returns the same object when nothing is dropped, so the store sees no change", () => {
    const overrides = { A: true };
    expect(pruneCollapseOverrides(overrides, ["A", "B"])).toBe(overrides);
  });
});

describe("isCommentsMode", () => {
  it("accepts the two modes only", () => {
    expect(["open", "collapsed"].every(isCommentsMode)).toBe(true);
    expect(isCommentsMode("expanded")).toBe(false);
    expect(isCommentsMode("hidden")).toBe(false);
    expect(isCommentsMode(1)).toBe(false);
  });
});
