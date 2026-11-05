import { describe, expect, it } from "vitest";
import type { DiffLine } from "@purr/api-types";

import {
  contextLabel,
  effectiveView,
  hunkLayout,
  isOneSided,
  nextContext,
  oneSidedSide,
  splitPairs,
  whitespaceMarks,
} from "./diff.ts";

const line = (
  type: DiffLine["type"],
  oldNumber: number | null,
  newNumber: number | null,
): DiffLine => ({
  type,
  oldNumber,
  newNumber,
  text: `${type} ${oldNumber ?? ""}:${newNumber ?? ""}`,
});

describe("splitPairs", () => {
  it("pairs a context line with itself", () => {
    const context = line("context", 1, 1);
    expect(splitPairs([context])).toEqual([{ left: context, right: context }]);
  });

  it("pairs deletions with additions in order", () => {
    const del1 = line("del", 1, null);
    const del2 = line("del", 2, null);
    const add1 = line("add", null, 1);
    expect(splitPairs([del1, del2, add1])).toEqual([
      { left: del1, right: add1 },
      { left: del2, right: null },
    ]);
  });

  it("pads the left column when additions outnumber deletions", () => {
    const del1 = line("del", 3, null);
    const add1 = line("add", null, 3);
    const add2 = line("add", null, 4);
    expect(splitPairs([del1, add1, add2])).toEqual([
      { left: del1, right: add1 },
      { left: null, right: add2 },
    ]);
  });

  it("drops meta lines and keeps surrounding pairs", () => {
    const context = line("context", 5, 5);
    const meta = line("meta", null, null);
    const add = line("add", null, 6);
    expect(splitPairs([context, meta, add])).toEqual([
      { left: context, right: context },
      { left: null, right: add },
    ]);
  });
});

/** A del/add/context line with real text (the `line` helper's text is synthetic). */
const text = (
  type: DiffLine["type"],
  oldNumber: number | null,
  newNumber: number | null,
  body: string,
): DiffLine => ({ type, oldNumber, newNumber, text: body });

describe("hunkLayout", () => {
  const edited = [
    text("del", 228, null, "  const isAvatarView = !!cardContent.avatarData;"),
    text("del", 229, null, "  const isImageView = !!cardContent.imageData;"),
    text("add", null, 230, "  const { avatarData, imageData } = cardContent;"),
    text("add", null, 231, "  const isAvatarView = !!avatarData;"),
    text("add", null, 232, "  const isImageView = !!imageData;"),
  ];

  it("sits each edited line beside its new version, not by position", () => {
    const [del1, del2, add1, add2, add3] = edited;
    expect(hunkLayout(edited).pairs).toEqual([
      { left: null, right: add1 },
      { left: del1, right: add2 },
      { left: del2, right: add3 },
    ]);
  });

  it("marks what changed on each line and nothing on the inserted one", () => {
    const { marks } = hunkLayout(edited);
    const [del1, del2, add1, add2] = edited;
    const slice = (item: DiffLine): string[] =>
      (marks.get(item) ?? []).map(({ start, end }) => item.text.slice(start, end));
    expect(slice(del1!)).toEqual(["cardContent."]);
    expect(slice(del2!)).toEqual(["cardContent."]);
    expect(marks.has(add1!)).toBe(false);
    expect(marks.has(add2!)).toBe(false);
  });

  it("gives splitPairs the same rows", () => {
    expect(splitPairs(edited)).toBe(hunkLayout(edited).pairs);
  });

  it("returns the same layout for the same lines, and a fresh one once they grow", () => {
    const lines = [text("del", 1, null, "foo(a b)"), text("add", null, 1, "foo(a, b)")];
    const first = hunkLayout(lines);
    expect(hunkLayout(lines)).toBe(first);
    const context = text("context", 2, 2, "bar()");
    lines.push(context);
    const grown = hunkLayout(lines);
    expect(grown).not.toBe(first);
    expect(grown.pairs.at(-1)).toEqual({ left: context, right: context });
  });

  it("keeps a block split by a meta line in two, as git reports it", () => {
    const del = text("del", 3, null, "last line");
    const meta = text("meta", null, null, "\\ No newline at end of file");
    const add = text("add", null, 3, "last line");
    expect(hunkLayout([del, meta, add]).pairs).toEqual([
      { left: del, right: null },
      { left: null, right: add },
    ]);
  });

  it("leaves pure additions and deletions unpaired and unmarked", () => {
    const add1 = text("add", null, 1, "one");
    const add2 = text("add", null, 2, "two");
    const layout = hunkLayout([add1, add2]);
    expect(layout.pairs).toEqual([
      { left: null, right: add1 },
      { left: null, right: add2 },
    ]);
    expect(layout.marks.size).toBe(0);
  });
});

/** The text of each marked segment on `diffLine`. */
const markedSlices = (
  marks: Map<DiffLine, readonly { start: number; end: number }[]>,
  diffLine: DiffLine,
): string[] => (marks.get(diffLine) ?? []).map(({ start, end }) => diffLine.text.slice(start, end));

