import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AuthPayload, IdentityPayload, SignInPayload } from "@purr/api-types";
import { SettingsIdentities } from "./SettingsIdentities.tsx";
import { authKey } from "../queries.ts";
import { getAccountRevision, setAccountRevision } from "../api.ts";
import { useUi } from "../store.ts";
import { ensureActing, installPrScope } from "../queries/acting.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef } from "../test/fixtures.tsx";

const identity = (
  over: Partial<IdentityPayload> & Pick<IdentityPayload, "userId" | "login">,
): IdentityPayload => ({
  source: "gh",
  status: "available",
  confirmed: true,
  ...over,
});

const authPayload = (over: Partial<AuthPayload> = {}): AuthPayload => ({
  revision: "rev.1",
  state: "signed-in",
  reason: null,
  source: "gh",
  host: "github.com",
  login: "octocat",
  credentialStorage: null,
  device: null,
  appAvailable: true,
  identities: [identity({ userId: "1", login: "octocat", status: "active" })],
  confirmed: true,
  ...over,
});

const json = (body: unknown, rev: string): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", "x-purr-account": rev },
  });

describe("SettingsIdentities", () => {
  let client: QueryClient;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    originalFetch = globalThis.fetch;
    useUi.setState({ toast: null });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    client.clear();
  });

  const renderSection = (data: AuthPayload) => {
    client.setQueryData(authKey(), data);
    return render(
      <QueryClientProvider client={client}>
        <SettingsIdentities />
      </QueryClientProvider>,
    );
  };

  const three = authPayload({
    identities: [
      identity({ userId: "1", login: "octocat", source: "gh", status: "active" }),
      identity({ userId: "2", login: "mona", source: "app", status: "available" }),
      identity({ userId: "3", login: "alice", source: "token", status: "needs-sign-in" }),
    ],
  });

  it("lists each identity with login, source, status, Disconnect and its copy", () => {
    renderSection(three);
    const section = screen.getByRole("region", { name: "GitHub identities" });
    expect(within(section).getByRole("heading", { name: "GitHub identities" })).toBeDefined();

    expect(screen.getByText("@octocat")).toBeDefined();
    expect(screen.getByText("via GitHub CLI")).toBeDefined();
    expect(screen.getByText("via purr's sign-in")).toBeDefined();
    expect(screen.getByText("via personal access token")).toBeDefined();
    expect(screen.getByText("Active")).toBeDefined();
    expect(screen.getByText("Needs sign-in")).toBeDefined();
    expect(screen.getAllByRole("button", { name: "Use @mona" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: /^Disconnect/ })).toHaveLength(3);

    expect(
      screen.getByText(
        "purr uses GitHub CLI's sign-in for @octocat. Disconnecting stops purr using it; GitHub CLI stays signed in.",
      ),
    ).toBeDefined();
    expect(
      screen.getByText(
        "purr's own sign-in for @mona. Disconnecting deletes it from your keychain.",
      ),
    ).toBeDefined();
    expect(
      screen.getByText(
        "A personal access token you pasted for @alice. Disconnecting deletes it from your keychain.",
      ),
    ).toBeDefined();
    expect(
      screen.getByRole("link", { name: "Revoke purr's app access on GitHub" }).getAttribute("href"),
    ).toBe("https://github.com/settings/applications");
    // The needs-sign-in identity reveals the sign-in options.
    expect(screen.getByRole("heading", { name: "Use a personal access token" })).toBeDefined();
  });

  it("Add identity reveals the sign-in options and the active-identity line", () => {
    renderSection(authPayload());
    expect(screen.queryByText("The identity you add becomes the active one.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add identity" }));
    expect(screen.getByText("The identity you add becomes the active one.")).toBeDefined();
    expect(screen.getByRole("heading", { name: "Use a personal access token" })).toBeDefined();
  });

  it("Use posts activate and adopts a response carrying a new account revision", async () => {
    await setAccountRevision("rev.1");
    let body = "";
    const next = authPayload({
      revision: "rev.2",
      login: "mona",
      source: "app",
      identities: [
        identity({ userId: "1", login: "octocat", status: "available" }),
        identity({ userId: "2", login: "mona", source: "app", status: "active" }),
      ],
    });
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/auth/identities/activate")) {
        body = typeof init?.body === "string" ? init.body : "";
        return Promise.resolve(json(next, "rev.2"));
      }
      // The adopted revision re-keys the auth query, which refetches under it.
      if (url.endsWith("/api/auth")) return Promise.resolve(json(next, "rev.2"));
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    renderSection(
      authPayload({
        identities: [
          identity({ userId: "1", login: "octocat", status: "active" }),
          identity({ userId: "2", login: "mona", source: "app", status: "available" }),
        ],
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Use @mona" }));

    await waitFor(() => expect(getAccountRevision()).toBe("rev.2"));
    expect(JSON.parse(body)).toEqual({ userId: "2" });
    // Adopted, not discarded: a discard would surface as an error on the row.
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(client.getQueryData<AuthPayload>(authKey())?.login).toBe("mona"));
  });

  it("Disconnect posts remove for that identity", async () => {
    await setAccountRevision("rev.1");
    let body = "";
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/auth/identities/remove")) {
        body = typeof init?.body === "string" ? init.body : "";
        return Promise.resolve(
          json(
            authPayload({ identities: [], state: "signed-out", login: null, source: null }),
            "rev.1",
          ),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    renderSection(authPayload());
    fireEvent.click(screen.getByRole("button", { name: "Disconnect @octocat" }));
    await waitFor(() => expect(JSON.parse(body)).toEqual({ userId: "1" }));
  });

  it("Disconnect re-reads every tab's identity, so idle tabs learn the removal", async () => {
    await setAccountRevision("rev.1");
    const reads: string[] = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      reads.push(url);
      if (url.endsWith("/api/auth/identities/remove"))
        return Promise.resolve(json(authPayload(), "rev.1"));
      if (url === "/api/pr/octo/purr/7/acting")
        return Promise.resolve(
          json(
            { userId: "2", login: "mona", revision: "rev.m", notice: null, choices: [] },
            "rev.m",
          ),
        );
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const uninstall = installPrScope();
    try {
      await ensureActing(fixtureRef);
      reads.length = 0;
      renderSection(authPayload());
      fireEvent.click(screen.getByRole("button", { name: "Disconnect @octocat" }));
      await waitFor(() => expect(reads).toContain("/api/pr/octo/purr/7/acting"));
    } finally {
      uninstall();
      queryClient.clear();
    }
  });

  it("shows the replaced toast after a sign-in that took another source's place", async () => {
    await setAccountRevision("rev.1");
    const signedIn: SignInPayload = {
      ...authPayload({ source: "token", login: "octocat" }),
      replaced: { source: "gh" },
    };
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/auth/token")) return Promise.resolve(json(signedIn, "rev.1"));
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    renderSection(authPayload());
    fireEvent.click(screen.getByRole("button", { name: "Add identity" }));
    fireEvent.change(screen.getByLabelText("Personal access token"), {
      target: { value: "ghp_x" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in with token" }));
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toBe(
        "@octocat was signed in via GitHub CLI; purr now uses personal access token.",
      ),
    );
  });

  const warningText =
    "purr couldn't save your GitHub sign-in to the keychain. It works until purr quits. Choose Try again to save it.";

  it("shows the warning without Try again unless keychainRetry is set", () => {
    renderSection(authPayload({ warning: warningText }));
    expect(screen.getByRole("status").textContent).toBe(warningText);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("Try again posts /api/auth/keychain-retry and the saved response clears the warning", async () => {
    await setAccountRevision("rev.1");
    let postUrl = "";
    let postMethod = "";
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/auth/keychain-retry")) {
        postUrl = url;
        postMethod = init?.method ?? "GET";
        return Promise.resolve(json(authPayload({ credentialStorage: "keychain" }), "rev.1"));
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    renderSection(authPayload({ warning: warningText, keychainRetry: true }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(postUrl).toContain("/api/auth/keychain-retry");
      expect(postMethod).toBe("POST");
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
    expect(screen.queryByText(warningText)).toBeNull();
    expect(client.getQueryData<AuthPayload>(authKey())?.warning).toBeUndefined();
  });

  it("notes a credential kept in a file", () => {
    renderSection(authPayload({ credentialStorage: "file" }));
    expect(
      screen.getByText("Credential stored in a file (system keychain unavailable)."),
    ).toBeDefined();
  });

  it("offers no Add identity toggle when there are no identities, only the options", () => {
    renderSection(authPayload({ state: "signed-out", login: null, source: null, identities: [] }));
    expect(screen.queryByRole("button", { name: /Add identity|Hide options/ })).toBeNull();
    expect(screen.getByText("The identity you add becomes the active one.")).toBeDefined();
  });
});
