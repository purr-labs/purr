import { it, expect, vi } from "vitest";
import { queryClient } from "../queryClient.ts";
import { closeTab } from "../queries.ts";
import { installViewReaction, openViewReactionTab } from "../lib/viewReaction.ts";
import { fixtureRef, makeRangeView, makeSession } from "../test/fixtures.tsx";
import { rangeViewQuery } from "./range.ts";
import { prKey, sessionKey } from "./keys.ts";

it("an old range read cannot react after close and reopen", async () => {
  queryClient.clear();
  const moved = vi.fn();
  const stop = installViewReaction(moved);
  const def = rangeViewQuery(fixtureRef, "A", "since:abcdef01", "shown");
  queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "A" }));
  queryClient.setQueryData(def.queryKey, makeRangeView({ resolution: "one" }));

  let resolve!: (value: ReturnType<typeof makeRangeView>) => void;
  const pending = queryClient
    .fetchQuery({
      ...def,
      staleTime: 0,
      retry: false,
      queryFn: () =>
        new Promise<ReturnType<typeof makeRangeView>>((r) => {
          resolve = r;
        }),
    })
    .catch((e: unknown) => e);

  closeTab(prKey(fixtureRef));
  openViewReactionTab(prKey(fixtureRef));
  queryClient.setQueryData(def.queryKey, makeRangeView({ resolution: "current" }));

  resolve(makeRangeView({ resolution: "old" }));
  await pending;

  expect(queryClient.getQueryData(def.queryKey)).toMatchObject({ resolution: "current" });
  expect(moved).not.toHaveBeenCalled();
  stop();
  queryClient.clear();
});
