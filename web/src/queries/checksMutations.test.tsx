import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import type { PrChecksPayload } from "@purr/api-types";
import { expect, it, vi } from "vitest";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeChecksPayload, makeSession } from "../test/fixtures.tsx";
import { closeTab } from "../queries.ts";
import { checksQuery } from "./checks.ts";
import { prKey } from "./keys.ts";
import { sessionQuery } from "./session.ts";
import {
  adoptRefreshChecks,
  projectChecks,
  runChecksMutation,
  useChecksProjection,
} from "./checksMutations.ts";

it("keeps independent checks edits and rolls back only the failed write until a stamped read confirms the other", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = {
    ...makeChecksPayload(),
    stamp: { epoch: 1, revision: 1 },
    assignees: [] as { login: string }[],
  };
  client.setQueryData(checksQuery(fixtureRef).queryKey, base);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, rerender, unmount } = renderHook(
    ({ data }) => useChecksProjection(fixtureRef, data),
    { wrapper, initialProps: { data: base } },
  );
  const first = Promise.withResolvers<typeof base>();
  const second = Promise.withResolvers<
    typeof base & { ackStamp: { epoch: number; revision: number } }
  >();
  let firstWrite: Promise<unknown>;
  let secondWrite: Promise<unknown>;
  act(() => {
    firstWrite = runChecksMutation(
      client,
      fixtureRef,
      { kind: "reviewer", login: "alice", active: true },
      () => first.promise,
    );
    secondWrite = runChecksMutation(
      client,
      fixtureRef,
      { kind: "assignee", login: "bob", active: true },
      () => second.promise,
    );
    void firstWrite.catch(() => {});
  });
  await waitFor(() => expect(result.current.assignees?.map((a) => a.login)).toContain("bob"));
  expect(result.current.review.reviewers.map((r) => r.login)).toContain("alice");
  expect(client.getQueryData(checksQuery(fixtureRef).queryKey)).toEqual(base);
  await act(async () => {
    first.reject(new Error("failed"));
    await firstWrite.catch(() => {});
  });
  await waitFor(() =>
    expect(result.current.review.reviewers.map((r) => r.login)).not.toContain("alice"),
  );
  await act(async () => {
    second.resolve({ ...base, ackStamp: { epoch: 1, revision: 3 } });
    await secondWrite;
  });
  expect(result.current.assignees?.map((a) => a.login)).toContain("bob");
  expect(client.getMutationCache().getAll()).toHaveLength(1);
  const confirmed = { ...base, stamp: { epoch: 1, revision: 3 }, assignees: [{ login: "bob" }] };
  client.setQueryData(checksQuery(fixtureRef).queryKey, confirmed);
  rerender({ data: confirmed });
  await waitFor(() => expect(result.current.assignees?.map((a) => a.login)).toEqual(["bob"]));
  await waitFor(() => expect(client.getMutationCache().getAll()).toHaveLength(0));
  unmount();
  client.clear();
});

