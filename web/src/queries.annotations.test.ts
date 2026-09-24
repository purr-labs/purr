import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import type { CheckAnnotationsPayload, PrRefPayload } from "@purr/api-types";

import { fixtureRef, makeSession, resetUi } from "./test/fixtures.tsx";
import { checkAnnotationsKey, sessionKey, useCheckAnnotations } from "./queries.ts";
import { handleCheckAnnotationsUpdated } from "./lib/events.ts";

const pr: PrRefPayload = fixtureRef;
const HEAD = "head000000000000000000000000000000000000";

describe("useCheckAnnotations", () => {
  beforeEach(() => {
    resetUi({ pr, tabs: [pr], routeSettled: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("query key has no fingerprint and the request carries ?scope=", async () => {
    const payload: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [],
      runs: [],
      truncated: [],
    };
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload))));
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const session = makeSession({ head: HEAD });
    client.setQueryData(sessionKey(pr), session);

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useCheckAnnotations("head"), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Verify query key has no fingerprint: ["check-annotations", prKey, "head"]
    expect(checkAnnotationsKey(pr, "head")).toEqual([
      "check-annotations",
      `${pr.owner}/${pr.repo}#${pr.number}`,
      "head",
    ]);

    // Verify fetch request URL carries ?scope=head
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = (fetchMock.mock.calls as unknown[][])[0]!;
    const calledUrl = new URL(String(firstCall[0]), "http://localhost");
    expect(calledUrl.pathname).toBe(`/api/pr/${pr.owner}/${pr.repo}/${pr.number}/annotations`);
    expect(calledUrl.searchParams.get("scope")).toBe("head");
  });

  it("carries non-head scope parameter in request", async () => {
    const payload: CheckAnnotationsPayload = {
      scope: "c1oid",
      view: "c1oid",
      head: HEAD,
      items: [],
      runs: [],
      truncated: [],
    };
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload))));
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const session = makeSession({ head: HEAD });
    client.setQueryData(sessionKey(pr), session);

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useCheckAnnotations("c1oid"), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const firstCall = (fetchMock.mock.calls as unknown[][])[0]!;
    const calledUrl = new URL(String(firstCall[0]), "http://localhost");
    expect(calledUrl.searchParams.get("scope")).toBe("c1oid");
  });

  it("check-annotations-updated event for the routed PR invalidates annotations (and one for another PR does not)", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const session = makeSession({ head: HEAD });
    client.setQueryData(sessionKey(pr), session);

    const key = checkAnnotationsKey(pr, "head");
    client.setQueryData(key, {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [],
      runs: [],
      truncated: [],
    });

    const otherPr = { owner: "other", repo: "repo", number: 99 };
    const otherPrKey = checkAnnotationsKey(otherPr, "head");
    client.setQueryData(otherPrKey, {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [],
      runs: [],
      truncated: [],
    });

    // 1. Event for another PR: should not invalidate
    handleCheckAnnotationsUpdated(
      JSON.stringify({
        owner: "other",
        repo: "repo",
        number: 99,
        commit: HEAD,
      }),
      client,
    );

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);

    // 2. Event for routed PR: should invalidate annotations prefix
    handleCheckAnnotationsUpdated(
      JSON.stringify({
        owner: pr.owner,
        repo: pr.repo,
        number: pr.number,
        commit: HEAD,
      }),
      client,
    );

    await waitFor(() => {
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    });
  });
});
