import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AuthPayload } from "@purr/api-types";
import { SignInOptions } from "./SignInOptions.tsx";
import { authKey } from "../queries.ts";
import { getAccountRevision, setAccountRevision } from "../api.ts";

describe("SignInOptions", () => {
  let queryClient: QueryClient;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    queryClient.clear();
  });

  const renderOptions = (authData: Partial<AuthPayload> = {}) => {
    const fullAuth: AuthPayload = {
      revision: "rev.1",
      state: "signed-out",
      reason: "none",
      source: null,
      host: "github.com",
      login: null,
      ghAvailable: true,
      credentialStorage: null,
      device: null,
      appAvailable: true,
      ...authData,
    };
    queryClient.setQueryData(authKey(), fullAuth);

    return render(
      <QueryClientProvider client={queryClient}>
        <SignInOptions />
      </QueryClientProvider>,
    );
  };

  it("reason 'keychain' shows the copy and a Try again button that POSTs /api/auth/keychain-retry", async () => {
    await setAccountRevision("rev.1");
    const copy = "keychain refused (test copy)";
    let postUrl = "";
    let postMethod = "";
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (urlStr.endsWith("/api/auth/keychain-retry")) {
        postUrl = urlStr;
        postMethod = init?.method ?? "GET";
        const body: AuthPayload = {
          revision: "rev.2",
          state: "signed-in",
          reason: null,
          source: "app",
          host: "github.com",
          login: "alice",
          ghAvailable: true,
          credentialStorage: "keychain",
          device: null,
          appAvailable: true,
        };
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json", "x-purr-account": "rev.2" },
          }),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });

    renderOptions({
      reason: "keychain",
      keychainRetry: true,
      error: copy,
    });

    expect(screen.getByRole("alert").textContent).toBe(copy);
    const tryAgainBtn = screen.getByRole("button", { name: "Try again" });
    expect(tryAgainBtn).toBeDefined();

    fireEvent.click(tryAgainBtn);

    await waitFor(() => {
      expect(postUrl).toContain("/api/auth/keychain-retry");
      expect(postMethod).toBe("POST");
    });
    // The retry is an auth mutation: its new revision is adopted, not discarded.
    await waitFor(() => {
      expect(getAccountRevision()).toBe("rev.2");
    });
    expect(screen.queryByText(/Response discarded/)).toBeNull();
  });

  it("a Try again that is refused too shows the server's new copy in place", async () => {
    await setAccountRevision("rev.1");
    const refusedAgain = "refused again (test copy)";
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (urlStr.endsWith("/api/auth/keychain-retry")) {
        const body: AuthPayload = {
          revision: "rev.1",
          state: "signed-out",
          reason: "keychain",
          error: refusedAgain,
          keychainRetry: true,
          source: null,
          host: "github.com",
          login: null,
          ghAvailable: true,
          credentialStorage: null,
          device: null,
          appAvailable: true,
        };
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json", "x-purr-account": "rev.1" },
          }),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });

    renderOptions({ reason: "keychain", keychainRetry: true, error: "first refusal (test copy)" });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(refusedAgain);
    });
    expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
  });

  it("other signed-out errors render the error copy without a Try again button", () => {
    const errorMsg = "Your session expired. Please sign in again.";
    renderOptions({
      reason: "rejected",
      error: errorMsg,
    });

    expect(screen.getByRole("alert").textContent).toBe(errorMsg);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});
