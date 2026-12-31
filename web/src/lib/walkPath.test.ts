import { describe, expect, it } from "vitest";

import { makeMarks } from "../test/fixtures.tsx";
import { makeWalkthrough, walkFile, walkPart, walkStop } from "../test/walkFixtures.ts";
import {
  guideOf,
  nextStep,
  onwardFrom,
  ownerOf,
  progressOf,
  stepsOf,
  stopNumber,
  type WalkStep,
} from "./walkPath.ts";

const ALL = (): boolean => true;
const NONE: ReadonlySet<string> = new Set();
const isStillOpen = (): boolean => false;

const walk = makeWalkthrough(
  [
    walkPart("one", [
      walkStop("s1", [walkFile("src/a.ts"), walkFile("test/a.test.ts")]),
      walkStop("s2", [walkFile("src/a.ts", [[9, 9]])]),
    ]),
    walkPart("two", [
      walkStop("s3", [walkFile("src/b.ts"), walkFile("src/c.ts")], { kind: "same", places: 48 }),
    ]),
  ],
  {
    last: [
      walkStop("rest", [walkFile("bun.lock"), walkFile("yarn.lock")], {
        kind: "rest",
        title: "Lockfiles",
        rule: "a lockfile",
      }),
    ],
  },
);
const steps = stepsOf(walk, ALL);
const [a, aTest, a2, same, rest] = [steps[0]!, steps[1]!, steps[2]!, steps[3]!, steps[4]!];

/** A review that marks what it is at and goes on, until nothing is left. */
const walked = (all: readonly WalkStep[], skip: ReadonlySet<string> = NONE): (string | null)[] => {
  const done = new Set<string>();
  const seen: (string | null)[] = [];
  let at = nextStep(all, null, (step) => done.has(step.id), skip);
  while (at !== null) {
    seen.push(at.path ?? at.stop.id);
    done.add(at.id);
    at = nextStep(all, at.id, (step) => done.has(step.id), skip);
  }
  return seen;
};

describe("the path", () => {
  it("is every file of every stop in the order of the parts, a group being one step", () => {
    expect(steps.map(({ stop, path, part }) => [part?.id ?? null, stop.id, path])).toEqual([
      ["one", "s1", "src/a.ts"],
      ["one", "s1", "test/a.test.ts"],
      ["one", "s2", "src/a.ts"],
      ["two", "s3", null],
      [null, "rest", null],
    ]);
    expect(new Set(steps.map(({ id }) => id)).size).toBe(5);
    expect(walked(steps)).toEqual(["src/a.ts", "test/a.test.ts", "src/a.ts", "s3", "rest"]);
  });

  it("goes back for what was passed over, and last for what was skipped", () => {
    const isOnlyDone = (step: WalkStep): boolean => step === a2;
    expect(nextStep(steps, a2.id, isOnlyDone, NONE)).toBe(same);
    const isEndDone = (step: WalkStep): boolean => [a2, same, rest].includes(step);
    expect(nextStep(steps, rest.id, isEndDone, new Set([a.id]))).toBe(aTest);
    expect(walked(steps, new Set([aTest.id]))).toEqual([
      "src/a.ts",
      "src/a.ts",
      "s3",
      "rest",
      "test/a.test.ts",
    ]);
  });

  it("goes round the skipped ones when they are all that is left", () => {
    const skipped = new Set([a.id, same.id]);
    const isDone = ({ id }: WalkStep): boolean => !skipped.has(id);
    expect(nextStep(steps, a.id, isDone, skipped)).toBe(same);
    expect(nextStep(steps, same.id, isDone, skipped)).toBe(a);
  });

  it("ends once every step is done", () => {
    expect(nextStep(steps, a.id, ALL, new Set([a2.id]))).toBeNull();
    expect(nextStep([], null, () => false, NONE)).toBeNull();
  });

  it("waits for what is being written before it comes back to what was skipped", () => {
    const isDone = ({ id }: WalkStep): boolean => id !== a.id && id !== a2.id;
    const skipped = new Set([a.id]);
    const writing = { isWriting: true as const };
    expect(onwardFrom(writing, steps, a.id, isDone, skipped)).toBe(a2);
    expect(onwardFrom(writing, steps, a2.id, ({ id }) => id !== a.id, skipped)).toBe("wait");
    expect(onwardFrom({}, steps, a2.id, ({ id }) => id !== a.id, skipped)).toBe(a);
    expect(onwardFrom(writing, steps, a.id, ALL, NONE)).toBe("wait");
    expect(onwardFrom({}, steps, a.id, ALL, NONE)).toBe("end");
  });

  it("leaves out files that are not shown, and stops without any", () => {
    const shown = stepsOf(walk, (path) => !path.includes("a.ts") && path !== "yarn.lock");
    expect(shown.map(({ stop, path }) => [stop.id, path])).toEqual([
      ["s1", "test/a.test.ts"],
      ["s3", null],
      ["rest", null],
    ]);
    // What a group marks is only what is shown of it.
    expect(shown[2]?.stop.files.map(({ path }) => path)).toEqual(["bun.lock"]);
  });
});

