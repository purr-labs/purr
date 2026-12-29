import { useUi } from "../store.ts";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { queryClient } from "../queryClient.ts";
import { resetAccountRevisionForTests, setAccountRevision } from "../test/hosts.ts";
import { closeTab } from "../queries.ts";
import { prKey } from "./keys.ts";
import { fixtureRef, makeSession } from "../test/fixtures.tsx";
import { sessionQuery } from "./session.ts";
import {
  projectSession,
  runDescriptionMutation,
  runSessionRefresh,
  useSessionProjection,
} from "./sessionMutations.ts";

afterEach(() => {
  resetAccountRevisionForTests();
  vi.unstubAllGlobals();
});

it("marks the description unconfirmed only while its write is in flight", async () => {
  const client = queryClient;
  client.clear();
  const base = makeSession({ stamp: { epoch: 1, revision: 1 } });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, base);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, unmount } = renderHook(({ data }) => useSessionProjection(fixtureRef, data), {
    wrapper,
    initialProps: { data: base },
  });
  expect(result.current.pr.bodyUnconfirmed).toBeUndefined();
  const response = Promise.withResolvers<{
    body: string;
    stamp: { epoch: number; revision: number };
  }>();
  const write = runDescriptionMutation(client, fixtureRef, "edited", () => response.promise);
  await waitFor(() => expect(result.current.pr.body).toBe("edited"));
  expect(result.current.pr.bodyUnconfirmed).toBe(true);
  await act(async () => {
    // GitHub has it now: its answer is published content.
    response.resolve({ body: "edited", stamp: { epoch: 1, revision: 3 } });
    await write;
  });
  await waitFor(() => expect(result.current.pr.bodyUnconfirmed).toBeUndefined());
  expect(result.current.pr.body).toBe("edited");
  unmount();
});

it("keeps a description edit across own refresh until a stamped session includes it", async () => {
  const client = queryClient;
  client.clear();
  const base = makeSession({ snapshotId: "old", stamp: { epoch: 1, revision: 1 } });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, rerender, unmount } = renderHook(
    ({ data }) => useSessionProjection(fixtureRef, data),
    { wrapper, initialProps: { data: base } },
  );
  const response = Promise.withResolvers<{
    body: string;
    stamp: { epoch: number; revision: number };
  }>();
  const write = runDescriptionMutation(client, fixtureRef, "edited", () => response.promise);
  await waitFor(() => expect(result.current.pr.body).toBe("edited"));
  const refreshed = makeSession({
    snapshotId: "new",
    stamp: { epoch: 1, revision: 2 },
    pr: { ...base.pr, title: "fresh title" },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, refreshed);
  rerender({ data: refreshed });
  expect(result.current.pr.body).toBe("edited");
  expect(result.current.pr.title).toBe("fresh title");
  await act(async () => {
    response.resolve({ body: "edited", stamp: { epoch: 1, revision: 3 } });
    await write;
  });
  expect(result.current.pr.body).toBe("edited");
  const confirmed = {
    ...refreshed,
    stamp: { epoch: 1, revision: 3 },
    pr: { ...refreshed.pr, body: "edited" },
  };
  client.setQueryData(sessionQuery(fixtureRef).queryKey, confirmed);
  rerender({ data: confirmed });
  await waitFor(() => expect(client.getMutationCache().getAll()).toHaveLength(0));
  unmount();
  client.clear();
});

