import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import type { PrActivityPayload, PrRefPayload, PrStatusPayload } from "@purr/api-types";

import { useActivity } from "./queries.ts";
import { activityQuery } from "./queries/activity.ts";
import { statusQuery } from "./queries/status.ts";
import { resetUi } from "./test/fixtures.tsx";
import { heldActivity, listsFetch } from "./test/lists.ts";
import { useUi } from "./store.ts";

const prA: PrRefPayload = {
  locator: "L105",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 105,
};
const prB: PrRefPayload = {
  locator: "L106",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 106,
};

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the answer's arrival matters here
const status = (updatedAt: string): PrStatusPayload => ({ updatedAt }) as PrStatusPayload;

const callUrl = (call: unknown[] | undefined): string =>
  typeof call?.[0] === "string" ? call[0] : "";

let visibility: DocumentVisibilityState = "visible";

const setVisibility = (next: DocumentVisibilityState): void => {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
};

describe("useActivity follows the active tab and window visibility", () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
  let client: QueryClient;
  let wrapper: ({ children }: { children: ReactNode }) => React.ReactElement;

  beforeEach(() => {
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    fetchMock = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", listsFetch(fetchMock));
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    client.clear();
  });

  it("sends active=<key> when visible, active= when visible with no PR, and nothing when hidden", async () => {
    resetUi({ pr: prA, tabs: [prA] });
    const first = renderHook(() => useActivity([prA]), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(callUrl(fetchMock.mock.calls[0])).toContain("active=L105");
    first.unmount();
    client.clear();
    fetchMock.mockClear();

    resetUi({ pr: null, tabs: [prA] });
    const second = renderHook(() => useActivity([prA]), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const url = callUrl(fetchMock.mock.calls[0]);
    expect(url).toContain("active=");
    expect(url).not.toContain("active=L");
    second.unmount();
    client.clear();
    fetchMock.mockClear();

    visibility = "hidden";
    resetUi({ pr: prA, tabs: [prA] });
    renderHook(() => useActivity([prA]), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(callUrl(fetchMock.mock.calls[0])).not.toContain("active");
  });

  it("switching the active tab among the same tabs asks again at once", async () => {
    resetUi({ pr: prA, tabs: [prA, prB] });
    renderHook(() => useActivity([prA, prB]), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(callUrl(fetchMock.mock.calls[0])).toContain("active=L105");

    act(() => useUi.setState({ pr: prB }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(callUrl(fetchMock.mock.calls[1])).toContain("active=L106");
  });

  it("becoming visible asks again at once", async () => {
    visibility = "hidden";
    resetUi({ pr: prA, tabs: [prA] });
    renderHook(() => useActivity([prA]), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(callUrl(fetchMock.mock.calls[0])).not.toContain("active");

    act(() => setVisibility("visible"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(callUrl(fetchMock.mock.calls[1])).toContain("active=L105");
  });

  it("an active change during the first pending request sends the new active immediately", async () => {
    const pending = Promise.withResolvers<Response>();
    fetchMock
      .mockReset()
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async () => new Response("{}", { status: 200 }));
    resetUi({ pr: prA, tabs: [prA, prB] });
    renderHook(() => useActivity([prA, prB]), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => useUi.setState({ pr: prB }));
    try {
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(callUrl(fetchMock.mock.calls[1])).toContain("active=L106");
    } finally {
      pending.resolve(new Response("{}", { status: 200 }));
    }
  });

  it("becoming visible during the first pending request sends the new active immediately", async () => {
    const pending = Promise.withResolvers<Response>();
    fetchMock
      .mockReset()
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async () => new Response("{}", { status: 200 }));
    visibility = "hidden";
    resetUi({ pr: prA, tabs: [prA] });
    renderHook(() => useActivity([prA]), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(callUrl(fetchMock.mock.calls[0])).not.toContain("active");

    act(() => setVisibility("visible"));
    try {
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(callUrl(fetchMock.mock.calls[1])).toContain("active=L105");
    } finally {
      pending.resolve(new Response("{}", { status: 200 }));
    }
  });
  it("the active PR's status landing asks again while its activity is untracked, and only then", async () => {
    const tracked: Record<string, PrActivityPayload> = {
      L105: {
        updatedAt: "2026-09-01T00:00:00Z",
        headOid: "abc",
        checksOverall: "success",
        events: [],
      },
    };
    fetchMock
      .mockReset()
      // The first answer came before the server read the PR's status.
      .mockImplementationOnce(async () => new Response("{}", { status: 200 }))
      .mockImplementation(async () => new Response(JSON.stringify(tracked), { status: 200 }));
    resetUi({ pr: prA, tabs: [prA] });
    renderHook(() => useActivity([prA]), { wrapper });
    await waitFor(() =>
      expect(client.getQueryState(activityQuery([prA]).queryKey)?.status).toBe("success"),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The PR's own status read lands: activity asks again at once.
    act(() => {
      client.setQueryData(statusQuery(prA).queryKey, status("2026-09-01T00:00:00Z"));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(client.getQueryData(activityQuery([prA]).queryKey)).toEqual(heldActivity(tracked)),
    );

    // Tracked now: the next status answer leaves activity to its interval.
    act(() => {
      client.setQueryData(statusQuery(prA).queryKey, status("2026-09-02T00:00:00Z"));
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a tab switch to a PR whose status is known asks once, cancelling nothing", async () => {
    resetUi({ pr: prA, tabs: [prA, prB] });
    renderHook(() => useActivity([prA, prB]), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => {
      client.setQueryData(statusQuery(prB).queryKey, status("2026-09-01T00:00:00Z"));
    });

    act(() => useUi.setState({ pr: prB }));
    // Settled: a read a second one cancelled would have kept the query fetching until then.
    await waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(client.getQueryState(activityQuery([prA, prB]).queryKey)?.fetchStatus).toBe("idle");
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(callUrl(fetchMock.mock.calls[1])).toContain("active=L106");
    expect(fetchMock.mock.calls.some((call) => call[1]?.signal?.aborted === true)).toBe(false);
  });
});