describe("the bar", () => {
  const isOpen = (): boolean => false;

  it("says where it is, what it marks and where that leads", () => {
    expect(guideOf(walk, steps, a, isOpen, NONE)).toEqual({
      position: "1 of 5",
      mark: "Mark a.ts reviewed",
      next: "Next: a.test.ts",
    });
    expect(guideOf(walk, steps, aTest, isOpen, NONE).next).toBe("Next: Stop s2");
    expect(guideOf(walk, steps, a2, isOpen, NONE).next).toBe("Next: part 2: Part two");
    expect(guideOf(walk, steps, same, isOpen, NONE)).toEqual({
      position: "4 of 5",
      mark: "Mark all 48 places reviewed",
      next: "Next: Lockfiles",
    });
  });

  it("says that it goes back, and what was skipped", () => {
    expect(guideOf(walk, steps, rest, isOpen, NONE).next).toBe("Next: back to part 1: Part one");
    const isDone = ({ id }: WalkStep): boolean => id !== same.id;
    expect(guideOf(walk, steps, a, isDone, new Set([same.id])).next).toBe(
      "Next: part 2: Part two, which you skipped",
    );
  });

  it("marks and leads nowhere once all is reviewed", () => {
    expect(guideOf(walk, steps, rest, ALL, NONE)).toEqual({
      position: "5 of 5",
      mark: null,
      next: null,
    });
    expect(guideOf(walk, steps, rest, ({ id }) => id !== rest.id, NONE)).toMatchObject({
      mark: "Mark 2 files reviewed",
      next: null,
    });
  });

  it("counts what the filter leaves of a group", () => {
    const shown = stepsOf(walk, (path) => path !== "src/c.ts");
    const group = shown.find(({ stop }) => stop.id === "s3")!;
    expect(guideOf(walk, shown, group, isOpen, NONE).mark).toBe("Mark b.ts reviewed");
  });

  it("never says part with only one", () => {
    const one = makeWalkthrough([walk.parts[0]!], { last: walk.last });
    const path = stepsOf(one, ALL);
    const words = path.map((step) => guideOf(one, path, step, isOpen, NONE));
    expect(JSON.stringify(words).toLowerCase()).not.toContain("part");
  });
});

