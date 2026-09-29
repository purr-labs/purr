import { describe, expect, it } from "vitest";

import { pathAtScope, pathAtScopeCached, type AnchorSession } from "./threadPlacement.ts";

/** A session whose commit file lists count reads, so the rename walk is observable. */
const countingSession = (): { session: AnchorSession; reads: () => number } => {
  let reads = 0;
  const files = Array.from({ length: 50 }, (_, i) => {
    const path = `src/file${i}.ts`;
    return {
      get path() {
        reads++;
        return path;
      },
      oldPath: path,
      blob: "b",
    };
  });
  const commits = Array.from({ length: 20 }, (_, i) => ({
    oid: (i + 1).toString(16).padStart(40, "0"),
    left: "mock",
    files,
  }));
  const session: AnchorSession = {
    base: "0".repeat(40),
    head: commits.at(-1)!.oid,
    headFiles: [],
    commits,
    sinceRevs: [],
  };
  return { session, reads: () => reads };
};

describe("pathAtScopeCached", () => {
  it("answers like pathAtScope, walking the renames once per session, scope, and path", () => {
    const { session, reads } = countingSession();
    const scope = session.commits[0]!.oid;
    const first = pathAtScopeCached(session, scope, "src/file7.ts");
    const afterFirst = reads();
    expect(afterFirst).toBeGreaterThan(0);
    // Every other mounted file body asks again for the same annotation path.
    for (let i = 0; i < 100; i++) pathAtScopeCached(session, scope, "src/file7.ts");
    expect(reads()).toBe(afterFirst);
    expect(first).toBe(pathAtScope(session, scope, "src/file7.ts"));
  });

  it("never serves a refreshed session (a new object) the previous one's answer", () => {
    const a = countingSession();
    const b = countingSession();
    const scope = a.session.commits[0]!.oid;
    pathAtScopeCached(a.session, scope, "src/file1.ts");
    pathAtScopeCached(b.session, scope, "src/file1.ts");
    expect(b.reads()).toBeGreaterThan(0);
  });
});
