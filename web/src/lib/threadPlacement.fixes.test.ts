// Review follow-ups to the placement rule: ranges shade only commented rows
// (F1), threads follow a file's path history across later renames (F3),
// session-known blobs spare the server a request (F5), and a failed or
// still-loading map is reported, not swallowed (F6).

import { describe, expect, it } from "vitest";

import type { DiffFile, DiffLine, LineMapPayload, ReviewThreadPayload } from "@purr/api-types";

import {
  linearCommits,
  makeFile,
  makeSession,
  makeThread,
  scopeDiffRevs,
} from "../test/fixtures.tsx";
import {
  anchorSource,
  diffSides,
  headPathOf,
  knownBlob,
  lineMapRequests,
  pathAtScope,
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
  left: "parent",
  baseline: "exact" as const,
  churn: {
    handwritten: { additions: 0, deletions: 0 },
    generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
    suffixes: [],
  },
});

// C1 adds src/old.ts (blob b1); C2 edits it (blob b2); C3 renames it to
// src/new.ts (blob b2, unchanged content). Head = C3.
const session = makeSession({
  base: BASE,
  head: HEAD,
  commits: linearCommits(BASE, [
    commit(C1, [makeFile("src/old.ts", { status: "added", blob: "b1" })]),
    commit(C2, [makeFile("src/old.ts", { blob: "b2" })]),
    commit(C3, [makeFile("src/new.ts", { status: "renamed", oldPath: "src/old.ts", blob: "b2" })]),
  ]),
  headFiles: [makeFile("src/new.ts", { status: "added", oldPath: "src/new.ts", blob: "b2" })],
});

const ctx = (o: number, n: number, text: string): DiffLine => ({
  type: "context",
  oldNumber: o,
  newNumber: n,
  text,
});
const add = (n: number, text: string): DiffLine => ({
  type: "add",
  oldNumber: null,
  newNumber: n,
  text,
});
const file = (path: string, lines: DiffLine[], oldPath = path): DiffFile => ({
  oldPath,
  path,
  oldBlob: null,
  newBlob: null,
  status: "modified",
  binary: false,
  hunks: [{ header: "", oldStart: 1, newStart: 1, lines }],
  displayPath: path,
  additions: 0,
  deletions: 0,
});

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

describe("F1 — a mapped range shades only rows that ARE commented lines", () => {
  // Head lines 7..10 are commented. The commit blob inserted two lines after
  // head's line 8, so head 7,8 → 7,8 and head 9,10 → 11,12; rows 9-10 there
  // are the insertion — never commented text.
  const commitFile = file(
    "src/new.ts",
    Array.from({ length: 12 }, (_, i) =>
      i === 8 || i === 9 ? add(i + 1, `INSERTED ${i + 1}`) : ctx(i + 1, i + 1, `line ${i + 1}`),
    ),
  );
  const range = makeThread({
    id: "R",
    path: "src/new.ts",
    line: 10,
    startLine: 7,
    startSide: "RIGHT",
  });
  const HEAD_TO_C: LineMapPayload = {
    status: "mapped",
    hunks: [{ fromStart: 8, fromCount: 0, toStart: 9, toCount: 2 }],
  };
  const lookup = lookupWith({ [`${HEAD}:src/new.ts->${C2}:src/new.ts`]: HEAD_TO_C });
  // A session whose C2 the rename has NOT happened yet would show src/old.ts;
  // use a plain session here so the path is stable and only numbering differs.
  const plain = makeSession({
    base: BASE,
    head: HEAD,
    commits: linearCommits(BASE, [commit(C2, [])]),
    headFiles: [makeFile("src/new.ts", { blob: "bh" })],
  });

  it("shades 7, 8, 11, 12 — not the inserted 9 and 10 — and hangs the card under 12", () => {
    const result = place([range], C2, commitFile, lookup, plain);
    expect(threadsAt(result.groups, "RIGHT", 12).map((t) => t.id)).toEqual(["R"]);
    expect([...result.ranges].toSorted()).toEqual(["RIGHT:11", "RIGHT:12", "RIGHT:7", "RIGHT:8"]);
    expect(result.byId.get("R")?.rangeLines).toEqual([7, 8, 11, 12]);
  });

  it("a range split by an insertion has no `startLine` (nothing a suggestion could replace whole)", () => {
    const result = place([range], C2, commitFile, lookup, plain);
    expect(result.byId.get("R")?.startLine).toBeNull();
  });

  it("a range that survives whole and contiguous keeps its start", () => {
    const shifted: LineMapPayload = {
      status: "mapped",
      hunks: [{ fromStart: 2, fromCount: 0, toStart: 3, toCount: 2 }],
    };
    const result = place(
      [range],
      C2,
      commitFile,
      lookupWith({ [`${HEAD}:src/new.ts->${C2}:src/new.ts`]: shifted }),
      plain,
    );
    expect(result.byId.get("R")).toMatchObject({
      line: 12,
      startLine: 9,
      rangeLines: [9, 10, 11, 12],
    });
  });

  it("at head, GitHub's own range is exact and shades every row", () => {
    const headFile = file(
      "src/new.ts",
      Array.from({ length: 12 }, (_, i) => ctx(i + 1, i + 1, `line ${i + 1}`)),
    );
    const result = place([range], "head", headFile, NONE, plain);
    expect([...result.ranges].toSorted()).toEqual(["RIGHT:10", "RIGHT:7", "RIGHT:8", "RIGHT:9"]);
    expect(result.byId.get("R")?.startLine).toBe(7);
  });
});