it("keeps an acknowledged merge status visible when the checks reread fails", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = {
    ...makeChecksPayload(),
    stamp: { epoch: 1, revision: 1 },
    prState: "OPEN" as const,
  };
  const merged = { ...base, stamp: { epoch: 1, revision: 2 }, prState: "MERGED" as const };
  client.setQueryData(checksQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, unmount } = renderHook(() => useChecksProjection(fixtureRef, base), { wrapper });
  await act(async () => {
    await runChecksMutation(client, fixtureRef, undefined, async () => merged);
  });
  await waitFor(() => expect(result.current.prState).toBe("MERGED"));
  expect(client.getQueryData(checksQuery(fixtureRef).queryKey)).toEqual(base);
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it("shows an acknowledged checks answer even when no checks query had data", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const merged = {
    ...makeChecksPayload(),
    stamp: { epoch: 1, revision: 2 },
    prState: "MERGED" as const,
  };
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, unmount } = renderHook(() => useChecksProjection(fixtureRef, undefined), {
    wrapper,
  });
  await act(async () => {
    await runChecksMutation(client, fixtureRef, undefined, async () => merged);
  });
  await waitFor(() => expect(result.current?.prState).toBe("MERGED"));
  expect(client.getQueryData(checksQuery(fixtureRef).queryKey)).toBeUndefined();
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it("keeps a PR-level reviewer edit through this window's snapshot refresh", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "old" }));
  const base = { ...makeChecksPayload(), stamp: { epoch: 1, revision: 1 } };
  client.setQueryData(checksQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, rerender, unmount } = renderHook(() => useChecksProjection(fixtureRef, base), {
    wrapper,
  });
  const response = Promise.withResolvers<typeof base>();
  const write = runChecksMutation(
    client,
    fixtureRef,
    { kind: "reviewer", login: "alice", active: true },
    () => response.promise,
  );
  await waitFor(() =>
    expect(result.current.review.reviewers.some((item) => item.login === "alice")).toBe(true),
  );
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "new" }));
  rerender();
  expect(result.current.review.reviewers.some((item) => item.login === "alice")).toBe(true);
  await act(async () => {
    response.resolve({ ...base, stamp: { epoch: 1, revision: 2 } });
    await write;
  });
  expect(result.current.review.reviewers.some((item) => item.login === "alice")).toBe(true);
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it("seeds refresh checks only when their own stamp is newer", async () => {
  const client = queryClient;
  client.clear();
  const current = {
    ...makeChecksPayload(),
    stamp: { epoch: 4, revision: 5 },
    prState: "OPEN" as const,
  };
  client.setQueryData(checksQuery(fixtureRef).queryKey, current);
  const stale = { ...current, stamp: { epoch: 4, revision: 4 }, prState: "MERGED" as const };
  await adoptRefreshChecks(client, fixtureRef, stale);
  expect(client.getQueryData(checksQuery(fixtureRef).queryKey)).toEqual(current);
  const newer = { ...stale, stamp: { epoch: 4, revision: 6 } };
  await adoptRefreshChecks(client, fixtureRef, newer);
  expect(client.getQueryData(checksQuery(fixtureRef).queryKey)).toEqual(newer);
  const differentEpoch = { ...current, stamp: { epoch: 5, revision: 1 } };
  await adoptRefreshChecks(client, fixtureRef, differentEpoch);
  expect(client.getQueryData(checksQuery(fixtureRef).queryKey)).toEqual(differentEpoch);
  const unversioned = { ...current, stamp: undefined };
  client.setQueryData(checksQuery(fixtureRef).queryKey, unversioned);
  await adoptRefreshChecks(client, fixtureRef, newer);
  expect(client.getQueryData(checksQuery(fixtureRef).queryKey)).toEqual(unversioned);
  client.clear();
});

it("cancels an older checks read before seeding refresh checks", async () => {
  const client = queryClient;
  client.clear();
  const old = { ...makeChecksPayload(), stamp: { epoch: 4, revision: 1 } };
  const next = { ...old, stamp: { epoch: 4, revision: 2 }, prState: "MERGED" as const };
  client.setQueryData(checksQuery(fixtureRef).queryKey, old);
  const response = Promise.withResolvers<Response>();
  let signal: AbortSignal | null | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal;
      return response.promise;
    }),
  );
  const read = client
    .fetchQuery({ ...checksQuery(fixtureRef), staleTime: 0 })
    .catch(() => undefined);
  await waitFor(() => expect(signal).toBeDefined());
  await adoptRefreshChecks(client, fixtureRef, next);
  expect(signal?.aborted).toBe(true);
  response.resolve(
    new Response(JSON.stringify(old), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await read;
  expect(client.getQueryData(checksQuery(fixtureRef).queryKey)).toEqual(next);
  client.clear();
  vi.unstubAllGlobals();
});

it("does not seed refresh checks after the tab closes during cancellation", async () => {
  const client = queryClient;
  client.clear();
  const current = { ...makeChecksPayload(), stamp: { epoch: 1, revision: 1 } };
  const newer = { ...current, stamp: { epoch: 1, revision: 2 } };
  client.setQueryData(checksQuery(fixtureRef).queryKey, current);
  const cancel = Promise.withResolvers<void>();
  const spy = vi.spyOn(client, "cancelQueries").mockReturnValue(cancel.promise);
  const adoption = adoptRefreshChecks(client, fixtureRef, newer);
  closeTab(prKey(fixtureRef));
  cancel.resolve();
  await adoption;
  expect(client.getQueryData(checksQuery(fixtureRef).queryKey)).not.toEqual(newer);
  spy.mockRestore();
  client.clear();
});

