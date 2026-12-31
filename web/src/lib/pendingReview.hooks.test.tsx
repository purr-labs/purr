// Composition on read keeps identities: the same stored payload, views and
// pending list give the same session object, and another PR's pending
// change re-renders nothing here (pending-optimism spec §2.4).

import { afterEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import type { MarksPayload, PrRefPayload } from "@purr/api-types";

import { marksKey, sessionKey, useCachedSession, useMarks } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeMarks, makeSession, resetUi } from "../test/fixtures.tsx";
import { addPending, resetPendingReview, type PendingReview } from "./pendingReview.ts";
import { scopeRevs } from "./scope.ts";

const otherRef: PrRefPayload = {
  locator: "L9",
  repoPath: "octo/elsewhere",
  repoName: "elsewhere",
  repoOwner: "octo",
  number: 9,
};

const checkOf = (path: string): PendingReview => {
  const session = makeSession();
  return {
    scope: "head",
    revs: scopeRevs(session, "head"),
    headRevs: scopeRevs(session, "head"),
    change: { kind: "check", verdicts: new Map([[path, true]]) },
  };
};

describe("useCachedSession with pending review writes", () => {
  afterEach(() => resetPendingReview());

  it("returns the same object for the same inputs and ignores another PR's pending list", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    addPending(fixtureRef, checkOf("src/widget.ts"));
    const seen: unknown[] = [];
    const { rerender } = renderHook(
      () => {
        const session = useCachedSession(fixtureRef);
        seen.push(session);
        return session;
      },
      { wrapper },
    );
    const first = seen.at(-1);
    rerender();
    expect(seen.at(-1)).toBe(first);
    const renders = seen.length;
    act(() => addPending(otherRef, checkOf("src/widget.ts")));
    expect(seen.length).toBe(renders);
  });
});

/** Renders with the app's own query client, which `useMarks`' query reads. */
const appClientWrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

describe("useMarks with pending line writes", () => {
  afterEach(() => {
    resetPendingReview();
    queryClient.clear();
  });

  it("a check elsewhere keeps the same marks object, and a file the line write did not touch keeps its own", () => {
    resetUi({ pr: fixtureRef, routeSettled: true, scope: "head" });
    const untouched = { newLines: [7], oldLines: [] };
    const session = makeSession();
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData<MarksPayload>(
      marksKey(fixtureRef, "unbound", "head", "shown"),
      makeMarks(
        { "a.ts": { newLines: [1], oldLines: [] }, "b.ts": untouched },
        { base: "base-sha", head: "head-sha" },
      ),
    );
    addPending(fixtureRef, {
      scope: "head",
      revs: scopeRevs(session, "head"),
      headRevs: scopeRevs(session, "head"),
      change: {
        kind: "lines",
        changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 2, on: true }],
        marks: { base: "base-sha", head: "head-sha", mode: "shown" },
      },
    });
    const seen: (MarksPayload | undefined)[] = [];
    renderHook(
      () => {
        const { data } = useMarks("head");
        seen.push(data);
        return data;
      },
      { wrapper: appClientWrapper },
    );
    const first = seen.at(-1);
    expect(first?.coverage["a.ts"]?.newLines).toEqual([1, 2]);
    expect(first?.coverage["b.ts"]).toBe(untouched);
    act(() => addPending(fixtureRef, checkOf("src/widget.ts")));
    expect(seen.at(-1)).toBe(first);
  });

  it("every table on screen reads one composed payload, however many places a write marks", () => {
    resetUi({ pr: fixtureRef, routeSettled: true, scope: "head" });
    const session = makeSession();
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData<MarksPayload>(
      marksKey(fixtureRef, "unbound", "head", "shown"),
      makeMarks({}, { base: "base-sha", head: "head-sha" }),
    );
    const tables = [0, 1, 2].map(() =>
      renderHook(() => useMarks("head").data, { wrapper: appClientWrapper }),
    );
    act(() =>
      addPending(fixtureRef, {
        scope: "head",
        revs: scopeRevs(session, "head"),
        headRevs: scopeRevs(session, "head"),
        change: {
          kind: "lines",
          changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 2, on: true }],
          marks: { base: "base-sha", head: "head-sha", mode: "shown" },
        },
      }),
    );
    const [first, ...others] = tables.map(({ result }) => result.current);
    expect(first?.coverage["a.ts"]?.newLines).toEqual([2]);
    for (const other of others) expect(other).toBe(first);
  });
});
