import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { usePreloadBlobHighlight } from "../lib/useBlobHighlight.ts";
import { queryClient } from "../queryClient.ts";
import { resetUi } from "../test/fixtures.tsx";
import { authOn, OTHER_HOST, readyHost, seedHosts, TEST_HOST } from "../test/hosts.ts";
import { useDefinitionsBlock, usePreloadDefinition } from "./definition.ts";

const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

let asked: string[];

beforeEach(() => {
  queryClient.clear();
  seedHosts(readyHost(authOn(TEST_HOST, "octocat")));
  // A commit tab kept from before tabs named their server.
  resetUi({
    pr: null,
    tabs: [],
    activeCommit: { repoPath: "octo/lib", oid: "c0ffee", path: "src/a.ts", tab: "t1" },
    booted: true,
  });
  asked = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      asked.push(url);
      return Promise.resolve(Response.json({ name: "f", candidates: [], complete: true }));
    }),
  );
});

afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  queryClient.clear();
});

/** What was asked, once online, by a request made offline while `TEST_HOST` was the only server. */
const askedOnceMoved = async (start: () => void): Promise<string[]> => {
  const waiting = () =>
    queryClient.getQueryCache().findAll({ fetchStatus: "paused", predicate: isOfTestHost });
  onlineManager.setOnline(false);
  act(start);
  expect(asked).toEqual([]);
  expect(waiting()).toHaveLength(1);
  const [query] = waiting();
  await act(async () => {
    seedHosts(readyHost(authOn(OTHER_HOST, "octocat")));
    onlineManager.setOnline(true);
    await vi.waitFor(() => expect(query?.state.fetchStatus).toBe("idle"));
  });
  return asked.filter((url) => url.includes(OTHER_HOST));
};

const isOfTestHost = ({ queryKey }: { queryKey: readonly unknown[] }): boolean =>
  queryKey.includes(TEST_HOST);

const file = { commit: "c0ffee", scope: "head", path: "src/a.ts" };

describe("a read that waited offline is not answered by another server, the only one by then", () => {
  it("a definition", async () => {
    const { result } = renderHook(() => usePreloadDefinition(), { wrapper });
    const lookUp = result.current;
    expect(
      await askedOnceMoved(() => void lookUp({ ...file, line: 1, column: 0 }, () => {})),
    ).toEqual([]);
  });

  it("the highlighting of the code a peek shows", async () => {
    const { result } = renderHook(() => usePreloadBlobHighlight(), { wrapper });
    const preload = result.current;
    const side = { blob: "", rev: "c0ffee", path: "src/b.ts" };
    expect(await askedOnceMoved(() => void preload(side, { repoPath: "octo/lib" }))).toEqual([]);
  });

  it("the definitions of a block of lines", async () => {
    const { result } = renderHook(() => useDefinitionsBlock(), { wrapper });
    const block = result.current({ ...file, from: 1 }, 0);
    const { signal } = new AbortController();
    expect(await askedOnceMoved(() => void block?.fetch(signal))).toEqual([]);
  });
});
