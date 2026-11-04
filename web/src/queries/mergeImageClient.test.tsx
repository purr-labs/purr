import { projectChecks } from "./checksMutations.ts";
import { runSessionRefresh } from "./sessionMutations.ts";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderHook, render, act, cleanup } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";
import {
  fixtureRef as pr,
  makeSession,
  makeChecksPayload,
  emptyReview,
  makeMergeBox,
  mergeRead,
  resetUi,
} from "../test/fixtures.tsx";
import { dependencyItem } from "../test/dependencyFixtures.tsx";
import {
  mergePullRequest,
  deleteHeadBranch,
  disableAutoMerge,
  resetActionLatches,
} from "../actions.ts";
import { mergeBoxQuery } from "./merge.ts";
import { checksQuery } from "./checks.ts";
import { reviewQuery } from "./review.ts";
import { sessionQuery } from "./session.ts";
import { dependencyChangesQuery } from "./dependencies.ts";
import { checkAnnotationsQuery } from "./checkAnnotations.ts";
import { useImageUrlResolver } from "../queries.ts";
import { resetMergeOperationsForTests } from "../lib/mergeOperations.ts";
import { prKey } from "./keys.ts";
import { FileAnnotationsProvider } from "../components/FileAnnotations.tsx";
const wrapper = ({ children }: any) =>
  createElement(QueryClientProvider, { client: queryClient }, children);
const op = {
  opId: "op-r2",
  prKey: prKey(pr),
  revision: "r1",
  clientToken: "tok-r2",
  state: "merged" as const,
  origin: "ours" as const,
  startedAt: new Date().toISOString(),
  requested: { action: "merge" as const, bypass: false },
  target: "main",
  layers: null,
  acked: true,
};
beforeEach(() => {
  queryClient.clear();
  resetActionLatches();
  resetMergeOperationsForTests();
  resetUi({
    pr,
    tabs: [pr],
    scope: "head",
    booted: true,
    routeSettled: true,
    showDependencyInsights: true,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  queryClient.clear();
});
it.each(["merge", "delete"])("%s writes checks to the client", async (kind) => {
  const initial = makeChecksPayload({ prState: "OPEN" }),
    next = makeChecksPayload({ prState: "MERGED" });
  queryClient.setQueryData(checksQuery(pr).queryKey, initial);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () =>
        String(url).endsWith("/review")
          ? emptyReview
          : String(url).endsWith("/checks")
            ? next
            : { checks: next, operation: op, branchDeleted: true },
    })),
  );
  if (kind === "merge")
    await mergePullRequest({
      action: "merge",
      pin: "pin",
      clientToken: "tok-r2",
      method: "SQUASH",
      expectedHeadOid: "h",
      commitHeadline: "title",
      commitBody: "",
      deleteBranch: false,
    });
  else await deleteHeadBranch();
  const data = queryClient.getQueryData(checksQuery(pr).queryKey);
  expect(projectChecks(queryClient, pr, data)?.prState).toBe("MERGED");
});
it("merge refreshes the timeline in the client", async () => {
  const next = { ...emptyReview, reviewerProbe: "new" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () =>
        String(url).endsWith("/review")
          ? next
          : { checks: makeChecksPayload(), operation: op, branchDeleted: false },
    })),
  );
  await mergePullRequest({
    action: "merge",
    pin: "pin",
    clientToken: "tok-r2",
    method: "SQUASH",
    expectedHeadOid: "h",
    commitHeadline: "title",
    commitBody: "",
    deleteBranch: false,
  });
  expect(queryClient.getQueryData(reviewQuery(pr).queryKey)).toMatchObject({
    reviewerProbe: "new",
  });
});
it("standalone merge commands retain their active-client default", async () => {
  queryClient.setQueryData(mergeBoxQuery(pr).queryKey, mergeRead(makeMergeBox()));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({}) })),
  );
  await disableAutoMerge();
  expect(queryClient.getQueryState(mergeBoxQuery(pr).queryKey)?.isInvalidated).toBe(true);
});
it("image resolver tracks Refresh A to B", async () => {
  queryClient.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
  const r = renderHook(() => useImageUrlResolver(), { wrapper });
  expect(r.result.current("./i.png")).toContain("snapshot=A");
  await act(async () => {
    await runSessionRefresh(queryClient, pr, async () => makeSession({ snapshotId: "B" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(r.result.current("./i.png")).toContain("snapshot=B");
});
it("cold image resolver does not expose an unpinned raw request", () => {
  const r = renderHook(() => useImageUrlResolver(), { wrapper });
  const url = r.result.current("./i.png");
  expect(url).not.toContain("/raw?");
});
it("null manifest lookup is not dispatched", async () => {
  const session = makeSession({ snapshotId: "A" }),
    item = dependencyItem({ origin: "manifest", lookup: null });
  queryClient.setQueryData(sessionQuery(pr).queryKey, session);
  queryClient.setQueryData(
    dependencyChangesQuery(pr, "A", "head", session.base, session.head).queryKey,
    { scope: "head", view: session.head, items: [item], notes: [] },
  );
  queryClient.setQueryData(checkAnnotationsQuery(pr, "A", "head").queryKey, {
    scope: "head",
    view: session.head,
    head: session.head,
    items: [],
    runs: [],
    truncated: [],
    loading: false,
  });
  const fetch = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetch);
  render(createElement(FileAnnotationsProvider, { scope: "head", children: null }), { wrapper });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(fetch).not.toHaveBeenCalled();
});
