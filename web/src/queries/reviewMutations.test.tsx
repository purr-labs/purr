import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { resetAccountRevisionForTests, setAccountRevision } from "../test/hosts.ts";
import {
  fixtureRef,
  makeComment,
  makeConversationComment,
  makeReview,
  makeSession,
  makeThread,
} from "../test/fixtures.tsx";
import { reviewQuery } from "./review.ts";
import { sessionQuery } from "./session.ts";
import {
  projectReview,
  runReviewMutation,
  useReviewProjection,
  type ReviewWriteResult,
} from "./reviewMutations.ts";

it("projects overlapping mutations and drops only the failed edit until a stamped read confirms the other", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = makeReview({
    stamp: { epoch: 1, revision: 1 },
    threads: [
      makeThread({
        id: "t",
        isResolved: false,
        comments: [makeComment({ id: "c", reactions: [] })],
      }),
    ],
  });
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, rerender, unmount } = renderHook(
    ({ data }) => useReviewProjection(fixtureRef, data),
    { wrapper, initialProps: { data: base } },
  );
  const first = Promise.withResolvers<typeof base>();
  const second = Promise.withResolvers<typeof base>();
  let firstWrite: Promise<ReviewWriteResult>;
  let secondWrite: Promise<ReviewWriteResult>;
  act(() => {
    firstWrite = runReviewMutation(
      client,
      fixtureRef,
      { kind: "reaction", subjectId: "c", content: "HEART", active: true },
      () => first.promise,
    );
    secondWrite = runReviewMutation(
      client,
      fixtureRef,
      { kind: "resolve", threadId: "t", resolved: true },
      () => second.promise,
    );
    void firstWrite.catch(() => {});
  });
  await waitFor(() => expect(result.current.threads[0]?.isResolved).toBe(true));
  expect(result.current.threads[0]?.comments[0]?.reactions[0]?.viewerHasReacted).toBe(true);
  expect(client.getQueryData(reviewQuery(fixtureRef).queryKey)).toEqual(base);
  await act(async () => {
    first.reject(new Error("failed"));
    await firstWrite.catch(() => {});
  });
  await waitFor(() => expect(result.current.threads[0]?.comments[0]?.reactions).toEqual([]));
  await act(async () => {
    second.resolve({
      ...base,
      stamp: { epoch: 1, revision: 3 },
      receipt: { committed: 1, ack: { epoch: 1, revision: 3 } },
    });
    await secondWrite;
  });
  expect(result.current.threads[0]?.isResolved).toBe(true);
  rerender({ data: { ...base, stamp: { epoch: 1, revision: 3 } } });
  await waitFor(() => expect(result.current.threads[0]?.isResolved).toBe(false));
  unmount();
  client.clear();
});

afterEach(() => resetAccountRevisionForTests());

it("succeeds a write answered after an account change, and drops the review it carried", async () => {
  await setAccountRevision("old");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = makeReview({ stamp: { epoch: 1, revision: 1 } });
  const oldKey = reviewQuery(fixtureRef).queryKey;
  client.setQueryData(oldKey, base);
  const response = Promise.withResolvers<typeof base>();
  const request = vi.fn(() => response.promise);
  const write = runReviewMutation(
    client,
    fixtureRef,
    { kind: "resolve", threadId: "t", resolved: true },
    request,
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  await setAccountRevision("new");
  const receipt = { committed: 1, ack: { epoch: 1, revision: 2 } };
  response.resolve({ ...base, stamp: { epoch: 1, revision: 2 }, receipt });
  // The write ran as the binding it was sent as: it succeeded, with its receipt. The review it
  // carried is that binding's and is never adopted.
  await expect(write).resolves.toEqual({ reviewless: true, receipt });
  expect(client.getQueryData(oldKey)).toEqual(base);
  expect(client.getQueryData(reviewQuery(fixtureRef).queryKey)).toBeUndefined();
  client.clear();
});

it("keeps an acknowledged comment visible while reconciliation fails", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = makeReview({ stamp: { epoch: 1, revision: 1 } });
  const comment = makeConversationComment({ id: "added", body: "hello" });
  const answer = { ...base, stamp: { epoch: 1, revision: 2 }, conversation: [comment] };
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, unmount } = renderHook(() => useReviewProjection(fixtureRef, base), { wrapper });
  await act(async () => {
    await runReviewMutation(client, fixtureRef, undefined, async () => answer);
  });
  await waitFor(() =>
    expect(result.current.conversation.map((item) => item.id)).toEqual(["added"]),
  );
  expect(client.getQueryData(reviewQuery(fixtureRef).queryKey)).toEqual(base);
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it("serializes edits to the same comment without serializing unrelated comments", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = makeReview({ stamp: { epoch: 1, revision: 1 } });
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  const first = Promise.withResolvers<typeof base>();
  const second = vi.fn(async () => base);
  const third = vi.fn(async () => base);
  const a = runReviewMutation(client, fixtureRef, undefined, () => first.promise, "comment:a");
  const b = runReviewMutation(client, fixtureRef, undefined, second, "comment:a");
  const c = runReviewMutation(client, fixtureRef, undefined, third, "comment:b");
  await waitFor(() => expect(third).toHaveBeenCalledTimes(1));
  expect(second).not.toHaveBeenCalled();
  first.resolve(base);
  await Promise.all([a, b, c]);
  expect(second).toHaveBeenCalledTimes(1);
  client.clear();
});

