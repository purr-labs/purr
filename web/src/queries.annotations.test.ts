import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import type { CheckAnnotationsPayload, PrRefPayload } from "@purr/api-types";

import { queryClient } from "./queryClient.ts";
import { fixtureRef, makeSession, resetUi } from "./test/fixtures.tsx";
import { checkAnnotationsKey, sessionKey, useCheckAnnotations } from "./queries.ts";
import { handleCheckAnnotationsUpdated } from "./lib/events.ts";

const pr: PrRefPayload = fixtureRef;
const HEAD = "head000000000000000000000000000000000000";

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

describe("useCheckAnnotations", () => {
  beforeEach(() => {
    queryClient.clear();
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
      loading: false,
    };
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload))));
    vi.stubGlobal("fetch", fetchMock);

    const session = makeSession({ head: HEAD, snapshotId: "snap-123" });
    queryClient.setQueryData(sessionKey(pr), session);

    const { result } = renderHook(() => useCheckAnnotations("head"), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const sid = session.snapshotId!;
    // Verify query key: ["pr", prKey, "annotations", snapshotId, "head"]
    expect(checkAnnotationsKey(pr, sid, "head")).toEqual([
      "pr",
      `${pr.owner}/${pr.repo}#${pr.number}`,
      "annotations",
      sid,
      "head",
      "account",
    ]);

    // Verify fetch request URL carries ?scope=head and ?snapshot=
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = (fetchMock.mock.calls as unknown[][])[0]!;
    const calledUrl = new URL(String(firstCall[0]), "http://localhost");
    expect(calledUrl.pathname).toBe(`/api/pr/${pr.owner}/${pr.repo}/${pr.number}/annotations`);
    expect(calledUrl.searchParams.get("scope")).toBe("head");
    expect(calledUrl.searchParams.get("snapshot")).toBe(sid);
  });

  it("carries non-head scope parameter in request", async () => {
    const payload: CheckAnnotationsPayload = {
      scope: "c1oid",
      view: "c1oid",
      head: HEAD,
      items: [],
      runs: [],
      truncated: [],
      loading: false,
    };
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(payload))));
    vi.stubGlobal("fetch", fetchMock);

    const session = makeSession({ head: HEAD, snapshotId: "snap-123" });
    queryClient.setQueryData(sessionKey(pr), session);

    const { result } = renderHook(() => useCheckAnnotations("c1oid"), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const firstCall = (fetchMock.mock.calls as unknown[][])[0]!;
    const calledUrl = new URL(String(firstCall[0]), "http://localhost");
    expect(calledUrl.searchParams.get("scope")).toBe("c1oid");
    expect(calledUrl.searchParams.get("snapshot")).toBe("snap-123");
  });

  it("check-annotations-updated event for the routed PR invalidates annotations (and one for another PR does not)", async () => {
    const session = makeSession({ head: HEAD });
    queryClient.setQueryData(sessionKey(pr), session);
    const sid = session.snapshotId ?? "unbound";

    const key = checkAnnotationsKey(pr, sid, "head");
    queryClient.setQueryData(key, {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [],
      runs: [],
      truncated: [],
    });

    const otherPr = { owner: "other", repo: "repo", number: 99 };
    const otherPrKey = checkAnnotationsKey(otherPr, sid, "head");
    queryClient.setQueryData(otherPrKey, {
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
    );

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);

    // 2. Event for routed PR: should invalidate annotations prefix
    handleCheckAnnotationsUpdated(
      JSON.stringify({
        owner: pr.owner,
        repo: pr.repo,
        number: pr.number,
        commit: HEAD,
      }),
    );

    await waitFor(() => {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    });
  });
});
