import { describe, expect, it } from "vitest";
import type { NotePayload, ReviewThreadPayload, TimelineEventPayload } from "@purr/api-types";

import {
  makeComment,
  makeFile,
  makeSession,
  makeThread,
  makeTimelineReview,
} from "../test/fixtures.tsx";
import { TOUR, tourSession, VIEWER, type HeadPath } from "../test/demoTourFixtures.ts";
import { demoTourOf, tourEvidence, tourStepsOf, type TourProgress } from "./demoTour.ts";

const evidenceOf = ({
  tour = TOUR,
  reviewed = [] as readonly HeadPath[],
  commitsReviewed = [0, 0, 0],
  threads = [] as ReviewThreadPayload[],
  timeline = [] as TimelineEventPayload[],
  notes = [] as NotePayload[],
  rewritten = [] as readonly HeadPath[],
  reviewedBeforePush = undefined as Record<string, string> | undefined,
} = {}) => {
  const session = tourSession(tour, { reviewed, commitsReviewed });
  // The files the push gave new bytes.
  const headFiles = session.headFiles.map((file) =>
    rewritten.some((path) => path === file.path) ? { ...file, blob: `${file.blob}-pushed` } : file,
  );
  return tourEvidence(
    tour,
    { session: { ...session, headFiles }, threads, timeline, notes },
    reviewedBeforePush,
  );
};

/** The blobs of `paths` as first opened, as the tour records them before the push. */
const before = (...paths: HeadPath[]): Record<string, string> =>
  Object.fromEntries(paths.map((path) => [path, `blob-${path}`]));

/** A thread on `line` of the moved function's file with one comment of `comment`'s. */
const movedThread = (line: number, comment: Parameters<typeof makeComment>[0]) =>
  makeThread({
    id: `moved-${line}`,
    path: TOUR.targets.behaviorChange.path,
    line,
    comments: [makeComment(comment)],
  });

