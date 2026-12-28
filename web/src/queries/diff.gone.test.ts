import type { ChangedSinceReviewEntry, SessionPayload } from "@purr/api-types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { goneKey } from "../lib/gonePath.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeSession } from "../test/fixtures.tsx";
import { diffQuery, prefetchDiffs } from "./diff.ts";
import { sessionKey } from "./keys.ts";

const entry: ChangedSinceReviewEntry = {
  path: "src/legacy.md",
  headPath: null,
  status: "removed",
  lines: 1,
  groups: [],
  fileId: "base:src/legacy.md",
  items: [
    {
      id: "x",
      version: "v",
      kind: "removed",
      count: 1,
      left: 1,
      done: [],
      firstLine: "gone()",
      placements: [],
    },
  ],
};
const key = goneKey(entry);
const fetchStub = vi.fn();
const seed = (changedSinceReview: ChangedSinceReviewEntry[]): void => {
  const session = makeSession({ base: "base-sha", head: "head-sha" });
  queryClient.setQueryData<SessionPayload>(sessionKey(fixtureRef), {
    ...session,
    summary: { ...session.summary, changedSinceReview },
  });
};
const diffNow = () =>
  queryClient.fetchQuery(diffQuery(fixtureRef, "unbound", "head", key, 3, false));

beforeEach(() => vi.stubGlobal("fetch", fetchStub));
afterEach(() => {
  expect(fetchStub).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  queryClient.clear();
});

it("a deleted file has a diff with no rows, of what All changes compares", async () => {
  seed([entry]);
  expect(await diffNow()).toMatchObject({
    revs: { left: "base-sha", right: "head-sha" },
    whitespaceOnly: false,
    files: [
      { displayPath: key, oldPath: "src/legacy.md", path: null, status: "removed", hunks: [] },
    ],
  });
});

it("is the same with nothing left in it: what is left the session says, as it is now", async () => {
  seed([]);
  const empty = await diffNow();
  queryClient.clear();
  seed([{ ...entry, atHead: { path: "src/now.md", blob: "b1ob" } }]);
  expect(await diffNow()).toEqual(empty);
});

it("is never asked for with others", async () => {
  seed([entry]);
  await prefetchDiffs(fixtureRef, "unbound", "head", [key], 100_000, false);
});