it("keeps a reviewer edit against its old baseline epoch until a confirming or new epoch arrives", async () => {
  const client = queryClient;
  client.clear();
  const base = { ...makeChecksPayload(), stamp: { epoch: 10, revision: 5 } };
  client.setQueryData(checksQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
  await runChecksMutation(
    client,
    fixtureRef,
    { kind: "reviewer", login: "alice", active: true },
    async () => ({ ...base, ackStamp: { epoch: 10, revision: 6 } }),
  );
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, unmount } = renderHook(() => useChecksProjection(fixtureRef, base), { wrapper });
  await waitFor(() =>
    expect(result.current.review.reviewers.some((r) => r.login === "alice")).toBe(true),
  );
  expect(client.getMutationCache().getAll()).toHaveLength(1);
  expect(
    projectChecks(client, fixtureRef, base).review.reviewers.some((r) => r.login === "alice"),
  ).toBe(true);
  expect(
    projectChecks(client, fixtureRef, {
      ...base,
      stamp: { epoch: 10, revision: 5 },
    }).review.reviewers.some((r) => r.login === "alice"),
  ).toBe(true);
  expect(
    projectChecks(client, fixtureRef, {
      ...base,
      stamp: { epoch: 10, revision: 6 },
    }).review.reviewers.some((r) => r.login === "alice"),
  ).toBe(false);
  expect(
    projectChecks(client, fixtureRef, {
      ...base,
      stamp: { epoch: 30, revision: 1 },
    }).review.reviewers.some((r) => r.login === "alice"),
  ).toBe(false);
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "keeps a reviewer when a read arrives mid-write, cached initially: %s",
  async (initial) => {
    const client = queryClient;
    client.clear();
    const first = initial
      ? { ...makeChecksPayload(), stamp: { epoch: 20, revision: 1 } }
      : undefined;
    if (first) client.setQueryData(checksQuery(fixtureRef).queryKey, first);
    const landed = { ...makeChecksPayload(), stamp: { epoch: 20, revision: 2 } };
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
    const response = Promise.withResolvers<typeof landed>();
    const fn = vi.fn(() => response.promise);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result, rerender, unmount } = renderHook(
      ({ data }) => useChecksProjection(fixtureRef, data),
      { wrapper, initialProps: { data: first } },
    );
    const write = runChecksMutation(
      client,
      fixtureRef,
      { kind: "reviewer", login: "alice", active: true },
      fn,
    );
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    await act(async () => {
      client.setQueryData(checksQuery(fixtureRef).queryKey, landed);
      rerender({ data: landed });
    });
    await act(async () => {
      response.resolve({ ...landed, ackStamp: { epoch: 20, revision: 3 } });
      await write;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(
      client
        .getMutationCache()
        .getAll()
        .filter((m) => m.state.status === "success"),
    ).toHaveLength(1);
    expect(result.current?.review.reviewers.some((r) => r.login === "alice")).toBe(true);
    unmount();
    client.clear();
    vi.unstubAllGlobals();
  },
);

it("shows a pending draft edit at once and drops it once a stamped read confirms it", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = { ...makeChecksPayload(), stamp: { epoch: 1, revision: 1 }, isDraft: true };
  client.setQueryData(checksQuery(fixtureRef).queryKey, base);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, rerender, unmount } = renderHook(
    ({ data }) => useChecksProjection(fixtureRef, data),
    { wrapper, initialProps: { data: base } },
  );
  const answer = Promise.withResolvers<
    typeof base & { ackStamp: { epoch: number; revision: number } }
  >();
  let write: Promise<unknown>;
  act(() => {
    write = runChecksMutation(
      client,
      fixtureRef,
      { kind: "draft", draft: false },
      () => answer.promise,
    );
  });
  await waitFor(() => expect(result.current.isDraft).toBe(false));
  await act(async () => {
    answer.resolve({ ...base, ackStamp: { epoch: 1, revision: 2 } });
    await write;
  });
  expect(result.current.isDraft).toBe(false);
  const confirmed = { ...base, stamp: { epoch: 1, revision: 2 }, isDraft: false };
  client.setQueryData(checksQuery(fixtureRef).queryKey, confirmed);
  rerender({ data: confirmed });
  await waitFor(() => expect(client.getMutationCache().getAll()).toHaveLength(0));
  expect(result.current.isDraft).toBe(false);
  unmount();
  client.clear();
});

