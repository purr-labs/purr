// The remembered chips: asked of the server once a window, before a view needs them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import { persistSession, resetUiState } from "../lib/uiState.ts";
import { typedUnder } from "../lib/finderScope.ts";
import { repoScope } from "../test/scopes.ts";
import { useResolvedPr } from "./resolve.ts";
import { prefetchRememberedScopes, useRememberedScope } from "./scopes.ts";

/** The bodies the server was asked to resolve, each answered by `answer`. */
const stubResolver = (answer: () => Response): string[] => {
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/scopes/resolve" && typeof init?.body === "string") asked.push(init.body);
      return answer();
    }),
  );
  return asked;
};

const remembered = (client: QueryClient, variant: "inline" | "dialog") =>
  renderHook(() => useRememberedScope(variant), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  }).result;

describe("remembered scopes", () => {
  let client: QueryClient;
  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  });
  afterEach(() => {
    cleanup();
    client.clear();
    resetUiState();
    vi.unstubAllGlobals();
  });

  it("are asked for once as the window loads, and are there when a view opens", async () => {
    persistSession({ finderScope: { inline: "repo:octo/purr", dialog: "repo:octo/purr" } });
    const asked = stubResolver(() => Response.json(repoScope("octo/purr")));
    prefetchRememberedScopes(client);
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(remembered(client, "inline").current.scope).toEqual(repoScope("octo/purr"));
    expect(remembered(client, "dialog").current.scope).toEqual(repoScope("octo/purr"));
    expect(asked).toEqual(['{"saved":"repo:octo/purr"}']);
  });

  it("cost a window that remembers none no request", () => {
    persistSession({ finderScope: { dialog: "all" } });
    const asked = stubResolver(() => Response.json({ dropped: true }));
    prefetchRememberedScopes(client);
    expect(remembered(client, "inline").current.scope).toBeNull();
    expect(remembered(client, "dialog").current.scope).toBeNull();
    expect(asked).toEqual([]);
  });

  it("are none when the server can't read one, or it no longer names a server", async () => {
    const answers = [
      () => Response.json({ error: "no", code: "unreadable-scope" }, { status: 400 }),
      () => Response.json({ dropped: true }),
    ];
    for (const [index, answer] of answers.entries()) {
      persistSession({ finderScope: { inline: `saved ${index}` } });
      stubResolver(answer);
      const result = remembered(client, "inline");
      expect(result.current.scope).toBeUndefined();
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other
      await waitFor(() => expect(result.current.scope).toBeNull());
    }
  });

  it("stay unknown when the read failed, until it is tried again", async () => {
    persistSession({ finderScope: { inline: "repo:octo/purr" } });
    const asked = stubResolver(() => Response.json({ error: "busy" }, { status: 503 }));
    const result = remembered(client, "inline");
    await waitFor(() => expect(result.current.error?.message).toBe("busy"));
    expect(result.current.scope).toBeUndefined();
    expect(asked.length).toBeGreaterThan(1);
    stubResolver(() => Response.json(repoScope("octo/purr")));
    result.current.retry();
    await waitFor(() => expect(result.current.scope).toEqual(repoScope("octo/purr")));
    expect(result.current.error).toBeNull();
  });
});

describe("a number typed under a chip", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("is read again under a chip of the same name on another server", async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_path: string, init?: RequestInit) => {
        if (typeof init?.body === "string") asked.push(init.body);
        return Response.json({ ref: null });
      }),
    );
    const client = new QueryClient();
    const chips = ["github.com", "ghe.example"].map((host) =>
      typedUnder(repoScope("octo/purr", { host, several: true })),
    );
    const { rerender, result } = renderHook(
      (chip: number) => useResolvedPr("pasted", "octo/purr#42", chips[chip]),
      {
        initialProps: 0,
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    rerender(1);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(asked).toEqual(chips.map((under) => JSON.stringify({ text: "octo/purr#42", ...under })));
    client.clear();
  });
});