describe("tourEvidence", () => {
  it("shows nothing done on a change as first opened", () => {
    expect(evidenceOf()).toEqual({});
  });

  it("takes generated churn as set aside only once every generated file is reviewed", () => {
    expect(evidenceOf({ reviewed: ["src/cache/ttlStore.ts"] }).generated).toBeUndefined();
    expect(evidenceOf({ reviewed: ["src/auth/claims.generated.ts"] }).generated).toBe(
      "1 generated file reviewed, +120 −2",
    );
  });

  it("takes a commit as reviewed only when all of it is, and it holds hand-written code", () => {
    expect(evidenceOf({ commitsReviewed: [1, 0, 0] }).commit).toBeUndefined();
    // The third commit only regenerates: reviewing it in full reviewed no hand-written code.
    expect(evidenceOf({ commitsReviewed: [0, 0, 1] }).commit).toBeUndefined();
    expect(evidenceOf({ commitsReviewed: [0, 2, 0] }).commit).toBe(
      "Every file of c222222 “refactor(auth): extract session claim validator” reviewed",
    );
  });

  it("takes the moved code's change as found by the viewer's feedback inside the changed lines, not beside them", () => {
    const { line, endLine } = TOUR.targets.behaviorChange;
    // Inside the moved function, but on code that only moved.
    expect(
      evidenceOf({ threads: [movedThread(line - 1, { author: VIEWER })] }).moved,
    ).toBeUndefined();
    // Someone else's comment on the change is not the viewer's.
    expect(
      evidenceOf({ threads: [movedThread(line, { author: "maya-lin" })] }).moved,
    ).toBeUndefined();
    expect(evidenceOf({ threads: [movedThread(endLine, { pending: true })] }).moved).toBe(
      `Comment on validator.ts:${endLine}, in the moved verifySessionClaims`,
    );
    expect(evidenceOf({ threads: [movedThread(line, { author: VIEWER })] }).moved).toBe(
      `Comment on validator.ts:${line}, in the moved verifySessionClaims`,
    );
  });

  it("takes a private note on the changed lines of the moved function's head contents as found", () => {
    const note = (blobSha: string, line: number): NotePayload => ({
      id: "n1",
      blobSha,
      line,
      side: "RIGHT",
      name: "fingerprint",
      resolved: null,
    });
    const blob = "blob-src/auth/validator.ts";
    expect(evidenceOf({ notes: [note("blob-other", 26)] }).moved).toBeUndefined();
    expect(evidenceOf({ notes: [note(blob, 26)] }).moved).toBe(
      "Note on validator.ts:26, in the moved verifySessionClaims",
    );
  });

  it("takes the open threads as worked when one is resolved or answered by the viewer", () => {
    const asked = (overrides: Partial<ReviewThreadPayload>) =>
      makeThread({ id: "thread-open", ...overrides });
    expect(
      evidenceOf({
        threads: [
          asked({ comments: [makeComment(), makeComment({ id: "r", author: "samir-k" })] }),
        ],
      }).threads,
    ).toBeUndefined();
    // A thread the tour doesn't ask about doesn't count.
    expect(
      evidenceOf({ threads: [makeThread({ id: "unrelated", isResolved: true })] }).threads,
    ).toBeUndefined();
    expect(
      evidenceOf({
        threads: [
          asked({ isResolved: true }),
          makeThread({
            id: "thread-other",
            comments: [makeComment(), makeComment({ id: "r", author: VIEWER })],
          }),
        ],
      }).threads,
    ).toBe("1 thread resolved, 1 thread answered");
  });

  it("takes the dependency and the docs as checked once both are reviewed", () => {
    expect(evidenceOf({ reviewed: ["package.json"] }).context).toBeUndefined();
    expect(evidenceOf({ reviewed: ["package.json", "README.md"] }).context).toBe(
      "package.json and README.md reviewed",
    );
  });

  it("takes a review as sent when the viewer submitted one that carried comments", () => {
    // The viewer's review of the first version, made before the demo opened, carried none.
    const seeded = makeTimelineReview({ actor: VIEWER, state: "COMMENTED", commentCount: 0 });
    expect(evidenceOf({ timeline: [seeded] }).submit).toBeUndefined();
    expect(
      evidenceOf({ timeline: [makeTimelineReview({ actor: "maya-lin", commentCount: 2 })] }).submit,
    ).toBeUndefined();
    expect(
      evidenceOf({
        timeline: [seeded, makeTimelineReview({ id: "r2", actor: VIEWER, commentCount: 2 })],
      }).submit,
    ).toBe("Review submitted with 2 comments");
  });

  it("says what the push kept of the files reviewed before it, and takes the fix as reviewed only after it", () => {
    expect(evidenceOf({ reviewed: ["src/cache/ttlStore.ts"] }).since).toBeUndefined();
    const pushed = { ...TOUR, pushed: true, pushRefusal: "pushed" as const };
    const after = evidenceOf({
      tour: pushed,
      reviewed: ["src/cache/ttlStore.ts", "src/auth/validator.ts", "README.md"],
      rewritten: ["src/auth/middleware.ts"],
      reviewedBeforePush: before(
        "src/cache/ttlStore.ts",
        "src/auth/validator.ts",
        "README.md",
        "src/auth/middleware.ts",
      ),
    });
    expect(after.push).toBe(
      "3 reviewed files kept their marks through the rebase. 1 file changed and needed another look",
    );
    expect(after.since).toBe("The fix in ttlStore.ts reviewed");
    // Nothing was reviewed before the push: nothing to say was kept.
    expect(evidenceOf({ tour: pushed, reviewedBeforePush: {} }).push).toBe(
      "The author rebased and pushed a fix",
    );
  });

  it("never counts a file reviewed only after the push as kept through it", () => {
    const pushed = { ...TOUR, pushed: true, pushRefusal: "pushed" as const };
    expect(
      evidenceOf({
        tour: pushed,
        // The fix reviewed at its new bytes, and a file untouched by the push reviewed after it.
        reviewed: ["README.md", "src/cache/ttlStore.ts", "src/auth/validator.ts"],
        rewritten: ["src/cache/ttlStore.ts"],
        reviewedBeforePush: before("README.md", "src/cache/ttlStore.ts"),
      }).push,
    ).toBe(
      "1 reviewed file kept its mark through the rebase. 1 file changed and needed another look",
    );
  });

  it("says only that the author pushed when the tour never saw the change before its push", () => {
    const pushed = { ...TOUR, pushed: true, pushRefusal: "pushed" as const };
    expect(evidenceOf({ tour: pushed, reviewed: ["README.md", "package.json"] }).push).toBe(
      "The author rebased and pushed a fix",
    );
  });

  it("takes the fix as reviewed in the range since the viewer's review, the rest of its file unreviewed at head", () => {
    const pushed = { ...TOUR, pushed: true, pushRefusal: "pushed" as const };
    const session = tourSession(pushed);
    const since = `since:${"a".repeat(40)}`;
    const withRange = (reviewed: boolean) => ({
      ...session,
      lastReview: {
        anchor: "review-1",
        reviewedOid: "a".repeat(40),
        reviewedShort: "aaaaaaa",
        submittedAt: "2026-11-18T11:30:00Z",
        state: "COMMENTED",
        status: "changes" as const,
        baseline: "exact" as const,
        baseChanged: false,
      },
      ranges: {
        [since]: {
          from: "a".repeat(40),
          to: session.head,
          left: "a".repeat(40),
          files: [makeFile(TOUR.targets.fix.path, { additions: 3, reviewed })],
          churn: session.churn,
          baseline: "exact" as const,
          resolution: "r",
          stamp: session.stamp,
          identity: "i",
          complete: true,
          mode: "shown" as const,
        },
      },
    });
    const view = { threads: [], timeline: [], notes: [] };
    expect(tourEvidence(pushed, { session: withRange(false), ...view }).since).toBeUndefined();
    expect(tourEvidence(pushed, { session: withRange(true), ...view }).since).toBe(
      "The fix in ttlStore.ts reviewed",
    );
  });

  it("takes the change as closed once merged", () => {
    expect(evidenceOf({ tour: { ...TOUR, merged: true } }).merge).toBe(
      "Merged on this machine only",
    );
  });
});

describe("tourStepsOf", () => {
  it("reads one scenario's progress on its own change, an empty list for any other", () => {
    const state: { tourSteps: TourProgress } = {
      tourSteps: {
        typescript: { change: "demo:local:sandbox#2", steps: ["generated"], evidence: {} },
      },
    };
    expect(tourStepsOf(state, "typescript", "demo:local:sandbox#2")).toEqual(["generated"]);
    // The change a reset replaced, or the one made in its place: neither inherits it.
    expect(tourStepsOf(state, "typescript", "demo:local:sandbox#1")).toEqual([]);
    expect(tourStepsOf(state, "typescript", "demo:local:sandbox#3")).toEqual([]);
    expect(tourStepsOf(state, "python", "demo:local:sandbox#2")).toEqual([]);
    expect(tourStepsOf(state, "python", "a")).toBe(tourStepsOf(state, "go", "b"));
    // An id is a key of the record's own, never of its prototype.
    expect(tourStepsOf(state, "toString", "x")).toEqual([]);
  });
});

describe("demoTourOf", () => {
  it("reads the tour off a session that carries one, and nothing off one without its scenario", () => {
    expect(demoTourOf(tourSession())).toEqual(TOUR);
    const { scenario: _scenario, ...older } = TOUR;
    expect(demoTourOf(makeSession({ provider: { demo: older } }))).toBeNull();
  });
});
