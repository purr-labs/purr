// Threads on lines a scope DELETES: the commented content is that diff's LEFT
// blob, so the thread belongs on the deleted row — in every scope, not just
// `since:` (exact content only, like any outdated placement). And a live
// thread whose root comment GitHub still numbers at an EARLIER commit (a
// commit-anchored comment before the next push) anchors in THAT commit's
// blob, not head's.

import { describe, expect, it } from "vitest";

import type { DiffFile, DiffLine, LineMapPayload, ReviewThreadPayload } from "@purr/api-types";

import type { SessionWithRanges } from "./scope.ts";
import {
  linearCommits,
  makeFile,
  makeRangeView,
  makeSession,
  makeThread,
  scopeDiffRevs,
} from "../test/fixtures.tsx";
import {
  anchorSource,
  diffSides,
  lineMapRequests,
  placeThreads,
  presentRows,
  threadsAt,
  type BlobRef,
  type LineMapLookup,
} from "./threadPlacement.ts";

const HEAD = "head000000000000000000000000000000000000";
const BASE = "base000000000000000000000000000000000000";
const C1 = "c100000000000000000000000000000000000000";
const C2 = "c200000000000000000000000000000000000000";
const C3 = "c300000000000000000000000000000000000000";
const PATH = "src/widget.ts";

const commit = (oid: string, files: ReturnType<typeof makeFile>[]) => ({
  oid,
  short: oid.slice(0, 7),
  author: "",
  date: "",
  subject: "",
  body: "",
  files,
  reviewedCount: 0,
  fileCount: files.length,
  mode: "shown" as const,
  checks: null,
  left: `${oid}^`,
  baseline: "exact" as const,
  resolution: "fixture-exact",
  churn: {
    handwritten: { additions: 0, deletions: 0 },
    generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
    suffixes: [],
  },
});

// C1 adds "ten" at line 8 (blob b1); C2 deletes it (blob b2); C3 touches
// another file only. Head = C3.
const session: SessionWithRanges = {
  ...makeSession({
    base: BASE,
    head: HEAD,
    commits: linearCommits(BASE, [
      commit(C1, [makeFile(PATH, { blob: "b1" })]),
      commit(C2, [makeFile(PATH, { blob: "b2" })]),
      commit(C3, [makeFile("src/other.ts", { blob: "o3" })]),
    ]),
    headFiles: [makeFile(PATH, { blob: "b2" })],
  }),
  ranges: {
    [`${C2}..${C3}`]: makeRangeView({
      from: C2,
      to: C3,
      left: `${C2}^`,
      baseline: "exact",
      resolution: "fixture-exact",
      files: [],
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    }),
  },
};

const ctx = (o: number, n: number, text: string): DiffLine => ({
  type: "context",
  oldNumber: o,
  newNumber: n,
  text,
});
const del = (o: number, text: string): DiffLine => ({
  type: "del",
  oldNumber: o,
  newNumber: null,
  text,
});
const add = (n: number, text: string): DiffLine => ({
  type: "add",
  oldNumber: null,
  newNumber: n,
  text,
});
const file = (lines: DiffLine[]): DiffFile => ({
  oldPath: PATH,
  oldBlob: null,
  newBlob: null,
  path: PATH,
  status: "modified",
  binary: false,
  hunks: [{ header: "", oldStart: 1, newStart: 1, lines }],
  displayPath: PATH,
  additions: 0,
  deletions: 0,
});

/** C2's diff (C1..C2): line 8 of C1's blob is deleted. */
const c2File = file([ctx(7, 7, "nine"), del(8, "ten — the commented line"), ctx(9, 8, "eleven")]);
/** C1's diff (C1^..C1): the same line, added. */
const c1File = file([ctx(7, 7, "nine"), add(8, "ten — the commented line"), ctx(8, 9, "eleven")]);

const lookupWith =
  (table: Record<string, LineMapPayload | "failed">): LineMapLookup =>
  (from: BlobRef, to: BlobRef) =>
    table[`${from.rev}:${from.path}->${to.rev}:${to.path}`];
const NONE: LineMapLookup = () => undefined;

const place = (
  threads: ReviewThreadPayload[],
  scope: string,
  diff: DiffFile,
  lookup: LineMapLookup,
  s = session,
) =>
  placeThreads(
    threads,
    s,
    diffSides(scopeDiffRevs(s, scope), diff)!,
    lookup,
    presentRows(diff.hunks),
  );

