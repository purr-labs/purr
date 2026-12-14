import { previousGithubData } from "./account.ts";
import { getClientEpoch } from "./clientEpoch.ts";
import { runDescriptionMutation } from "./sessionMutations.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { StrictMode } from "react";
import { act, render, renderHook, screen } from "@testing-library/react";
import {
  hashKey,
  QueryClientProvider,
  QueryObserver,
  type QueryClient,
} from "@tanstack/react-query";
import type { PrRefPayload } from "@purr/api-types";
import { ApiError, resetAccountRevisionForTests, setAccountRevision } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { handleAccountRevisionChange } from "../queries.ts";
import { reviewQuery, useReview } from "./review.ts";
import { mergeBoxQuery } from "./merge.ts";
import { sessionQuery, useSession } from "./session.ts";
import { marksQuery } from "./marks.ts";
import { rangeViewQuery, rangeViewFailed, useRangeViewFailed } from "./range.ts";
import { connectivityQuery } from "./connectivity.ts";
import { checksQuery } from "./checks.ts";
import { projectChecks, runChecksMutation } from "./checksMutations.ts";
import { identityQuery, useTabIdentities } from "./identity.ts";
import { bootQuery } from "./boot.ts";
import { authQuery } from "./auth.ts";
import {
  makeAuth,
  makeChecksPayload,
  makeMarks,
  makeRangeView,
  makeReview,
  makeSession,
  onlineConnectivity,
  resetUi,
} from "../test/fixtures.tsx";
import { addReviewer, openPr } from "../actions.ts";
import { useUi } from "../store.ts";
import { createProductionHarness, type ProductionHarness } from "../test/productionHarness.tsx";
import { Toolbar } from "../components/Toolbar.tsx";
import { OpenTabRevisionsProvider, PrRevisionProvider } from "../components/PrRevisionProvider.tsx";
import { App, useSessionErrorEscape } from "../App.tsx";
import { resetReviewDemandForTests } from "../lib/reviewDemand.ts";

