import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AuthPayload } from "@purr/api-types";
import { SettingsAccount } from "./SettingsAccount.tsx";
import { authKey } from "../queries.ts";
import { setAccountRevision } from "../api.ts";

describe("SettingsAccount", () => {
  let queryClient: QueryClient;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    queryClient.clear();
  });

  const renderSettingsAccount = (authData: Partial<AuthPayload> = {}) => {
    const fullAuth: AuthPayload = {
      revision: "rev.1",
      state: "signed-in",
      reason: null,
      source: "gh",
      host: "github.com",
      login: "octocat",
      ghAvailable: true,
      credentialStorage: null,
      device: null,
      appAvailable: true,
      ...authData,
    };
    queryClient.setQueryData(authKey(), fullAuth);

    return render(
      <QueryClientProvider client={queryClient}>
        <SettingsAccount />
      </QueryClientProvider>,
    );
  };

  it("renders @login via GitHub CLI when signed in with gh", () => {
    renderSettingsAccount({ source: "gh", login: "octocat" });

    expect(screen.getByText(/@octocat/)).toBeDefined();
    expect(screen.getByText(/via GitHub CLI/)).toBeDefined();
    expect(
      screen.getByText(
        "Stops using your GitHub CLI login. The CLI stays signed in; purr won't use it again until you choose a source.",
      ),
    ).toBeDefined();
  });

  it("renders @login via GitHub app, file notice, revoke link, and app sign-out copy when signed in with app and file storage", () => {
    renderSettingsAccount({
      source: "app",
      login: "mona",
      credentialStorage: "file",
    });

    expect(screen.getByText("@mona")).toBeDefined();
    expect(screen.getByText(/via GitHub app/)).toBeDefined();
    expect(
      screen.getByText("Credential stored in a file (system keychain unavailable)."),
    ).toBeDefined();
    expect(
      screen.getByText(
        "Deletes the login purr stored for @mona. Your GitHub CLI login is untouched.",
      ),
    ).toBeDefined();

    const revokeLink = screen.getByRole("link", {
      name: "Revoke purr's app access on GitHub",
    });
    expect(revokeLink.getAttribute("href")).toBe("https://github.com/settings/applications");
  });

  it("renders @login via personal access token and token sign-out copy when signed in with token", () => {
    renderSettingsAccount({ source: "token", login: "alice" });

    expect(screen.getByText("@alice")).toBeDefined();
    expect(screen.getByText(/via personal access token/)).toBeDefined();
    expect(
      screen.getByText(
        "Deletes the login purr stored for @alice. Your GitHub CLI login is untouched.",
      ),
    ).toBeDefined();
  });

  it("clicking Sign out sends POST /api/auth/sign-out", async () => {
    let signOutCalled = false;
    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("/api/auth/sign-out") && init?.method === "POST") {
        signOutCalled = true;
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    renderSettingsAccount();

    const signOutBtn = screen.getByRole("button", { name: "Sign out" });
    fireEvent.click(signOutBtn);

    await waitFor(() => {
      expect(signOutCalled).toBe(true);
    });
  });

  it("toggling Change source reveals the three sign-in options", () => {
    renderSettingsAccount({ appAvailable: true, ghAvailable: true });

    expect(
      screen.queryByText(
        "Paste a personal access token (classic or fine-grained) generated on GitHub.",
      ),
    ).toBeNull();

    const changeBtn = screen.getByRole("button", { name: "Change source" });
    fireEvent.click(changeBtn);

    expect(
      screen.getByText(
        "No extra tools. Approve purr once in your browser, and it keeps its own login, separate from your terminal.",
      ),
    ).toBeDefined();
    expect(
      screen.getByText(
        "Reuse the login you already have. Nothing new to approve, and it works with GitHub Enterprise Server and with orgs that already allow the CLI.",
      ),
    ).toBeDefined();
    expect(
      screen.getByText(
        "Paste a personal access token (classic or fine-grained) generated on GitHub.",
      ),
    ).toBeDefined();
  });

  it("Settings: Sign in with GitHub hidden when appAvailable is false in Change source", () => {
    renderSettingsAccount({ appAvailable: false, ghAvailable: true });

    const changeBtn = screen.getByRole("button", { name: "Change source" });
    fireEvent.click(changeBtn);

    expect(screen.queryByRole("heading", { level: 4, name: "Sign in with GitHub" })).toBeNull();
    expect(screen.getByRole("heading", { level: 4, name: "Use GitHub CLI" })).toBeDefined();
    expect(
      screen.getByRole("heading", { level: 4, name: "Use a personal access token" }),
    ).toBeDefined();
  });

  it("Settings: Use GitHub CLI disabled with reason when ghAvailable is false in Change source", () => {
    renderSettingsAccount({ appAvailable: true, ghAvailable: false });

    const changeBtn = screen.getByRole("button", { name: "Change source" });
    fireEvent.click(changeBtn);

    const btn = screen.getByRole("button", { name: "Use GitHub CLI" });
    expect(btn.hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByText(/GitHub CLI is not installed or not signed in for this host\./),
    ).toBeDefined();
  });

  it("Settings: shows device states when device flow is active", () => {
    renderSettingsAccount({
      device: { flowId: "flow_fail", state: "failed" },
    });

    const changeBtn = screen.getByRole("button", { name: "Change source" });
    fireEvent.click(changeBtn);

    expect(
      screen.getByText(
        "Device authorization failed. Try signing in again or choose another method.",
      ),
    ).toBeDefined();
  });

  it("Settings: shows error when sign out fails", async () => {
    const currentAuth: AuthPayload = {
      revision: "rev.1",
      state: "signed-in",
      reason: null,
      source: "gh",
      host: "github.com",
      login: "octocat",
      ghAvailable: true,
      credentialStorage: null,
      device: null,
      appAvailable: true,
    };
    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("/api/auth/sign-out") && init?.method === "POST") {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Network error signing out" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify(currentAuth), { status: 200 }));
    });

    renderSettingsAccount();

    const signOutBtn = screen.getByRole("button", { name: "Sign out" });
    fireEvent.click(signOutBtn);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Network error signing out");
    });
  });

  it("Settings: successful sign-in resets showChangeSource to false", async () => {
    const newAuth: AuthPayload = {
      revision: "rev.2",
      state: "signed-in",
      reason: null,
      source: "gh",
      host: "github.com",
      login: "new_octocat",
      ghAvailable: true,
      credentialStorage: null,
      device: null,
      appAvailable: true,
    };

    globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("/api/auth/gh") && init?.method === "POST") {
        return Promise.resolve(
          new Response(JSON.stringify(newAuth), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Purr-Account": "rev.2",
            },
          }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify(newAuth), { status: 200 }));
    });

    await setAccountRevision("rev.1");
    renderSettingsAccount();

    const changeBtn = screen.getByRole("button", { name: "Change source" });
    fireEvent.click(changeBtn);

    // Options are open as h4
    expect(screen.getByRole("button", { name: "Hide options" })).toBeDefined();
    expect(screen.getByRole("heading", { level: 4, name: "Use GitHub CLI" })).toBeDefined();

    // Click Use GitHub CLI to sign in
    const cliBtn = screen.getByRole("button", { name: "Use GitHub CLI" });
    fireEvent.click(cliBtn);

    // On success, showChangeSource must reset to false (options hidden)
    await waitFor(() => {
      expect(screen.queryByRole("heading", { level: 4, name: "Use GitHub CLI" })).toBeNull();
    });
  });

  it("N1: when signed in via app with device.state 'done', clicking Change source keeps options open and does not announce success", () => {
    renderSettingsAccount({
      source: "app",
      login: "octocat",
      device: { flowId: "flow_prev", state: "done" },
    });

    const changeBtn = screen.getByRole("button", { name: "Change source" });
    fireEvent.click(changeBtn);

    // Options remain open: heading "Use GitHub CLI" is present as h4
    expect(screen.getByRole("heading", { level: 4, name: "Use GitHub CLI" })).toBeDefined();

    // Status live region must NOT announce "Signed in successfully."
    const statusRegion = screen.getByRole("status");
    expect(statusRegion.textContent).not.toContain("Signed in successfully.");
  });

  it("does not re-announce a device state the server already reported before the options opened", () => {
    renderSettingsAccount({
      source: "gh",
      login: "octocat",
      device: { flowId: "flow_prev", state: "denied" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Change source" }));

    expect(screen.getByRole("status").textContent).not.toContain("Access was denied");
  });

  it("shows the signed-in warning", () => {
    const warningText =
      "purr couldn't save your GitHub sign-in to the keychain. It works until purr quits. Choose Try again to save it.";
    renderSettingsAccount({
      source: "app",
      login: "mona",
      warning: warningText,
    });

    const status = screen.getByRole("status");
    expect(status.textContent).toBe(warningText);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows Try again button when keychainRetry is true and POSTs /api/auth/keychain-retry", async () => {
    await setAccountRevision("rev.1");
    let postUrl = "";
    let postMethod = "";
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (urlStr.endsWith("/api/auth/keychain-retry")) {
        postUrl = urlStr;
        postMethod = init?.method ?? "GET";
        const body: AuthPayload = {
          revision: "rev.1",
          state: "signed-in",
          reason: null,
          source: "app",
          host: "github.com",
          login: "mona",
          ghAvailable: true,
          credentialStorage: "keychain",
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

    const warningText =
      "purr couldn't save your GitHub sign-in to the keychain. It works until purr quits. Choose Try again to save it.";
    renderSettingsAccount({
      source: "app",
      login: "mona",
      warning: warningText,
      keychainRetry: true,
    });

    const tryAgainBtn = screen.getByRole("button", { name: "Try again" });
    expect(tryAgainBtn).toBeDefined();

    fireEvent.click(tryAgainBtn);

    await waitFor(() => {
      expect(postUrl).toContain("/api/auth/keychain-retry");
      expect(postMethod).toBe("POST");
    });
    // A save keeps the account revision, so the response is applied in place:
    // the warning and its button go away.
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });
    expect(screen.queryByText(warningText)).toBeNull();
    expect(queryClient.getQueryData<AuthPayload>(authKey())?.warning).toBeUndefined();
  });
});