it.each([
  [{ kind: "draft", draft: true } as const, { isDraft: true, prState: "OPEN" }],
  [{ kind: "state", closed: true } as const, { isDraft: false, prState: "CLOSED" }],
])(
  "projects a pending %o and offers no state change until the server answers",
  async (edit, expected) => {
    const client = queryClient;
    client.clear();
    client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
    const base = {
      ...makeChecksPayload(),
      stamp: { epoch: 1, revision: 1 },
      prState: "OPEN" as const,
      isDraft: false,
      stateActions: ["convert-to-draft" as const, "close" as const],
    };
    client.setQueryData(checksQuery(fixtureRef).queryKey, base);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result, unmount } = renderHook(() => useChecksProjection(fixtureRef, base), {
      wrapper,
    });
    const answer = Promise.withResolvers<typeof base>();
    act(() => {
      void runChecksMutation(client, fixtureRef, edit, () => answer.promise);
    });
    await waitFor(() => expect(result.current.prState).toBe(expected.prState));
    expect(result.current.isDraft).toBe(expected.isDraft);
    // The old offer describes the old state: none is shown until the server's answer.
    expect(result.current.stateActions).toEqual([]);
    unmount();
    client.clear();
  },
);

it("a merge's answer replaces the open PR's offer, even while the checks reread fails", async () => {
  const client = queryClient;
  client.clear();
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = {
    ...makeChecksPayload(),
    stamp: { epoch: 1, revision: 1 },
    prState: "OPEN" as const,
    stateActions: ["convert-to-draft" as const, "close" as const],
  };
  const merged = {
    ...base,
    stamp: { epoch: 1, revision: 2 },
    prState: "MERGED" as const,
    stateActions: [],
  };
  client.setQueryData(checksQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, unmount } = renderHook(() => useChecksProjection(fixtureRef, base), { wrapper });
  await act(async () => {
    await runChecksMutation(client, fixtureRef, undefined, async () => merged);
  });
  await waitFor(() => expect(result.current.prState).toBe("MERGED"));
  expect(result.current.stateActions).toEqual([]);
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it.each([
  ["the answer's offer once it shows the new state", "CLOSED", ["reopen"]],
  ["no offer while the answer still shows the old state", "OPEN", []],
] as const)(
  "an answered close projects CLOSED with %s, before the reread confirms it",
  async (_, answeredState, expected) => {
    const client = queryClient;
    client.clear();
    client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
    const base = {
      ...makeChecksPayload(),
      stamp: { epoch: 1, revision: 1 },
      prState: "OPEN" as const,
      isDraft: false,
      stateActions: ["convert-to-draft", "close"] as PrChecksPayload["stateActions"],
    };
    client.setQueryData(checksQuery(fixtureRef).queryKey, base);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result, unmount } = renderHook(() => useChecksProjection(fixtureRef, base), {
      wrapper,
    });
    await act(async () => {
      await runChecksMutation(client, fixtureRef, { kind: "state", closed: true }, async () => ({
        ...base,
        stamp: { epoch: 1, revision: 2 },
        ackStamp: { epoch: 1, revision: 2 },
        prState: answeredState,
        stateActions: answeredState === "CLOSED" ? ["reopen"] : ["convert-to-draft", "close"],
      }));
    });
    await waitFor(() => expect(result.current.prState).toBe("CLOSED"));
    expect(result.current.stateActions).toEqual(expected);
    unmount();
    client.clear();
    vi.unstubAllGlobals();
  },
);
