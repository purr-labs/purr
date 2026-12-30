import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { AiTurn } from "@purr/api-types";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { handleAccountRevisionChange } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef } from "../test/fixtures.tsx";
import { CLAUDE, fakeAiServer, makeConversation, openedByPurr } from "../test/aiFixtures.ts";
import { resetAccountRevisionForTests, setAccountRevision, TEST_HOST } from "../test/hosts.ts";
import { handleAiChanged, handleEventsOpen } from "../lib/events.ts";
import {
  aiPlacesQuery,
  isAiReady,
  useAiConversation,
  useAiConversations,
  useAiProvider,
  useAiTurn,
  useChangeAiSettings,
} from "./ai.ts";

beforeEach(() => {
  localStorage.clear();
  queryClient.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  resetAccountRevisionForTests();
});

const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

it("only a page purr opened asks who answers", async () => {
  const server = fakeAiServer();
  const { result, unmount } = renderHook(() => useAiProvider(), { wrapper });
  expect(result.current.fetchStatus).toBe("idle");
  expect(isAiReady()).toBe(false);
  unmount();
  openedByPurr();
  const opened = renderHook(() => useAiProvider(), { wrapper });
  await waitFor(() => expect(opened.result.current.data).toEqual(CLAUDE));
  expect(isAiReady()).toBe(true);
  expect(server.asked.map(({ path }) => path)).toEqual(["provider"]);
});

it("who answers is no account's: an answer stands whatever the account became meanwhile", async () => {
  openedByPurr();
  const server = fakeAiServer();
  await setAccountRevision("account-1");
  server.next("provider", async () => {
    await setAccountRevision("account-2");
    return Response.json(CLAUDE);
  });
  const { result } = renderHook(() => useAiProvider(), { wrapper });
  await waitFor(() => expect(result.current.data).toEqual(CLAUDE));
  expect(server.asked.map(({ path }) => path)).toEqual(["provider"]);
  // Nor is an account named to it.
  const change = renderHook(() => useChangeAiSettings(), { wrapper });
  await act(() => change.result.current.mutateAsync({ kind: "settings", body: {} }));
  const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PUT");
  expect(writes).toHaveLength(1);
  expect(new Headers(writes[0]?.[1]?.headers).has("x-purr-account")).toBe(false);
});

it("a change of the settings that waits its turn is made, whatever the account became meanwhile", async () => {
  openedByPurr();
  const server = fakeAiServer();
  await setAccountRevision("account-1");
  const first = Promise.withResolvers<Response>();
  server.next("settings", () => first.promise);
  const one = renderHook(() => useChangeAiSettings(), { wrapper });
  const other = renderHook(() => useChangeAiSettings(), { wrapper });
  act(() => one.result.current.mutate({ kind: "settings", body: { provider: null } }));
  act(() => other.result.current.mutate({ kind: "remove-key", provider: "openai" }));
  await waitFor(() => expect(server.of("PUT", "settings")).toHaveLength(1));
  await act(async () => {
    await setAccountRevision("account-2");
    await handleAccountRevisionChange(TEST_HOST);
  });
  expect(server.of("DELETE", "key")).toEqual([]);
  await act(async () => first.resolve(Response.json(server.settings)));
  await waitFor(() => expect(other.result.current.isSuccess).toBe(true));
  expect(server.of("DELETE", "key")).toHaveLength(1);
});

it("lines are looked for once in each version shown", async () => {
  openedByPurr();
  const server = fakeAiServer();
  const owner = { ref: fixtureRef, incarnation: "one" };
  const place = {
    path: "src/a.ts",
    right: { from: 1, to: 2 },
    revs: { left: "a".repeat(40), right: "b".repeat(40) },
  };
  const asked = { places: [place], how: "exact" } as const;
  const moved = { view: { snapshotId: "s2", resolution: "r", scope: null }, places: [{ place }] };
  server.next("places", () => Response.json(moved));
  const find = (snapshotId: string, how: "exact" | "nearest" = "exact") =>
    queryClient.fetchQuery(
      aiPlacesQuery(owner, snapshotId, "r", {
        places: asked.places.map((one) => ({ ...one })),
        how,
      }),
    );
  expect(await find("s2")).toEqual(moved);
  await find("s2");
  expect(server.asked).toEqual([{ method: "POST", path: "places?snapshot=s2", body: asked }]);
  server.next("places", () => Response.json(moved));
  await find("s3");
  server.next("places", () => Response.json(moved));
  await find("s3", "nearest");
  expect(server.asked).toHaveLength(3);
});

