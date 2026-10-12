import { describe, expect, it } from "vitest";

import type { VisibleAnchor } from "./panels.ts";
import { publishReaderAnchor, readerAnchor } from "./readerAnchors.ts";

describe("readerAnchors", () => {
  it("publishes, reads, and withdraws a reader anchor", () => {
    expect(readerAnchor("panel-1")).toBeNull();

    const anchor: VisibleAnchor = {
      key: "R:42",
      sectionPath: "src/foo.ts",
      offsetTop: 10,
    };

    const withdraw = publishReaderAnchor("panel-1", () => anchor);
    expect(readerAnchor("panel-1")).toEqual(anchor);

    withdraw();
    expect(readerAnchor("panel-1")).toBeNull();
  });

  it("returns null when the published getter returns null", () => {
    const withdraw = publishReaderAnchor("panel-1", () => null);
    expect(readerAnchor("panel-1")).toBeNull();
    withdraw();
  });

  it("withdrawing an overwritten getter does not remove the newer one", () => {
    const anchor1: VisibleAnchor = {
      key: "L:1",
      sectionPath: "src/1.ts",
      offsetTop: 0,
    };
    const anchor2: VisibleAnchor = {
      key: "R:2",
      sectionPath: "src/2.ts",
      offsetTop: 0,
    };

    const withdraw1 = publishReaderAnchor("panel-1", () => anchor1);
    const withdraw2 = publishReaderAnchor("panel-1", () => anchor2);

    expect(readerAnchor("panel-1")).toEqual(anchor2);

    withdraw1();
    expect(readerAnchor("panel-1")).toEqual(anchor2);

    withdraw2();
    expect(readerAnchor("panel-1")).toBeNull();
  });
});
