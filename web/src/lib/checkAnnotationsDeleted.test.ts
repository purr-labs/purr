// An annotation whose source blob is exactly what a diff DELETES lands on the
// deleted (LEFT) row — the same rule threads follow since #203. Rows used to
// read annotations from RIGHT only, which dropped these silently: neither drawn
// nor listed as not in this view.

import { describe, expect, it } from "vitest";

import type { CheckAnnotationPayload, DiffFile, DiffLine } from "@purr/api-types";

import { linearCommits, makeFile, makeSession, scopeDiffRevs } from "../test/fixtures.tsx";
import {
  annotationsAt,
  diffSides,
  placeAnnotations,
  presentRows,
  type LineMapLookup,
} from "./threadPlacement.ts";

const HEAD = "c300000000000000000000000000000000000000";
const BASE = "base000000000000000000000000000000000000";
const C1 = "c100000000000000000000000000000000000000";
const C2 = "c200000000000000000000000000000000000000";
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
  left: "parent",
  baseline: "exact" as const,
  churn: {
    handwritten: { additions: 0, deletions: 0 },
    generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
    suffixes: [],
  },
});

// C1 adds line 8 (blob b1), C2 deletes it (b2), and the head C3 reverts C2,
// restoring b1 — so the head's annotation on line 8 is about content C2 deletes.
const session = makeSession({
  base: BASE,
  head: HEAD,
  commits: linearCommits(BASE, [
    commit(C1, [makeFile(PATH, { blob: "b1" })]),
    commit(C2, [makeFile(PATH, { blob: "b2" })]),
    commit(HEAD, [makeFile(PATH, { blob: "b1" })]),
  ]),
  headFiles: [makeFile(PATH, { blob: "b1" })],
});

const row = (
  type: DiffLine["type"],
  oldNumber: number | null,
  newNumber: number | null,
): DiffLine => ({
  type,
  oldNumber,
  newNumber,
  text: "",
});
/** C2's diff (C1..C2): line 8 of C1's blob is deleted. */
const c2File: DiffFile = {
  oldPath: PATH,
  oldBlob: null,
  newBlob: null,
  path: PATH,
  status: "modified",
  binary: false,
  hunks: [
    {
      header: "",
      oldStart: 7,
      newStart: 7,
      lines: [row("context", 7, 7), row("del", 8, null), row("context", 9, 8)],
    },
  ],
  displayPath: PATH,
  additions: 0,
  deletions: 1,
};

const annotation: CheckAnnotationPayload = {
  id: "1:0",
  checkKey: "check:ci\u0000lint",
  checkName: "lint",
  workflowName: "ci",
  checkUrl: null,
  path: PATH,
  startLine: 8,
  endLine: 8,
  startColumn: null,
  endColumn: null,
  level: "FAILURE",
  title: null,
  message: "Unexpected any.",
  rawDetails: null,
};

/** Head's file → C2's: line 8 is gone (C2 deleted it; the head restored it later). */
const headToC2: LineMapLookup = (from, to) =>
  from.rev === HEAD && to.rev === C2
    ? { status: "mapped", hunks: [{ fromStart: 8, fromCount: 1, toStart: 8, toCount: 0 }] }
    : undefined;

describe("annotations on deleted rows", () => {
  it("draws an annotation whose blob a diff deletes on that deleted row", () => {
    const placements = placeAnnotations(
      [{ annotation, sourceRev: HEAD, provenance: "head" }],
      session,
      diffSides(scopeDiffRevs(session, C2), c2File)!,
      headToC2,
      presentRows(c2File.hunks),
    );
    expect(placements.unplaced).toEqual([]);
    const onDeletedRow = annotationsAt(placements, 8, null);
    expect(onDeletedRow.items.map((item) => item.annotation.id)).toEqual(["1:0"]);
    expect(onDeletedRow.left).toBe("FAILURE");
    expect(onDeletedRow.strongest).toBe("FAILURE");
    // The neighbouring context row carries nothing.
    expect(annotationsAt(placements, 9, 8).items).toEqual([]);
  });
});