describe("F3 — threads follow the file's path history across later renames", () => {
  it("pathAtScope walks the head path back through the renames after the scope", () => {
    expect(pathAtScope(session, "head", "src/new.ts")).toBe("src/new.ts");
    expect(pathAtScope(session, C3, "src/new.ts")).toBe("src/new.ts");
    expect(pathAtScope(session, C2, "src/new.ts")).toBe("src/old.ts");
    expect(pathAtScope(session, C1, "src/new.ts")).toBe("src/old.ts");
    expect(pathAtScope(session, `${C1}..${C2}`, "src/new.ts")).toBe("src/old.ts");
    // An untouched path is itself everywhere.
    expect(pathAtScope(session, C1, "README.md")).toBe("README.md");
  });

  it("headPathOf is the inverse: a scope-local old name resolves to the head name", () => {
    expect(headPathOf(session, C1, "src/old.ts")).toBe("src/new.ts");
    expect(headPathOf(session, C2, "src/old.ts")).toBe("src/new.ts");
    expect(headPathOf(session, C3, "src/new.ts")).toBe("src/new.ts");
    expect(headPathOf(session, "head", "src/new.ts")).toBe("src/new.ts");
  });

  it("a live thread on the head path is PLACED on the old-named diff of an earlier scope", () => {
    // Thread on src/new.ts (head name) line 3; the pre-rename diff at C2 is
    // src/old.ts, and its blob b2 IS head's blob b2 → identity, no map.
    const thread = makeThread({ id: "T", path: "src/new.ts", line: 3 });
    const oldFile = file("src/old.ts", [ctx(1, 1, "a"), ctx(2, 2, "b"), add(3, "c")]);
    // The pane's matching step, as `useThreadPlacements` performs it:
    expect(pathAtScope(session, C2, thread.path)).toBe(oldFile.displayPath);
    expect(
      lineMapRequests([thread], session, diffSides(scopeDiffRevs(session, C2), oldFile)!),
    ).toEqual([]);
    const result = place([thread], C2, oldFile, NONE);
    expect(threadsAt(result.groups, "RIGHT", 3).map((t) => t.id)).toEqual(["T"]);
    expect(result.unplaced).toEqual([]);
  });
});

