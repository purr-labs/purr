import { describe, expect, it, vi } from "vitest";
import { plainQuery } from "@purr/search-query";
import { QueryObserver } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";

import { debugViewReaction, installViewReaction } from "./viewReaction.ts";
import {
  bulkDiffKey,
  closeTab,
  diffKey,
  getClientEpoch,
  marksKey,
  moveComparisonKey,
  movesKey,
  prKey,
  rangeViewKey,
  searchKey,
  sessionKey,
  shapeKey,
} from "../queries.ts";
import { sessionQuery } from "../queries/session.ts";
import { fixtureRef, makeCommit, makeRangeView, makeSession, resetUi } from "../test/fixtures.tsx";
import { closeTab as storeCloseTab, openTab as storeOpenTab, onTabClose } from "../store.ts";

const RANGE = `${"c".repeat(40)}..${"d".repeat(40)}`;

const setup = () => {
  const client = queryClient;
  client.clear();
  const moved: string[] = [];
  installViewReaction((_pr, scope) => moved.push(scope));
  const diffKeyVal = diffKey(fixtureRef, "unbound", RANGE, "a.ts", 3, false);
  const bulkKey = bulkDiffKey(fixtureRef, "unbound", RANGE, 3, false);
  const shapeKeyVal = shapeKey(fixtureRef, "unbound", RANGE, "head-sha", false);
  const sampleMarksKey = marksKey(fixtureRef, "unbound", RANGE, "shown");
  const headDiff = diffKey(fixtureRef, "unbound", "head", "a.ts", 3, false);
  for (const key of [diffKeyVal, bulkKey, shapeKeyVal, sampleMarksKey, headDiff])
    client.setQueryData(key, { x: 1 });
  return {
    client,
    moved,
    seededDiffKey: diffKeyVal,
    bulkKey,
    seededShapeKey: shapeKeyVal,
    sampleMarksKey,
    headDiff,
  };
};