it("drops a pending description overlay when the account changes", async () => {
  await setAccountRevision("old");
  const client = queryClient;
  client.clear();
  const base = makeSession({ snapshotId: "s", stamp: { epoch: 1, revision: 1 } });
  const oldKey = sessionQuery(fixtureRef).queryKey;
  client.setQueryData(oldKey, base);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, rerender, unmount } = renderHook(() => useSessionProjection(fixtureRef, base), {
    wrapper,
  });
  const response = Promise.withResolvers<{
    body: string;
    stamp: { epoch: number; revision: number };
  }>();
  const fn = vi.fn(() => response.promise);
  const write = runDescriptionMutation(client, fixtureRef, "edited", fn);
  void write.catch(() => {});
  await waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
  expect(result.current.pr.body).toBe("edited");
  await setAccountRevision("new");
  rerender();
  expect(result.current.pr.body).toBe(base.pr.body);
  response.resolve({ body: "edited", stamp: { epoch: 1, revision: 2 } });
  // Answered after the change, the write succeeds by its own answer; the old binding's content
  // is never adopted, and nothing projects it.
  await expect(write).resolves.toEqual({ body: "edited", stamp: { epoch: 1, revision: 2 } });
  expect(result.current.pr.body).toBe(base.pr.body);
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  expect(client.getQueryData(oldKey)).toEqual(base);
  expect(client.getQueryData(sessionQuery(fixtureRef).queryKey)).toBeUndefined();
  unmount();
  client.clear();
});

it("retains a conflict's current body until a stamped session supersedes it", async () => {
  const client = queryClient;
  client.clear();
  const base = makeSession({
    stamp: { epoch: 1, revision: 1 },
    pr: { ...makeSession().pr, body: "old" },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, rerender, unmount } = renderHook(
    ({ data }) => useSessionProjection(fixtureRef, data),
    { wrapper, initialProps: { data: base } },
  );
  await act(async () => {
    await runDescriptionMutation(client, fixtureRef, "draft", async () => ({
      body: "upstream",
      stamp: { epoch: 1, revision: 2 },
    }));
  });
  await waitFor(() => expect(result.current.pr.body).toBe("upstream"));
  const newer = { ...base, stamp: { epoch: 1, revision: 3 }, pr: { ...base.pr, body: "newer" } };
  client.setQueryData(sessionQuery(fixtureRef).queryKey, newer);
  expect(projectSession(client, fixtureRef, newer).pr.body).toBe("newer");
  rerender({ data: newer });
  await waitFor(() => expect(result.current.pr.body).toBe("newer"));
  unmount();
  client.clear();
});

it("adopts this window's refresh while retaining a pending description overlay", async () => {
  const client = queryClient;
  client.clear();
  const old = makeSession({ snapshotId: "old", stamp: { epoch: 1, revision: 1 } });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, old);
  const response = Promise.withResolvers<{
    body: string;
    stamp: { epoch: number; revision: number };
  }>();
  const edit = runDescriptionMutation(client, fixtureRef, "draft", () => response.promise);
  await waitFor(() => expect(projectSession(client, fixtureRef, old).pr.body).toBe("draft"));
  const next = makeSession({ snapshotId: "new", stamp: { epoch: 1, revision: 2 } });
  await runSessionRefresh(client, fixtureRef, async () => next);
  const server = client.getQueryData(sessionQuery(fixtureRef).queryKey);
  expect(server?.snapshotId).toBe("new");
  expect(server && projectSession(client, fixtureRef, server).pr.body).toBe("draft");
  response.resolve({ body: "draft", stamp: { epoch: 1, revision: 3 } });
  await edit;
  client.clear();
});

it("does not adopt a refresh response after account reset", async () => {
  await setAccountRevision("old");
  const client = queryClient;
  client.clear();
  const old = makeSession({ snapshotId: "old" });
  const oldKey = sessionQuery(fixtureRef).queryKey;
  client.setQueryData(oldKey, old);
  const response = Promise.withResolvers<typeof old>();
  const fn = vi.fn(() => response.promise);
  const refresh = runSessionRefresh(client, fixtureRef, fn);
  await waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
  await setAccountRevision("new");
  response.resolve(makeSession({ snapshotId: "new" }));
  await expect(refresh).rejects.toThrow();
  expect(client.getQueryData(oldKey)).toEqual(old);
  expect(client.getQueryData(sessionQuery(fixtureRef).queryKey)).toBeUndefined();
  client.clear();
});

