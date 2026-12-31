import { describe, expect, it } from "vitest";

import type { CapturedContext } from "./panels.ts";
import {
  EMPTY_VISITS,
  VISIT_CAP,
  commitStep,
  dropAt,
  pinPlace,
  recordJump,
  restoreAnchor,
  sameDocument,
  samePlace,
  stepTarget,
  type Place,
  type PlaceLocation,
  type VisitList,
} from "./visitList.ts";

const context = (over: Partial<CapturedContext> = {}): CapturedContext => ({
  focusLine: null,
  focusedOffsetTop: null,
  focusedInView: false,
  focusedSectionPath: null,
  anchors: [],
  ...over,
});
const revs = { left: "B", right: "H" };
const anchored = (
  path: string,
  key: string,
  over: Partial<PlaceLocation> & {
    revs?: { left: string; right: string };
    focusLine?: string;
  } = {},
): Place => {
  const ctx = context({
    focusLine: over.focusLine ?? null,
    anchors: [{ key, sectionPath: null, offsetTop: 10 }],
  });
  const anchor = restoreAnchor(ctx);
  if (!anchor) throw new Error("test place has no anchor");
  return {
    kind: "anchored",
    scope: over.scope ?? "head",
    panelId: over.panelId ?? "main",
    dir: over.dir ?? null,
    path,
    revs: over.revs ?? revs,
    context: ctx,
    anchor,
  };
};
const fileStart = (path: string): Place => ({
  kind: "file-start",
  scope: "head",
  panelId: "main",
  dir: null,
  path,
});
const focusOf = (place: Place | undefined): string | null =>
  place?.kind === "anchored" ? place.context.focusLine : null;

describe("restoreAnchor", () => {
  it("takes the focused line only while it was in view with an offset", () => {
    expect(
      restoreAnchor(
        context({
          focusLine: "RIGHT:10",
          focusedInView: true,
          focusedOffsetTop: 40,
          anchors: [{ key: "RIGHT:9", sectionPath: null, offsetTop: 0 }],
        }),
      ),
    ).toEqual({ kind: "focus", sectionPath: null, key: "RIGHT:10", offsetTop: 40 });
  });

  it("restores the visible row, not a focused line scrolled out of view", () => {
    expect(
      restoreAnchor(
        context({
          focusLine: "RIGHT:10",
          focusedInView: false,
          focusedOffsetTop: null,
          anchors: [{ key: "RIGHT:1000", sectionPath: "a.ts", offsetTop: 12 }],
        }),
      ),
    ).toEqual({ kind: "row", sectionPath: "a.ts", key: "RIGHT:1000", offsetTop: 12 });
  });

  it("takes the thread card the reader was in before any row", () => {
    expect(
      restoreAnchor(
        context({
          thread: { id: "T1", sectionPath: null, offsetTop: -30 },
          anchors: [{ key: "RIGHT:5", sectionPath: null, offsetTop: 0 }],
        }),
      ),
    ).toEqual({ kind: "thread", sectionPath: null, id: "T1", offsetTop: -30 });
  });

  it("with no row on screen, takes the one the headers cover, to go back under them", () => {
    const covered = { key: "RIGHT:80", sectionPath: "a.ts", offsetTop: 14 };
    expect(restoreAnchor(context({ covered, visibleSectionPath: "b.ts" }))).toEqual({
      kind: "row",
      ...covered,
      covered: true,
    });
  });

  it("has no anchor when nothing is mounted (a file-start place)", () => {
    expect(restoreAnchor(context())).toBeNull();
  });
});

describe("samePlace", () => {
  it("is equal for the same location, kind, revisions and anchor, whatever the offsets", () => {
    const a = anchored("a.ts", "RIGHT:5");
    expect(samePlace(a, anchored("a.ts", "RIGHT:5"))).toBe(true);
  });

  it("differs on panel, dir, path, scope, revisions, kind or anchor", () => {
    const a = anchored("a.ts", "RIGHT:5");
    expect(samePlace(a, anchored("a.ts", "RIGHT:5", { panelId: "p2" }))).toBe(false);
    expect(samePlace(a, anchored("a.ts", "RIGHT:5", { dir: "src" }))).toBe(false);
    expect(samePlace(a, anchored("a.ts", "RIGHT:5", { scope: "abc" }))).toBe(false);
    expect(samePlace(a, anchored("b.ts", "RIGHT:5"))).toBe(false);
    expect(samePlace(a, anchored("a.ts", "RIGHT:6"))).toBe(false);
    expect(samePlace(a, anchored("a.ts", "RIGHT:5", { revs: { left: "B", right: "H2" } }))).toBe(
      false,
    );
    expect(samePlace(a, fileStart("a.ts"))).toBe(false);
    expect(samePlace(fileStart("a.ts"), fileStart("a.ts"))).toBe(true);
  });
});

