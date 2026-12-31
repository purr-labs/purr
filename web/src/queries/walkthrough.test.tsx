import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { incarnationOf } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { fakeAiServer, makeConversation, NOBODY, openedByPurr } from "../test/aiFixtures.ts";
import { fixtureRef, makeSession, resetUi, seedSession } from "../test/fixtures.tsx";
import {
  makeWalkthrough,
  walkFile,
  walkPart,
  walkPayload,
  walkStop,
} from "../test/walkFixtures.ts";
import { useUi } from "../store.ts";
import { useAiConversation, useAiTurn, type AiOwner } from "./ai.ts";
import { aiWalkthroughKey } from "./keys.ts";
import { useWalkthrough, walkOf, walkthroughNow } from "./walkthrough.ts";

const session = makeSession({ snapshotId: "snap-1" });
const owner: AiOwner = { ref: fixtureRef, incarnation: incarnationOf(session) };

beforeEach(() => {
  localStorage.clear();
  queryClient.clear();
  resetUi({ pr: fixtureRef, scope: "head", routeSettled: true });
  seedSession(queryClient, fixtureRef, session);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const withStops = (count: number) =>
  walkPayload(
    makeWalkthrough([
      walkPart(
        "p",
        Array.from({ length: count }, (_, at) => walkStop(`s${String(at)}`, [walkFile("a.ts")])),
      ),
    ]),
  );

it("shows each stop as its writing brings it, and all of it at the end", async () => {
  openedByPurr();
  const server = fakeAiServer();
  const turn = {
    id: "t1",
    question: null,
    subject: null,
    answeredBy: makeConversation().answeredBy,
    state: "running" as const,
    records: [],
    lastSeq: 0,
  };
  server.conversation = makeConversation({ last: null, turns: [turn] });
  let stops = 1;
  const inner = vi.mocked(fetch).getMockImplementation()!;
  const urls: string[] = [];
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : "";
    if (!url.includes("/ai/walkthrough")) return inner(input, init);
    urls.push(url);
    return Response.json(withStops(stops));
  });
  const page = renderHook(
    () => {
      const one = useAiConversation(owner, "c1").data;
      useAiTurn(owner, "c1", one?.turns[0] ?? { ...turn, state: "ended" });
      return walkOf(useWalkthrough().data)?.parts[0]?.stops.length;
    },
    { wrapper },
  );
  await waitFor(() => expect(page.result.current).toBe(1));
  expect(urls[0]).toMatch(/\/ai\/walkthrough\?snapshot=snap-1$/);
  await waitFor(() => expect(server.asked.some(({ path }) => path.includes("/stream"))).toBe(true));
  stops = 2;
  act(() => server.send({ kind: "result", id: "r1", type: "stops", version: 1, data: {} }));
  await waitFor(() => expect(page.result.current).toBe(2));
  stops = 3;
  act(() => server.send({ kind: "end", outcome: "done" }));
  await waitFor(() => expect(page.result.current).toBe(3));
  expect(walkthroughNow()?.parts[0]?.stops).toHaveLength(3);
});

it.each(["a stop", "the end"] as const)(
  "shows what %s brought while the first read of it was under way",
  async (what) => {
    openedByPurr();
    const server = fakeAiServer();
    const turn = {
      id: "t1",
      question: null,
      subject: null,
      answeredBy: makeConversation().answeredBy,
      state: "running" as const,
      records: [],
      lastSeq: 0,
    };
    server.conversation = makeConversation({ last: null, turns: [turn] });
    const first = Promise.withResolvers<Response>();
    let asked = 0;
    const inner = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : "";
      if (!url.includes("/ai/walkthrough")) return inner(input, init);
      asked++;
      return asked === 1 ? first.promise : Response.json(withStops(3));
    });
    const page = renderHook(
      () => {
        const one = useAiConversation(owner, "c1").data;
        const followed = useAiTurn(owner, "c1", one?.turns[0] ?? { ...turn, state: "ended" });
        const stops = walkOf(useWalkthrough().data)?.parts[0]?.stops.length;
        return { stops, followed };
      },
      { wrapper },
    );
    await waitFor(() => expect(asked).toBe(1));
    await waitFor(() =>
      expect(server.asked.some(({ path }) => path.includes("/stream"))).toBe(true),
    );
    act(() =>
      what === "a stop"
        ? server.send({ kind: "result", id: "r1", type: "stops", version: 1, data: {} })
        : server.send({ kind: "end", outcome: "done" }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      first.resolve(Response.json(withStops(1)));
    });
    await waitFor(() => expect(page.result.current.stops).toBe(3));
  },
);