it("cancels a session read started while refresh was in flight", async () => {
  const client = queryClient;
  client.clear();
  const old = makeSession({ snapshotId: "old" });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, old);
  const refreshAnswer = Promise.withResolvers<typeof old>();
  const oldRead = Promise.withResolvers<Response>();
  const fetch = vi.fn(() => oldRead.promise);
  vi.stubGlobal("fetch", fetch);
  const refresh = runSessionRefresh(client, fixtureRef, () => refreshAnswer.promise);
  await waitFor(() => expect(client.isMutating()).toBe(1));
  const reading = client
    .fetchQuery({ ...sessionQuery(fixtureRef), staleTime: 0 })
    .catch(() => undefined);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  refreshAnswer.resolve(makeSession({ snapshotId: "new" }));
  await refresh;
  oldRead.resolve(
    new Response(JSON.stringify(old), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await reading;
  expect(client.getQueryData(sessionQuery(fixtureRef).queryKey)?.snapshotId).toBe("new");
  client.clear();
});

it("does not publish an old session read after its tab closes and reopens", async () => {
  const client = queryClient;
  client.clear();
  const old = makeSession({ snapshotId: "old" });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, old);
  const response = Promise.withResolvers<Response>();
  const fetch = vi.fn(() => response.promise);
  vi.stubGlobal("fetch", fetch);
  const read = client
    .fetchQuery({ ...sessionQuery(fixtureRef), staleTime: 0 })
    .catch(() => undefined);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  closeTab(prKey(fixtureRef));
  const reopened = makeSession({ snapshotId: "reopened" });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, reopened);
  response.resolve(
    new Response(JSON.stringify(old), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await read;
  expect(client.getQueryData(sessionQuery(fixtureRef).queryKey)?.snapshotId).toBe("reopened");
  client.clear();
});

it("releases a refresh hold and discards its result when the session query is removed", async () => {
  const client = queryClient;
  client.clear();
  const original = makeSession({ snapshotId: "old" });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, original);
  const answer = Promise.withResolvers<ReturnType<typeof makeSession>>();
  const fn = vi.fn(() => answer.promise);
  const refresh = runSessionRefresh(client, fixtureRef, fn);
  void refresh.catch(() => {});
  await waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
  client.removeQueries({ queryKey: sessionQuery(fixtureRef).queryKey, exact: true });
  expect(useUi.getState().snapshotUi[prKey(fixtureRef)]?.refresh).toBeUndefined();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, original);
  answer.resolve(makeSession({ snapshotId: "new" }));
  await expect(refresh).resolves.toBeUndefined();
  expect(client.getQueryData(sessionQuery(fixtureRef).queryKey)).toEqual(original);
  client.clear();
});

it("does not revive a description edit after its session query is removed and recreated", async () => {
  const client = queryClient;
  client.clear();
  const session = makeSession({ snapshotId: "same" });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, session);
  const response = Promise.withResolvers<{ body: string }>();
  const fn = vi.fn(() => response.promise);
  const write = runDescriptionMutation(client, fixtureRef, "old edit", fn);
  void write.catch(() => {});
  await waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
  client.removeQueries({ queryKey: sessionQuery(fixtureRef).queryKey, exact: true });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, session);
  response.resolve({ body: "old edit" });
  await expect(write).resolves.toMatchObject({ body: "old edit" });
  expect(client.getQueryData(sessionQuery(fixtureRef).queryKey)).toEqual(session);
  client.clear();
});

it("does not start a description write if its tab closes during mutation setup", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession());
  const off = client.getMutationCache().subscribe((event) => {
    if (event.type === "added") closeTab(prKey(fixtureRef));
  });
  const fn = vi.fn(async () => ({ body: "stale" }));
  const write = runDescriptionMutation(client, fixtureRef, "stale", fn);
  await expect(write).rejects.toThrow();
  expect(fn).not.toHaveBeenCalled();
  expect(
    client.getQueryCache().find({ queryKey: sessionQuery(fixtureRef).queryKey }),
  ).toBeUndefined();
  off();
  client.clear();
});
