import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BootPayload, NotesPayload } from "@purr/api-types";
import { App } from "./App.tsx";
import { PrBrowser } from "./components/PrBrowser.tsx";
import { emptyReview, onlineConnectivity, resetUi, unchangedStatus } from "./test/fixtures.tsx";
import { connectivityKey, notesKey, reviewKey, statusKey } from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { useUi } from "./store.ts";

const prRef = { owner: "octo", repo: "sec", number: 1 };

const toUrlString = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const jsonResponse = (status: number, body: Record<string, unknown>): Response =>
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

  const renderAppWithError = (status: number, payload: Record<string, unknown>) => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = toUrlString(input);
        if (url.includes("/api/boot")) {
          return Promise.resolve(
            jsonResponse(200, {
              initialPr: null,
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
        if (url.includes("/api/pr/octo/sec/1/session") || url.includes("/session")) {
          return Promise.resolve(jsonResponse(status, payload));
        }
        return Promise.resolve(jsonResponse(200, { rows: [], total: 0, remote: { status: "ok" } }));
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(["boot"], {
      initialPr: null,
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    } satisfies BootPayload);
    client.setQueryData(["recent-prs"], { prs: [] });
    client.setQueryData(connectivityKey, onlineConnectivity);
    client.setQueryData(reviewKey(prRef), emptyReview);
    client.setQueryData(notesKey(prRef), { notes: [] } satisfies NotesPayload);
    client.setQueryData(statusKey(prRef), unchangedStatus);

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
        if (url.includes("/api/pr/octo/sec/1/session") || url.includes("/session")) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        return Promise.resolve(jsonResponse(200, { rows: [], total: 0, remote: { status: "ok" } }));
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(["boot"], {
      initialPr: null,
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    } satisfies BootPayload);
    client.setQueryData(["recent-prs"], { prs: [] });
    client.setQueryData(connectivityKey, onlineConnectivity);
    client.setQueryData(reviewKey(prRef), emptyReview);
    client.setQueryData(notesKey(prRef), { notes: [] } satisfies NotesPayload);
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
    client.setQueryData(["boot"], {
      initialPr: null,
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    });
    client.setQueryData(["recent-prs"], { prs: [] });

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
    client.setQueryData(["boot"], {
      initialPr: null,
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    });
    client.setQueryData(["recent-prs"], { prs: [] });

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
    client.setQueryData(["boot"], {
      initialPr: null,
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    });
    client.setQueryData(["recent-prs"], { prs: [] });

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
    client.setQueryData(["boot"], {
      initialPr: null,
      currentRepo: "octo/sec",
      viewer: "testuser",
      historyPolicy: "eager",
    });
    client.setQueryData(["recent-prs"], { prs: [] });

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
});
