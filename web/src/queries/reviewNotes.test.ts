import type { NotesPayload } from "@purr/api-types";
import { runSessionRefresh } from "./sessionMutations.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { renderHook, act, waitFor } from "@testing-library/react";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeNote, makeSession, resetUi } from "../test/fixtures.tsx";
import { createProductionHarness } from "../test/productionHarness.tsx";
import { closeTab, nextEpoch } from "../queries.ts";
import { notesKey, prKey } from "./keys.ts";
import { sessionQuery } from "./session.ts";
import { projectSession, runDescriptionMutation } from "./sessionMutations.ts";
import { reviewQuery, useReview } from "./review.ts";
import { mutateNotesQuery, notesQuery, useNotes } from "./notes.ts";
import { elsewhere } from "./snapshot.ts";
import { renameNote, updatePrDescription, getPrDescription } from "../actions.ts";
import { TEST_HOST } from "../test/hosts.ts";

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

const notesResponse = (notes: unknown[]) =>
  new Response(JSON.stringify({ notes, snapshotId: "snap-A" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("review and notes write behavior", () => {
  beforeEach(() => {
    nextEpoch(TEST_HOST);
    queryClient.clear();
    resetUi({ pr: fixtureRef, scope: "head" });
    vi.restoreAllMocks();
  });

  it("useReview observes reviewQuery", () => {
    const { result } = renderHook(() => useReview(), { wrapper });
    expect(result.current).toBeDefined();
  });

  it("aborts an in-flight session read when the query is cancelled", async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return new Promise(() => {});
      }),
    );
    const pending = queryClient.fetchQuery(sessionQuery(fixtureRef)).catch(() => undefined);
    await waitFor(() => expect(signal).toBeDefined());
    await queryClient.cancelQueries({ queryKey: sessionQuery(fixtureRef).queryKey });
    expect(signal?.aborted).toBe(true);
    await pending;
  });

  it("aborts an in-flight review read when the query is cancelled", async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return new Promise(() => {});
      }),
    );
    const pending = queryClient.fetchQuery(reviewQuery(fixtureRef)).catch(() => undefined);
    await waitFor(() => expect(signal).toBeDefined());
    await queryClient.cancelQueries({ queryKey: reviewQuery(fixtureRef).queryKey });
    expect(signal?.aborted).toBe(true);
    await pending;
  });

  it("C2-refresh-with-open-description-write: open description write applies its field rule onto refreshed baseline", async () => {
    const sDef = sessionQuery(fixtureRef);
    const initialSession = makeSession({
      pr: { ...makeSession().pr, body: "initial body" },
      snapshotId: "snap-old",
      stamp: { epoch: 1, revision: 1 },
    });
    queryClient.setQueryData(sDef.queryKey, initialSession);
    const response = Promise.withResolvers<{
      body: string;
      stamp: { epoch: number; revision: number };
    }>();
    const write = runDescriptionMutation(
      queryClient,
      fixtureRef,
      "draft body in flight",
      () => response.promise,
    );
    const displayed = () => {
      const session = queryClient.getQueryData(sDef.queryKey);
      return session && projectSession(queryClient, fixtureRef, session);
    };
    await waitFor(() => expect(displayed()?.pr.body).toBe("draft body in flight"));
    const refreshedSession = makeSession({
      pr: { ...makeSession().pr, body: "server refreshed body", title: "New Title" },
      snapshotId: "snap-new",
      stamp: { epoch: 1, revision: 2 },
    });
    await runSessionRefresh(queryClient, fixtureRef, async () => refreshedSession);
    expect(displayed()?.pr.title).toBe("New Title");
    expect(displayed()?.pr.body).toBe("draft body in flight");
    const settled = {
      ...refreshedSession,
      stamp: { epoch: 1, revision: 3 },
      pr: { ...refreshedSession.pr, body: "draft body in flight" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => settled,
      })),
    );
    response.resolve({ body: "draft body in flight", stamp: { epoch: 1, revision: 3 } });
    await write;
    expect(displayed()?.pr.body).toBe("draft body in flight");
    await waitFor(() => expect(queryClient.getQueryData(sDef.queryKey)?.stamp.revision).toBe(3));
    expect(displayed()?.snapshotId).toBe("snap-new");
    expect(displayed()?.pr.title).toBe("New Title");
  });

  it("C3-description-field-rule: updatePrDescription updates body field without clobbering baseline", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(
      sDef.queryKey,
      makeSession({
        pr: { ...makeSession().pr, title: "Stable Title", body: "Old Body" },
      }),
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string | URL, init?: RequestInit) => {
        if (url.toString().includes("/description") && init?.method === "PATCH") {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => ({
              ok: true,
              body: "Updated Body",
              stamp: { epoch: 1, revision: 2 },
            }),
            text: async () => JSON.stringify({ body: "Updated Body" }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    const result = await updatePrDescription("Updated Body");
    expect(result.ok).toBe(true);

    const baseline = queryClient.getQueryData(sDef.queryKey);
    const displayed = baseline && projectSession(queryClient, fixtureRef, baseline);
    expect(displayed?.pr.title).toBe("Stable Title");
    expect(displayed?.pr.body).toBe("Updated Body");
  });

  it("C3-description-conflict-installs-current: 409 description conflict installs server current body", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(
      sDef.queryKey,
      makeSession({
        pr: { ...makeSession().pr, body: "My Stale Edit" },
      }),
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string | URL, init?: RequestInit) => {
        if (url.toString().includes("/description") && init?.method === "PATCH") {
          return {
            ok: false,
            status: 409,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => ({
              code: "description-changed",
              current: "GitHub Upstream Body",
              stamp: { epoch: 1, revision: 2 },
            }),
            text: async () =>
              JSON.stringify({ code: "description-changed", current: "GitHub Upstream Body" }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    const result = await updatePrDescription("My Stale Edit");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.conflict).toBe("GitHub Upstream Body");
    }

    const baseline = queryClient.getQueryData(sDef.queryKey);
    const current = baseline && projectSession(queryClient, fixtureRef, baseline);
    expect(current?.pr.body).toBe("GitHub Upstream Body");
  });

  it("C2-mutation-other-snapshot-not-adopted: mutation returning mismatched snapshot is not adopted and sets elsewhere", async () => {
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "snap-A" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ notes: [], snapshotId: "snap-B" }),
        text: async () => JSON.stringify({ notes: [], snapshotId: "snap-B" }),
      })),
    );
    await renameNote("n1", { name: "updated" });
    expect(elsewhere(fixtureRef)).toEqual({ pinned: "snap-A" });
  });

  it("C2-late-mutation-after-own-refresh-sets-no-notice: late response after own refresh is inert with no notice", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const deferred = Promise.withResolvers<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => deferred.promise),
    );

    const mutating = renameNote("n1", { name: "updated" });

    // Own refresh moves window to snap-B
    await runSessionRefresh(queryClient, fixtureRef, async () =>
      makeSession({ snapshotId: "snap-B" }),
    );

    deferred.resolve(
      new Response(
        JSON.stringify({
          notes: [{ id: "n1", name: "Late Note", note: "", path: "a.ts", line: 1, side: "RIGHT" }],
          snapshotId: "snap-A",
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    const ok = await mutating;
    expect(ok).toBe(false);
    expect(queryClient.getQueryData(notesQuery(fixtureRef, "snap-A").queryKey)).toBeUndefined();
    expect(queryClient.getQueryData(notesQuery(fixtureRef, "snap-B").queryKey)).toBeUndefined();
    expect(elsewhere(fixtureRef)).toBeNull();
  });

  it("does not publish a notes response after the tab closes and reopens", async () => {
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "snap-A" }),
    );
    const response = Promise.withResolvers<Response>();
    const fetch = vi.fn(() => response.promise);
    vi.stubGlobal("fetch", fetch);
    const write = renameNote("n1", { name: "old" });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    closeTab(prKey(fixtureRef));
    const replacement = { snapshotId: "snap-A", notes: [] };
    queryClient.setQueryData(notesQuery(fixtureRef, "snap-A").queryKey, replacement);
    response.resolve(
      new Response(JSON.stringify({ snapshotId: "snap-A", notes: [{ id: "old" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await write;
    expect(queryClient.getQueryData(notesQuery(fixtureRef, "snap-A").queryKey)).toEqual(
      replacement,
    );
  });

  it("serializes overlapping note writes and keeps both server changes", async () => {
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: "snap-A" }),
    );
    queryClient.setQueryData(notesQuery(fixtureRef, "snap-A").queryKey, {
      snapshotId: "snap-A",
      notes: [],
    });
    const requests: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        const request = Promise.withResolvers<Response>();
        requests.push(request);
        return request.promise;
      }),
    );
    const first = renameNote("n1", { name: "first" });
    const second = renameNote("n2", { name: "second" });
    await waitFor(() => expect(requests).toHaveLength(1));
    requests[0]!.resolve(notesResponse([{ id: "n1", name: "first" }]));
    await waitFor(() => expect(requests).toHaveLength(2));
    requests[1]!.resolve(
      notesResponse([
        { id: "n1", name: "first" },
        { id: "n2", name: "second" },
      ]),
    );
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(
      queryClient
        .getQueryData(notesQuery(fixtureRef, "snap-A").queryKey)
        ?.notes.map((note) => note.name),
    ).toEqual(["first", "second"]);
  });

  it("legacy payload without snapshotId accepts a notes write in unbound mode", async () => {
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ snapshotId: undefined }),
    );
    queryClient.setQueryData(notesQuery(fixtureRef, "unbound").queryKey, { notes: [] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ notes: [] }),
        text: async () => JSON.stringify({ notes: [] }),
      })),
    );
    await renameNote("n1", { name: "updated" });
    expect(queryClient.getQueryData(notesQuery(fixtureRef, "unbound").queryKey)).toEqual({
      notes: [],
    });
  });

  it("a legacy notes entry cannot override the bound snapshot entry", () => {
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "B" }));
    queryClient.setQueryData(notesKey(fixtureRef, "A"), { notes: [], snapshotId: "A" });
    queryClient.setQueryData(notesQuery(fixtureRef, "B").queryKey, { notes: [], snapshotId: "B" });
    const h = renderHook(() => useNotes(), { wrapper });
    expect(h.result.current.data?.snapshotId).toBe("B");
    h.unmount();
  });

  it("C2-refresh-moves-observers-to-new-keys (notes variant): own refresh moves notes observer to new key", async () => {
    const sDef = sessionQuery(fixtureRef);
    queryClient.setQueryData(sDef.queryKey, makeSession({ snapshotId: "snap-A" }));

    const { unmount, rerender } = renderHook(() => useNotes(), { wrapper });

    const queryA = queryClient
      .getQueryCache()
      .find({ queryKey: notesQuery(fixtureRef, "snap-A").queryKey });
    expect(queryA).toBeDefined();
    expect(queryA?.getObserversCount()).toBeGreaterThanOrEqual(1);

    // Own refresh moves pinned snapshot to snap-B
    await act(async () => {
      await runSessionRefresh(queryClient, fixtureRef, async () =>
        makeSession({ snapshotId: "snap-B" }),
      );
    });
    rerender();

    const queryB = queryClient
      .getQueryCache()
      .find({ queryKey: notesQuery(fixtureRef, "snap-B").queryKey });
    expect(queryB).toBeDefined();
    expect(queryB?.getObserversCount()).toBeGreaterThanOrEqual(1);
    expect(queryA?.getObserversCount()).toBe(0);

    unmount();
  });

  it("description read started before epoch reset cannot overwrite the new session", async () => {
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ pr: { ...makeSession().pr, body: "old" } }),
    );
    const deferred = Promise.withResolvers<Response>();
    const fetch = vi.fn(() => deferred.promise);
    vi.stubGlobal("fetch", fetch);
    const reading = getPrDescription();
    void reading.catch(() => {});
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    nextEpoch(TEST_HOST);
    queryClient.setQueryData(
      sessionQuery(fixtureRef).queryKey,
      makeSession({ pr: { ...makeSession().pr, body: "new-epoch" } }),
    );
    deferred.resolve(
      new Response(JSON.stringify({ body: "obsolete" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(reading).rejects.toThrow();
    expect(queryClient.getQueryData(sessionQuery(fixtureRef).queryKey)?.pr.body).toBe("new-epoch");
  });

  it("terminal snapshot error does not retry on remount", async () => {
    const h = createProductionHarness();
    try {
      const first = renderHook(() => useQuery(notesQuery(fixtureRef, "A")), {
        wrapper: h.wrapper,
      });
      await h.advance(0);
      h.network.pending("/notes")[0]!.resolve({ error: "not found" }, 404);
      await h.advance(10);
      expect(first.result.current.isError).toBe(true);
      first.unmount();
      renderHook(() => useQuery(notesQuery(fixtureRef, "A")), { wrapper: h.wrapper });
      await h.advance(10);
      expect(h.network.pending("/notes")).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});

it("a removed and recreated notes query cannot receive an older write", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "A" }));
  const def = notesQuery(fixtureRef, "A");
  const original: NotesPayload = { snapshotId: "A", notes: [] };
  client.setQueryData(def.queryKey, original);
  const response = Promise.withResolvers<typeof original>();
  const fn = vi.fn(() => response.promise);
  const write = mutateNotesQuery(client, fixtureRef, "A", fn);
  void write.catch(() => {});
  await waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
  client.removeQueries({ queryKey: def.queryKey, exact: true });
  client.setQueryData(def.queryKey, original);
  response.resolve({ snapshotId: "A", notes: [makeNote({ id: "stale" })] });
  await expect(write).resolves.toMatchObject({ snapshotId: "A" });
  expect(client.getQueryData(def.queryKey)).toEqual(original);
  client.clear();
});