describe("whitespace marks", () => {
  const del = text("del", 1, null, "    foo(1)");
  const add = text("add", null, 1, "foo(2)");

  it("marks changed indentation by default, and not when whitespace is hidden", () => {
    expect(markedSlices(hunkLayout([del, add]).marks, del)).toEqual(["    ", "1"]);
    expect(markedSlices(hunkLayout([del, add], "none").marks, del)).toEqual(["1"]);
    expect(markedSlices(hunkLayout([del, add], "except-trailing").marks, del)).toEqual([
      "    ",
      "1",
    ]);
    expect(splitPairs([del, add], "none")).toEqual(splitPairs([del, add]));
  });

  it("hides whitespace marks only where the server hid whitespace", () => {
    expect(whitespaceMarks({ whitespace: "hidden" })).toBe("none");
    expect(whitespaceMarks({ whitespace: "indentation" })).toBe("except-trailing");
    expect(whitespaceMarks({})).toBe("all");
  });
});

describe("context cycling", () => {
  it("cycles 3 → 12 → full → 3", () => {
    expect(nextContext(3)).toBe(12);
    expect(nextContext(12)).toBe(100000);
    expect(nextContext(100000)).toBe(3);
  });

  it("labels the full-file step", () => {
    expect(contextLabel(3)).toBe("3 lines");
    expect(contextLabel(100000)).toBe("full file");
  });
});

describe("isOneSided and effectiveView", () => {
  it("identifies purely added files as one-sided", () => {
    const file = {
      path: "src/new.ts",
      hunks: [
        {
          header: "@@ -0,0 +1,2 @@",
          oldStart: 0,
          newStart: 1,
          lines: [line("add", null, 1), line("add", null, 2)],
        },
      ],
    };
    expect(isOneSided(file)).toBe("added");
    expect(oneSidedSide(file)).toBe("RIGHT");
    expect(effectiveView("split", file)).toBe("unified");
    expect(effectiveView("unified", file)).toBe("unified");
  });

  it("identifies purely removed files as one-sided", () => {
    const file = {
      path: "src/old.ts",
      hunks: [
        {
          header: "@@ -1,2 +0,0 @@",
          oldStart: 1,
          newStart: 0,
          lines: [line("del", 1, null), line("del", 2, null)],
        },
      ],
    };
    expect(isOneSided(file)).toBe("removed");
    expect(oneSidedSide(file)).toBe("LEFT");
    expect(effectiveView("split", file)).toBe("unified");
    expect(effectiveView("unified", file)).toBe("unified");
  });

  it("returns null for files with both additions and deletions", () => {
    const file = {
      path: "src/mod.ts",
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          newStart: 1,
          lines: [line("del", 1, null), line("add", null, 1)],
        },
      ],
    };
    expect(isOneSided(file)).toBeNull();
    expect(oneSidedSide(file)).toBeNull();
    expect(effectiveView("split", file)).toBe("split");
  });

  it("returns null for files with context lines even if all changes are additions", () => {
    const file = {
      path: "src/mod.ts",
      hunks: [
        {
          header: "@@ -1,2 +1,3 @@",
          oldStart: 1,
          newStart: 1,
          lines: [line("context", 1, 1), line("add", null, 2), line("context", 2, 3)],
        },
      ],
    };
    expect(isOneSided(file)).toBeNull();
    expect(effectiveView("split", file)).toBe("split");
  });

  it("returns null for binary, image, and empty files", () => {
    expect(
      isOneSided({
        path: "image.png",
        hunks: [{ header: "", oldStart: 0, newStart: 1, lines: [line("add", null, 1)] }],
      }),
    ).toBeNull();
    expect(
      isOneSided({
        path: "icon.svg",
        hunks: [{ header: "", oldStart: 0, newStart: 1, lines: [line("add", null, 1)] }],
      }),
    ).toBeNull();
    expect(
      isOneSided({
        path: "bin",
        binary: true,
        hunks: [{ header: "", oldStart: 0, newStart: 1, lines: [line("add", null, 1)] }],
      }),
    ).toBeNull();
    expect(isOneSided({ path: "empty.txt", hunks: [] })).toBeNull();
    expect(isOneSided(null)).toBeNull();
  });

  it("identifies one-sided shape files", () => {
    const addedShape = { path: "src/new.ts", regions: [0, 0, 1, 10], lengths: [] };
    const removedShape = { path: "src/old.ts", regions: [1, 10, 0, 0], lengths: [] };
    const modifiedShape = { path: "src/mod.ts", regions: [1, 2, 1, 3], lengths: [] };
    expect(isOneSided(addedShape)).toBe("added");
    expect(isOneSided(removedShape)).toBe("removed");
    expect(isOneSided(modifiedShape)).toBeNull();
  });
});
