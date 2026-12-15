// The session-free merge read (`mergeOperationsQuery`): asked only of a change whose provider
// merges, as the ref the server described it with says.

import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { PrResolveResult } from "@purr/api-types";

import { queryClient } from "../queryClient.ts";
import { GITHUB_CAPABILITIES, fixtureRef } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { installPrScope } from "./acting.ts";
import { resolvePrKey } from "./keys.ts";
import { mergeOperationsQuery } from "./merge.ts";
import { useProviderName } from "./session.ts";

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
  useUi.setState({ pr: null, tabs: [] });
});

/** The server's description of the tab's change, as resolving its locator answered it. */
const described = (merge: boolean): void => {
  queryClient.setQueryData<PrResolveResult>(resolvePrKey("locator", fixtureRef.locator), {
    ref: {
      ...fixtureRef,
      needsAccount: false,
      capabilities: { ...GITHUB_CAPABILITIES, merge },
      providerName: "Demo",
    },
  });
};

describe("mergeOperationsQuery", () => {
  it("asks nothing of a tab held by its locator alone whose description says it does not merge", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ operations: [] }))),
    );
    vi.stubGlobal("fetch", fetchMock);
    described(false);
    const answer = await queryClient.fetchQuery(
      mergeOperationsQuery({ locator: fixtureRef.locator }),
    );
    expect(answer).toEqual({ operations: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks a tab whose description says it merges", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ operations: [] }))),
    );
    vi.stubGlobal("fetch", fetchMock);
    described(true);
    await queryClient.fetchQuery(mergeOperationsQuery({ locator: fixtureRef.locator }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("describes a tab saved with needsAccount but no capabilities before asking it", async () => {
    // A tab saved before refs carried capabilities: it says it needs no account, and nothing more.
    const saved = { ...fixtureRef, needsAccount: false };
    useUi.setState({ pr: saved, tabs: [saved] });
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        urls.push(url);
        const ref = {
          ...saved,
          capabilities: { ...GITHUB_CAPABILITIES, merge: false },
          providerName: "Demo",
        };
        return Promise.resolve(
          new Response(JSON.stringify(url.endsWith("/api/prs/resolve") ? { ref } : {})),
        );
      }),
    );
    const uninstall = installPrScope();
    try {
      const answer = await queryClient.fetchQuery(mergeOperationsQuery(saved));
      expect(answer).toEqual({ operations: [] });
    } finally {
      uninstall();
    }
    expect(urls.some((url) => url.endsWith("/api/prs/resolve"))).toBe(true);
    expect(urls.some((url) => url.includes("/merge/operations"))).toBe(false);
  });

  it("describes a tab saved with capabilities but no provider name, which its copy then names", async () => {
    // A tab saved before refs named their provider: it says how it is served, but not by whom.
    const saved = {
      ...fixtureRef,
      needsAccount: false,
      capabilities: { ...GITHUB_CAPABILITIES, merge: false },
    };
    useUi.setState({ pr: saved, tabs: [saved], routeSettled: true });
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        urls.push(url);
        const ref = { ...saved, providerName: "Demo" };
        return Promise.resolve(
          new Response(JSON.stringify(url.endsWith("/api/prs/resolve") ? { ref } : {})),
        );
      }),
    );
    const { result } = renderHook(() => useProviderName());
    expect(result.current).toBeNull();
    const uninstall = installPrScope();
    try {
      await queryClient.fetchQuery(mergeOperationsQuery(saved));
    } finally {
      uninstall();
    }
    expect(urls.filter((url) => url.endsWith("/api/prs/resolve"))).toHaveLength(1);
    await waitFor(() => expect(result.current).toBe("Demo"));
  });
});
