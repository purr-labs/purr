import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";

import { resetAccountRevisionForTests, setAccountRevision } from "./api.ts";
import { useAuth, useBoot } from "./queries.ts";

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

describe("useBoot", () => {
  afterEach(() => {
    notifyManager.setScheduler((cb) => setTimeout(cb, 0));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetAccountRevisionForTests();
  });

  it("asks again after a first boot discarded for a header/body revision mismatch", async () => {
    const initialPr = { owner: "octo", repo: "widgets", number: 1 };
    let boots = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.endsWith("/api/auth")) return Promise.resolve(respond({ revision: "B" }, "B"));
        boots++;
        return Promise.resolve(
          boots === 1
            ? respond({ revision: "A", initialPr }, "B")
            : respond({ revision: "B", initialPr }, "B"),
        );
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useBoot(true), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true), { timeout: 3000 });
    expect(boots).toBe(2);
    expect(result.current.data?.initialPr).toEqual(initialPr);
  });

  it("polls auth while retryAfterMs is present and stops when it is gone", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    let authCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (!url.endsWith("/api/auth")) {
          return Promise.resolve(respond({ revision: "A" }, "A"));
        }
        authCalls++;
        if (authCalls <= 2) {
          return Promise.resolve(
            respond(
              {
                revision: "A",
                state: "signed-out",
                reason: "none",
                error:
                  "purr can't read your GitHub sign-in from the keychain. Unlock it and purr will try again.",
                retryAfterMs: 30_000,
                source: null,
                host: "github.com",
                login: null,
                ghAvailable: false,
                credentialStorage: null,
                device: null,
                appAvailable: true,
              },
              "A",
            ),
          );
        }
        return Promise.resolve(
          respond(
            {
              revision: "B",
              state: "signed-in",
              reason: null,
              source: "app",
              host: "github.com",
              login: "alice",
              ghAvailable: false,
              credentialStorage: "keychain",
              device: null,
              appAvailable: true,
            },
            "B",
          ),
        );
      }),
    );

    // Boot has already set the account revision by the time useAuth mounts.
    await setAccountRevision("A");
    notifyManager.setScheduler((cb) => cb());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(
      () => {
        const auth = useAuth();
        void auth.data;
        return auth;
      },
      { wrapper },
    );

    await tick(0);
    expect(authCalls).toBe(1);
    expect(result.current.data?.state).toBe("signed-out");
    expect(result.current.data?.retryAfterMs).toBe(30_000);

    await tick(29_000);
    expect(authCalls).toBe(1);

    await tick(1_000);
    expect(authCalls).toBe(2);
    expect(result.current.data?.state).toBe("signed-out");

    await tick(30_000);
    expect(result.current.data?.state).toBe("signed-in");
    expect(result.current.data?.login).toBe("alice");
    expect(result.current.data?.retryAfterMs).toBeUndefined();

    // Signing in changes the account revision, which refetches the viewer's
    // queries once; after that, nothing polls.
    const afterSignIn = authCalls;
    expect(afterSignIn).toBeLessThanOrEqual(4);
    await tick(120_000);
    expect(authCalls).toBe(afterSignIn);
  });
});
