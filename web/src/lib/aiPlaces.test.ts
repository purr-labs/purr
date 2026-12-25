import type { AiPlace, AiView } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { makeCommit, makeFile, makeSession } from "../test/fixtures.tsx";
import { destinationOf, isOlderView } from "./aiPlaces.ts";

const session = makeSession({
  commits: [makeCommit({ oid: "c1" })],
  headFiles: [makeFile("src/new.ts", { oldPath: "src/old.ts" })],
});
const view: AiView = { snapshotId: "s", scope: null, resolution: session.identities.head };

const place = (over: Partial<AiPlace> = {}): AiPlace => ({
  text: "src/new.ts:4-6",
  path: "src/new.ts",
  line: 4,
  side: "RIGHT",
  rev: session.head,
  ...over,
});

describe("where a place in an answer leads", () => {
  it("to its line in the diff on screen, a file's old name included", () => {
    expect(destinationOf(place(), view, session, "head")).toEqual({
      kind: "diff",
      path: "src/new.ts",
      target: { kind: "line", side: "RIGHT", line: 4 },
      widenContext: true,
    });
    const before = place({ path: "src/old.ts", side: "LEFT", rev: session.base });
    expect(destinationOf(before, view, session, "head")).toMatchObject({
      kind: "diff",
      path: "src/new.ts",
      target: { side: "LEFT", line: 4 },
    });
  });

  it("to the file as it was, when the diff on screen has no such file or is another view", () => {
    const elsewhere = place({ path: "src/other.ts" });
    const blob = { kind: "blob", path: "src/other.ts", rev: session.head, line: 4 };
    expect(destinationOf(elsewhere, view, session, "head")).toEqual(blob);
    expect(destinationOf(place(), view, session, "c1")).toMatchObject({ kind: "blob" });
    const older = { ...view, resolution: "older" };
    expect(destinationOf(place(), older, session, "head")).toMatchObject({ kind: "blob" });
  });

  it("nowhere, when purr does not have that version any more", () => {
    const gone = place({ path: "src/other.ts", rev: "gone" });
    expect(destinationOf(gone, view, session, "head")).toBeNull();
  });
});

describe("whether the view asked about has moved on", () => {
  it("tells by its token, and says no while it cannot tell", () => {
    expect(isOlderView(session, view)).toBe(false);
    expect(isOlderView(session, { ...view, resolution: "older" })).toBe(true);
    expect(isOlderView(session, { ...view, scope: "since:unknown" })).toBe(false);
  });
});
