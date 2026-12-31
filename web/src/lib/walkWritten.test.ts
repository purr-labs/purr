import { describe, expect, it } from "vitest";

import { makeWalkthrough, walkFile, walkPart, walkStop } from "../test/walkFixtures.ts";
import { writtenOf } from "./walkWritten.ts";

const story = walkPart("p1", [
  walkStop("one", [walkFile("src/a.ts", [[1, 3]], [[1, 2]])]),
  walkStop("two", [walkFile("src/b.ts", [[10, 10]])]),
]);

describe("how much of a walkthrough is written", () => {
  it("counts its stops and the lines they have, of all that need one", () => {
    const last = [walkStop("left", [walkFile("src/c.ts", [[1, 6]])], { kind: "unplaced" })];
    expect(writtenOf(makeWalkthrough([story], { last }))).toEqual({ stops: 2, percent: 50 });
  });

  it("leaves out what purr sets aside by its own rules", () => {
    const last = [walkStop("rest", [walkFile("bun.lock", [[1, 900]])], { kind: "rest" })];
    expect(writtenOf(makeWalkthrough([story], { last }))).toEqual({ stops: 2, percent: 100 });
  });

  it("is not whole while a single line has no stop", () => {
    const many = walkPart("p1", [walkStop("one", [walkFile("src/a.ts", [[1, 999]])])]);
    const last = [walkStop("left", [walkFile("src/c.ts", [[1, 1]])], { kind: "unplaced" })];
    expect(writtenOf(makeWalkthrough([many], { last })).percent).toBe(99);
  });

  it("is nothing before the first stop", () => {
    const last = [walkStop("left", [walkFile("src/c.ts", [[1, 6]])], { kind: "unplaced" })];
    expect(writtenOf(makeWalkthrough([], { last }))).toEqual({ stops: 0, percent: 0 });
  });
});
