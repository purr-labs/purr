import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

import { installViewReaction } from "./viewReaction.ts";
import { prKey, rangeViewKey, sessionKey } from "../queries.ts";
import { fixtureRef, makeCommit, makeRangeView, makeSession } from "../test/fixtures.tsx";

const RANGE = `${"c".repeat(40)}..${"d".repeat(40)}`;
const PR = prKey(fixtureRef);

const setup = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  const moved: string[] = [];
  installViewReaction(client, (_pr, scope) => moved.push(scope));
  const diffKey = ["diff", PR, RANGE, "a.ts", 3, false];
  const bulkKey = ["diff-bulk", PR, RANGE, 3, false];
  const shapeKey = ["shape", PR, RANGE, "head-sha", false];
  const marksKey = ["marks", PR, RANGE];
  const headDiff = ["diff", PR, "head", "a.ts", 3, false];
  for (const key of [diffKey, bulkKey, shapeKey, marksKey, headDiff])
    client.setQueryData(key, { x: 1 });
  return { client, moved, diffKey, bulkKey, shapeKey, marksKey, headDiff };
};

describe("the view-moved reaction", () => {
  it("only records a view's first resolution", () => {
    const { client, moved, diffKey } = setup();
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView({ resolution: "r1" }));
    expect(moved).toEqual([]);
    expect(client.getQueryState(diffKey)?.isInvalidated).toBe(false);
  });

  it("refreshes a scope once when its resolution changes: diffs kept, bulk removed, shape and decorations refreshed", () => {
    const { client, moved, diffKey, bulkKey, shapeKey, marksKey, headDiff } = setup();
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView({ resolution: "r1" }));
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView({ resolution: "r2" }));
    expect(moved).toEqual([RANGE]);
    expect(client.getQueryState(diffKey)?.isInvalidated).toBe(true);
    expect(client.getQueryData(diffKey)).toBeDefined();
    expect(client.getQueryData(bulkKey)).toBeUndefined();
    expect(client.getQueryState(shapeKey)?.isInvalidated).toBe(true);
    expect(client.getQueryData(marksKey)).toBeUndefined();
    expect(client.getQueryState(headDiff)?.isInvalidated).toBe(false);
    expect(client.getQueryData(rangeViewKey(fixtureRef, RANGE))).toBeDefined();
  });

  it("ignores a write that keeps the token (a reviewed toggle)", () => {
    const { client, moved } = setup();
    const view = makeRangeView({ resolution: "r1" });
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), view);
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), {
      ...view,
      files: view.files.map((file) => ({ ...file, reviewed: true })),
    });
    expect(moved).toEqual([]);
  });

  it("refreshes a merge commit's scope when its commit view's token changes in the session", () => {
    const { client, moved } = setup();
    const merge = "e".repeat(40);
    const mergeDiff = ["diff", PR, merge, "a.ts", 3, false];
    client.setQueryData(mergeDiff, { x: 1 });
    client.setQueryData(
      sessionKey(fixtureRef),
      makeSession({ commits: [makeCommit({ oid: merge, resolution: "m1" })] }),
    );
    client.setQueryData(
      sessionKey(fixtureRef),
      makeSession({ commits: [makeCommit({ oid: merge, resolution: "m2" })] }),
    );
    expect(moved).toEqual([merge]);
    expect(client.getQueryState(mergeDiff)?.isInvalidated).toBe(true);
  });

  it("a diff fetch still in flight from the old resolution can't land as current", async () => {
    const { client, diffKey } = setup();
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView({ resolution: "r1" }));
    let answer: ((value: unknown) => void) | undefined;
    // An inactive prefetch asked at r1.
    const stale = client
      .fetchQuery({
        queryKey: diffKey,
        queryFn: () => new Promise((resolve) => (answer = resolve)),
        staleTime: 0,
      })
      .catch(() => null);
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView({ resolution: "r2" }));
    answer?.({ old: true });
    await stale;
    await vi.waitFor(() => expect(client.getQueryState(diffKey)?.isInvalidated).toBe(true));
    expect(client.getQueryData(diffKey)).toEqual({ x: 1 });
  });

  it("a view already cached when the reaction installs is its first sight", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const diffKey = ["diff", PR, RANGE, "a.ts", 3, false];
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView({ resolution: "r1" }));
    client.setQueryData(diffKey, { x: 1 });
    const merge = "e".repeat(40);
    client.setQueryData(
      sessionKey(fixtureRef),
      makeSession({ commits: [makeCommit({ oid: merge, resolution: "m1" })] }),
    );
    const moved: string[] = [];
    installViewReaction(client, (_pr, scope) => moved.push(scope));
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView({ resolution: "r2" }));
    client.setQueryData(
      sessionKey(fixtureRef),
      makeSession({ commits: [makeCommit({ oid: merge, resolution: "m2" })] }),
    );
    expect(moved).toEqual([RANGE, merge]);
    expect(client.getQueryState(diffKey)?.isInvalidated).toBe(true);
  });

  it("uninstalls", () => {
    const client = new QueryClient();
    const onMoved = vi.fn();
    const stop = installViewReaction(client, onMoved);
    stop();
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView({ resolution: "r1" }));
    client.setQueryData(rangeViewKey(fixtureRef, RANGE), makeRangeView({ resolution: "r2" }));
    expect(onMoved).not.toHaveBeenCalled();
  });
});
