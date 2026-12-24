import { describe, expect, it } from "vitest";
import type { SessionPayload } from "@purr/api-types";
import { makeCommit, makeSession } from "../test/fixtures.tsx";
import { outdatesArtifactLists, outdatesReviewViews } from "./sessionChange.ts";

const prev: SessionPayload = { ...makeSession({ commits: [makeCommit()] }), snapshotId: "s1" };

describe("what an adopted session answer changes", () => {
  it.each<[string, Partial<SessionPayload>, { views: boolean; lists: boolean }]>([
    ["nothing", {}, { views: false, lists: false }],
    ["the snapshot", { snapshotId: "s2" }, { views: true, lists: true }],
    ["the head", { head: "b".repeat(40) }, { views: true, lists: true }],
    [
      "the whitespace mode",
      { mode: prev.mode === "hidden" ? "shown" : "hidden" },
      { views: true, lists: false },
    ],
    [
      "a commit list that finished loading",
      { commits: [...prev.commits, makeCommit({ oid: "c".repeat(40) })] },
      { views: false, lists: true },
    ],
  ])("%s", (_what, change, expected) => {
    const next = { ...prev, ...change };
    expect({
      views: outdatesReviewViews(prev, next),
      lists: outdatesArtifactLists(prev, next),
    }).toEqual(expected);
  });
});