describe("the view-moved reaction", () => {
  it("only records a view's first resolution", () => {
    const { client, moved, seededDiffKey } = setup();
    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r1" }),
    );
    expect(moved).toEqual([]);
    expect(client.getQueryState(seededDiffKey)?.isInvalidated).toBe(false);
  });

  it("refreshes a scope once when its resolution changes: diffs kept, bulk removed, shape and decorations refreshed", () => {
    const { client, moved, seededDiffKey, bulkKey, seededShapeKey, sampleMarksKey, headDiff } =
      setup();
    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r1" }),
    );
    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r2" }),
    );
    expect(moved).toEqual([RANGE]);
    expect(client.getQueryState(seededDiffKey)?.isInvalidated).toBe(true);
    expect(client.getQueryData(seededDiffKey)).toBeDefined();
    expect(client.getQueryData(bulkKey)).toBeUndefined();
    expect(client.getQueryState(seededShapeKey)?.isInvalidated).toBe(true);
    expect(client.getQueryData(sampleMarksKey)).toBeUndefined();
    expect(client.getQueryState(headDiff)?.isInvalidated).toBe(false);
    expect(client.getQueryData(rangeViewKey(fixtureRef, "unbound", RANGE, "shown"))).toBeDefined();
  });

  it("ignores a write that keeps the token (a reviewed toggle)", () => {
    const { client, moved } = setup();
    const view = makeRangeView({ resolution: "r1" });
    client.setQueryData(rangeViewKey(fixtureRef, "unbound", RANGE, "shown"), view);
    client.setQueryData(rangeViewKey(fixtureRef, "unbound", RANGE, "shown"), {
      ...view,
      files: view.files.map((file) => ({ ...file, reviewed: true })),
    });
    expect(moved).toEqual([]);
  });

  it("refreshes a merge commit's scope when its commit view's token changes in the session", () => {
    const { client, moved } = setup();
    const merge = "e".repeat(40);
    const mergeDiff = diffKey(fixtureRef, "unbound", merge, "a.ts", 3, false);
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
    const { client, seededDiffKey } = setup();
    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r1" }),
    );
    let answer: ((value: unknown) => void) | undefined;
    // An inactive prefetch asked at r1.
    const stale = client
      .fetchQuery({
        queryKey: seededDiffKey,
        queryFn: () => new Promise((resolve) => (answer = resolve)),
        staleTime: 0,
      })
      .catch(() => null);
    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r2" }),
    );
    answer?.({ old: true });
    await stale;
    await vi.waitFor(() => expect(client.getQueryState(seededDiffKey)?.isInvalidated).toBe(true));
    expect(client.getQueryData(seededDiffKey)).toEqual({ x: 1 });
  });

  it("a view already cached when the reaction installs is its first sight", () => {
    const client = queryClient;
    client.clear();
    const diffKeyVal = diffKey(fixtureRef, "unbound", RANGE, "a.ts", 3, false);
    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r1" }),
    );
    client.setQueryData(diffKeyVal, { x: 1 });
    const merge = "e".repeat(40);
    client.setQueryData(
      sessionKey(fixtureRef),
      makeSession({ commits: [makeCommit({ oid: merge, resolution: "m1" })] }),
    );
    const moved: string[] = [];
    installViewReaction((_pr, scope) => moved.push(scope));
    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r2" }),
    );
    client.setQueryData(
      sessionKey(fixtureRef),
      makeSession({ commits: [makeCommit({ oid: merge, resolution: "m2" })] }),
    );
    expect(moved).toEqual([RANGE, merge]);
    expect(client.getQueryState(diffKeyVal)?.isInvalidated).toBe(true);
  });

  const scope = "since:" + "a".repeat(40);
  it.each(["range", "search", "marks", "moves", "move-compare"])(
    "accepted token change refreshes %s",
    async (area) => {
      const client = queryClient;
      client.clear();
      client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
      const range = rangeViewKey(fixtureRef, "A", scope, "shown");
      const hidden = rangeViewKey(fixtureRef, "A", scope, "hidden");
      const marks = marksKey(fixtureRef, "A", scope, "shown");
      const search = searchKey(fixtureRef, "A", {
        query: plainQuery("needle"),
        mode: "diff",
        ctx: 3,
        scope,
        include: "",
        exclude: "",
        hideWhitespace: false,
      });
      const moves = movesKey(fixtureRef, "A", scope);
      const moveCompare = moveComparisonKey(fixtureRef, "A", "m1", scope, "base1", "head1");
      client.setQueryData(range, makeRangeView({ resolution: "r1" }));
      client.setQueryData(hidden, makeRangeView({ resolution: "r1", mode: "hidden" }));
      client.setQueryData(marks, { old: true });
      client.setQueryData(search, { old: true });
      client.setQueryData(moves, { old: true });
      client.setQueryData(moveCompare, { old: true });
      const off = installViewReaction();
      client.setQueryData(range, makeRangeView({ resolution: "r2" }));
      if (area === "range") expect(client.getQueryState(hidden)?.isInvalidated).toBe(true);
      if (area === "search") expect(client.getQueryState(search)?.isInvalidated).toBe(true);
      if (area === "marks") expect(client.getQueryData(marks)).toBeUndefined();
      if (area === "moves") expect(client.getQueryData(moves)).toBeUndefined();
      if (area === "move-compare") expect(client.getQueryData(moveCompare)).toBeUndefined();
      off();
      client.clear();
    },
  );

  it("late old-snapshot range update cannot reset current-snapshot marks", () => {
    const client = queryClient;
    client.clear();
    client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "B" }));
    client.setQueryData(
      rangeViewKey(fixtureRef, "B", scope, "shown"),
      makeRangeView({ resolution: "B-token" }),
    );
    const marks = marksKey(fixtureRef, "B", scope, "shown");
    client.setQueryData(marks, { current: true });
    const off = installViewReaction();
    client.setQueryData(
      rangeViewKey(fixtureRef, "A", scope, "shown"),
      makeRangeView({ resolution: "A-token" }),
    );
    expect(client.getQueryData(marks)).toEqual({ current: true });
    off();
    client.clear();
  });

  it("invalidating an older ws variant does not count as accepting its token again", () => {
    const client = queryClient;
    client.clear();
    client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    const shown = rangeViewKey(fixtureRef, "A", scope, "shown");
    const hidden = rangeViewKey(fixtureRef, "A", scope, "hidden");
    client.setQueryData(shown, makeRangeView({ resolution: "r1" }));
    client.setQueryData(hidden, makeRangeView({ resolution: "r1", mode: "hidden" }));
    const moved = vi.fn();
    const off = installViewReaction(moved);
    client.setQueryData(shown, makeRangeView({ resolution: "r2" }));
    expect(moved).toHaveBeenCalledTimes(1);
    off();
    client.clear();
  });

  it("a repeated accepted token does not clear newly loaded marks", () => {
    const client = queryClient;
    client.clear();
    client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    const shown = rangeViewKey(fixtureRef, "A", scope, "shown");
    const hidden = rangeViewKey(fixtureRef, "A", scope, "hidden");
    const marks = marksKey(fixtureRef, "A", scope, "shown");
    client.setQueryData(shown, makeRangeView({ resolution: "r1" }));
    client.setQueryData(hidden, makeRangeView({ resolution: "r1", mode: "hidden" }));
    const off = installViewReaction();
    client.setQueryData(shown, makeRangeView({ resolution: "r2" }));
    client.setQueryData(marks, { forResolution: "r2" });
    client.setQueryData(shown, makeRangeView({ resolution: "r2" }));
    expect(client.getQueryData(marks)).toEqual({ forResolution: "r2" });
    off();
    client.clear();
  });

  it("resolution change refreshes an already visible search", async () => {
    const client = queryClient;
    client.clear();
    client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
    const range = rangeViewKey(fixtureRef, "A", scope, "shown");
    client.setQueryData(range, makeRangeView({ resolution: "r1" }));
    const key = searchKey(fixtureRef, "A", {
      query: plainQuery("needle"),
      mode: "diff",
      ctx: 3,
      scope,
      include: "",
      exclude: "",
      hideWhitespace: false,
    });
    client.setQueryData(key, { token: "r1" });
    const fetch = vi.fn(async () => ({ token: "r2" }));
    const observer = new QueryObserver(client, {
      queryKey: key,
      queryFn: fetch,
      staleTime: Infinity,
    });
    const unsub = observer.subscribe(() => {});
    const off = installViewReaction();
    client.setQueryData(range, makeRangeView({ resolution: "r2" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetch).toHaveBeenCalledTimes(1);
    unsub();
    off();
    client.clear();
  });

  it("viewReaction lastSeen drops a closed tab and keeps its epoch tombstone", () => {
    const client = queryClient;
    client.clear();
    const onMoved = vi.fn();
    const stop = installViewReaction(onMoved);
    const key = prKey(fixtureRef);

    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r1" }),
    );

    const before = debugViewReaction(key);
    expect(before.lastSeenCount).toBe(1);
    expect(before.hasTombstone).toBe(false);

    closeTab(key);

    const after = debugViewReaction(key);
    expect(after.lastSeenCount).toBe(0);
    expect(after.hasTombstone).toBe(true);
    expect(after.tombstoneEpoch).toBe(getClientEpoch(key));

    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r2" }),
    );
    expect(onMoved).not.toHaveBeenCalled();
    expect(debugViewReaction(key).lastSeenCount).toBe(0);

    stop();
    client.clear();
  });

  it("reopened tab resumes legitimate resolution reactions without an account switch", () => {
    const c = queryClient;
    c.clear();
    const offTabClose = onTabClose((closedPr) => closeTab(prKey(closedPr)));
    const moved = vi.fn();
    const stop = installViewReaction(moved);
    const testScope = "since:abcdef01";
    resetUi({
      pr: fixtureRef,
      tabs: [fixtureRef, { ...fixtureRef, locator: "L99", number: 99 }],
      scope: testScope,
    });
    c.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "A" }));
    c.setQueryData(
      rangeViewKey(fixtureRef, "A", testScope, "shown"),
      makeRangeView({ resolution: "one" }),
    );
    storeCloseTab(fixtureRef);
    storeOpenTab(fixtureRef);
    c.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "A" }));
    c.setQueryData(
      rangeViewKey(fixtureRef, "A", testScope, "shown"),
      makeRangeView({ resolution: "two" }),
    );
    c.setQueryData(
      rangeViewKey(fixtureRef, "A", testScope, "shown"),
      makeRangeView({ resolution: "three" }),
    );
    expect(moved).toHaveBeenCalled();
    stop();
    offTabClose();
    c.clear();
  });

  it("uninstalls", () => {
    const client = queryClient;
    client.clear();
    const onMoved = vi.fn();
    const stop = installViewReaction(onMoved);
    stop();
    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r1" }),
    );
    client.setQueryData(
      rangeViewKey(fixtureRef, "unbound", RANGE, "shown"),
      makeRangeView({ resolution: "r2" }),
    );
    expect(onMoved).not.toHaveBeenCalled();
  });
});
