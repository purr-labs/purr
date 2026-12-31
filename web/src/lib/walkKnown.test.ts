import { describe, expect, it } from "vitest";

import { isClosed, parseClosed, withClosed } from "./walkKnown.ts";

const ONE = { id: "c1", turn: "t1" };

describe("what a reader closed of what they were told of walkthroughs", () => {
  it("is of one turn, and no other of that conversation", () => {
    const closed = withClosed([], ONE, "ended");
    expect(isClosed(closed, ONE, "ended")).toBe(true);
    expect(isClosed(closed, { ...ONE, turn: "t2" }, "ended")).toBe(false);
    expect(isClosed(closed, { ...ONE, id: "c2" }, "ended")).toBe(false);
  });

  it("says nothing of how it ended when only its first stop was told", () => {
    const ready = withClosed([], ONE, "ready");
    expect(isClosed(ready, ONE, "ready")).toBe(true);
    expect(isClosed(ready, ONE, "ended")).toBe(false);
    const ended = withClosed(ready, ONE, "ended");
    expect(isClosed(ended, ONE, "ended")).toBe(true);
    expect(isClosed(withClosed([], ONE, "ended"), ONE, "ready")).toBe(true);
    expect(withClosed(ended, ONE, "ended")).toBe(ended);
  });

  it("keeps the last fifty", () => {
    let closed: readonly string[] = [];
    for (let nth = 0; nth < 60; nth++) {
      closed = withClosed(closed, { id: "c", turn: String(nth) }, "ended");
    }
    expect(closed).toHaveLength(50);
    expect(isClosed(closed, { id: "c", turn: "59" }, "ended")).toBe(true);
  });

  it("is read back without what is not of this form", () => {
    const closed = withClosed([], ONE, "ended");
    expect(parseClosed([...closed, null, { end: "3:c1", isEmpty: true }])).toEqual(closed);
    expect(parseClosed({})).toBeUndefined();
    expect(parseClosed(undefined)).toBeUndefined();
  });
});