const outdated = makeThread({
  id: "O",
  isOutdated: true,
  line: null,
  originalLine: 8,
  originalCommit: C1,
  side: "RIGHT",
});

describe("a thread on content the scope deletes sits on the deleted (LEFT) row", () => {
  it("commit scope: the commit's parent IS the commented blob — LEFT 8, no line map asked", () => {
    const sides = diffSides(scopeDiffRevs(session, C2), c2File)!;
    expect(lineMapRequests([outdated], session, sides)).toEqual([]);
    const result = place([outdated], C2, c2File, NONE);
    expect(threadsAt(result.groups, "LEFT", 8).map((t) => t.id)).toEqual(["O"]);
    expect(result.byId.get("O")?.side).toBe("LEFT");
    expect(result.unplaced).toEqual([]);
  });

  it("range scope: the range's `from^` is the commented blob — LEFT 8", () => {
    const result = place([outdated], `${C2}..${C3}`, c2File, NONE);
    expect(threadsAt(result.groups, "LEFT", 8).map((t) => t.id)).toEqual(["O"]);
  });

  it("its own commit's scope still hosts it on the RIGHT (the added row), not the left", () => {
    // Exact on the RIGHT already: no request about the deleted side either.
    expect(
      lineMapRequests([outdated], session, diffSides(scopeDiffRevs(session, C1), c1File)!),
    ).toEqual([]);
    const result = place([outdated], C1, c1File, NONE);
    expect(threadsAt(result.groups, "RIGHT", 8).map((t) => t.id)).toEqual(["O"]);
    expect(threadsAt(result.groups, "LEFT", 8)).toEqual([]);
  });

  it("an unknown left blob is asked for, and only a `same` answer places it", () => {
    const bare = makeSession({
      base: BASE,
      head: HEAD,
      commits: linearCommits(BASE, [commit(C1, []), commit(C2, []), commit(C3, [])]),
      headFiles: [makeFile(PATH, { blob: "b2" })],
    });
    const sides = diffSides(scopeDiffRevs(bare, C2), c2File)!;
    expect(lineMapRequests([outdated], bare, sides)).toContainEqual({
      from: { rev: C1, path: PATH },
      to: { rev: `${C2}^`, path: PATH },
    });
    const same = place(
      [outdated],
      C2,
      c2File,
      lookupWith({
        [`${C1}:${PATH}->${C2}:${PATH}`]: { status: "mapped", hunks: [] },
        [`${C1}:${PATH}->${C2}^:${PATH}`]: { status: "same", hunks: [] },
      }),
      bare,
    );
    expect(threadsAt(same.groups, "LEFT", 8).map((t) => t.id)).toEqual(["O"]);
    const differ = place(
      [outdated],
      C2,
      c2File,
      lookupWith({
        [`${C1}:${PATH}->${C2}:${PATH}`]: { status: "mapped", hunks: [] },
        [`${C1}:${PATH}->${C2}^:${PATH}`]: { status: "mapped", hunks: [] },
      }),
      bare,
    );
    expect(differ.groups.size).toBe(0);
    expect(differ.reasons.get("O")).toBe("outdated-elsewhere");
  });

  it("a left blob that differs from the commented one (touched in between) stays unplaced", () => {
    const touched = makeSession({
      base: BASE,
      head: HEAD,
      commits: linearCommits(BASE, [
        commit(C1, [makeFile(PATH, { blob: "b1" })]),
        commit(C2, [makeFile(PATH, { blob: "b1x" })]),
        commit(C3, [makeFile(PATH, { blob: "b3" })]),
      ]),
      headFiles: [makeFile(PATH, { blob: "b3" })],
    });
    const result = place([outdated], C3, c2File, NONE, touched);
    expect(result.groups.size).toBe(0);
    expect(result.reasons.get("O")).toBe("outdated-elsewhere");
  });

  it("a live head thread on a line the head scope keeps is unaffected (RIGHT)", () => {
    const live = makeThread({ id: "H", line: 8, side: "RIGHT" });
    const headFile = file([ctx(7, 7, "nine"), add(8, "eight at head"), ctx(8, 9, "eleven")]);
    const result = place([live], "head", headFile, NONE);
    expect(threadsAt(result.groups, "RIGHT", 8).map((t) => t.id)).toEqual(["H"]);
  });
});

