import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";

import {
  hostsAnswer,
  isHostsUrl,
  makeAuth,
  readyHost,
  resetAccountRevisionForTests,
  setAccountRevision,
} from "./test/hosts.ts";
import { queryClient } from "./queryClient.ts";
import { useAuth } from "./queries.ts";
import { heldHostsKey } from "./queries/keys.ts";

const respond = (body: unknown, revision: string): Response =>
  Object.assign(
    new Response(null, {
      status: 200,
      headers: { "content-type": "application/json", "x-purr-account": revision },
    }),
    { json: () => Promise.resolve(body) },
  );

const tick = async (ms: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

describe("useAuth", () => {
  afterEach(() => {
    notifyManager.setScheduler((cb) => setTimeout(cb, 0));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetAccountRevisionForTests();
  });

  it("does not poll auth for a keychain signed-out payload", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    let authCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (!isHostsUrl(url)) {
          return Promise.resolve(respond({ revision: "A" }, "A"));
        }
        authCalls++;
        return Promise.resolve(
          respond(
            hostsAnswer(
              readyHost(
                makeAuth({
                  revision: "A",
                  state: "signed-out",
                  reason: "keychain",
                  error: "keychain refused (test copy)",
                  source: null,
                  login: null,
                  identities: [],
                }),
              ),
            ),
            "A",
          ),
        );
      }),
    );

    // The launch's answer has already said the account by the time useAuth mounts.
    await setAccountRevision("A");
    // The accounts themselves have not been read.
    await queryClient.invalidateQueries({ queryKey: heldHostsKey });
    notifyManager.setScheduler((cb) => cb());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(
      () => {
        const auth = useAuth(undefined);
        void auth.data;
        return auth;
      },
      { wrapper },
    );

    await tick(0);
    expect(authCalls).toBe(1);
    expect(result.current.data?.state).toBe("signed-out");
    expect(result.current.data?.reason).toBe("keychain");

    await tick(30_000);
    expect(authCalls).toBe(1);

    await tick(60_000);
    expect(authCalls).toBe(1);

    await tick(120_000);
    expect(authCalls).toBe(1);
  });
});
