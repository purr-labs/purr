// Coming back to the window re-asks the two poll-driven indicators at once:
// the refresh dot (`useStatus`) and the tab activity dots (`useActivity`).
// Their 30s interval pauses while the window is hidden, and the client's
// `staleTime: Infinity` default would keep a focus refetch from ever firing.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactElement, ReactNode } from "react";
import type { PrRefPayload } from "@purr/api-types";

import { makeSession, resetUi, seedSession } from "./test/fixtures.tsx";
import { listsFetch } from "./test/lists.ts";
import { useActivity, useStatus } from "./queries.ts";
import { queryClient as appClient } from "./queryClient.ts";

const prA: PrRefPayload = {
  locator: "L105",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 105,
};

const requests = (fetchMock: { mock: { calls: unknown[][] } }, prefix: string): number =>
  fetchMock.mock.calls.filter((call) => typeof call[0] === "string" && call[0].startsWith(prefix))
    .length;

const refocus = (): void => {
  act(() => focusManager.setFocused(false));
  act(() => focusManager.setFocused(true));
};

describe("focus refetch", () => {
  let fetchMock: ReturnType<typeof vi.fn<() => Promise<Response>>>;
  let wrapper: (props: { children: ReactNode }) => ReactElement;
  let client: QueryClient;

  beforeEach(() => {
    resetUi({ pr: prA, tabs: [prA] });
    fetchMock = vi.fn(() => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", listsFetch(fetchMock));
    // The app's own defaults: the bug was a query inheriting them.
    client = new QueryClient({ defaultOptions: appClient.getDefaultOptions() });
    // The session the status poll follows: one the server polls.
    seedSession(client, prA, makeSession({ ref: prA }));
    wrapper = ({ children }) => createElement(QueryClientProvider, { client }, children);
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("useStatus re-asks when the window regains focus", async () => {
    const { result } = renderHook(() => useStatus(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(requests(fetchMock, "/api/pr/L105/status")).toBe(1);

    refocus();
    await waitFor(() => expect(requests(fetchMock, "/api/pr/L105/status")).toBe(2));
  });

  it("useStatus never asks for the status of a change its session says is not polled", async () => {
    seedSession(client, prA, makeSession({ ref: prA, statusPolled: false }));
    const { result } = renderHook(() => useStatus(), { wrapper });
    refocus();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(result.current.data).toBeUndefined();
    expect(requests(fetchMock, "/api/pr/L105/status")).toBe(0);
  });

  it("useActivity re-asks when the window regains focus", async () => {
    const { result } = renderHook(() => useActivity([prA]), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(requests(fetchMock, "/api/lists/activity")).toBe(1);

    refocus();
    await waitFor(() => expect(requests(fetchMock, "/api/lists/activity")).toBe(2));
  });
});
