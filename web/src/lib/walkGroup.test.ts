import { describe, expect, it } from "vitest";

import { walkFile, walkStop } from "../test/walkFixtures.ts";
import { filesOnPage, placesOf } from "./walkGroup.ts";

const many = walkFile("many.ts", [[1, 9]], [], { places: 3 });
// One place that takes a line away here and adds one there: two runs, and one place all the same.
const both = walkFile(
  "both.ts",
  [[1, 1]],
  [
    [1, 1],
    [9, 9],
  ],
  { places: 1 },
);
const alone = walkFile("alone.ts", [[1, 1]], [], { places: 1 });
const FILES = [many, both, alone];
const SAME = walkStop("same", FILES, { kind: "same", places: 5 });

describe("the files on the page of a stop", () => {
  it("are all of them for a stop of the story", () => {
    expect(filesOnPage(walkStop("one", FILES), FILES, false)).toEqual(FILES);
  });

  it("are the one with the fewest places for the same edit, and it stays first", () => {
    expect(filesOnPage(SAME, FILES, false)).toEqual([both]);
    expect(filesOnPage(SAME, FILES, true)).toEqual([both, many, alone]);
  });

  it("are of what the filter shows", () => {
    expect(filesOnPage(SAME, [many, alone], false)).toEqual([alone]);
    expect(filesOnPage(SAME, [], false)).toEqual([]);
  });

  it("are none for the rest until the reader looks", () => {
    const rest = walkStop("rest", FILES, { kind: "rest" });
    expect(filesOnPage(rest, FILES, false)).toEqual([]);
    expect(filesOnPage(rest, FILES, true)).toEqual(FILES);
  });
});

describe("the places of the same edit", () => {
  it("are the server's count, with those of the file on the page", () => {
    expect(placesOf(SAME, FILES)).toEqual({ places: 5, files: 3, here: 1 });
  });

  it("are counted again when the filter hides some", () => {
    expect(placesOf(SAME, [many, alone])).toEqual({ places: 4, files: 2, here: 1 });
    expect(placesOf(SAME, [])).toEqual({ places: 0, files: 0, here: 0 });
  });
});