it("keeps both comments when a newer acknowledgement arrives before an older one", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const thread = makeThread({ id: "t", comments: [] });
  const base = makeReview({ stamp: { epoch: 1, revision: 1 }, threads: [thread] });
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, unmount } = renderHook(() => useReviewProjection(fixtureRef, base), { wrapper });
  const older = Promise.withResolvers<typeof base>();
  const newer = Promise.withResolvers<typeof base>();
  const commentA = makeComment({ id: "a" });
  const commentB = makeComment({ id: "b" });
  const b = runReviewMutation(client, fixtureRef, undefined, () => newer.promise);
  const a = runReviewMutation(client, fixtureRef, undefined, () => older.promise);
  await waitFor(() => expect(client.isMutating()).toBe(2));
  await act(async () => {
    newer.resolve({
      ...base,
      stamp: { epoch: 1, revision: 3 },
      receipt: { committed: 1, ack: { epoch: 1, revision: 3 } },
      threads: [{ ...thread, comments: [commentA, commentB] }],
    });
    await b;
  });
  await act(async () => {
    older.resolve({
      ...base,
      stamp: { epoch: 1, revision: 2 },
      receipt: { committed: 1, ack: { epoch: 1, revision: 2 } },
      threads: [{ ...thread, comments: [commentA] }],
    });
    await a;
  });
  await waitFor(() =>
    expect(result.current.threads[0]?.comments.map((item) => item.id)).toEqual(["a", "b"]),
  );
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it("keeps a PR-level review edit through this window's snapshot refresh", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "old" }));
  const base = makeReview({
    stamp: { epoch: 1, revision: 1 },
    threads: [makeThread({ id: "t", isResolved: false })],
  });
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, rerender, unmount } = renderHook(() => useReviewProjection(fixtureRef, base), {
    wrapper,
  });
  const response = Promise.withResolvers<typeof base>();
  const write = runReviewMutation(
    client,
    fixtureRef,
    { kind: "resolve", threadId: "t", resolved: true },
    () => response.promise,
  );
  await waitFor(() => expect(result.current.threads[0]?.isResolved).toBe(true));
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "new" }));
  rerender();
  expect(result.current.threads[0]?.isResolved).toBe(true);
  await act(async () => {
    response.resolve({
      ...base,
      stamp: { epoch: 1, revision: 2 },
      receipt: { committed: 1, ack: { epoch: 1, revision: 2 } },
    });
    await write;
  });
  expect(result.current.threads[0]?.isResolved).toBe(true);
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it("keeps acknowledged and new edits when a new write cancels reconciliation", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const thread = makeThread({
    id: "t",
    isResolved: false,
    comments: [makeComment({ id: "c", reactions: [] })],
  });
  const base = makeReview({ stamp: { epoch: 1, revision: 1 }, threads: [thread] });
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  const reads: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      signals.push(init?.signal);
      const read = Promise.withResolvers<Response>();
      reads.push(read);
      return read.promise;
    }),
  );
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, unmount } = renderHook(() => useReviewProjection(fixtureRef, base), { wrapper });
  const aAnswer = {
    ...base,
    stamp: { epoch: 1, revision: 2 },
    threads: [{ ...thread, isResolved: true }],
  };
  await act(async () => {
    await runReviewMutation(
      client,
      fixtureRef,
      { kind: "resolve", threadId: "t", resolved: true },
      async () => aAnswer,
    );
  });
  await waitFor(() => expect(reads).toHaveLength(1));
  const bAnswer = Promise.withResolvers<typeof base>();
  const b = runReviewMutation(
    client,
    fixtureRef,
    { kind: "reaction", subjectId: "c", content: "HEART", active: true },
    () => bAnswer.promise,
  );
  await waitFor(() =>
    expect(result.current.threads[0]?.comments[0]?.reactions[0]?.viewerHasReacted).toBe(true),
  );
  await waitFor(() => expect(signals[0]?.aborted).toBe(true));
  reads[0]!.resolve(
    new Response(JSON.stringify(base), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  expect(result.current.threads[0]?.isResolved).toBe(true);
  const reacted = {
    ...aAnswer.threads[0]!,
    comments: [
      makeComment({
        id: "c",
        reactions: [{ content: "HEART" as const, count: 1, viewerHasReacted: true }],
      }),
    ],
  };
  const final = { ...base, stamp: { epoch: 1, revision: 3 }, threads: [reacted] };
  await act(async () => {
    bAnswer.resolve(final);
    await b;
  });
  await waitFor(() => expect(reads).toHaveLength(2));
  reads[1]!.resolve(
    new Response(JSON.stringify(final), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await waitFor(() => expect(client.getQueryData(reviewQuery(fixtureRef).queryKey)).toEqual(final));
  expect(result.current.threads[0]?.isResolved).toBe(true);
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it.each(["edit", "delete"] as const)(
  "adopts an offline %s answer despite a slower older GET",
  async (kind) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const comment = makeConversationComment({ id: "local:one", body: "old", local: true });
    const base = makeReview({ stamp: { epoch: 1, revision: 1 }, conversation: [comment] });
    const answer = {
      ...base,
      receipt: { committed: 1, queued: true as const },
      conversation: kind === "edit" ? [{ ...comment, body: "edited" }] : [],
    };
    client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
    const old = Promise.withResolvers<Response>();
    let signal: AbortSignal | null | undefined;
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        calls++;
        if (calls === 1) {
          signal = init?.signal;
          return old.promise;
        }
        return Promise.resolve(
          new Response(JSON.stringify(answer), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );
    const staleRead = client
      .fetchQuery({ ...reviewQuery(fixtureRef), staleTime: 0 })
      .catch(() => undefined);
    await waitFor(() => expect(signal).toBeDefined());
    await runReviewMutation(client, fixtureRef, undefined, async () => answer);
    expect(signal?.aborted).toBe(true);
    expect(client.getQueryData(reviewQuery(fixtureRef).queryKey)?.conversation).toEqual(
      answer.conversation,
    );
    old.resolve(
      new Response(JSON.stringify(base), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await staleRead;
    expect(client.getQueryData(reviewQuery(fixtureRef).queryKey)?.conversation).toEqual(
      answer.conversation,
    );
    client.clear();
    vi.unstubAllGlobals();
  },
);

it("replaces a temporary accepted comment only after a stamped read and drops it on account change", async () => {
  await setAccountRevision("old");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = makeReview({ stamp: { epoch: 1, revision: 1 } });
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
  const temporary = {
    kind: "temporary" as const,
    id: "temporary-review:1",
    body: "hello",
    createdAt: "2026-01-01",
    target: { type: "conversation" as const },
  };
  await runReviewMutation(
    client,
    fixtureRef,
    undefined,
    async () => ({
      ...base,
      stamp: { epoch: 1, revision: 2 },
      receipt: { committed: 1, ack: { epoch: 1, revision: 2 } },
      writeUnconfirmed: true,
    }),
    undefined,
    temporary,
  );
  expect(projectReview(client, fixtureRef, base).conversation.map((c) => c.body)).toEqual([
    "hello",
  ]);
  const real = makeConversationComment({ id: "real", body: "hello" });
  const confirmed = { ...base, stamp: { epoch: 1, revision: 2 }, conversation: [real] };
  expect(projectReview(client, fixtureRef, confirmed).conversation.map((c) => c.id)).toEqual([
    "real",
  ]);
  await setAccountRevision("new");
  expect(projectReview(client, fixtureRef, base).conversation).toEqual([]);
  client.clear();
  vi.unstubAllGlobals();
});

it("shows a committed comment once when its receipt names no review stamp", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = makeReview({ stamp: { epoch: 1, revision: 1 } });
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
  // Its answer was lost; its lookup proved it committed, with no review stamp to wait for.
  await runReviewMutation(
    client,
    fixtureRef,
    undefined,
    async () => ({ reviewless: true, receipt: { committed: 1 } }),
    undefined,
    {
      kind: "temporary",
      id: "temporary-review:lost",
      body: "hello",
      createdAt: "2026-01-01",
      target: { type: "conversation" },
    },
  );
  const real = makeConversationComment({ id: "real", body: "hello" });
  const fresh = { ...base, stamp: { epoch: 1, revision: 3 }, conversation: [real] };
  expect(projectReview(client, fixtureRef, fresh).conversation.map((c) => c.id)).toEqual(["real"]);
  client.clear();
  vi.unstubAllGlobals();
});

it("retires an outbox discard once a later outbox snapshot includes it, though nothing was queued", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const first = { owner: { login: "alice" }, count: 1, entryIds: ["one"] };
  const second = { owner: { login: "alice" }, count: 1, entryIds: ["two"] };
  const base = makeReview({ stamp: { epoch: 1, revision: 3 }, heldOutbox: [first, second] });
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
  // This window discards the first group: its answer still holds the second.
  await runReviewMutation(client, fixtureRef, undefined, async () => ({
    ...base,
    stamp: { epoch: 1, revision: 5 },
    outboxStamp: { epoch: 1, revision: 4 },
    heldOutbox: [second],
    receipt: { committed: 2, ack: { epoch: 1, revision: 4 }, outbox: true },
  }));
  // Another window discards the second offline; this one reads the review offline: its GitHub
  // data is older than the discard, its outbox snapshot is past it.
  const offline = {
    ...base,
    offline: true,
    outboxStamp: { epoch: 1, revision: 6 },
    heldOutbox: [],
  };
  expect(projectReview(client, fixtureRef, offline).heldOutbox).toEqual([]);
  client.clear();
  vi.unstubAllGlobals();
});

it("retains an accepted comment edit until its stamped read arrives", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession({ snapshotId: "s" }));
  const base = makeReview({
    stamp: { epoch: 1, revision: 1 },
    conversation: [makeConversationComment({ id: "c", body: "old" })],
  });
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
  await runReviewMutation(
    client,
    fixtureRef,
    undefined,
    async () => ({
      ...base,
      stamp: { epoch: 1, revision: 2 },
      receipt: { committed: 1, ack: { epoch: 1, revision: 2 } },
      writeUnconfirmed: true,
    }),
    undefined,
    { kind: "comment-change", id: "c", body: "new" },
  );
  expect(projectReview(client, fixtureRef, base).conversation[0]?.body).toBe("new");
  const confirmed = {
    ...base,
    stamp: { epoch: 1, revision: 2 },
    conversation: [makeConversationComment({ id: "c", body: "server" })],
  };
  expect(projectReview(client, fixtureRef, confirmed).conversation[0]?.body).toBe("server");
  client.clear();
  vi.unstubAllGlobals();
});

it.each(["reply", "thread"] as const)(
  "projects a temporary %s once through a nested review context",
  async (kind) => {
    const { ReviewContext, useReview } = await import("./review.ts");
    const { resetUi } = await import("../test/fixtures.tsx");
    resetUi({ pr: fixtureRef, scope: "head" });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const base = makeReview({
      stamp: { epoch: 1, revision: 1 },
      threads: [makeThread({ id: "t", comments: [] })],
    });
    client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
    const target =
      kind === "reply"
        ? { type: "reply" as const, threadId: "t", pending: false }
        : {
            type: "thread" as const,
            path: "a.ts",
            side: "RIGHT" as const,
            line: 1,
            startLine: null,
            commit: null,
            pending: false,
          };
    await runReviewMutation(
      client,
      fixtureRef,
      undefined,
      async () => ({
        ...base,
        receipt: { committed: 1, ack: { epoch: 1, revision: 2 } },
        writeUnconfirmed: true,
      }),
      undefined,
      {
        kind: "temporary",
        id: "temporary-review:one",
        body: "accepted",
        createdAt: "2026-10-27",
        target,
      },
    );
    const Parent = ({ children }: { children: ReactNode }) => {
      const projected = useReviewProjection(fixtureRef, base);
      return createElement(ReviewContext.Provider, { value: projected }, children);
    };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, createElement(Parent, null, children));
    const { result, unmount } = renderHook(() => useReview(), { wrapper });
    const ids = result.current.data?.threads.flatMap((thread) =>
      thread.comments.map((comment) => comment.id),
    );
    expect(ids?.filter((id) => id === "temporary-review:one")).toEqual(["temporary-review:one"]);
    if (kind === "thread")
      expect(
        result.current.data?.threads.filter((thread) => thread.id === "temporary-review:one"),
      ).toHaveLength(1);
    unmount();
    client.clear();
    vi.unstubAllGlobals();
  },
);

it("retains a temporary comment against the baseline epoch until confirmed or superseded", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const base = makeReview({ stamp: { epoch: 10, revision: 5 } });
  client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result, rerender, unmount } = renderHook(
    ({ data }) => useReviewProjection(fixtureRef, data),
    { wrapper, initialProps: { data: base } },
  );
  await act(async () => {
    await runReviewMutation(
      client,
      fixtureRef,
      undefined,
      async () => ({
        ...base,
        receipt: { committed: 1, ack: { epoch: 10, revision: 6 } },
        writeUnconfirmed: true,
      }),
      undefined,
      {
        kind: "temporary",
        id: "temporary-review:restored",
        body: "accepted",
        createdAt: "2026-10-27",
        target: { type: "conversation" },
      },
    );
  });
  await waitFor(() => expect(result.current.conversation.map((c) => c.body)).toEqual(["accepted"]));
  expect(
    projectReview(client, fixtureRef, { ...base, stamp: undefined }).conversation.map(
      (c) => c.body,
    ),
  ).toEqual(["accepted"]);
  expect(
    projectReview(client, fixtureRef, { ...base, stamp: { epoch: 30, revision: 1 } }).conversation,
  ).toEqual([]);
  const real = makeConversationComment({ id: "real", body: "accepted" });
  const confirmed = { ...base, stamp: { epoch: 10, revision: 6 }, conversation: [real] };
  client.setQueryData(reviewQuery(fixtureRef).queryKey, confirmed);
  rerender({ data: confirmed });
  await waitFor(() => expect(result.current.conversation.map((c) => c.id)).toEqual(["real"]));
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it("retains an accepted review edit when no baseline was cached", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const base = makeReview({ stamp: undefined });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { rerender, unmount } = renderHook(({ data }) => useReviewProjection(fixtureRef, data), {
    wrapper,
    initialProps: { data: base },
  });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
  await runReviewMutation(
    client,
    fixtureRef,
    undefined,
    async () => ({
      ...base,
      receipt: { committed: 1, ack: { epoch: 20, revision: 2 } },
      writeUnconfirmed: true,
    }),
    undefined,
    {
      kind: "temporary",
      id: "temporary-review:empty",
      body: "accepted",
      createdAt: "2026-10-27",
      target: { type: "conversation" },
    },
  );
  expect(projectReview(client, fixtureRef, base).conversation.map((c) => c.body)).toEqual([
    "accepted",
  ]);
  expect(
    projectReview(client, fixtureRef, {
      ...base,
      stamp: { epoch: 20, revision: 1 },
    }).conversation.map((c) => c.body),
  ).toEqual(["accepted"]);
  expect(
    projectReview(client, fixtureRef, { ...base, stamp: { epoch: 30, revision: 1 } }).conversation,
  ).toEqual([]);
  const newer = { ...base, stamp: { epoch: 30, revision: 1 } };
  await act(async () => {
    client.setQueryData(reviewQuery(fixtureRef).queryKey, newer);
    rerender({ data: newer });
  });
  await waitFor(() => expect(client.getMutationCache().getAll()).toHaveLength(0));
  unmount();
  client.clear();
  vi.unstubAllGlobals();
});

