import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { resetAccountRevisionForTests, setAccountRevision } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { CLAUDE, fakeAiServer, openedByPurr } from "../test/aiFixtures.ts";
import { isAiReady, useAiProvider } from "./ai.ts";

beforeEach(() => {
  localStorage.clear();
  queryClient.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

it("only a page purr opened asks who answers", async () => {
  const server = fakeAiServer();
  const { result, unmount } = renderHook(() => useAiProvider(), { wrapper });
  expect(result.current.fetchStatus).toBe("idle");
  expect(isAiReady()).toBe(false);
  unmount();
  openedByPurr();
  const opened = renderHook(() => useAiProvider(), { wrapper });
  await waitFor(() => expect(opened.result.current.data).toEqual(CLAUDE));
  expect(isAiReady()).toBe(true);
  expect(server.asked.map(({ path }) => path)).toEqual(["provider"]);
});

it("asks again who answers when the account was found out meanwhile, as on every page load", async () => {
  openedByPurr();
  const server = fakeAiServer();
  server.next("provider", async () => {
    await setAccountRevision("account-1");
    return Response.json(CLAUDE, { headers: { "x-purr-account": "account-1" } });
  });
  const { result } = renderHook(() => useAiProvider(), { wrapper });
  await waitFor(() => expect(result.current.data).toEqual(CLAUDE));
  expect(server.asked.map(({ path }) => path)).toEqual(["provider", "provider"]);
  resetAccountRevisionForTests();
});