it("is asked for the scope and the lines on screen", async () => {
  openedByPurr();
  resetUi({ pr: fixtureRef, scope: "commit:abc", routeSettled: true, hideWhitespace: true });
  const server = fakeAiServer();
  renderHook(() => useWalkthrough(), { wrapper });
  const asked = () => server.asked.find(({ path }) => path.startsWith("walkthrough"))?.path ?? "";
  await waitFor(() => expect(asked()).not.toBe(""));
  expect(Object.fromEntries(new URL(asked(), "http://purr").searchParams)).toEqual({
    scope: "commit:abc",
    ws: "hide",
    snapshot: "snap-1",
  });
});

it("is not asked for while there can be none", async () => {
  openedByPurr();
  const server = fakeAiServer();
  server.provider = NOBODY;
  const { result } = renderHook(() => useWalkthrough(), { wrapper });
  await waitFor(() => expect(server.asked.map(({ path }) => path)).toEqual(["provider"]));
  expect(result.current.fetchStatus).toBe("idle");
});

it("one of other versions than the view is none", () => {
  const payload = withStops(1);
  expect(walkOf(payload)).toBe(payload.walkthrough);
  expect(walkOf({ ...payload, revs: { ...payload.revs, right: "c".repeat(40) } })).toBeNull();
  expect(walkOf({ ...payload, walkthrough: null })).toBeNull();
  expect(walkOf(undefined)).toBeNull();
});

it("keeps the page of a stop while the lines without white space are read, and not in another scope", async () => {
  openedByPurr();
  const first = withStops(1);
  queryClient.setQueryData(
    aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown"),
    first,
  );
  fakeAiServer();
  const { result } = renderHook(() => useWalkthrough(), { wrapper });
  expect(result.current.data).toBe(first);
  act(() => useUi.setState({ hideWhitespace: true }));
  expect([result.current.data, result.current.isPlaceholderData]).toEqual([
    { ...first, readWith: "shown" },
    true,
  ]);
  // The very one that was read, as marks go by which it is; and nothing is added to that.
  expect(result.current.data?.walkthrough).toBe(first.walkthrough);
  expect(first).not.toHaveProperty("readWith");
  // A key press waits for the lines it would mark.
  expect(walkthroughNow()).toBeNull();
  act(() => useUi.setState({ scope: "commit:abc" }));
  expect(result.current.data).toBeUndefined();
});

it("shows nothing of the change that had the same number before", async () => {
  openedByPurr();
  const key = aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown");
  queryClient.setQueryData(key, withStops(1));
  fakeAiServer();
  // The read of the other one stays open.
  const inner = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) =>
    typeof input === "string" && input.includes("/ai/walkthrough")
      ? new Promise<Response>(() => {})
      : inner(input, init),
  );
  const { result } = renderHook(() => useWalkthrough(), { wrapper });
  expect(result.current.data).toBeDefined();
  const again = { ...session, incarnation: "another" };
  expect(incarnationOf(again)).not.toBe(incarnationOf(session));
  act(() => seedSession(queryClient, fixtureRef, again));
  await waitFor(() => expect(result.current.isFetching).toBe(true));
  expect(result.current.data).toBeUndefined();
});