it.each(["resolve", "reaction"] as const)(
  "keeps an accepted %s against its baseline epoch",
  async (kind) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const base = makeReview({
      stamp: { epoch: 10, revision: 5 },
      threads: [
        makeThread({
          id: "t",
          isResolved: false,
          comments: [makeComment({ id: "c", reactions: [] })],
        }),
      ],
    });
    client.setQueryData(reviewQuery(fixtureRef).queryKey, base);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
    const edit =
      kind === "resolve"
        ? { kind: "resolve" as const, threadId: "t", resolved: true }
        : { kind: "reaction" as const, subjectId: "c", content: "HEART" as const, active: true };
    await runReviewMutation(client, fixtureRef, edit, async () => ({
      ...base,
      receipt: { committed: 1, ack: { epoch: 10, revision: 6 } },
      writeUnconfirmed: true,
    }));
    const old = projectReview(client, fixtureRef, base);
    const fresh = projectReview(client, fixtureRef, { ...base, stamp: { epoch: 30, revision: 1 } });
    if (kind === "resolve") {
      expect(old.threads[0]?.isResolved).toBe(true);
      expect(fresh.threads[0]?.isResolved).toBe(false);
    } else {
      expect(old.threads[0]?.comments[0]?.reactions[0]?.viewerHasReacted).toBe(true);
      expect(fresh.threads[0]?.comments[0]?.reactions).toEqual([]);
    }
    client.clear();
    vi.unstubAllGlobals();
  },
);

