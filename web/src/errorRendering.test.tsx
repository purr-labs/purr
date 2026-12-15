import { configure } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BootPayload, NotesPayload, PrActingPayload } from "@purr/api-types";
import { App } from "./App.tsx";
import { PrBrowser } from "./components/PrBrowser.tsx";
import {
  GITHUB_CAPABILITIES,
  emptyReview,
  makeAuth,
  makeSession,
  onlineConnectivity,
  resetUi,
  unchangedStatus,
} from "./test/fixtures.tsx";
import {
  bootKey,
  connectivityKey,
  notesKey,
  recentPrsKey,
  reviewKey,
  statusKey,
} from "./queries.ts";
import { actingKey, installPrScope } from "./queries/acting.ts";
import { queryClient } from "./queryClient.ts";
import { useUi } from "./store.ts";

const prRef = {
  locator: "L1",
  repoPath: "octo/sec",
  repoName: "sec",
  repoOwner: "octo",
  number: 1,
  needsAccount: true,
};

/** The remember scopes the server names for octo/sec. */
const scopes: PrActingPayload["scopes"] = {
  repo: { key: "octo/sec", label: "octo/sec" },
  owner: { key: "octo", label: "octo" },
};

const toUrlString = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const jsonResponse = (status: number, body: object): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("Error rendering on web error surfaces", () => {
  beforeEach(() => {
    queryClient.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const renderAppWithError = (
    status: number,
    payload: Record<string, unknown>,
    acting?: PrActingPayload,
  ) => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (acting && url.includes("/api/pr/L1/acting")) {
          return Promise.resolve(
            new Response(JSON.stringify(acting), {
              status: 200,
              headers: { "content-type": "application/json", "x-purr-account": acting.revision },
            }),
          );
        }
        if (url.includes("/api/boot")) {
          return Promise.resolve(
            jsonResponse(200, {
              initialPr: null,
              localChanges: [],
              currentRepo: "octo/sec",
              viewer: "testuser",
              historyPolicy: "eager",
            }),
          );
        }
        if (url.includes("/api/prs/recent")) {
          return Promise.resolve(jsonResponse(200, { prs: [] }));
        }
        // The landing, shown once a refused tab closes, reads the accounts.
        if (url.endsWith("/api/auth")) return Promise.resolve(jsonResponse(200, makeAuth()));
        if (url.includes("/api/connectivity")) {
          return Promise.resolve(jsonResponse(200, { online: true }));
        }
        if (url.includes("/api/pr/L1/session") || url.includes("/session")) {
          return Promise.resolve(jsonResponse(status, payload));
        }
        return Promise.resolve(jsonResponse(200, { rows: [], total: 0, remote: { status: "ok" } }));
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(bootKey(), {
      initialPr: null,
      localChanges: [],
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    } satisfies BootPayload);
    client.setQueryData(recentPrsKey(), { prs: [] });
    client.setQueryData(connectivityKey, onlineConnectivity);
    client.setQueryData(reviewKey(prRef), emptyReview);
    client.setQueryData(notesKey(prRef, "unbound"), { notes: [] } satisfies NotesPayload);
    client.setQueryData(statusKey(prRef), unchangedStatus);
    if (acting) {
      for (const each of [client, queryClient]) {
        each.setQueryData(actingKey(prRef), { ...acting, previousRevision: null });
      }
    }

    resetUi({ pr: prRef, tabs: [prRef], booted: true });

    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    );
  };

  it("PR open renders not-found-or-inaccessible copy with account login and keeps tab in alert pane", async () => {
    renderAppWithError(404, {
      code: "not-found-or-inaccessible",
      login: "testuser",
      message: "doesn't exist, or @testuser can't see it",
      error: "doesn't exist, or @testuser can't see it",
    });

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not open octo/sec#1");
      expect(alert.textContent).toContain("doesn't exist, or @testuser can't see it");
      expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
      expect(useUi.getState().tabs).toEqual([prRef]);
      expect(useUi.getState().pr).toEqual(prRef);
    });
  });

  it("a not-found PR with another identity offers Open as, without the chip hint", async () => {
    const uninstall = installPrScope();
    try {
      renderAppWithError(
        404,
        {
          code: "not-found-or-inaccessible",
          login: "octocat",
          message: "doesn't exist, or @octocat can't see it",
          error: "doesn't exist, or @octocat can't see it",
        },
        {
          identityKey: "u-octo",
          login: "octocat",
          revision: "rev-octo",
          scopes,
          notice: null,
          choices: [{ identityKey: "u-hubot", login: "hubot" }],
        },
      );

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Open as @hubot" })).toBeDefined();
      });
      expect(screen.getByRole("button", { name: "This tab acts as @octocat" })).toBeDefined();
      expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    } finally {
      uninstall();
    }
  });

  it("PR error view renders Authorize then a default-variant Open as for a needs-authorizing candidate, with no Check again", async () => {
    const uninstall = installPrScope();
    try {
      renderAppWithError(
        404,
        {
          code: "not-found-or-inaccessible",
          login: "octocat",
          message: "doesn't exist, or @octocat can't see it",
          error: "doesn't exist, or @octocat can't see it",
        },
        {
          identityKey: "u-octo",
          login: "octocat",
          revision: "rev-octo",
          scopes,
          notice: null,
          choices: [
            { identityKey: "u-hubot", login: "hubot" },
            { identityKey: "u-mona", login: "mona" },
          ],
          needsAuthorising: [
            {
              identityKey: "u-mona",
              login: "mona",
              org: "octo",
              url: "https://github.com/orgs/octo/sso",
            },
          ],
        },
      );

      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>("[data-open-as]");
        expect(found).not.toBeNull();
        return found!;
      });
      // Open as @hubot (primary) · Authorize @mona · Open as @mona · Try again.
      expect(
        Array.from(row.children).map((el) => [
          el.getAttribute("title") ?? el.textContent,
          el.getAttribute("data-variant") ?? el.tagName.toLowerCase(),
        ]),
      ).toEqual([
        ["Open as @hubot", "primary"],
        ["Authorize @mona for octo on GitHub", "a"],
        ["Open as @mona", "default"],
        ["Try again", "default"],
      ]);
      expect(within(row).getByRole("link", { name: "Authorize @mona" }).getAttribute("href")).toBe(
        "https://github.com/orgs/octo/sso",
      );
      expect(screen.queryByRole("button", { name: /Check again/ })).toBeNull();
      expect(document.querySelector("[data-open-as-needs-authorising]")?.textContent).toBe(
        " @mona needs single sign-on authorization for octo.",
      );
    } finally {
      uninstall();
    }
  });

  it("the SAML error view does not repeat the tab identity's own Authorize; another candidate's stays", async () => {
    const uninstall = installPrScope();
    try {
      renderAppWithError(
        403,
        {
          code: "sso-required",
          url: "https://github.com/orgs/octo/sso",
          org: "octo",
          message: "Authorize purr for octo's single sign-on.",
          error: "Authorize purr for octo's single sign-on.",
        },
        {
          identityKey: "u-octo",
          login: "octocat",
          revision: "rev-octo",
          scopes,
          notice: null,
          choices: [
            { identityKey: "u-hubot", login: "hubot" },
            { identityKey: "u-mona", login: "mona" },
          ],
          needsAuthorising: [
            {
              identityKey: "u-octo",
              login: "octocat",
              org: "octo",
              url: "https://github.com/orgs/octo/sso",
            },
            {
              identityKey: "u-mona",
              login: "mona",
              org: "octo",
              url: "https://github.com/orgs/octo/sso",
            },
          ],
        },
      );

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Open as @hubot" })).toBeDefined();
      });
      expect(
        screen.getByRole("link", { name: "Authorize purr for octo's single sign-on." }),
      ).toBeDefined();
      expect(screen.queryByRole("link", { name: "Authorize @octocat" })).toBeNull();
      expect(screen.getByRole("link", { name: "Authorize @mona" })).toBeDefined();
      expect(
        screen.getByRole("button", { name: "Open as @mona" }).getAttribute("data-variant"),
      ).toBe("default");
      const sentence = document.querySelector("[data-open-as-needs-authorising]")?.textContent;
      expect(sentence).toBe(" @mona needs single sign-on authorization for octo.");
      expect(screen.queryByRole("button", { name: /Check again/ })).toBeNull();
    } finally {
      uninstall();
    }
  });

  it("a session answering identity-signed-out is not escaped: the tab stays open", async () => {
    renderAppWithError(409, {
      code: "identity-signed-out",
      message: "@hubot is signed out of purr",
      error: "@hubot is signed out of purr",
    });

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not open octo/sec#1");
      expect(alert.textContent).toContain("@hubot is signed out of purr");
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(useUi.getState().tabs).toEqual([prRef]);
    expect(useUi.getState().pr).toEqual(prRef);
  });

  it("a session refused as no longer served is escaped with why: the tab closes", async () => {
    renderAppWithError(404, { code: "unserved-change", error: "demo serves no change" });
    await waitFor(() => expect(useUi.getState().tabs).toEqual([]));
    expect(useUi.getState().toast?.message).toBe(
      "Could not open octo/sec#1: demo serves no change",
    );
  });

  it("a followed tour change refused as no longer served closes with no report of it", async () => {
    renderAppWithError(404, { code: "unserved-change", error: "demo serves no change" });
    act(() => {
      useUi.setState({ tourFollowed: [{ locator: prRef.locator, scenario: null }] });
    });
    await waitFor(() => expect(useUi.getState().tabs).toEqual([]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(useUi.getState().toast).toBeNull();
  });

  describe("a tab whose pinned identity the keychain refused (PR 4c-2a)", () => {
    const REFUSED =
      "The system keychain didn't let purr open the saved GitHub sign-in for @hubot. Unlock it and choose Try again.";
    const refusedActing: PrActingPayload = {
      identityKey: "u-hubot",
      login: "hubot",
      revision: "rev-hubot-out",
      scopes,
      notice: null,
      choices: [{ identityKey: "u-octo", login: "octocat" }],
      keychainRefused: REFUSED,
    };
    const posts = (): string[] =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([, init]) => (init?.method ?? "GET").toUpperCase() === "POST")
        .map(([input]) => toUrlString(input));

    it("the identity-signed-out error view with keychainRefused shows the warning, Try again (posts /api/auth/keychain-retry) and Open as @octocat", async () => {
      const uninstall = installPrScope();
      try {
        renderAppWithError(
          409,
          {
            code: "identity-signed-out",
            message: "@hubot is signed out of purr",
            error: "@hubot is signed out of purr",
          },
          refusedActing,
        );

        const row = await waitFor(() => {
          const found = document.querySelector<HTMLElement>("[data-open-as]");
          expect(found).not.toBeNull();
          return found!;
        });
        expect(document.querySelector("[data-open-as-keychain-refused]")?.textContent).toBe(
          REFUSED,
        );
        expect(within(row).getByRole("button", { name: "Open as @octocat" })).toBeDefined();
        // One Try again: the keychain's (the session's own would only meet the refusal again).
        const tryAgain = screen.getAllByRole("button", { name: "Try again" });
        expect(tryAgain).toHaveLength(1);
        expect(row.contains(tryAgain[0]!)).toBe(true);
        // The error view says it; the banner does not repeat it.
        expect(document.querySelector("[data-tab-identity-keychain]")).toBeNull();
        expect(useUi.getState().tabs).toEqual([prRef]);

        act(() => tryAgain[0]!.click());
        await waitFor(() => expect(posts()).toContain("/api/auth/keychain-retry"));
      } finally {
        uninstall();
      }
    });

    it("a 401 session error under a keychain-refused acting answer still offers the keychain's Try again (in the banner)", async () => {
      const uninstall = installPrScope();
      try {
        renderAppWithError(
          401,
          { code: "signed-out", message: "Not signed in", error: "Not signed in" },
          refusedActing,
        );

        const row = await waitFor(() => {
          const found = document.querySelector<HTMLElement>("[data-tab-identity-keychain]");
          expect(found).not.toBeNull();
          return found!;
        });
        expect(row.textContent).toContain(REFUSED);
        expect(useUi.getState().tabs).toEqual([prRef]);

        act(() => within(row).getByRole("button", { name: "Try again" }).click());
        await waitFor(() => expect(posts()).toContain("/api/auth/keychain-retry"));
      } finally {
        uninstall();
      }
    });
  });

  it("PR open renders not-found-or-inaccessible copy without login when no login is known", async () => {
    renderAppWithError(404, {
      code: "not-found-or-inaccessible",
      message: "doesn't exist, or you can't see it",
      error: "doesn't exist, or you can't see it",
    });

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not open octo/sec#1");
      expect(alert.textContent).toContain("doesn't exist, or you can't see it");
      expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
      expect(useUi.getState().tabs).toEqual([prRef]);
      expect(useUi.getState().pr).toEqual(prRef);
    });
  });

  it("PR open renders sso-required as a link pointing to the verified SSO URL and keeps tab", async () => {
    renderAppWithError(403, {
      code: "sso-required",
      url: "https://github.com/orgs/my-org/sso?x=1",
      org: "my-org",
      message: "Authorize purr for my-org's single sign-on.",
      error: "Authorize purr for my-org's single sign-on.",
    });

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not open octo/sec#1");
      const link = screen.getByRole("link", {
        name: "Authorize purr for my-org's single sign-on.",
      });
      expect(link).toBeDefined();
      expect(link.getAttribute("href")).toBe("https://github.com/orgs/my-org/sso?x=1");
      expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
      expect(useUi.getState().tabs).toEqual([prRef]);
    });
  });

  it("PR open renders org-restricted copy with org name and keeps tab", async () => {
    const copy =
      "my-org only allows apps its owners have approved. Ask an owner to approve purr, or use the GitHub CLI or a token instead.";
    renderAppWithError(403, {
      code: "org-restricted",
      org: "my-org",
      message: copy,
      error: copy,
    });

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not open octo/sec#1");
      expect(alert.textContent).toContain(copy);
      expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
      expect(useUi.getState().tabs).toEqual([prRef]);
    });
  });

  it("PR open renders org-restricted approval request link when url is present", async () => {
    const copy =
      "my-org only allows apps its owners have approved. Ask an owner to approve purr, or use the GitHub CLI or a token instead.";
    const approvalUrl = "https://github.com/settings/connections/applications/test_app_id";
    renderAppWithError(403, {
      code: "org-restricted",
      org: "my-org",
      message: copy,
      error: copy,
      url: approvalUrl,
    });

    await waitFor(() => {
      const link = screen.getByRole("link", { name: "Request approval" });
      expect(link.getAttribute("href")).toBe(approvalUrl);
      expect(link.getAttribute("target")).toBe("_blank");
    });
  });

  it("PR open renders forbidden copy with detail and keeps tab", async () => {
    renderAppWithError(403, {
      code: "forbidden",
      message: "GitHub refused this request",
      detail: "Must have admin rights",
      error: "GitHub refused this request",
    });

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not open octo/sec#1");
      expect(alert.textContent).toContain("GitHub refused this request");
      expect(alert.textContent).toContain("Must have admin rights");
      expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
      expect(useUi.getState().tabs).toEqual([prRef]);
    });
  });

  it("PR open renders 5xx trouble copy from server", async () => {
    renderAppWithError(502, {
      message: "GitHub is having trouble — try again",
      error: "GitHub is having trouble — try again",
    });

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not open octo/sec#1");
      expect(alert.textContent).toContain("GitHub is having trouble — try again");
      expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
    });
  });

  it("PR open renders unreachable copy when local purr server rejects with NetworkError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (url.includes("/api/boot")) {
          return Promise.resolve(
            jsonResponse(200, {
              initialPr: null,
              localChanges: [],
              currentRepo: "octo/sec",
              viewer: "testuser",
              historyPolicy: "eager",
            }),
          );
        }
        if (url.includes("/api/recent-prs")) {
          return Promise.resolve(jsonResponse(200, { prs: [] }));
        }
        if (url.includes("/api/connectivity")) {
          return Promise.resolve(jsonResponse(200, { online: true }));
        }
        if (url.includes("/api/pr/L1/session") || url.includes("/session")) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        return Promise.resolve(jsonResponse(200, { rows: [], total: 0, remote: { status: "ok" } }));
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(bootKey(), {
      initialPr: null,
      localChanges: [],
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    } satisfies BootPayload);
    client.setQueryData(recentPrsKey(), { prs: [] });
    client.setQueryData(connectivityKey, onlineConnectivity);
    client.setQueryData(reviewKey(prRef), emptyReview);
    client.setQueryData(notesKey(prRef, "unbound"), { notes: [] } satisfies NotesPayload);
    client.setQueryData(statusKey(prRef), unchangedStatus);

    resetUi({ pr: prRef, tabs: [prRef], booted: true });

    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByText((content) =>
          content.includes(
            "GitHub is unreachable. Your open tabs are safe — retry once you are back online.",
          ),
        ),
      ).toBeDefined();
    });
  });

  it("PrBrowser renders SSO link in degraded banner when code is sso-required", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(bootKey(), {
      initialPr: null,
      localChanges: [],
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    });
    client.setQueryData(recentPrsKey(), { prs: [] });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (url.includes("/api/prs/browse")) {
          return Promise.resolve(
            jsonResponse(200, {
              rows: [],
              total: 0,
              remote: {
                status: "error",
                code: "sso-required",
                url: "https://github.com/orgs/my-org/sso?x=1",
                org: "my-org",
                message: "Authorize purr for my-org's single sign-on.",
              },
            }),
          );
        }
        return Promise.resolve(jsonResponse(200, { rows: [], total: 0, remote: { status: "ok" } }));
      }),
    );

    render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const link = screen.getByRole("link", {
        name: "Authorize purr for my-org's single sign-on.",
      });
      expect(link).toBeDefined();
      expect(link.getAttribute("href")).toBe("https://github.com/orgs/my-org/sso?x=1");
    });
  });

  it("PrBrowser does not render link if code is not sso-required even with url present", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(bootKey(), {
      initialPr: null,
      localChanges: [],
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    });
    client.setQueryData(recentPrsKey(), { prs: [] });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (url.includes("/api/prs/browse")) {
          return Promise.resolve(
            jsonResponse(200, {
              rows: [],
              total: 0,
              remote: {
                status: "error",
                code: "forbidden",
                url: "https://github.com/orgs/my-org/sso?x=1",
                message: "GitHub refused this request",
              },
            }),
          );
        }
        return Promise.resolve(jsonResponse(200, { rows: [], total: 0, remote: { status: "ok" } }));
      }),
    );

    render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.getByRole("alert").textContent).toContain("GitHub refused this request");
    });
  });

  it("PrBrowser falls back to Search failed when remote.message is missing", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(bootKey(), {
      initialPr: null,
      localChanges: [],
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    });
    client.setQueryData(recentPrsKey(), { prs: [] });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (url.includes("/api/prs/browse")) {
          return Promise.resolve(
            jsonResponse(200, {
              rows: [],
              total: 0,
              remote: {
                status: "error",
              },
            }),
          );
        }
        return Promise.resolve(jsonResponse(200, { rows: [], total: 0, remote: { status: "ok" } }));
      }),
    );

    render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Search failed — showing what purr already has.",
      );
    });
  });

  it("PrBrowser renders org-restricted copy in degraded banner", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(bootKey(), {
      initialPr: null,
      localChanges: [],
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    });
    client.setQueryData(recentPrsKey(), { prs: [] });

    const copy =
      "my-org only allows apps its owners have approved. Ask an owner to approve purr, or use the GitHub CLI or a token instead.";

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (url.includes("/api/prs/browse")) {
          return Promise.resolve(
            jsonResponse(200, {
              rows: [],
              total: 0,
              remote: {
                status: "error",
                code: "org-restricted",
                org: "my-org",
                message: copy,
              },
            }),
          );
        }
        return Promise.resolve(jsonResponse(200, { rows: [], total: 0, remote: { status: "ok" } }));
      }),
    );

    render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(copy);
    });
  });

  it("PR open renders not-found-or-inaccessible with repository access hint as a second line", async () => {
    renderAppWithError(404, {
      code: "not-found-or-inaccessible",
      login: "testuser",
      message: "doesn't exist, or @testuser can't see it",
      error: "doesn't exist, or @testuser can't see it",
      hint: "repository access",
    });

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not open octo/sec#1");
      expect(alert.textContent).toContain("doesn't exist, or @testuser can't see it");
      expect(alert.textContent).toContain("This token may not have access to this repository.");
    });
  });

  it("PR open renders forbidden with permission hint as a second line", async () => {
    renderAppWithError(403, {
      code: "forbidden",
      message: "GitHub refused this request",
      detail: "Resource not accessible by personal access token",
      error: "GitHub refused this request",
      hint: "pull requests write",
    });

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not open octo/sec#1");
      expect(alert.textContent).toContain("GitHub refused this request");
      expect(alert.textContent).toContain("Resource not accessible by personal access token");
      expect(alert.textContent).toContain(
        "This token may be missing the “pull requests write” permission.",
      );
    });
  });

  it("PrBrowser renders permission hint in degraded banner", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(bootKey(), {
      initialPr: null,
      localChanges: [],
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    });
    client.setQueryData(recentPrsKey(), { prs: [] });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (url.includes("/api/prs/browse")) {
          return Promise.resolve(
            jsonResponse(200, {
              rows: [],
              total: 0,
              remote: {
                status: "error",
                code: "forbidden",
                hint: "contents read",
                message: "Search failed",
              },
            }),
          );
        }
        return Promise.resolve(jsonResponse(200, { rows: [], total: 0, remote: { status: "ok" } }));
      }),
    );

    render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const banner = screen.getByRole("alert");
      expect(banner.textContent).toContain("Search failed");
      expect(banner.textContent).toContain(
        "This token may be missing the “contents read” permission.",
      );
    });
  });

  it("boot with state unverified and no initialPr, then a later boot with initialPr -> the PR opens", async () => {
    let bootCall = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (url.includes("/api/boot")) {
          bootCall++;
          if (bootCall === 1) {
            return Promise.resolve(
              jsonResponse(200, {
                initialPr: null,
                localChanges: [],
                state: "unverified",
                currentRepo: "octo/sec",
                viewer: null,
                historyPolicy: "eager",
              }),
            );
          }
          return Promise.resolve(
            jsonResponse(200, {
              initialPr: prRef,
              localChanges: [],
              state: "signed-in",
              currentRepo: "octo/sec",
              viewer: "octocat",
              historyPolicy: "eager",
            }),
          );
        }
        if (url.includes("/api/prs/recent") || url.includes("/api/recent-prs")) {
          return Promise.resolve(jsonResponse(200, { prs: [] }));
        }
        if (url.includes("/api/connectivity")) {
          return Promise.resolve(jsonResponse(200, { online: true }));
        }
        // Every other read (the auth answer included) gets one answer; it names the host's
        // capabilities so the dashboard can read them.
        return Promise.resolve(
          jsonResponse(200, {
            rows: [],
            total: 0,
            remote: { status: "ok" },
            capabilities: GITHUB_CAPABILITIES,
          }),
        );
      }),
    );

    queryClient.setQueryData(recentPrsKey(), { prs: [] });
    queryClient.setQueryData(connectivityKey, onlineConnectivity);
    resetUi({ pr: null, tabs: [], booted: true });

    render(
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>,
    );

    // Initial state: wait for unverified boot to land on Browse with no PR
    await waitFor(() => {
      expect(screen.getByText("Browse")).toBeDefined();
    });
    expect(useUi.getState().pr).toBeNull();

    // Later boot arrives with initialPr (e.g. after verification/activation)
    act(() => {
      queryClient.setQueryData(bootKey(), {
        initialPr: prRef,
        localChanges: [],
        state: "signed-in",
        currentRepo: "octo/sec",
        viewer: "octocat",
        historyPolicy: "eager",
      });
    });

    await waitFor(() => {
      expect(useUi.getState().pr).toEqual(prRef);
    });
  });

  it("launchError toast is shown once on first boot with launchError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (url.includes("/api/boot")) {
          return Promise.resolve(
            jsonResponse(200, {
              initialPr: null,
              localChanges: [],
              state: "signed-in",
              launchError: { target: "bad-branch", message: "no pull requests found" },
              currentRepo: "octo/sec",
              viewer: "octocat",
              historyPolicy: "eager",
            }),
          );
        }
        if (url.includes("/api/prs/recent") || url.includes("/api/recent-prs")) {
          return Promise.resolve(jsonResponse(200, { prs: [] }));
        }
        if (url.includes("/api/connectivity")) {
          return Promise.resolve(jsonResponse(200, { online: true }));
        }
        // As above: one answer for every other read, naming the host's capabilities.
        return Promise.resolve(
          jsonResponse(200, {
            rows: [],
            total: 0,
            remote: { status: "ok" },
            capabilities: GITHUB_CAPABILITIES,
          }),
        );
      }),
    );

    queryClient.setQueryData(recentPrsKey(), { prs: [] });
    queryClient.setQueryData(connectivityKey, onlineConnectivity);
    resetUi({ pr: null, tabs: [], booted: false });

    render(
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Could not open bad-branch: no pull requests found")).toBeDefined();
    });
  });

  it("launchError toast is NOT shown when a tab is already open", async () => {
    queryClient.setQueryData(bootKey(), {
      initialPr: null,
      localChanges: [],
      state: "signed-in",
      launchError: { target: "bad-branch", message: "no pull requests found" },
      currentRepo: "octo/sec",
      viewer: "octocat",
      historyPolicy: "eager",
    });
    queryClient.setQueryData(recentPrsKey(), { prs: [] });
    queryClient.setQueryData(connectivityKey, onlineConnectivity);
    queryClient.setQueryData(reviewKey(prRef), emptyReview);
    queryClient.setQueryData(notesKey(prRef, "unbound"), { notes: [] } satisfies NotesPayload);
    queryClient.setQueryData(statusKey(prRef), unchangedStatus);
    // Tab is already open and active
    resetUi({ pr: prRef, tabs: [prRef], booted: false });

    render(
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>,
    );

    // Give time for any toast effect to potentially run
    await new Promise((r) => setTimeout(r, 100));

    // Toast must NOT be shown
    expect(screen.queryByText("Could not open bad-branch: no pull requests found")).toBeNull();
  });

  it("PR open renders local-copy-gone with 'purr\\'s local copy of this PR is gone' and a Refresh button, and keeps tab; clicking Refresh recovers", async () => {
    let failWithGone = true;
    let refreshCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (url.includes("/api/boot")) {
          return Promise.resolve(
            jsonResponse(200, {
              initialPr: null,
              localChanges: [],
              currentRepo: "octo/sec",
              viewer: "testuser",
              historyPolicy: "eager",
            }),
          );
        }
        if (url.includes("/api/recent-prs")) {
          return Promise.resolve(jsonResponse(200, { prs: [] }));
        }
        if (url.includes("/api/connectivity")) {
          return Promise.resolve(jsonResponse(200, { online: true }));
        }
        if (url.includes("/api/pr/L1/refresh")) {
          refreshCalls++;
          failWithGone = false;
          return Promise.resolve(
            jsonResponse(200, {
              ...makeSession(),
              stamp: 1,
            }),
          );
        }
        if (url.includes("/api/pr/L1/session") || url.includes("/session")) {
          if (failWithGone) {
            return Promise.resolve(
              jsonResponse(503, {
                code: "local-copy-gone",
                error: "purr's local copy of this PR is gone",
              }),
            );
          }
          return Promise.resolve(
            jsonResponse(200, {
              ...makeSession(),
              stamp: 1,
            }),
          );
        }
        return Promise.resolve(jsonResponse(200, { rows: [], total: 0, remote: { status: "ok" } }));
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(bootKey(), {
      initialPr: null,
      localChanges: [],
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    } satisfies BootPayload);
    client.setQueryData(recentPrsKey(), { prs: [] });
    client.setQueryData(connectivityKey, onlineConnectivity);
    client.setQueryData(reviewKey(prRef), emptyReview);
    client.setQueryData(notesKey(prRef, "unbound"), { notes: [] } satisfies NotesPayload);
    client.setQueryData(statusKey(prRef), unchangedStatus);

    resetUi({ pr: prRef, tabs: [prRef], booted: true });

    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Could not open octo/sec#1");
      expect(alert.textContent).toContain("purr's local copy of this PR is gone");
      expect(within(alert).getByRole("button", { name: "Refresh" })).toBeDefined();
      expect(within(alert).queryByRole("button", { name: "Try again" })).toBeNull();
      // Tab stays: useSessionErrorEscape treats local-copy-gone as temporary
      expect(useUi.getState().tabs).toEqual([prRef]);
      expect(useUi.getState().pr).toEqual(prRef);
    });

    const alert = screen.getByRole("alert");
    const refreshBtn = within(alert).getByRole("button", { name: "Refresh" });
    await act(async () => {
      refreshBtn.click();
    });

    await waitFor(() => {
      expect(refreshCalls).toBe(1);
    });
  });
});

// Transient query failures settle after the native quick retries.
configure({ asyncUtilTimeout: 9000 });
vi.setConfig({ testTimeout: 15000 });