describe("progress", () => {
  const file = walkFile("src/a.ts", [[1, 3]], [[7, 8]]);
  const stop = walkStop("s", [file, walkFile("logo.png", [], [], { isLineless: true })]);
  const own = stepsOf(makeWalkthrough([walkPart("p", [stop])]), ALL);
  const [lines, lineless] = [own[0]!, own[1]!];

  it("counts the stop's own lines on both sides, not the file's", () => {
    const marks = makeMarks({ "src/a.ts": { newLines: [1, 2, 30, 31], oldLines: [7, 8] } });
    const isReviewed = (): boolean => false;
    expect(progressOf(lines, { marks, isReviewed, isStillOpen })).toEqual({
      changed: 5,
      left: 1,
      isDone: false,
      isSome: true,
    });
    const all = makeMarks({ "src/a.ts": { newLines: [1, 2, 3], oldLines: [7, 8] } });
    expect(progressOf(lines, { marks: all, isReviewed, isStillOpen }).isDone).toBe(true);
  });

  it("is done for a file without lines once the file is reviewed", () => {
    const marks = makeMarks({});
    expect(progressOf(lineless, { marks, isReviewed: () => false, isStillOpen }).isDone).toBe(
      false,
    );
    expect(progressOf(lineless, { marks, isReviewed: () => true, isStillOpen })).toEqual({
      changed: 0,
      left: 0,
      isDone: true,
      isSome: false,
    });
  });

  it("is done for a file that became another kind once its lines and the file are reviewed", () => {
    const kind = { ...walkFile("link", [], [[1, 1]]), isLineless: true as const };
    const [step] = stepsOf(makeWalkthrough([walkPart("p", [walkStop("s", [kind])])]), ALL);
    const marks = makeMarks({ link: { newLines: [], oldLines: [1] } });
    expect(progressOf(step!, { marks, isReviewed: () => false, isStillOpen })).toEqual({
      changed: 1,
      left: 0,
      isDone: false,
      isSome: true,
    });
    expect(progressOf(step!, { marks, isReviewed: () => true, isStillOpen }).isDone).toBe(true);
  });

  it("is done for a file with lines and a new mode once both are reviewed", () => {
    const script = walkFile("run.sh", [[1, 1]], [], { isLineless: true });
    const [step] = stepsOf(makeWalkthrough([walkPart("p", [walkStop("s", [script])])]), ALL);
    const marks = makeMarks({ "run.sh": { newLines: [1], oldLines: [] } });
    const isDone = (isReviewed: boolean): boolean =>
      progressOf(step!, { marks, isReviewed: () => isReviewed, isStillOpen }).isDone;
    expect([isDone(false), isDone(true)]).toEqual([false, true]);
    expect(
      progressOf(step!, { marks: makeMarks({}), isReviewed: () => false, isStillOpen }),
    ).toMatchObject({ changed: 1, left: 1 });
  });

  it("is done for what is still open since the last review once nothing of it is", () => {
    const open = walkStop("open", [walkFile("a.ts", [], [], { open: [] })], {
      kind: "outstanding",
    });
    const [step] = stepsOf(makeWalkthrough([], { last: [open] }), ALL);
    const isDone = (isOpen: boolean): boolean =>
      progressOf(step!, {
        marks: undefined,
        isReviewed: () => !isOpen,
        isStillOpen: () => isOpen,
      }).isDone;
    expect([isDone(true), isDone(false)]).toEqual([false, true]);
  });
});

it("a changed line is of one stop, by its side and number", () => {
  const sides = makeWalkthrough([
    walkPart("p", [
      walkStop("s1", [walkFile("a.ts", [[1, 2]], [[5, 5]])]),
      walkStop("s2", [walkFile("a.ts", [[5, 5]], [[1, 1]])]),
    ]),
  ]);
  const owner = ownerOf(sides, "a.ts");
  expect([owner("RIGHT", 2), owner("LEFT", 5)].map((stop) => stop?.id)).toEqual(["s1", "s1"]);
  expect([owner("RIGHT", 5), owner("LEFT", 1)].map((stop) => stop?.id)).toEqual(["s2", "s2"]);
  expect(owner("RIGHT", 3)).toBeNull();
  expect(ownerOf(sides, "b.ts")("RIGHT", 1)).toBeNull();
  expect([stopNumber(sides, "s2"), stopNumber(sides, "gone")]).toEqual([2, null]);
});
