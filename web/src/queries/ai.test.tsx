import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { resetAccountRevisionForTests, setAccountRevision } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { CLAUDE, fakeAiServer, openedByPurr } from "../test/aiFixtures.ts";
import { isAiReady, useAiProvider, useChangeAiSettings } from "./ai.ts";

beforeEach(() => {
  localStorage.clear();
  queryClient.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  resetAccountRevisionForTests();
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

it("who answers is no account's: an answer stands whatever the account became meanwhile", async () => {
  openedByPurr();
  const server = fakeAiServer();
  await setAccountRevision("account-1");
  server.next("provider", async () => {
    await setAccountRevision("account-2");
    return Response.json(CLAUDE);
  });
  const { result } = renderHook(() => useAiProvider(), { wrapper });
  await waitFor(() => expect(result.current.data).toEqual(CLAUDE));
  expect(server.asked.map(({ path }) => path)).toEqual(["provider"]);
  // Nor is an account named to it.
  const change = renderHook(() => useChangeAiSettings(), { wrapper });
  await act(() => change.result.current.mutateAsync({ kind: "settings", body: {} }));
  const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PUT");
  expect(writes).toHaveLength(1);
  expect(new Headers(writes[0]?.[1]?.headers).has("x-purr-account")).toBe(false);
});
