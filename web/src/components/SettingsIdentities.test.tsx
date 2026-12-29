import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultScheduler,
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AuthPayload, IdentityPayload, SignInPayload } from "@purr/api-types";
import { SettingsIdentities } from "./SettingsIdentities.tsx";

import { browsePrefix } from "../queries/keys.ts";
import { getAccountRevision } from "../lib/hostRevisions.ts";
import {
  heldAuth,
  hostsAnswer,
  isHostsUrl,
  readyHost,
  seedAuth,
  setAccountRevision,
} from "../test/hosts.ts";
import { useUi } from "../store.ts";
import { ensureActing, installPrScope } from "../queries/acting.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, GITHUB_CAPABILITIES } from "../test/fixtures.tsx";

const identity = (
  over: Partial<IdentityPayload> & Pick<IdentityPayload, "identityKey" | "login">,
): IdentityPayload => ({
  source: "gh",
  status: "available",
  confirmed: true,
  ...over,
});

const authPayload = (over: Partial<AuthPayload> = {}): AuthPayload => ({
  revision: "rev.1",
  capabilities: GITHUB_CAPABILITIES,
  state: "signed-in",
  reason: null,
  source: "gh",
  host: "github.com",
  webOrigin: "https://github.com",
  login: "octocat",
  credentialStorage: null,
  device: null,
  appAvailable: true,
  identities: [identity({ identityKey: "1", login: "octocat", status: "active" })],
  confirmed: true,
  ...over,
});

const json = (body: unknown, rev: string): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", "x-purr-account": rev },
  });

