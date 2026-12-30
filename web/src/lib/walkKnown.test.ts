import { describe, expect, it } from "vitest";

import { knownOf, parseKnown, withKnown, type KnownEnd } from "./walkKnown.ts";

const ONE = { id: "c1", usedAt: 3 };

describe("how walkthroughs ended that the reader knows of", () => {
  it("is of one asking: one that was gone on with since is not known", () => {
    const known = withKnown([], ONE, false);
    expect(knownOf(known, ONE)).not.toBeNull();
    expect(knownOf(known, { ...ONE, usedAt: 4 })).toBeNull();
    expect(knownOf(known, { ...ONE, id: "c2" })).toBeNull();
  });

  it("is said once, and stays empty once it was let go", () => {
    const closed = withKnown([], ONE, false);
    expect(withKnown(closed, ONE, false)).toBe(closed);
    const letGo = withKnown(closed, ONE, true);
    expect(letGo).toHaveLength(1);
    expect(knownOf(letGo, ONE)?.isEmpty).toBe(true);
    expect(withKnown(letGo, ONE, false)).toBe(letGo);
  });

  it("keeps the last fifty", () => {
    let known: readonly KnownEnd[] = [];
    for (let usedAt = 0; usedAt < 60; usedAt++) known = withKnown(known, { id: "c", usedAt }, true);
    expect(known).toHaveLength(50);
    expect(knownOf(known, { id: "c", usedAt: 59 })).not.toBeNull();
  });

  it("is read back without what is not of this form", () => {
    const known = withKnown([], ONE, true);
    expect(parseKnown([...known, null, "3:c1", { end: 3, isEmpty: true }, { end: "x" }])).toEqual(
      known,
    );
    expect(parseKnown({})).toBeUndefined();
    expect(parseKnown(undefined)).toBeUndefined();
  });
});
