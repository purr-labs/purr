import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AuthPayload, DeviceCodeResponsePayload } from "@purr/api-types";
import { SignIn } from "./SignIn.tsx";

import { useUi } from "../store.ts";
import { getAccountRevision } from "../lib/hostRevisions.ts";
import {
  hostsAnswer,
  isHostsUrl,
  readyHost,
  seedAuth,
  setAccountRevision,
  launchAnswer,
} from "../test/hosts.ts";
import { GITHUB_CAPABILITIES } from "../test/fixtures.tsx";

describe("SignIn", () => {
  let queryClient: QueryClient;
  let originalFetch: typeof globalThis.fetch;

  let originalWindowOpen: typeof window.open;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    originalFetch = globalThis.fetch;
    originalWindowOpen = window.open;
    window.open = vi.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    window.open = originalWindowOpen;
    queryClient.clear();
  });

  const renderSignIn = (authData: Partial<AuthPayload> = {}) => {
    const fullAuth: AuthPayload = {
      revision: "rev.1",
      capabilities: GITHUB_CAPABILITIES,
      state: "signed-out",
      reason: "none",
      source: null,
      host: "github.com",
      webOrigin: "https://github.com",
      login: null,
      credentialStorage: null,
      device: null,
      appAvailable: true,
      identities: [],
      confirmed: true,
      ...authData,
    };
    seedAuth(fullAuth);

    return render(
      <QueryClientProvider client={queryClient}>
        <SignIn host={fullAuth.host} />
      </QueryClientProvider>,
    );
  };

  it("shows the account storage error on the sign-in screen", () => {
    renderSignIn({ error: "Could not save your GitHub sign-in. Please sign in again." });
    expect(screen.getByRole("alert").textContent).toBe(
      "Could not save your GitHub sign-in. Please sign in again.",
    );
  });

  it("renders three options with exact copy when signed out and appAvailable is true", () => {
    renderSignIn();

    expect(screen.getByRole("heading", { name: "Sign in to GitHub" })).toBeDefined();
    expect(
      screen.getByText(
        "No extra tools. Approve purr once in your browser, and it keeps its own login, separate from your terminal.",
      ),
    ).toBeDefined();

    expect(screen.getByRole("heading", { name: "Use GitHub CLI" })).toBeDefined();
    expect(
      screen.getByText(
        "Reuse the login you already have. Nothing new to approve, and it works with GitHub Enterprise Server and with orgs that already allow the CLI.",
      ),
    ).toBeDefined();

    expect(screen.getByRole("heading", { name: "Use a personal access token" })).toBeDefined();
    expect(
      screen.getByText(
        "Paste a personal access token (classic or fine-grained) generated on GitHub.",
      ),
    ).toBeDefined();
  });

  it("hides 'Sign in with GitHub' when appAvailable is false", () => {
    renderSignIn({ appAvailable: false });

    expect(screen.queryByRole("heading", { name: "Sign in with GitHub" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Use GitHub CLI" })).toBeDefined();
    expect(screen.getByRole("heading", { name: "Use a personal access token" })).toBeDefined();
  });

  it("starts device flow, shows code with copy button, link, and Cancel button", async () => {
    const deviceData: DeviceCodeResponsePayload = {
      flowId: "flow_123",
      userCode: "WDJB-MJHT",
      verificationUri: "https://github.com/login/device",
      expiresIn: 900,
    };

    let postCalled = false;
    let deleteCalled = false;
    globalThis.fetch = vi.fn().mockImplementation((input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : "";
      const method = init?.method ?? "GET";
      if (url.includes("/api/hosts/github.com/auth/device") && method === "POST") {
        postCalled = true;
        return Promise.resolve(new Response(JSON.stringify(deviceData), { status: 200 }));
      }
      if (url.includes("/api/hosts/github.com/auth/device") && method === "DELETE") {
        deleteCalled = true;
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      // The landing data: no local change offered.
      const fallback = url.includes("/api/launch") ? launchAnswer() : {};
      return Promise.resolve(new Response(JSON.stringify(fallback), { status: 200 }));
    });

    renderSignIn();

    const startBtn = screen.getByRole("button", { name: "Sign in with GitHub" });
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(postCalled).toBe(true);
      expect(screen.getByText("WDJB-MJHT")).toBeDefined();
      expect(screen.getByRole("button", { name: "Copy code" })).toBeDefined();
      const link = screen.getByRole("link", { name: "Open GitHub verification page" });
      expect(link.getAttribute("href")).toBe("https://github.com/login/device");
      expect(window.open).toHaveBeenCalledWith(
        "https://github.com/login/device",
        "_blank",
        "noopener,noreferrer",
      );
    });

    // Click Cancel
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(deleteCalled).toBe(true);
    });
  });

  it("renders denied, expired, and failed device states with clear copy and Try again button", () => {
    // 1. denied
    const { unmount: unmount1 } = renderSignIn({
      device: { flowId: "flow_1", state: "denied" },
    });
    expect(
      screen.getByText(
        "Access was denied in your browser. Try signing in again or choose another method.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
    unmount1();

    // 2. expired
    const { unmount: unmount2 } = renderSignIn({
      device: { flowId: "flow_2", state: "expired" },
    });
    expect(screen.getByText("The device code expired. Try signing in again.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
    unmount2();

    // 3. failed
    renderSignIn({
      device: { flowId: "flow_3", state: "failed" },
    });
    expect(
      screen.getByText(
        "Device authorization failed. Try signing in again or choose another method.",
      ),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
  });

  it("submits personal access token, clears input, displays server error verbatim, and never keeps token in store or query cache", async () => {
    const secretPat = "ghp_VERY_SECRET_PAT_TOKEN_12345";
    const serverErrorMessage = "GitHub didn't accept that token.";

    let capturedBody: { token?: string } | undefined;
    globalThis.fetch = vi.fn().mockImplementation((input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : "";
      if (url.includes("/api/hosts/github.com/auth/token") && init?.method === "POST") {
        if (typeof init.body === "string") {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          capturedBody = JSON.parse(init.body) as { token?: string };
        }
        return Promise.resolve(
          new Response(JSON.stringify({ error: serverErrorMessage, code: "bad-credentials" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      // The landing data: no local change offered.
      const fallback = url.includes("/api/launch") ? launchAnswer() : {};
      return Promise.resolve(new Response(JSON.stringify(fallback), { status: 200 }));
    });

    renderSignIn();

    const input = screen.getByLabelText("Personal access token");
    fireEvent.change(input, { target: { value: secretPat } });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    expect((input as HTMLInputElement).value).toBe(secretPat);

    const submitBtn = screen.getByRole("button", { name: "Sign in with token" });
    fireEvent.click(submitBtn);

    // Input field must clear after submit
    await waitFor(() => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      expect((input as HTMLInputElement).value).toBe("");
    });

    // Server error message displayed verbatim
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(serverErrorMessage);
    });

    expect(capturedBody).toEqual({ token: secretPat });

    // Assert secret token never lands in query cache or UI store
    const queryCacheDump = JSON.stringify(queryClient.getQueryCache().getAll());
    expect(queryCacheDump.includes(secretPat)).toBe(false);

    const uiStoreDump = JSON.stringify(useUi.getState());
    expect(uiStoreDump.includes(secretPat)).toBe(false);
  });

  it("shows remote pending message when device is pending without local code", () => {
    renderSignIn({
      device: { flowId: "flow_remote", state: "pending" },
    });

    expect(screen.getByText("A sign-in is waiting for approval in another window.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Start again" })).toBeDefined();
    expect(screen.queryByText("Enter this code on GitHub to approve purr:")).toBeNull();
  });

  it("'done' device flow does not count as active", () => {
    renderSignIn({
      device: { flowId: "flow_done", state: "done" },
    });

    // When state is "done", isDeviceActive is false, so it shows the initial button
    expect(screen.getByRole("button", { name: "Sign in with GitHub" })).toBeDefined();
    expect(screen.queryByText("Enter this code on GitHub to approve purr:")).toBeNull();
  });

  it("shows error on device start failure", async () => {
    globalThis.fetch = vi.fn().mockImplementation((input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : "";
      const method = init?.method ?? "GET";
      if (url.includes("/api/hosts/github.com/auth/device") && method === "POST") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: "Network error starting device flow",
              code: "device-flow-failed",
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      // The landing data: no local change offered.
      const fallback = url.includes("/api/launch") ? launchAnswer() : {};
      return Promise.resolve(new Response(JSON.stringify(fallback), { status: 200 }));
    });

    renderSignIn();

    const startBtn = screen.getByRole("button", { name: "Sign in with GitHub" });
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Network error starting device flow");
    });
  });

  it("successful token sign-in adopts new account revision without error", async () => {
    const newRevision = "bootNonce.42";
    const newAuthPayload: AuthPayload = {
      revision: newRevision,
      capabilities: GITHUB_CAPABILITIES,
      state: "signed-in",
      reason: null,
      source: "token",
      host: "github.com",
      webOrigin: "https://github.com",
      login: "new_token_user",
      credentialStorage: "keychain",
      device: null,
      appAvailable: true,
      identities: [],
      confirmed: true,
    };

    globalThis.fetch = vi.fn().mockImplementation((input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : "";
      if (url.includes("/api/hosts/github.com/auth/token") && init?.method === "POST") {
        return Promise.resolve(
          new Response(JSON.stringify(newAuthPayload), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Purr-Account": newRevision,
            },
          }),
        );
      }
      if (isHostsUrl(url)) {
        const answer = hostsAnswer(readyHost(newAuthPayload));
        return Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }));
      }
      // The landing data: no local change offered.
      const fallback = url.includes("/api/launch") ? launchAnswer() : {};
      return Promise.resolve(new Response(JSON.stringify(fallback), { status: 200 }));
    });

    await setAccountRevision("bootNonce.1");
    renderSignIn();

    const input = screen.getByLabelText("Personal access token");
    fireEvent.change(input, { target: { value: "ghp_valid_token_123" } });
    const submitBtn = screen.getByRole("button", { name: "Sign in with token" });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(getAccountRevision()).toBe(newRevision);
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });
});
