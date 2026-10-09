import { describe, expect, it } from "vitest";
import type { CheckAnnotationPayload, DiffFile, DiffLine, LineMapPayload } from "@purr/api-types";

import { makeFile, makeSession, scopeDiffRevs } from "../test/fixtures.tsx";
import {
  annotationAnchor,
  annotationLineMapRequests,
  diffSides,
  placeAnnotations,
  presentRows,
  type BlobRef,
  type LineMapLookup,
} from "./threadPlacement.ts";

const HEAD = "head000000000000000000000000000000000000";
const BASE = "base000000000000000000000000000000000000";
const C1 = "c100000000000000000000000000000000000000";

const session = makeSession({
  base: BASE,
  head: HEAD,
  headFiles: [
    {
      status: "modified",
      oldPath: "src/widget.ts",
      path: "src/widget.ts",
      blob: "blob_head",
      reviewed: false,
      additions: 5,
      deletions: 2,
      generated: false,
    },
  ],
  commits: [
    {
      oid: C1,
      short: "c1",
      author: "",
      date: "",
      subject: "",
      body: "",
      files: [makeFile("src/widget.ts", { oldPath: "src/widget.ts", blob: "blob_c1" })],
      reviewedCount: 0,
      fileCount: 1,
      mode: "shown" as const,
      checks: null,
      left: "parent",
      baseline: "exact" as const,
      resolution: "fixture-exact",
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    },
  ],
});

const ctx = (oldNumber: number, newNumber: number, text = "x"): DiffLine => ({
  type: "context",
  oldNumber,
  newNumber,
  text,
});

const file = (lines: DiffLine[]): DiffFile => ({
  oldPath: "src/widget.ts",
  oldBlob: null,
  newBlob: null,
  path: "src/widget.ts",
  status: "modified",
  binary: false,
  displayPath: "src/widget.ts",
  additions: 1,
  deletions: 0,
  hunks: [
    {
      header: "@@ -1,20 +1,20 @@",
      oldStart: 1,
      newStart: 1,
      lines,
    },
  ],
});

const makeAnnotation = (
  overrides: Partial<CheckAnnotationPayload> = {},
): CheckAnnotationPayload => ({
  id: "check-1:0",
  checkKey: overrides.checkKey ?? "CI / test",
  checkName: "CI / test",
  workflowName: null,
  checkUrl: "https://github.com/octo/purr/actions/runs/123",
  path: "src/widget.ts",
  startLine: 10,
  endLine: 10,
  startColumn: null,
  endColumn: null,
  level: "FAILURE",
  title: "TypeError",
  message: "Property 'foo' does not exist on type 'Bar'",
  rawDetails: null,
  ...overrides,
});

const emptyLookup: LineMapLookup = () => undefined;

