import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";
import type { PrRefPayload } from "@purr/api-types";

import { useActivity } from "./queries.ts";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 105 };
const prB: PrRefPayload = { owner: "octo", repo: "purr", number: 106 };

const callUrl = (call: unknown[] | undefined): string =>
  typeof call?.[0] === "string" ? call[0] : "";

describe("useActivity active and visibility tracking", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let client: QueryClient;
  let wrapper: ({ children }: { children: ReactNode }) => React.ReactElement;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(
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
    vi.unstubAllGlobals();
    client.clear();
  });

  it("useActivity sends active=<key> when visible, active= when visible with no PR tab, and nothing when hidden", async () => {
    // 1. Visible with active PR tab
    const { unmount: unmount1 } = renderHook(() => useActivity([prA], prA, true), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const url1 = callUrl(fetchMock.mock.calls[0]);
    expect(url1).toContain("active=octo%2Fpurr%23105");
    unmount1();
    fetchMock.mockClear();

    // 2. Visible with no PR tab
    const { unmount: unmount2 } = renderHook(() => useActivity([prA], null, true), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const url2 = callUrl(fetchMock.mock.calls[0]);
    expect(url2).toContain("active=");
    expect(url2).not.toContain("active=octo");
    unmount2();
    fetchMock.mockClear();

    // 3. Hidden
    const { unmount: unmount3 } = renderHook(() => useActivity([prA], prA, false), { wrapper });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const url3 = callUrl(fetchMock.mock.calls[0]);
    expect(url3).not.toContain("active");
    unmount3();
  });

  it("switching the active tab among the same tabs (A→B) sends a request at once", async () => {
    const { rerender } = renderHook(
      ({ active }: { active: PrRefPayload | null }) => useActivity([prA, prB], active, true),
      {
        wrapper,
        initialProps: { active: prA },
      },
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(callUrl(fetchMock.mock.calls[0])).toContain("active=octo%2Fpurr%23105");

    // Switch active tab to prB
    rerender({ active: prB });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(callUrl(fetchMock.mock.calls[1])).toContain("active=octo%2Fpurr%23106");
  });

  it("hidden→visible sends a request at once", async () => {
    const { rerender } = renderHook(
      ({ visible }: { visible: boolean }) => useActivity([prA], prA, visible),
      {
        wrapper,
        initialProps: { visible: false },
      },
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(callUrl(fetchMock.mock.calls[0])).not.toContain("active");

    // Switch visible to true
    rerender({ visible: true });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(callUrl(fetchMock.mock.calls[1])).toContain("active=octo%2Fpurr%23105");
  });

  it("active change during the first pending request sends the new active immediately", async () => {
    const pending = Promise.withResolvers<Response>();
    fetchMock
      .mockReset()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const { rerender } = renderHook(
      ({ active }: { active: PrRefPayload }) => useActivity([prA, prB], active, true),
      { wrapper, initialProps: { active: prA } },
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    rerender({ active: prB });
    try {
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(callUrl(fetchMock.mock.calls[1])).toContain("active=octo%2Fpurr%23106");
    } finally {
      pending.resolve(new Response("{}", { status: 200 }));
    }
  });

  it("hidden→visible during the first pending request sends the new active request immediately", async () => {
    const pending = Promise.withResolvers<Response>();
    fetchMock
      .mockReset()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const { rerender } = renderHook(
      ({ visible }: { visible: boolean }) => useActivity([prA], prA, visible),
      { wrapper, initialProps: { visible: false } },
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(callUrl(fetchMock.mock.calls[0])).not.toContain("active");

    rerender({ visible: true });
    try {
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(callUrl(fetchMock.mock.calls[1])).toContain("active=octo%2Fpurr%23105");
    } finally {
      pending.resolve(new Response("{}", { status: 200 }));
    }
  });
});