/** The lazily loaded needs-authorizing block. */
const findReach = (): Promise<HTMLElement> =>
  waitFor(() => {
    const reach = document.querySelector<HTMLElement>("[data-identity-reach]");
    expect(reach).not.toBeNull();
    return reach!;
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
    seedAuth(data);
    return render(
      <QueryClientProvider client={client}>
        <SettingsIdentities />
      </QueryClientProvider>,
    );
  };

  const cleanupSection = (): void => {
    cleanup();
    client.clear();
  };

  const three = authPayload({
    identities: [
      identity({ identityKey: "1", login: "octocat", source: "gh", status: "active" }),
      identity({ identityKey: "2", login: "mona", source: "app", status: "available" }),
      identity({ identityKey: "3", login: "alice", source: "token", status: "needs-sign-in" }),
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
        identity({ identityKey: "1", login: "octocat", status: "available" }),
        identity({ identityKey: "2", login: "mona", source: "app", status: "active" }),
      ],
    });
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/hosts/github.com/auth/identities/activate")) {
        body = typeof init?.body === "string" ? init.body : "";
        return Promise.resolve(json(next, "rev.2"));
      }
      // What the accounts are after the write is read from the server.
      if (isHostsUrl(url)) return Promise.resolve(json(hostsAnswer(readyHost(next)), "rev.2"));
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    renderSection(
      authPayload({
        identities: [
          identity({ identityKey: "1", login: "octocat", status: "active" }),
          identity({ identityKey: "2", login: "mona", source: "app", status: "available" }),
        ],
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Use @mona" }));

    await waitFor(() => expect(getAccountRevision()).toBe("rev.2"));
    expect(JSON.parse(body)).toEqual({ identityKey: "2" });
    // Adopted, not discarded: a discard would surface as an error on the row.
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(heldAuth()?.login).toBe("mona"));
  });

  it("Disconnect posts remove for that identity", async () => {
    await setAccountRevision("rev.1");
    let body = "";
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/hosts/github.com/auth/identities/remove")) {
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
    await waitFor(() => expect(JSON.parse(body)).toEqual({ identityKey: "1" }));
  });

  it("Disconnect marks the PR lists stale, so the removed identity's rows leave them", async () => {
    await setAccountRevision("rev.1");
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/hosts/github.com/auth/identities/remove"))
        return Promise.resolve(json(authPayload(), "rev.1"));
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const listKey = [...browsePrefix, "repo:octo/purr", "involves"];
    client.setQueryData(listKey, { rows: [] });
    renderSection(authPayload());
    fireEvent.click(screen.getByRole("button", { name: "Disconnect @octocat" }));
    await waitFor(() => expect(client.getQueryState(listKey)?.isInvalidated).toBe(true));
  });

  it("Disconnect re-reads every tab's identity, so idle tabs learn the removal", async () => {
    await setAccountRevision("rev.1");
    const reads: string[] = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      reads.push(url);
      if (url.endsWith("/api/hosts/github.com/auth/identities/remove"))
        return Promise.resolve(json(authPayload(), "rev.1"));
      if (url === "/api/pr/L1/acting")
        return Promise.resolve(
          json(
            { identityKey: "2", login: "mona", revision: "rev.m", notice: null, choices: [] },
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
      await waitFor(() => expect(reads).toContain("/api/pr/L1/acting"));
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
      if (url.endsWith("/api/hosts/github.com/auth/token"))
        return Promise.resolve(json(signedIn, "rev.1"));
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

  it("Try again posts /api/hosts/github.com/auth/keychain-retry and the saved response clears the warning", async () => {
    await setAccountRevision("rev.1");
    let postUrl = "";
    let postMethod = "";
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/hosts/github.com/auth/keychain-retry")) {
        postUrl = url;
        postMethod = init?.method ?? "GET";
        return Promise.resolve(json(authPayload({ credentialStorage: "keychain" }), "rev.1"));
      }
      if (isHostsUrl(url)) {
        const now = readyHost(authPayload({ credentialStorage: "keychain" }));
        return Promise.resolve(json(hostsAnswer(now), "rev.1"));
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    renderSection(authPayload({ warning: warningText, keychainRetry: true }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(postUrl).toContain("/api/hosts/github.com/auth/keychain-retry");
      expect(postMethod).toBe("POST");
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
    expect(screen.queryByText(warningText)).toBeNull();
    expect(heldAuth()?.warning).toBeUndefined();
  });

  describe("needs-authorizing orgs (PR 4c)", () => {
    const ACME_SSO = "https://github.com/orgs/acme/sso";
    const needing = authPayload({
      identities: [
        identity({ identityKey: "1", login: "octocat", status: "active" }),
        identity({
          identityKey: "2",
          login: "mona",
          source: "app",
          needsAuthorising: [
            { org: "acme", url: ACME_SSO },
            { id: "4242", org: null, url: null },
          ],
        }),
      ],
    });
    const cleared = authPayload({
      identities: [
        identity({ identityKey: "1", login: "octocat", status: "active" }),
        identity({ identityKey: "2", login: "mona", source: "app" }),
      ],
    });

    it("SettingsIdentities renders the /orgs/<org>/sso Authorize link and Check again for named orgs, and Check again without a link when org is null", async () => {
      renderSection(needing);
      const reach = await findReach();
      expect(screen.getAllByText("Needs authorization")).toHaveLength(1);
      expect(reach.textContent).toContain("Needs single sign-on authorization for acme.");
      expect(reach.textContent).toContain(
        "Needs single sign-on authorization for an organization whose name GitHub withheld (ID 4242).",
      );
      const links = within(reach).getAllByRole("link");
      expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
        ["Authorize acme", ACME_SSO],
      ]);
      expect(links[0]!.getAttribute("target")).toBe("_blank");
      expect(links[0]!.getAttribute("rel")).toBe("noreferrer");
      expect(within(reach).getByRole("button", { name: "Check again for @mona" })).toBeDefined();

      // Only unnamed orgs: Check again, no link.
      cleanupSection();
      renderSection(
        authPayload({
          identities: [
            identity({ identityKey: "1", login: "octocat", status: "active" }),
            identity({
              identityKey: "2",
              login: "mona",
              source: "app",
              needsAuthorising: [{ id: "4242", org: null, url: null }],
            }),
          ],
        }),
      );
      const unnamed = await findReach();
      expect(within(unnamed).queryByRole("link")).toBeNull();
      expect(within(unnamed).getByRole("button", { name: "Check again for @mona" })).toBeDefined();

      // An identity with nothing to authorize shows none of it.
      cleanupSection();
      renderSection(cleared);
      expect(document.querySelector("[data-identity-reach]")).toBeNull();
      expect(screen.queryByText("Needs authorization")).toBeNull();
    });

    it("an identity that needs sign-in keeps its Authorize link but is not offered Check again", async () => {
      renderSection(
        authPayload({
          identities: [
            identity({ identityKey: "1", login: "octocat", status: "active" }),
            identity({
              identityKey: "2",
              login: "mona",
              source: "app",
              status: "needs-sign-in",
              needsAuthorising: [{ org: "acme", url: ACME_SSO }],
            }),
          ],
        }),
      );
      const reach = await findReach();
      expect(within(reach).getByRole("link", { name: "Authorize acme" })).toBeDefined();
      expect(within(reach).queryByRole("button", { name: "Check again for @mona" })).toBeNull();
    });

    /** Answers reach-refresh with `refresh`, a read of the server with `auth`, and the PR's acting GET. */
    const stubCheck = (
      refresh: () => Response,
      auth: AuthPayload,
    ): Array<{ url: string; method: string; body: unknown }> => {
      const calls: Array<{ url: string; method: string; body: unknown }> = [];
      globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        calls.push({
          url,
          method,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        if (url.endsWith("/api/hosts/github.com/auth/identities/reach-refresh"))
          return Promise.resolve(refresh());
        if (isHostsUrl(url)) return Promise.resolve(json(hostsAnswer(readyHost(auth)), "rev.1"));
        if (url === "/api/pr/L1/acting")
          return Promise.resolve(
            json(
              { identityKey: "1", login: "octocat", revision: "rev.1", notice: null, choices: [] },
              "rev.1",
            ),
          );
        return Promise.resolve(new Response("not found", { status: 404 }));
      });
      return calls;
    };

    it("Check again posts to /api/hosts/github.com/auth/identities/reach-refresh and re-reads auth and acting, adopting no payload", async () => {
      await setAccountRevision("rev.1");
      // The refresh's own answer says the org cleared; the re-read auth answer
      // says it and another org are still withheld. Only the re-read is shown.
      const reread = authPayload({
        identities: [
          identity({ identityKey: "1", login: "octocat", status: "active" }),
          identity({
            identityKey: "2",
            login: "mona",
            source: "app",
            needsAuthorising: [
              { org: "acme", url: ACME_SSO },
              { org: "beta", url: "https://github.com/orgs/beta/sso" },
            ],
          }),
        ],
      });
      const calls = stubCheck(() => json(cleared, "rev.1"), reread);
      const adopted: unknown[] = [];
      const unsubscribe = client.getQueryCache().subscribe((event) => {
        if (event.type === "updated" && event.action.type === "success") {
          adopted.push(event.action.data);
        }
      });
      const uninstall = installPrScope();
      try {
        await ensureActing(fixtureRef);
        calls.length = 0;
        renderSection(needing);
        fireEvent.click(await screen.findByRole("button", { name: "Check again for @mona" }));

        await waitFor(() =>
          expect(screen.getByRole("status").textContent).toBe(
            "Still needs authorization for acme, beta.",
          ),
        );
        expect(
          calls.filter((call) => call.method === "POST").map(({ url, body }) => ({ url, body })),
        ).toEqual([
          {
            url: "/api/hosts/github.com/auth/identities/reach-refresh",
            body: { identityKey: "2" },
          },
        ]);
        const posted = calls.findIndex((call) => call.method === "POST");
        const after = calls.slice(posted + 1).map((call) => call.url);
        expect(after).toContain("/api/hosts/github.com");
        expect(after).toContain("/api/pr/L1/acting");
        expect(adopted).not.toContainEqual(cleared);
        expect(document.querySelector("[data-identity-reach]")).not.toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
      } finally {
        unsubscribe();
        uninstall();
        queryClient.clear();
      }
    });

    it("a check whose re-read clears the org takes the row's warning away", async () => {
      await setAccountRevision("rev.1");
      stubCheck(() => json(cleared, "rev.1"), cleared);
      renderSection(needing);
      fireEvent.click(await screen.findByRole("button", { name: "Check again for @mona" }));
      await waitFor(() => expect(document.querySelector("[data-identity-reach]")).toBeNull());
      expect(screen.queryByText("Needs authorization")).toBeNull();
    });

    it("a check whose re-read clears the org never says it still needs authorization, not for one render", async () => {
      await setAccountRevision("rev.1");
      stubCheck(() => json(cleared, "rev.1"), cleared);
      renderSection(needing);
      // Observers hear the re-read answer only after the check resolves (the
      // order a browser may run them in), so the row renders for the check's
      // own state while it still holds the old answer.
      notifyManager.setScheduler((cb) => setTimeout(cb, 50));
      const seen: string[] = [];
      const observer = new MutationObserver(() => {
        const status = document.querySelector("[data-identity-reach] [role='status']");
        if (status !== null) seen.push(status.textContent ?? "");
      });
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      try {
        fireEvent.click(await screen.findByRole("button", { name: "Check again for @mona" }));
        await waitFor(() => expect(document.querySelector("[data-identity-reach]")).toBeNull());
      } finally {
        observer.disconnect();
        notifyManager.setScheduler(defaultScheduler);
      }
      expect(seen).toEqual([]);
    });

    it("a failed check shows its error on the row", async () => {
      await setAccountRevision("rev.1");
      stubCheck(
        () =>
          new Response(JSON.stringify({ error: "GitHub is down" }), {
            status: 500,
            headers: { "content-type": "application/json", "x-purr-account": "rev.1" },
          }),
        needing,
      );
      renderSection(needing);
      fireEvent.click(await screen.findByRole("button", { name: "Check again for @mona" }));
      await waitFor(() =>
        expect(screen.getByRole("alert").textContent).toContain("GitHub is down"),
      );
      expect(screen.queryByRole("status")).toBeNull();
    });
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

  it("renders identity dots and lets the user customize label and color via popover", async () => {
    await setAccountRevision("rev.1");
    const initial = authPayload({
      identities: [
        identity({
          identityKey: "1",
          login: "octocat",
          status: "active",
          color: "purple",
          label: null,
        }),
        identity({
          identityKey: "2",
          login: "mona",
          status: "available",
          color: "teal",
          label: "Work",
        }),
      ],
    });
    const updated = authPayload({
      identities: [
        identity({
          identityKey: "1",
          login: "octocat",
          status: "active",
          color: "amber",
          label: "Personal",
        }),
        identity({
          identityKey: "2",
          login: "mona",
          status: "available",
          color: "teal",
          label: "Work",
        }),
      ],
    });
    const posted: { url: string; body: unknown }[] = [];
    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/hosts/github.com/auth/identities/profile")) {
        posted.push({
          url,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return Promise.resolve(json(updated, "rev.1"));
      }
      return Promise.resolve(json(hostsAnswer(readyHost(updated)), "rev.1"));
    });

    renderSection(initial);

    // Labeled row displays "Work" alongside "(@mona)" and its configured color dot.
    expect(screen.getByText("Work")).toBeDefined();
    expect(screen.getByText("(@mona)")).toBeDefined();
    expect(document.querySelector('[data-identity-dot="purple"]')).not.toBeNull();
    expect(document.querySelector('[data-identity-dot="teal"]')).not.toBeNull();

    // Open Customize popover for @octocat, type a label, pick Amber, and save.
    fireEvent.click(screen.getByRole("button", { name: "Customize @octocat" }));
    const labelInput = await screen.findByRole("textbox", { name: "Identity label" });
    fireEvent.change(labelInput, { target: { value: "Personal" } });
    const colorGroup = screen.getByRole("radiogroup", { name: "Identity color" });
    fireEvent.click(within(colorGroup).getByRole("radio", { name: "Amber" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getByText("Personal")).toBeDefined());
    expect(posted).toEqual([
      {
        url: "/api/hosts/github.com/auth/identities/profile",
        body: { identityKey: "1", label: "Personal", color: "amber" },
      },
    ]);
    expect(document.querySelector('[data-identity-dot="amber"]')).not.toBeNull();
  });
});