describe("recordJump", () => {
  it("pushes the departure and the destination", () => {
    const list = recordJump(EMPTY_VISITS, anchored("a.ts", "RIGHT:1"), anchored("b.ts", "RIGHT:2"));
    expect(list.stack.map((p) => p.path)).toEqual(["a.ts", "b.ts"]);
    expect(list.at).toBe(1);
  });

  it("refreshes the current entry when the departure is the same place", () => {
    const first = recordJump(
      EMPTY_VISITS,
      anchored("a.ts", "RIGHT:1"),
      anchored("b.ts", "RIGHT:2"),
    );
    const moved = anchored("b.ts", "RIGHT:2", { focusLine: "RIGHT:2" });
    const second = recordJump(first, moved, anchored("c.ts", "RIGHT:3"));
    expect(second.stack.map((p) => p.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(focusOf(second.stack[1])).toBe("RIGHT:2");
  });

  it("coalesces a destination equal to the departure", () => {
    const list = recordJump(EMPTY_VISITS, anchored("a.ts", "RIGHT:1"), anchored("a.ts", "RIGHT:1"));
    expect(list.stack).toHaveLength(1);
    expect(list.at).toBe(0);
  });

  it("drops Forward entries", () => {
    let list = recordJump(EMPTY_VISITS, anchored("a.ts", "RIGHT:1"), anchored("b.ts", "RIGHT:2"));
    list = recordJump(list, anchored("b.ts", "RIGHT:2"), anchored("c.ts", "RIGHT:3"));
    list = commitStep(list, list.stack[2]!, 1);
    list = commitStep(list, list.stack[1]!, 0);
    list = recordJump(list, anchored("a.ts", "RIGHT:1"), anchored("d.ts", "RIGHT:4"));
    expect(list.stack.map((p) => p.path)).toEqual(["a.ts", "d.ts"]);
    expect(list.at).toBe(1);
  });

  it("caps the list at VISIT_CAP, dropping the oldest", () => {
    let list: VisitList = EMPTY_VISITS;
    for (let i = 0; i < VISIT_CAP + 5; i++) {
      list = recordJump(list, anchored(`f${i}.ts`, "RIGHT:1"), anchored(`f${i + 1}.ts`, "RIGHT:1"));
    }
    expect(list.stack).toHaveLength(VISIT_CAP);
    expect(list.at).toBe(VISIT_CAP - 1);
    expect(list.stack.at(-1)!.path).toBe(`f${VISIT_CAP + 5}.ts`);
  });
});

describe("stepping", () => {
  const list = recordJump(EMPTY_VISITS, anchored("a.ts", "RIGHT:1"), anchored("b.ts", "RIGHT:2"));

  it("names the neighbouring index, or null at an end", () => {
    expect(stepTarget(list, -1)).toBe(0);
    expect(stepTarget(list, 1)).toBeNull();
    expect(stepTarget(EMPTY_VISITS, -1)).toBeNull();
    expect(stepTarget({ ...list, at: 0 }, -1)).toBeNull();
  });

  it("commits a step: the left entry is refreshed and the position moves", () => {
    const refreshed = anchored("b.ts", "RIGHT:2", { focusLine: "RIGHT:9" });
    const next = commitStep(list, refreshed, 0);
    expect(next.at).toBe(0);
    expect(focusOf(next.stack[1])).toBe("RIGHT:9");
  });

  it("compares blob places by panel, path, rev, and line", () => {
    const b1: Place = { kind: "blob", panelId: "b1", path: "src/lib.ts", rev: "H", line: 12 };
    expect(samePlace(b1, { ...b1 })).toBe(true);
    expect(samePlace(b1, { ...b1, line: 15 })).toBe(false);
    expect(samePlace(b1, { ...b1, rev: "B" })).toBe(false);
    expect(samePlace(b1, { ...b1, path: "src/other.ts" })).toBe(false);
    expect(samePlace(b1, { ...b1, panelId: "b2" })).toBe(false);
    expect(samePlace(b1, fileStart("src/lib.ts"))).toBe(false);
    expect(sameDocument(b1, { ...b1, line: 99, panelId: "b2" })).toBe(true);
    expect(sameDocument(b1, fileStart("src/lib.ts"))).toBe(false);
  });

  it("returns to stack[at] first when Back runs after an unrecorded detour to another file", () => {
    const detoured = fileStart("c.ts");
    // Tip of stack: [a.ts, b.ts] at=1, reader wandered to c.ts -> Back targets 1 (b.ts),
    // keeps b.ts intact, and appends c.ts at index 2 for Forward.
    expect(stepTarget(list, -1, detoured)).toBe(1);
    const afterBack = commitStep(list, detoured, 1);
    expect(afterBack.at).toBe(1);
    expect(afterBack.stack.map((p) => p.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(stepTarget(afterBack, 1, anchored("b.ts", "RIGHT:2"))).toBe(2);

    // Mid-stack: [a.ts, b.ts] at=0, reader wandered to c.ts -> Back targets 0 (a.ts)
    // instead of returning null, while keeping Forward (b.ts) intact.
    const atStart: VisitList = { stack: list.stack, at: 0 };
    expect(stepTarget(atStart, -1, detoured)).toBe(0);
    const restoredStart = commitStep(atStart, detoured, 0);
    expect(restoredStart.at).toBe(0);
    expect(restoredStart.stack.map((p) => p.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("drops an entry and keeps the position on the same place", () => {
    let three = recordJump(list, anchored("b.ts", "RIGHT:2"), anchored("c.ts", "RIGHT:3"));
    three = dropAt(three, 1);
    expect(three.stack.map((p) => p.path)).toEqual(["a.ts", "c.ts"]);
    expect(three.at).toBe(1);
    expect(dropAt({ stack: three.stack, at: 0 }, 0)).toEqual({
      stack: [three.stack[1]],
      at: 0,
    });
  });

  it("pins a single landmark into EMPTY_VISITS and distinguishes different files inside Folder View", () => {
    const draftPlace = anchored("src/a.ts", "RIGHT:10", { dir: "src", focusLine: "RIGHT:10" });
    let pinned = pinPlace(EMPTY_VISITS, draftPlace);
    expect(pinned.stack).toHaveLength(1);
    expect(pinned.at).toBe(0);

    // Editing again in the same file refreshes in place rather than pushing duplicates
    const updatedDraftPlace = anchored("src/a.ts", "RIGHT:12", {
      dir: "src",
      focusLine: "RIGHT:12",
    });
    pinned = pinPlace(pinned, updatedDraftPlace);
    expect(pinned.stack).toHaveLength(1);
    expect(focusOf(pinned.stack[0])).toBe("RIGHT:12");

    // Moving to another file inside Folder View (same dir="src", different path="src/b.ts")
    const otherSection = anchored("src/b.ts", "RIGHT:1", { dir: "src" });
    expect(sameDocument(updatedDraftPlace, otherSection)).toBe(false);
    expect(stepTarget(pinned, -1, otherSection)).toBe(0);

    const afterBack = commitStep(pinned, otherSection, 0);
    expect(afterBack.at).toBe(0);
    expect(afterBack.stack.map((p) => p.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(stepTarget(afterBack, 1, updatedDraftPlace)).toBe(1);
  });

  it("tells a file in one stop of a walkthrough from the same file in another, and from all of it", () => {
    const inStop = (walk: string, id: string): Place => {
      const at = { scope: "head", panelId: "main", path: "src/a.ts", dir: "" };
      return { kind: "file-start", ...at, stop: { walk, id } };
    };
    const one = inStop("c1", "one");
    expect(sameDocument(one, inStop("c1", "one"))).toBe(true);
    expect(samePlace(one, inStop("c1", "one"))).toBe(true);
    for (const other of [inStop("c1", "two"), inStop("c2", "one"), fileStart("src/a.ts")]) {
      expect(sameDocument(one, other)).toBe(false);
      expect(samePlace(one, other)).toBe(false);
    }
  });
});