describe("account changes, query cache invalidation, and tab survival", () => {
  let harness: ProductionHarness;
  const prA: PrRefPayload = {
    locator: "L1",
    repoPath: "octo/purr",
    repoName: "purr",
    repoOwner: "octo",
    number: 7,
    needsAccount: true,
    subjectsKey: "github",
    webLinks: true,
  };
  const prB: PrRefPayload = {
    locator: "L12",
    repoPath: "octo/widgets",
    repoName: "widgets",
    repoOwner: "octo",
    number: 12,
    needsAccount: true,
    subjectsKey: "github",
    webLinks: true,
  };

  beforeEach(async () => {
    resetUi();
    resetAccountRevisionForTests();
    harness = createProductionHarness();
    await setAccountRevision("rev-A");
    // Both PRs are served by the default account, as one identity's tabs are.
    await harness.readActing(prA, prB);
  });

  afterEach(() => {
    resetReviewDemandForTests();
    harness.cleanup();
    resetAccountRevisionForTests();
    resetUi();
    vi.restoreAllMocks();
  });

  const seed = (
    def: { queryKey: readonly unknown[]; meta?: Record<string, unknown> },
    data: unknown,
    client?: QueryClient,
  ): void => {
    const c = client ?? harness.client;
    c.getQueryCache().build(c, {
      queryKey: def.queryKey,
      meta: def.meta,
    });
    c.setQueryData(def.queryKey, data);
  };

  const changeAccount = async (rev = "rev-B"): Promise<void> => {
    await act(async () => {
      await setAccountRevision(rev);
      await handleAccountRevisionChange();
    });
    await harness.advance(0);
  };

  const failChecks = async (): Promise<unknown> => {
    const def = checksQuery(prA);
    const p = harness.client.fetchQuery({ ...def, staleTime: 0, retry: false }).catch((e) => e);
    await harness.advance(0);
    harness.network
      .pending(/\/checks/)
      .at(-1)!
      .resolve({ error: "unavailable", code: "not-found-or-inaccessible" }, 404, {
        "x-purr-account": "rev-B",
      });
    await harness.advance(5);
    return p;
  };

  it("design §8 test 14: account change removes viewer queries, retains github queries until replaced, supersedes on 404, leaves local untouched, keeps tabs and drops claims/handles", async () => {
    const client = harness.client;

    // Open two tabs with identities
    openPr(prA, { title: "PR A Title", state: "OPEN", asOf: new Date().toISOString() });
    openPr(prB, { title: "PR B Title", state: "OPEN", asOf: new Date().toISOString() });
    expect(useUi.getState().tabs).toHaveLength(2);
    expect(Object.keys(useUi.getState().identities)).toHaveLength(2);

    // 1. Seed viewer queries (reviewQuery, mergeBoxQuery)
    const reviewDef = reviewQuery(prA);
    const mergeDef = mergeBoxQuery(prA);
    seed(reviewDef, makeReview());
    seed(mergeDef, { box: null, boxError: null, operations: [] });
    expect(client.getQueryData(reviewDef.queryKey)).toBeDefined();
    expect(client.getQueryData(mergeDef.queryKey)).toBeDefined();

    // 2. Seed github queries (sessionQuery, marksQuery, rangeViewQuery)
    const sessionDef = sessionQuery(prA);
    const marksDef = marksQuery(prA, "snap-1", "head", "shown");
    const rangeDef = rangeViewQuery(prA, "snap-1", "since:base..head", "shown");
    const sessionData = makeSession({ snapshotId: "snap-1" });
    const marksData = makeMarks();
    const rangeData = makeRangeView();

    seed(sessionDef, sessionData);
    seed(marksDef, marksData);
    seed(rangeDef, rangeData);
    expect(client.getQueryData(sessionDef.queryKey)).toBeDefined();
    expect(client.getQueryData(marksDef.queryKey)).toBeDefined();
    expect(client.getQueryData(rangeDef.queryKey)).toBeDefined();

    // 3. Seed local query (connectivityQuery)
    const connDef = connectivityQuery();
    seed(connDef, onlineConnectivity);
    expect(client.getQueryData(connDef.queryKey)).toBeDefined();

    // 4. Start a description write and a claim under rev-A.
    const response = Promise.withResolvers<{ body: string }>();
    const write = runDescriptionMutation(client, prA, "draft", () => response.promise);
    void write.catch(() => {});
    await harness.advance(0);

    // SWITCH ACCOUNT REVISION to rev-B
    await setAccountRevision("rev-B");
    await handleAccountRevisionChange();

    // A. Tabs survive and tab identities are not wiped
    expect(useUi.getState().tabs).toHaveLength(2);
    expect(Object.keys(useUi.getState().identities)).toHaveLength(2);
    expect(useUi.getState().identities[prA.locator]?.title).toBe("PR A Title");
    expect(useUi.getState().identities[prB.locator]?.title).toBe("PR B Title");

    // B. An old-account write answered after the revision settles by its own answer.
    response.resolve({ body: "draft" });
    // The write's own answer is its outcome; only its content, the old binding's, is dropped.
    await expect(write).resolves.toEqual({ body: "draft" });

    // D. Viewer queries are removed/reset immediately
    expect(client.getQueryData(reviewDef.queryKey)).toBeUndefined();
    expect(client.getQueryData(mergeDef.queryKey)).toBeUndefined();

    // E. Local queries are untouched
    expect(client.getQueryData(connDef.queryKey)).toBeDefined();

    // F. GitHub queries stay shown until replaced
    expect(previousGithubData(client, sessionQuery(prA).queryKey)).toEqual(sessionData);
    expect(client.getQueryData(marksDef.queryKey)).toEqual(marksData);
    const rangeB = rangeViewQuery(prA, "snap-1", "since:base..head", "shown");
    expect(previousGithubData(client, rangeB.queryKey)).toEqual(rangeData);

    // G. A new-revision 404 supersedes retained data
    // Simulate refetch failure under rev-B with a 404 ApiError
    const notFoundError = new ApiError("Not found under account B", 404, "not_found");
    const query = client
      .getQueryCache()
      .build(client, { queryKey: rangeB.queryKey, meta: rangeB.meta });

    // Set error on query under rev-B
    query.setState({
      status: "error",
      error: notFoundError,
      errorUpdatedAt: Date.now(),
    });

    // The current-revision 404 supersedes the old-revision data!
    expect(previousGithubData(client, rangeB.queryKey)).toBeUndefined();
    expect(client.getQueryData(rangeB.queryKey)).toBeUndefined();
    expect(client.getQueryState(rangeB.queryKey)?.status).toBe("error");
  });

  it("regression: range view failure after account change is detected by rangeViewFailed and useRangeViewFailed", async () => {
    const client = harness.client;
    openPr(prA);

    const snapshotId = "snap-1";
    const scope = "since:base..head";
    const sessionDef = sessionQuery(prA);
    const rangeDef = rangeViewQuery(prA, snapshotId, scope, "shown");

    const sessionData = makeSession({
      snapshotId,
      mode: "shown" as const,
    });
    const rangeData = makeRangeView();

    seed(sessionDef, sessionData);
    seed(rangeDef, rangeData);

    // Before account switch, not failed
    expect(rangeViewFailed(prA, scope)).toBe(false);

    // Switch account to rev-B
    await setAccountRevision("rev-B");
    await handleAccountRevisionChange();
    // The default-served PR re-reads its acting answer and moves to rev-B.
    await harness.advance(0);

    // While refetching/retained, still not failed yet
    expect(rangeViewFailed(prA, scope)).toBe(false);

    // Query refetches under rev-B and fails with 404
    const notFoundError = new ApiError(
      "Range not accessible under account B",
      404,
      "not-found-or-inaccessible",
    );
    const rangeB = rangeViewQuery(prA, snapshotId, scope, "shown");
    const rangeQueryInst = client
      .getQueryCache()
      .build(client, { queryKey: rangeB.queryKey, meta: rangeB.meta });
    rangeQueryInst.setState({
      status: "error",
      error: notFoundError,
      errorUpdatedAt: Date.now(),
    });

    // Under rev-B, error supersedes retained rev-A data
    expect(rangeViewFailed(prA, scope)).toBe(true);

    // And the React hook useRangeViewFailed also detects failure!
    const { result } = renderHook(() => useRangeViewFailed(prA, scope), {
      wrapper: harness.wrapper,
    });
    expect(result.current).toBe(true);
  });

  it("mounted session observer hides A data after a real B 404", async () => {
    openPr(prA);
    const def = sessionQuery(prA);
    seed(def, makeSession({ snapshotId: "pin" }));
    const { result } = renderHook(() => useSession(), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(result.current.data).toBeDefined();

    await changeAccount("rev-B");
    const req = harness.network.pending(/\/session(?:\?|$)/).at(-1);
    expect(req).toBeDefined();
    req!.resolve({ error: "not visible to B", code: "not-found-or-inaccessible" }, 404, {
      "x-purr-account": "rev-B",
    });
    await harness.advance(5);

    const defB = sessionQuery(prA);
    expect(result.current.isError).toBe(true);
    expect(previousGithubData(harness.client, defB.queryKey)).toBeUndefined();
    expect(harness.client.getQueryData(defB.queryKey)).toBeUndefined();
    expect(result.current.data).toBeUndefined();
  });

  it("mounted viewer observer drops A review and requests B after removal", async () => {
    openPr(prA);
    seed(reviewQuery(prA), makeReview());
    const { result } = renderHook(() => useReview(), { wrapper: harness.wrapper });
    await harness.advance(0);
    const initialReqs = harness.network.pending(/\/review/);
    expect(initialReqs).toHaveLength(1);
    initialReqs[0]!.resolve(makeReview());
    await harness.advance(0);
    expect(result.current.data).toBeDefined();
    expect(harness.network.pending(/\/review/)).toHaveLength(0);

    await changeAccount("rev-B");
    expect(harness.client.getQueryData(reviewQuery(prA).queryKey)).toBeUndefined();
    expect.soft(result.current.data).toBeUndefined();
    expect(harness.network.pending(/\/review/)).toHaveLength(1);
  });

  it("declared local marks do not become github merely because fixture omitted meta", async () => {
    const def = marksQuery(prA, "pin", "head", "shown");
    expect(def.meta.account).toBe("local");
    harness.client.setQueryData(def.queryKey, makeMarks());
    await changeAccount("rev-B");
    expect(harness.client.getQueryData(def.queryKey)).toBeDefined();
    expect(harness.client.getQueryState(def.queryKey)?.isInvalidated).toBe(true);
  });

  it("old persisted OPEN identity cannot mask a new MERGED checks answer", async () => {
    openPr(prA, {
      title: "old identity",
      state: "OPEN",
      isDraft: false,
      asOf: "2026-01-01T00:00:00Z",
    });
    seed(sessionQuery(prA), makeSession());
    seed(checksQuery(prA), makeChecksPayload({ prState: "MERGED", isDraft: false }));
    const { container } = render(<Toolbar />, { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(container.querySelector("[data-pr-state-chip]")?.textContent).toBe("merged");
  });

  it("identity observer refreshes store while retaining tabs on revision", async () => {
    openPr(prA, { title: "old title", state: "OPEN", asOf: "2026-01-01T00:00:00Z" });
    const key = prA.locator;
    seed(identityQuery("prs", key), {
      identities: { [key]: { title: "old title", state: "OPEN", asOf: "2026-01-01T00:00:00Z" } },
      nextAttemptAt: null,
    });
    renderHook(() => useTabIdentities(useUi((s) => s.tabs)), { wrapper: harness.wrapper });
    await harness.advance(0);
    await changeAccount("rev-B");

    const req = harness.network.pending("/api/prs/identity").at(-1);
    expect(req).toBeDefined();
    req!.resolve(
      {
        identities: {
          [key]: { title: "new title", state: "CLOSED", asOf: "2026-02-01T00:00:00Z" },
        },
        nextAttemptAt: null,
      },
      200,
      { "x-purr-account": "rev-B" },
    );
    await harness.advance(5);
    expect(useUi.getState().identities[key]?.title).toBe("new title");
    expect(useUi.getState().tabs).toHaveLength(1);
  });

  it("range failure hook follows its provider without a client override", async () => {
    const scope = "since:base..head";
    seed(sessionQuery(prA), makeSession({ snapshotId: "pin" }));
    const def = rangeViewQuery(prA, "pin", scope, "shown");
    harness.client
      .getQueryCache()
      .build(harness.client, { queryKey: def.queryKey, meta: def.meta })
      .setState({
        status: "error",
        error: new ApiError("range failed", 404, "not-found-or-inaccessible"),
      });
    const { result } = renderHook(() => useRangeViewFailed(prA, scope), {
      wrapper: harness.wrapper,
    });
    await harness.advance(0);
    expect(result.current).toBe(true);
  });

  it("identity-only header links on the configured enterprise origin", () => {
    harness.client.setQueryData(
      authQuery().queryKey,
      makeAuth({ host: "ghe.example:8443", webOrigin: "https://ghe.example:8443" }),
    );
    openPr(prA, { title: "Enterprise PR", state: "OPEN", asOf: "2026-01-01T00:00:00Z" });
    const { unmount } = render(<Toolbar />, { wrapper: harness.wrapper });
    const href = screen.getByRole("link", { name: /Enterprise PR/ }).getAttribute("href");
    unmount();
    expect(href).toBe(`https://ghe.example:8443/${prA.repoPath}/pull/${prA.number}`);
  });

  it("identity-only header links nowhere while the web origin is unknown", () => {
    // Boot names a host, but links follow the auth answer's origin: never a guess from the host.
    harness.client.setQueryData(bootQuery().queryKey, {
      host: "ghe.example",
      viewer: "user",
      initialPr: null,
      currentRepo: null,
      historyPolicy: "eager" as const,
      localChanges: [],
    });
    openPr(prA, { title: "Enterprise PR", state: "OPEN", asOf: "2026-01-01T00:00:00Z" });
    const { unmount } = render(<Toolbar />, { wrapper: harness.wrapper });
    expect(screen.queryByRole("link", { name: /Enterprise PR/ })).toBeNull();
    expect(screen.getByText("Enterprise PR")).toBeDefined();
    unmount();
  });

  it("Toolbar header reads title and state from live identity when session PR is loading", () => {
    const client = harness.client;
    // Set active PR with identity in store
    openPr(prA, {
      title: "Live Refreshed Title",
      state: "MERGED",
      isDraft: false,
      asOf: new Date().toISOString(),
    });

    // Do NOT seed session query — simulate it loading/unpopulated
    render(
      <QueryClientProvider client={client}>
        <PrRevisionProvider>
          <OpenTabRevisionsProvider>
            <Toolbar />
          </OpenTabRevisionsProvider>
        </PrRevisionProvider>
      </QueryClientProvider>,
    );

    // Title from live identity is rendered, not "#— Loading…"
    expect(screen.getByText("Live Refreshed Title")).toBeTruthy();
    expect(screen.getByText("#7")).toBeTruthy();
    // State chip from live identity is rendered
    expect(screen.getByText("merged")).toBeTruthy();
  });

  it.each([
    ["signed-out", { error: "Signed out", code: "signed-out", status: 401 }],
    ["account-changed", { error: "Account changed", code: "account-changed", status: 400 }],
    [
      "account-unverified",
      { error: "Account unverified", code: "account-unverified", status: 400 },
    ],
    ["status 401", { error: "Unauthorized", status: 401 }],
    ["snapshot-changed", { error: "Snapshot changed", code: "snapshot-changed", status: 409 }],
  ])(
    "useSessionErrorEscape treats %s as temporary and does not close tab",
    async (_desc, payload) => {
      openPr(prA);
      useUi.setState({ routeSettled: true });
      expect(useUi.getState().tabs).toHaveLength(1);

      harness.network.respond(/session/, () => ({
        ok: false,
        status: payload.status,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.resolve(payload),
      }));

      renderHook(() => useSessionErrorEscape(), { wrapper: harness.wrapper });
      await harness.advance(50);

      // Tab must remain open!
      expect(useUi.getState().tabs).toHaveLength(1);
      expect(useUi.getState().pr).toEqual(prA);
    },
  );

  it("useSessionErrorEscape closes tab on permanent errors", async () => {
    openPr(prA);
    useUi.setState({ routeSettled: true });
    expect(useUi.getState().tabs).toHaveLength(1);

    harness.network.respond(/session/, () => ({
      ok: false,
      status: 404,
      headers: new Headers({ "content-type": "application/json" }),
      json: () => Promise.resolve({ error: "Not found", code: "not_found" }),
    }));

    renderHook(() => useSessionErrorEscape(), { wrapper: harness.wrapper });
    await vi.waitFor(() => {
      expect(useUi.getState().tabs).toHaveLength(0);
    });
  });

  it("an old description write answered after a revision succeeds, and adopts nothing", async () => {
    const client = harness.client;
    const def = sessionQuery(prA);
    const old = makeSession();
    seed(def, old);
    const response = Promise.withResolvers<{ body: string }>();
    const write = runDescriptionMutation(client, prA, "draft", () => response.promise);
    void write.catch(() => {});
    await harness.advance(0);
    await setAccountRevision("rev-B");
    await handleAccountRevisionChange();
    response.resolve({ body: "draft" });
    // The write's own answer is its outcome; only its content, the old binding's, is dropped.
    await expect(write).resolves.toEqual({ body: "draft" });
    expect(client.getQueryData(def.queryKey)).toEqual(old);
  });

  it("viewer queries are removed on account revision switch", async () => {
    const client = harness.client;
    const revDef = reviewQuery(prA);
    const mergeDef = mergeBoxQuery(prA);
    seed(revDef, makeReview());
    seed(mergeDef, { box: null, boxError: null, operations: [] });
    expect(client.getQueryData(revDef.queryKey)).toBeDefined();
    expect(client.getQueryData(mergeDef.queryKey)).toBeDefined();

    await setAccountRevision("rev-B");
    await handleAccountRevisionChange();

    expect(client.getQueryData(revDef.queryKey)).toBeUndefined();
    expect(client.getQueryData(mergeDef.queryKey)).toBeUndefined();
  });

  it("github queries stay shown until replaced, then a new-revision 404 supersedes the retained data", async () => {
    const client = harness.client;
    const sessionDef = sessionQuery(prA);
    const initialSession = makeSession();
    seed(sessionDef, initialSession);

    await setAccountRevision("rev-B");
    await handleAccountRevisionChange();
    // The default-served PR re-reads its acting answer and moves to rev-B.
    await harness.advance(0);

    // Retained and kept shown
    const sessionB = sessionQuery(prA);
    expect(previousGithubData(client, sessionB.queryKey)).toEqual(initialSession);

    // Now replaced by 404 under rev-B
    const q = client
      .getQueryCache()
      .build(client, { queryKey: sessionB.queryKey, meta: sessionB.meta });
    q.setState({
      status: "error",
      error: new ApiError("PR not accessible under new account", 404, "not-found-or-inaccessible"),
      errorUpdatedAt: Date.now(),
    });

    // 404 supersedes retained data
    expect(previousGithubData(client, sessionB.queryKey)).toBeUndefined();
    expect(client.getQueryData(sessionB.queryKey)).toBeUndefined();
    expect(client.getQueryState(sessionB.queryKey)?.status).toBe("error");
  });

  it("local queries are untouched across account revision switch", async () => {
    const client = harness.client;
    const connDef = connectivityQuery();
    seed(connDef, onlineConnectivity);
    expect(client.getQueryData(connDef.queryKey)).toBeDefined();

    await setAccountRevision("rev-B");
    await handleAccountRevisionChange();

    expect(client.getQueryData(connDef.queryKey)).toEqual(onlineConnectivity);
  });

  it("no tab closes and identities survive across account revision switch", async () => {
    openPr(prA, { title: "Title A", state: "OPEN", asOf: new Date().toISOString() });
    openPr(prB, { title: "Title B", state: "CLOSED", asOf: new Date().toISOString() });
    expect(useUi.getState().tabs).toHaveLength(2);
    expect(Object.keys(useUi.getState().identities)).toHaveLength(2);

    await setAccountRevision("rev-B");
    await handleAccountRevisionChange();

    expect(useUi.getState().tabs).toHaveLength(2);
    expect(Object.keys(useUi.getState().identities)).toHaveLength(2);
    expect(useUi.getState().identities[prA.locator]?.title).toBe("Title A");
    expect(useUi.getState().identities[prB.locator]?.title).toBe("Title B");
  });

  it("same-revision error keeps data and error identity", () => {
    const def = checksQuery(prA);
    const data = makeChecksPayload();
    seed(def, data);
    const err = new ApiError("same revision", 404, "not-found-or-inaccessible");
    const q = harness.client.getQueryCache().get(hashKey(def.queryKey))!;
    q.setState({ status: "error", error: err });
    expect(q.state.data).toBe(data);
    expect(q.state.error).toBe(err);
    expect(q.state.status).toBe("error");
  });

  it("supersession preserves status/error and later same-revision data", async () => {
    const def = checksQuery(prA);
    seed(def, makeChecksPayload());
    await changeAccount("rev-B");
    const defB = checksQuery(prA);
    const q = harness.client
      .getQueryCache()
      .build(harness.client, { queryKey: defB.queryKey, meta: defB.meta });
    const err = new ApiError("new revision", 404, "not-found-or-inaccessible");
    q.setState({ status: "error", error: err });
    expect(q.state.data).toBeUndefined();
    expect(previousGithubData(harness.client, defB.queryKey)).toBeUndefined();
    expect(q.state.error).toBe(err);
    expect(q.state.status).toBe("error");

    const fresh = makeChecksPayload({ prState: "MERGED" });
    harness.client.setQueryData(defB.queryKey, fresh);
    q.setState({ status: "error", error: err });
    expect(q.state.data).toBe(fresh);
  });

  it("inactive viewer reset does not cancel its only GC timer", async () => {
    const def = reviewQuery(prA);
    harness.client.getQueryCache().build(harness.client, {
      queryKey: def.queryKey,
      meta: def.meta,
      gcTime: 10,
    });
    harness.client.setQueryData(def.queryKey, makeReview());
    await handleAccountRevisionChange();
    await harness.advance(25);
    expect(
      harness.client.getQueryCache().find({ queryKey: def.queryKey, exact: true }),
    ).toBeUndefined();
  });

  it("superseding error also revokes a pending write baseline and ack cannot resurrect it", async () => {
    const def = checksQuery(prA);
    seed(def, makeChecksPayload({ prState: "OPEN" }));
    await changeAccount("rev-B");
    const defB = checksQuery(prA);
    const response = Promise.withResolvers<ReturnType<typeof makeChecksPayload>>();
    const write = runChecksMutation(
      harness.client,
      prA,
      { kind: "reviewer", login: "bob", active: true },
      () => response.promise,
    );
    await harness.advance(0);
    const err = await failChecks();
    expect(err).toBeInstanceOf(ApiError);
    expect(harness.client.getQueryData(defB.queryKey)).toBeUndefined();
    expect(previousGithubData(harness.client, defB.queryKey)).toBeUndefined();
    expect(
      projectChecks(harness.client, prA, harness.client.getQueryData(defB.queryKey)),
    ).toBeUndefined();
    response.resolve(makeChecksPayload({ prState: "MERGED" }));
    await write;
    expect(harness.client.getQueryData(defB.queryKey)).toBeUndefined();
    expect(previousGithubData(harness.client, defB.queryKey)).toBeUndefined();
    expect(
      projectChecks(harness.client, prA, harness.client.getQueryData(defB.queryKey)),
    ).toBeUndefined();
  });

  it("App account listener transitions its mounted provider client", async () => {
    seed(bootQuery(), {
      initialPr: null,
      currentRepo: null,
      viewer: "me",
      historyPolicy: "eager",
      state: "signed-in",
      host: "github.com",
      login: "me",
      revision: "rev-A",
    });
    const def = reviewQuery(prA);
    seed(def, makeReview());
    const before = getClientEpoch();
    const { unmount } = render(<App />, { wrapper: harness.wrapper });
    await harness.advance(0);
    await act(async () => {
      await setAccountRevision("rev-B");
    });
    await harness.advance(0);
    expect.soft(getClientEpoch()).toBe(before + 1);
    expect(harness.client.getQueryData(def.queryKey)).toBeUndefined();
    unmount();
  });

  it("reentrant observer success cannot be cleared by the older error cache event", () => {
    const def = checksQuery(prA);
    seed(def, makeChecksPayload());
    const q = harness.client.getQueryCache().get(hashKey(def.queryKey))!;
    const fresh = makeChecksPayload({ prState: "MERGED" });
    let wrote = false;
    const obs = new QueryObserver(harness.client, { ...def, enabled: false });
    const stop = obs.subscribe((r) => {
      if (r.isError && !wrote) {
        wrote = true;
        harness.client.setQueryData(def.queryKey, fresh);
      }
    });
    try {
      q.setState({ status: "error", error: new ApiError("old event", 404) });
      expect(wrote).toBe(true);
      expect(q.state.data).toEqual(fresh);
      expect(q.state.error).toBeNull();
    } finally {
      stop();
    }
  });

  it("structurally equal B success advances provenance while keeping the data reference", async () => {
    const def = checksQuery(prA);
    const original = makeChecksPayload();
    seed(def, original);
    await changeAccount("rev-B");
    const defB = checksQuery(prA);
    const p = harness.client.fetchQuery({ ...defB, staleTime: 0, retry: false });
    await harness.advance(0);
    harness.network
      .pending(/\/checks/)
      .at(-1)!
      .resolve(JSON.parse(JSON.stringify(original)), 200, { "x-purr-account": "rev-B" });
    await harness.advance(5);
    await p;
    expect(harness.client.getQueryData(defB.queryKey)).toEqual(original);
    await failChecks();
    expect(harness.client.getQueryData(defB.queryKey)).toEqual(original);
  });

  it("fresh live identity beats a stale session when checks have no state yet", async () => {
    openPr(prA, {
      title: "new live identity",
      state: "MERGED",
      isDraft: false,
      asOf: "2026-10-26T00:00:00Z",
    });
    seed(sessionQuery(prA), makeSession());
    seed(checksQuery(prA), makeChecksPayload());
    const { container, unmount } = render(<Toolbar />, { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(container.querySelector("[data-pr-state-chip]")?.textContent).toBe("merged");
    unmount();
  });

  it("without a mounted App there is no account subscription side effect", async () => {
    const a = getClientEpoch();
    await setAccountRevision("rev-B");
    expect(getClientEpoch()).toBe(a);
  });

  it.each([false, true])(
    "App StrictMode=%s transitions once and unsubscribes on unmount",
    async (strict) => {
      seed(bootQuery(), {
        initialPr: null,
        currentRepo: null,
        viewer: "me",
        historyPolicy: "eager",
        state: "signed-in",
        host: "github.com",
        login: "me",
        revision: "rev-A",
      });
      const before = getClientEpoch();
      const { unmount } = render(
        strict ? (
          <StrictMode>
            <App />
          </StrictMode>
        ) : (
          <App />
        ),
        {
          wrapper: harness.wrapper,
        },
      );
      await harness.advance(0);
      expect(getClientEpoch()).toBe(before);

      await act(async () => {
        await setAccountRevision("rev-B");
      });
      await harness.advance(0);
      expect(getClientEpoch()).toBe(before + 1);

      await setAccountRevision("rev-B");
      expect(getClientEpoch()).toBe(before + 1);
      unmount();
      await setAccountRevision("rev-C");
      expect(getClientEpoch()).toBe(before + 1);
    },
  );

  it("the usual singleton App transitions exactly once", async () => {
    harness.cleanup();
    harness = createProductionHarness(queryClient);
    seed(bootQuery(), {
      initialPr: null,
      currentRepo: null,
      viewer: "me",
      historyPolicy: "eager",
      state: "signed-in",
      host: "github.com",
      login: "me",
      revision: "rev-A",
    });
    const before = getClientEpoch();
    const { unmount } = render(<App />, { wrapper: harness.wrapper });
    await harness.advance(0);
    await act(async () => {
      await setAccountRevision("rev-B");
    });
    await harness.advance(0);
    expect(getClientEpoch()).toBe(before + 1);
    unmount();
    await setAccountRevision("rev-C");
    expect(getClientEpoch()).toBe(before + 1);
  });

  it("a real optimistic reviewer action does not relabel retained A checks as B", async () => {
    openPr(prA);
    const def = checksQuery(prA);
    seed(def, makeChecksPayload({ prState: "OPEN" }));
    await setAccountRevision("rev-B");
    await handleAccountRevisionChange();
    // The default-served PR re-reads its acting answer and moves to rev-B.
    await harness.advance(0);

    const defB = checksQuery(prA);
    const action = addReviewer("alice");
    await harness.advance(0);
    const baseline = previousGithubData<ReturnType<typeof makeChecksPayload>>(
      harness.client,
      defB.queryKey,
    );
    expect(baseline?.review.reviewers.some((r) => r.login === "alice")).toBe(false);
    expect(
      baseline &&
        projectChecks(harness.client, prA, baseline).review.reviewers.some(
          (r) => r.login === "alice",
        ),
    ).toBe(true);

    const read = harness.client.fetchQuery({ ...defB, staleTime: 0, retry: false }).catch((e) => e);
    await harness.advance(0);
    harness.network
      .pending(/\/checks/)
      .at(-1)!
      .resolve({ error: "not visible", code: "not-found-or-inaccessible" }, 404, {
        "x-purr-account": "rev-B",
      });
    await harness.advance(5);
    expect(await read).toBeInstanceOf(ApiError);
    expect.soft(previousGithubData(harness.client, defB.queryKey)).toBeUndefined();
    expect.soft(harness.client.getQueryData(defB.queryKey)).toBeUndefined();

    harness.network
      .pending(/\/review\/reviewers/)
      .at(-1)!
      .resolve({ error: "not visible", code: "not-found-or-inaccessible" }, 404, {
        "x-purr-account": "rev-B",
      });
    await harness.advance(5);
    await action;
    expect(previousGithubData(harness.client, defB.queryKey)).toBeUndefined();
    expect(harness.client.getQueryData(defB.queryKey)).toBeUndefined();
  });

  it("failed optimistic rollback before the B read does not launder A provenance", async () => {
    openPr(prA);
    const def = checksQuery(prA);
    seed(def, makeChecksPayload({ prState: "OPEN" }));
    await setAccountRevision("rev-B");
    await handleAccountRevisionChange();
    // The default-served PR re-reads its acting answer and moves to rev-B.
    await harness.advance(0);

    const defB = checksQuery(prA);
    const action = addReviewer("bob");
    await harness.advance(0);
    harness.network
      .pending(/\/review\/reviewers/)
      .at(-1)!
      .resolve({ error: "not visible", code: "not-found-or-inaccessible" }, 404, {
        "x-purr-account": "rev-B",
      });
    await harness.advance(5);
    await action;

    const read = harness.client.fetchQuery({ ...defB, staleTime: 0, retry: false }).catch((e) => e);
    await harness.advance(0);
    harness.network
      .pending(/\/checks/)
      .at(-1)!
      .resolve({ error: "not visible", code: "not-found-or-inaccessible" }, 404, {
        "x-purr-account": "rev-B",
      });
    await harness.advance(5);
    expect(await read).toBeInstanceOf(ApiError);
    expect(previousGithubData(harness.client, defB.queryKey)).toBeUndefined();
    expect(harness.client.getQueryData(defB.queryKey)).toBeUndefined();
  });

  it("a genuinely adopted B value keeps B provenance on a later B error", async () => {
    const def = checksQuery(prA);
    seed(def, makeChecksPayload({ prState: "OPEN" }));
    await setAccountRevision("rev-B");
    await handleAccountRevisionChange();
    // The default-served PR re-reads its acting answer and moves to rev-B.
    await harness.advance(0);

    const defB = checksQuery(prA);
    const fresh = makeChecksPayload({ prState: "MERGED" });
    const adopted = harness.client.fetchQuery({ ...defB, staleTime: 0, retry: false });
    await harness.advance(0);
    harness.network
      .pending(/\/checks/)
      .at(-1)!
      .resolve(fresh, 200, { "x-purr-account": "rev-B" });
    await harness.advance(5);
    await adopted;

    const read = harness.client.fetchQuery({ ...defB, staleTime: 0, retry: false }).catch((e) => e);
    await harness.advance(0);
    harness.network
      .pending(/\/checks/)
      .at(-1)!
      .resolve({ error: "not visible", code: "not-found-or-inaccessible" }, 404, {
        "x-purr-account": "rev-B",
      });
    await harness.advance(5);
    await read;
    expect(harness.client.getQueryData(defB.queryKey)).toEqual(fresh);
  });
});