describe("CI check annotations placement", () => {
  it("places an annotation in head scope on the exact line", () => {
    const lines = Array.from({ length: 20 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = file(lines);
    const present = presentRows(diffFile.hunks);
    const sides = diffSides(scopeDiffRevs(session, "head"), diffFile)!;

    const annotation = makeAnnotation({ startLine: 10, endLine: 10, level: "FAILURE" });
    const item = { annotation, sourceRev: HEAD, provenance: null };
    const result = placeAnnotations([item], session, sides, emptyLookup, present);

    expect(result.unplaced).toHaveLength(0);
    expect(result.byId.get(annotation.id)?.line).toBe(10);
    expect(result.groups.get("RIGHT:10")).toEqual([item]);
    expect(result.ranges.get("RIGHT:10")).toBe("FAILURE");
  });

  it("shades multi-line range on RIGHT side and hangs card under endLine", () => {
    const lines = Array.from({ length: 20 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = file(lines);
    const present = presentRows(diffFile.hunks);
    const sides = diffSides(scopeDiffRevs(session, "head"), diffFile)!;

    const annotation = makeAnnotation({ startLine: 8, endLine: 10, level: "WARNING" });
    const item = { annotation, sourceRev: HEAD, provenance: null };
    const result = placeAnnotations([item], session, sides, emptyLookup, present);

    expect(result.byId.get(annotation.id)?.rangeLines).toEqual([8, 9, 10]);
    expect(result.ranges.get("RIGHT:8")).toBe("WARNING");
    expect(result.ranges.get("RIGHT:9")).toBe("WARNING");
    expect(result.ranges.get("RIGHT:10")).toBe("WARNING");
    expect(result.groups.get("RIGHT:10")).toEqual([item]);
    expect(result.groups.get("RIGHT:8")).toBeUndefined();
  });

  it("prioritizes FAILURE level over WARNING and NOTICE in range bands", () => {
    const lines = Array.from({ length: 20 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = file(lines);
    const present = presentRows(diffFile.hunks);
    const sides = diffSides(scopeDiffRevs(session, "head"), diffFile)!;

    const a1 = makeAnnotation({ id: "a1", startLine: 10, endLine: 10, level: "WARNING" });
    const a2 = makeAnnotation({ id: "a2", startLine: 10, endLine: 10, level: "FAILURE" });
    const item1 = { annotation: a1, sourceRev: HEAD, provenance: null };
    const item2 = { annotation: a2, sourceRev: HEAD, provenance: null };
    const result = placeAnnotations([item1, item2], session, sides, emptyLookup, present);

    expect(result.ranges.get("RIGHT:10")).toBe("FAILURE");
    expect(result.groups.get("RIGHT:10")).toEqual([item1, item2]);
  });

  it("maps into a commit scope via a line map (different line number)", () => {
    const lines = Array.from({ length: 25 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = file(lines);
    const present = presentRows(diffFile.hunks);
    const sides = diffSides(scopeDiffRevs(session, C1), diffFile)!;

    const annotation = makeAnnotation({ startLine: 10, endLine: 10 });
    const anchor = annotationAnchor(annotation, HEAD);
    expect(anchor.line).toBe(10);
    const requests = annotationLineMapRequests([{ annotation, sourceRev: HEAD }], session, sides);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.from).toEqual({ rev: HEAD, path: "src/widget.ts" });
    expect(requests[0]?.to).toEqual({ rev: C1, path: "src/widget.ts" });

    // Server says line 10 at HEAD maps to line 15 in C1
    const mapPayload: LineMapPayload = {
      status: "mapped",
      hunks: [{ fromStart: 5, fromCount: 0, toStart: 5, toCount: 5 }],
    };
    const lookup: LineMapLookup = (from: BlobRef, to: BlobRef) => {
      if (from.rev === HEAD && to.rev === C1) return mapPayload;
      return undefined;
    };

    const item = { annotation, sourceRev: HEAD, provenance: "head" as const };
    const result = placeAnnotations([item], session, sides, lookup, present);
    expect(result.unplaced).toHaveLength(0);
    expect(result.byId.get(annotation.id)?.line).toBe(15);
    expect(result.groups.get("RIGHT:15")).toEqual([item]);
    expect(result.ranges.get("RIGHT:15")).toBe("FAILURE");
  });

  it("marks as not-in-blob in a scope where the line does not exist", () => {
    const lines = Array.from({ length: 20 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = file(lines);
    const present = presentRows(diffFile.hunks);
    const sides = diffSides(scopeDiffRevs(session, C1), diffFile)!;

    const annotation = makeAnnotation({ startLine: 10, endLine: 10 });
    // Line was deleted or absent in C1
    const mapPayload: LineMapPayload = {
      status: "mapped",
      hunks: [{ fromStart: 8, fromCount: 5, toStart: 8, toCount: 0 }],
    };
    const lookup: LineMapLookup = () => mapPayload;

    const item = { annotation, sourceRev: HEAD, provenance: "head" as const };
    const result = placeAnnotations([item], session, sides, lookup, present);
    expect(result.byId.size).toBe(0);
    expect(result.groups.size).toBe(0);
    expect(result.unplaced).toEqual([
      {
        annotation,
        reason: "not-in-blob",
        line: null,
        startLine: null,
        sourceRev: HEAD,
        provenance: "head",
      },
    ]);
  });

  it("puts placed annotations outside rendered hunks into unplaced without expanding context", () => {
    // Diff file only renders lines 1..10
    const lines = Array.from({ length: 10 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = file(lines);
    const present = presentRows(diffFile.hunks);
    const sides = diffSides(scopeDiffRevs(session, "head"), diffFile)!;

    // Annotation on line 50 (exists in file, but not rendered in this diff)
    const annotation = makeAnnotation({ startLine: 50, endLine: 50 });
    const item = { annotation, sourceRev: HEAD, provenance: null };
    const result = placeAnnotations([item], session, sides, emptyLookup, present);

    // Unlike threads (which populate result.hidden to trigger contextRegions/spliceContext),
    // annotations go straight to unplaced with reason "no-row" and line 50!
    expect(result.byId.size).toBe(0);
    expect(result.groups.size).toBe(0);
    expect(result.unplaced).toEqual([
      {
        annotation,
        reason: "no-row",
        line: 50,
        startLine: null,
        sourceRev: HEAD,
        provenance: null,
      },
    ]);
  });

  it("gives an unrendered range its start line, and a single unrendered row none", () => {
    const lines = Array.from({ length: 10 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = file(lines);
    const present = presentRows(diffFile.hunks);
    const sides = diffSides(scopeDiffRevs(session, "head"), diffFile)!;
    const range = makeAnnotation({ id: "range", startLine: 48, endLine: 50 });
    const single = makeAnnotation({ id: "single", startLine: 60, endLine: 60 });
    const result = placeAnnotations(
      [range, single].map((annotation) => ({ annotation, sourceRev: HEAD, provenance: null })),
      session,
      sides,
      emptyLookup,
      present,
    );
    expect(result.unplaced.map(({ line, startLine }) => ({ line, startLine }))).toEqual([
      { line: 50, startLine: 48 },
      { line: 60, startLine: null },
    ]);
  });
});