const OWNER = { ref: fixtureRef, incarnation: "one" };

const turn = (state: "running" | "ended"): AiTurn => ({
  id: "t1",
  question: null,
  subject: null,
  answeredBy: makeConversation().answeredBy,
  state,
  records: [],
  lastSeq: 0,
});

/** A page that shows the list and conversation c1, whose turn runs in another window. */
const showing = async () => {
  openedByPurr();
  const server = fakeAiServer();
  server.conversation = makeConversation({ last: null, turns: [turn("running")] });
  const page = renderHook(
    () => ({
      list: useAiConversations("ask", OWNER.ref, OWNER.incarnation),
      one: useAiConversation(OWNER, "c1"),
    }),
    { wrapper },
  );
  await waitFor(() => expect(page.result.current.one.data?.turns[0]?.state).toBe("running"));
  await waitFor(() => expect(page.result.current.list.isSuccess).toBe(true));
  const end = (): void => {
    server.conversation = makeConversation({ last: "done", isNew: true, turns: [turn("ended")] });
    server.asked.length = 0;
  };
  const isNew = () => page.result.current.list.data?.conversations[0]?.isNew;
  const state = () => page.result.current.one.data?.turns[0]?.state;
  return { server, end, isNew, state };
};

it("an answer that ends unwatched shows as new without a reload", async () => {
  const { server, end, isNew, state } = await showing();
  end();
  act(() => void handleAiChanged(JSON.stringify({ locator: "another" })));
  expect(handleAiChanged("{}")).toBe(false);
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(server.asked).toEqual([]);
  act(() => void handleAiChanged(JSON.stringify({ locator: fixtureRef.locator })));
  await waitFor(() => expect(isNew()).toBe(true));
  await waitFor(() => expect(state()).toBe("ended"));
  expect(server.asked).toHaveLength(2);
});

it("an answer that ends while the first list is still on its way is in the list", async () => {
  openedByPurr();
  const server = fakeAiServer();
  server.conversation = makeConversation({ last: null, turns: [turn("running")] });
  const old = Promise.withResolvers<Response>();
  server.next("conversations", () => old.promise);
  const page = renderHook(() => useAiConversations("ask", OWNER.ref, OWNER.incarnation), {
    wrapper,
  });
  await waitFor(() => expect(server.of("GET", "conversations")).toHaveLength(1));
  server.conversation = makeConversation({ last: "done", isNew: true, turns: [turn("ended")] });
  act(() => void handleAiChanged(JSON.stringify({ locator: fixtureRef.locator })));
  act(() => void handleAiChanged(JSON.stringify({ locator: fixtureRef.locator })));
  await act(async () => {
    old.resolve(Response.json({ conversations: [], unread: [] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(page.result.current.data?.conversations[0]?.isNew).toBe(true);
});

it("an answer that ended while the event stream was down shows as new once it is back", async () => {
  const { end, isNew, state } = await showing();
  end();
  act(() => handleEventsOpen(true));
  await waitFor(() => expect(isNew()).toBe(true));
  await waitFor(() => expect(state()).toBe("ended"));
});

it("a conversation whose turn is followed is read again only once that ends", async () => {
  const { server } = await showing();
  const { result } = renderHook(() => useAiTurn(OWNER, "c1", turn("running")), { wrapper });
  await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(1));
  server.asked.length = 0;
  act(() => void handleAiChanged(JSON.stringify({ locator: fixtureRef.locator })));
  await waitFor(() => expect(server.of("GET", "conversations")).toHaveLength(1));
  expect(server.of("GET", "/c1")).toEqual([]);
  act(() => server.send({ kind: "end", outcome: "done" }));
  await waitFor(() => expect(result.current.transcript.outcome).toBe("done"));
  await waitFor(() => expect(server.of("GET", "/c1")).toHaveLength(1));
});