describe("a live thread GitHub still numbers at an earlier commit anchors in that commit's blob", () => {
  // Posted at C1 (a commit-anchored comment); no push since, so GitHub reports
  // it live with `line` counted in C1 — not in head, where line 8 is other text.
  const atC1 = makeThread({ id: "K", line: 8, originalLine: 8, originalCommit: C1, commit: C1 });

  it("anchors at C1, not head", () => {
    expect(anchorSource(atC1, session)).toMatchObject({ rev: C1, path: PATH, line: 8 });
  });

  it("C1's scope hosts it on the added row without a line map", () => {
    const result = place([atC1], C1, c1File, NONE);
    expect(threadsAt(result.groups, "RIGHT", 8).map((t) => t.id)).toEqual(["K"]);
  });

  it("C2's scope (which deletes it) hosts it on the deleted row", () => {
    const result = place(
      [atC1],
      C2,
      c2File,
      lookupWith({
        [`${C1}:${PATH}->${C2}:${PATH}`]: {
          status: "mapped",
          hunks: [{ fromStart: 8, fromCount: 1, toStart: 7, toCount: 0 }],
        },
      }),
    );
    expect(threadsAt(result.groups, "LEFT", 8).map((t) => t.id)).toEqual(["K"]);
  });

  it("the head scope is NOT given head's line 8 — it asks for C1→head", () => {
    const headFile = file([ctx(7, 7, "nine"), ctx(8, 8, "eleven"), add(9, "other")]);
    const sides = diffSides(scopeDiffRevs(session, "head"), headFile)!;
    expect(lineMapRequests([atC1], session, sides)).toContainEqual({
      from: { rev: C1, path: PATH },
      to: { rev: HEAD, path: PATH },
    });
    const result = place([atC1], "head", headFile, NONE);
    expect(threadsAt(result.groups, "RIGHT", 8)).toEqual([]);
  });

  it("a `commit` naming head, or a commit the PR no longer has, means head", () => {
    expect(anchorSource(makeThread({ line: 8, commit: HEAD }), session)).toMatchObject({
      rev: HEAD,
    });
    expect(
      anchorSource(
        makeThread({ line: 8, commit: "dead000000000000000000000000000000000000" }),
        session,
      ),
    ).toMatchObject({ rev: HEAD });
  });
});

describe("a merge commit's parent is not simply the previous commit in the list", () => {
  // PR commits [A, B, M]: M merges B into A's line, so M's FIRST parent is A.
  // The list order alone would call M^ "B", and B's blob is not M^'s.
  const A = "a000000000000000000000000000000000000000";
  const B = "b000000000000000000000000000000000000000";
  const M = "m000000000000000000000000000000000000000";
  const merge = makeSession({
    base: BASE,
    head: HEAD,
    commits: [
      { ...commit(A, [makeFile(PATH, { blob: "bA" })]), parents: [BASE] },
      { ...commit(B, [makeFile(PATH, { blob: "bB" })]), parents: [BASE] },
      { ...commit(M, [makeFile(PATH, { blob: "bM" })]), parents: [A, B] },
    ],
    headFiles: [makeFile(PATH, { blob: "bM" })],
  });
  const onB = makeThread({
    id: "B8",
    isOutdated: true,
    line: null,
    originalLine: 8,
    originalCommit: B,
    side: "RIGHT",
  });

  it("M's deleted side is NOT taken to be B's blob — it is asked, not assumed", () => {
    const sides = diffSides(scopeDiffRevs(merge, M), c2File)!;
    expect(lineMapRequests([onB], merge, sides)).toContainEqual({
      from: { rev: B, path: PATH },
      to: { rev: `${M}^`, path: PATH },
    });
    const result = place([onB], M, c2File, NONE, merge);
    expect(result.groups.size).toBe(0);
    expect(result.pending).toEqual(["B8"]);
  });

  it("a linear parent (first parent = previous commit) is still known without asking", () => {
    const linear = makeSession({
      base: BASE,
      head: HEAD,
      commits: [
        { ...commit(A, [makeFile(PATH, { blob: "bA" })]), parents: [BASE], left: BASE },
        { ...commit(B, [makeFile(PATH, { blob: "bB" })]), parents: [A], left: A },
      ],
      headFiles: [makeFile(PATH, { blob: "bB" })],
    });
    const onA = makeThread({ ...onB, id: "A8", originalCommit: A });
    expect(lineMapRequests([onA], linear, diffSides(scopeDiffRevs(linear, B), c2File)!)).toEqual(
      [],
    );
    const result = place([onA], B, c2File, NONE, linear);
    expect(threadsAt(result.groups, "LEFT", 8).map((t) => t.id)).toEqual(["A8"]);
  });
});
