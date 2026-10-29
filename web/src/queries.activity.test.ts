import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import type { PrRefPayload } from "@purr/api-types";

import { useActivity } from "./queries.ts";
import { resetUi } from "./test/fixtures.tsx";
import { useUi } from "./store.ts";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 105 };
const prB: PrRefPayload = { owner: "octo", repo: "purr", number: 106 };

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
    vi.stubGlobal("fetch", fetchMock);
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
    expect(callUrl(fetchMock.mock.calls[0])).toContain("active=octo%2Fpurr%23105");
    first.unmount();
    client.clear();
    fetchMock.mockClear();

    resetUi({ pr: null, tabs: [prA] });
    const second = renderHook(() => useActivity([prA]), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const url = callUrl(fetchMock.mock.calls[0]);
    expect(url).toContain("active=");
    expect(url).not.toContain("active=octo");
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
    expect(callUrl(fetchMock.mock.calls[0])).toContain("active=octo%2Fpurr%23105");

    act(() => useUi.setState({ pr: prB }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(callUrl(fetchMock.mock.calls[1])).toContain("active=octo%2Fpurr%23106");
  });

  it("becoming visible asks again at once", async () => {
    visibility = "hidden";
    resetUi({ pr: prA, tabs: [prA] });
    renderHook(() => useActivity([prA]), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(callUrl(fetchMock.mock.calls[0])).not.toContain("active");

    act(() => setVisibility("visible"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(callUrl(fetchMock.mock.calls[1])).toContain("active=octo%2Fpurr%23105");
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
      expect(callUrl(fetchMock.mock.calls[1])).toContain("active=octo%2Fpurr%23106");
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
      expect(callUrl(fetchMock.mock.calls[1])).toContain("active=octo%2Fpurr%23105");
    } finally {
      pending.resolve(new Response("{}", { status: 200 }));
    }
  });
});
