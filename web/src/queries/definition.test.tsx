import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { queryClient } from "../queryClient.ts";
import { resetUi } from "../test/fixtures.tsx";
import { authOn, OTHER_HOST, readyHost, seedHosts, TEST_HOST } from "../test/hosts.ts";
import { usePreloadDefinition } from "./definition.ts";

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

/** What was asked of `OTHER_HOST` by a request made while `TEST_HOST` was the only server. */
const askedOfTheOther = async (start: () => void): Promise<string[]> => {
  onlineManager.setOnline(false);
  act(start);
  expect(asked).toEqual([]);
  await act(async () => {
    seedHosts(readyHost(authOn(OTHER_HOST, "octocat")));
    onlineManager.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return asked.filter((url) => url.includes(OTHER_HOST));
};

const file = { commit: "c0ffee", scope: "head", path: "src/a.ts" };

it("a lookup that waited offline is not answered by another server that is the only one by then", async () => {
  const { result } = renderHook(() => usePreloadDefinition(), { wrapper });
  const lookUp = result.current;
  expect(
    await askedOfTheOther(() => void lookUp({ ...file, line: 1, column: 0 }, () => {})),
  ).toEqual([]);
});
