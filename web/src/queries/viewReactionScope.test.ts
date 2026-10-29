import { runSessionRefresh } from "./sessionMutations.ts";
import { it, expect, vi } from "vitest";
import { hashKey } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";
import { fixtureRef as pr, makeSession, makeRangeView, makeCommit } from "../test/fixtures.tsx";
import { sessionQuery } from "./session.ts";
import { rangeViewQuery } from "./range.ts";
import { rangeViewKey, marksKey } from "./keys.ts";
import { installViewReaction } from "../lib/viewReaction.ts";
const scope = "since:" + "a".repeat(40),
  oid = "b".repeat(40);
it("two variants accepting the same new resolution trigger one scope reaction", () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
  const shown = rangeViewKey(pr, "A", scope, "shown"),
    hidden = rangeViewKey(pr, "A", scope, "hidden"),
    marks = marksKey(pr, "A", scope, "shown");
  client.setQueryData(shown, makeRangeView({ resolution: "r1" }));
  client.setQueryData(hidden, makeRangeView({ resolution: "r1", mode: "hidden" }));
  const moved = vi.fn(),
    off = installViewReaction(moved);
  client.setQueryData(shown, makeRangeView({ resolution: "r2" }));
  client.setQueryData(marks, { accepted: "r2" });
  client.setQueryData(hidden, makeRangeView({ resolution: "r2", mode: "hidden" }));
  expect({ reactions: moved.mock.calls.length, marks: client.getQueryData(marks) }).toEqual({
    reactions: 1,
    marks: { accepted: "r2" },
  });
  off();
  client.clear();
});
it("first fetch of another ws variant at a new token invalidates the old variant", () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
  const shown = rangeViewKey(pr, "A", scope, "shown"),
    hidden = rangeViewKey(pr, "A", scope, "hidden");
  client.setQueryData(shown, makeRangeView({ resolution: "r1" }));
  const moved = vi.fn(),
    off = installViewReaction(moved);
  client.setQueryData(hidden, makeRangeView({ resolution: "r2", mode: "hidden" }));
  expect({
    reactions: moved.mock.calls.length,
    invalidated: client.getQueryState(shown)?.isInvalidated,
  }).toEqual({ reactions: 1, invalidated: true });
  off();
  client.clear();
});
it.each(["query", "refresh"] as const)(
  "session %s publication emits success and reaches the reaction",
  async (kind) => {
    const client = queryClient,
      def = sessionQuery(pr);
    client.clear();
    const make = (resolution: string) =>
      makeSession({ snapshotId: "A", commits: [makeCommit({ oid, resolution })] });
    client.setQueryData(def.queryKey, make("r1"));
    const moved = vi.fn(),
      off = installViewReaction(moved);
    const actions: string[] = [];
    const unsub = client.getQueryCache().subscribe((event) => {
      if (event.query.queryHash === hashKey(def.queryKey) && event.type === "updated")
        actions.push(event.action.type);
    });
    if (kind === "refresh") await runSessionRefresh(client, pr, async () => make("r2"));
    else client.setQueryData(def.queryKey, make("r2"));
    expect(actions).toContain("success");
    expect(moved).toHaveBeenCalledTimes(1);
    unsub();
    off();
    client.clear();
  },
);
it("seeds emit success; first sight records and a later changed-token seed reacts", () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
  const d = rangeViewQuery(pr, "A", scope, "shown");
  const moved = vi.fn(),
    off = installViewReaction(moved);
  const actions: string[] = [];
  const unsub = client.getQueryCache().subscribe((event) => {
    if (event.query.queryHash === hashKey(d.queryKey) && event.type === "updated")
      actions.push(event.action.type);
  });
  client.setQueryData(d.queryKey, makeRangeView({ resolution: "r1" }));
  expect(actions).toContain("success");
  expect(moved).not.toHaveBeenCalled();
  client.removeQueries({ queryKey: d.queryKey, exact: true });
  client.setQueryData(d.queryKey, makeRangeView({ resolution: "r2" }));
  expect(moved).toHaveBeenCalledTimes(1);
  unsub();
  off();
  client.clear();
});