describe("F5 — blobs the session already knows spare the server a request", () => {
  it("knownBlob answers from headFiles and the last touching commit; unknown otherwise", () => {
    expect(knownBlob(session, HEAD, "src/new.ts")).toBe("b2");
    expect(knownBlob(session, C1, "src/old.ts")).toBe("b1");
    expect(knownBlob(session, C2, "src/old.ts")).toBe("b2");
    expect(knownBlob(session, `${C2}^`, "src/old.ts")).toBe("b1"); // C2's parent is C1
    expect(knownBlob(session, `${C1}^`, "src/old.ts")).toBeUndefined(); // the base — not in the payload
    expect(knownBlob(session, HEAD, "README.md")).toBeUndefined();
    expect(knownBlob(session, "nope", "src/old.ts")).toBeUndefined();
    // Renamed away at C3: no blob for the old name there.
    expect(knownBlob(session, C3, "src/old.ts")).toBeUndefined();
  });

  it("an outdated thread whose original blob is KNOWN to differ from the scope's is unplaced without a lookup", () => {
    const outdated = makeThread({
      id: "O",
      path: "src/new.ts",
      isOutdated: true,
      line: null,
      originalLine: 2,
      originalCommit: C1, // blob b1
    });
    // Scope C3's blobs are b2 on both sides (C2's edit, then C3's rename) ≠ b1.
    const c3File = file("src/new.ts", [ctx(1, 1, "a"), add(2, "b")], "src/old.ts");
    expect(anchorSource(outdated, session)?.exactOnly).toBe(true);
    expect(
      lineMapRequests([outdated], session, diffSides(scopeDiffRevs(session, C3), c3File)!),
    ).toEqual([]);
    let looked = 0;
    const counting: LineMapLookup = () => {
      looked++;
      return undefined;
    };
    const result = place([outdated], C3, c3File, counting);
    expect(looked).toBe(0);
    expect(result.pending).toEqual([]);
    expect(result.unplaced.map((t) => t.id)).toEqual(["O"]);
  });

  it("an outdated thread whose original blob IS the scope's places at originalLine without a lookup", () => {
    const outdated = makeThread({
      id: "O",
      path: "src/new.ts",
      isOutdated: true,
      line: null,
      originalLine: 2,
      originalCommit: C2, // blob b2 — also head's and C3's blob
    });
    const c3File = file("src/new.ts", [ctx(1, 1, "a"), ctx(2, 2, "b")], "src/old.ts");
    expect(
      lineMapRequests([outdated], session, diffSides(scopeDiffRevs(session, C3), c3File)!),
    ).toEqual([]);
    const result = place([outdated], C3, c3File, NONE);
    expect(threadsAt(result.groups, "RIGHT", 2).map((t) => t.id)).toEqual(["O"]);
  });

  it("a live thread on a file untouched between its commit and the scope's needs no request either", () => {
    const thread = makeThread({ id: "T", path: "src/new.ts", line: 2 });
    const c2File = file("src/old.ts", [ctx(1, 1, "a"), add(2, "b")]);
    expect(
      lineMapRequests([thread], session, diffSides(scopeDiffRevs(session, C2), c2File)!),
    ).toEqual([]);
    expect(threadsAt(place([thread], C2, c2File, NONE).groups, "RIGHT", 2)).toHaveLength(1);
  });

  it("with the blobs unknown the request is still made", () => {
    const thread = makeThread({ id: "T", path: "src/new.ts", line: 2 });
    const c1File = file("src/old.ts", [add(1, "a"), add(2, "b")]);
    // C1's blob b1 vs head's b2: known to differ, live thread → map needed.
    expect(
      lineMapRequests([thread], session, diffSides(scopeDiffRevs(session, C1), c1File)!),
    ).toHaveLength(1);
  });
});

describe("F6 — loading and failed maps are reported per thread", () => {
  const thread = makeThread({ id: "T", path: "src/new.ts", line: 2 });
  const other = makeThread({ id: "U", path: "src/new.ts", line: 1 });
  const c1File = file("src/old.ts", [add(1, "a"), add(2, "b")]);

  it("lists a thread whose map is still loading in `pending` only", () => {
    const result = place([thread], C1, c1File, NONE);
    expect(result.pending).toEqual(["T"]);
    expect(result.failed).toEqual([]);
    expect(result.unplaced).toEqual([]);
    expect(result.groups.size).toBe(0);
  });

  it("lists a thread whose map request errored in `failed` AND `unplaced` — visible, never on a row", () => {
    const result = place(
      [thread, other],
      C1,
      c1File,
      lookupWith({ [`${HEAD}:src/new.ts->${C1}:src/old.ts`]: "failed" }),
    );
    expect(result.failed).toEqual(["T", "U"]);
    expect(result.unplaced.map((t) => t.id)).toEqual(["T", "U"]);
    expect(result.pending).toEqual([]);
    expect(result.groups.size).toBe(0);
  });
});