const temporaryForMidWrite = (id: string) => ({
  kind: "temporary" as const,
  id: `temporary-review:${id}`,
  body: id,
  createdAt: "2026-10-27",
  target: { type: "conversation" as const },
});

it.each([
  { initial: false, overlap: false },
  { initial: true, overlap: false },
  { initial: true, overlap: true },
])(
  "keeps accepted writes when a read arrives mid-write: $initial $overlap",
  async ({ initial, overlap }) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const first = initial ? makeReview({ stamp: { epoch: 20, revision: 1 } }) : undefined;
    if (first) client.setQueryData(reviewQuery(fixtureRef).queryKey, first);
    const landed = makeReview({ stamp: { epoch: 20, revision: 2 } });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("read failed")));
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result, rerender, unmount } = renderHook(
      ({ data }) => useReviewProjection(fixtureRef, data),
      { wrapper, initialProps: { data: first } },
    );
    const answerA = Promise.withResolvers<typeof landed>();
    const fnA = vi.fn(() => answerA.promise);
    const a = runReviewMutation(
      client,
      fixtureRef,
      undefined,
      fnA,
      undefined,
      temporaryForMidWrite("a"),
    );
    await waitFor(() => expect(fnA).toHaveBeenCalledTimes(1));
    await act(async () => {
      client.setQueryData(reviewQuery(fixtureRef).queryKey, landed);
      rerender({ data: landed });
    });
    const answerB = Promise.withResolvers<typeof landed>();
    const fnB = vi.fn(() => answerB.promise);
    const b = overlap
      ? runReviewMutation(client, fixtureRef, undefined, fnB, undefined, temporaryForMidWrite("b"))
      : undefined;
    if (b) await waitFor(() => expect(fnB).toHaveBeenCalledTimes(1));
    await act(async () => {
      answerA.resolve({
        ...landed,
        receipt: { committed: 1, ack: { epoch: 20, revision: 3 } },
        writeUnconfirmed: true,
      });
      await a;
      if (b) {
        answerB.resolve({
          ...landed,
          receipt: { committed: 1, ack: { epoch: 20, revision: 4 } },
          writeUnconfirmed: true,
        });
        await b;
      }
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(
      client
        .getMutationCache()
        .getAll()
        .filter((m) => m.state.status === "success"),
    ).toHaveLength(overlap ? 2 : 1);
    expect(result.current?.conversation.map((c) => c.body)).toEqual(overlap ? ["a", "b"] : ["a"]);
    unmount();
    client.clear();
    vi.unstubAllGlobals();
  },
);
