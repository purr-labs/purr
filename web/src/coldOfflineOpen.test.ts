// A window that boots while the browser is offline, its strip holding a tab known only by its
// locator. A local change is described by purr's own server, which needs no network for it, and
// its first reads run; a GitHub PR's reads wait for the browser and run once it is back online.

import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import {
  prApiPath,
  type PrActingPayload,
  type PrActivityPayload,
  type PrRefPayload,
} from "@purr/api-types";
import { GITHUB_CAPABILITIES, hostsAnswer, isHostsUrl, readyHost } from "./test/hosts.ts";
import { heldActivity } from "./test/lists.ts";
import { activityKey } from "./queries/keys.ts";

const localRef: PrRefPayload = {
  locator: "testlocal:local:sandbox#1",
  repoPath: "acme/api",
  repoName: "api",
  repoOwner: "acme",
  number: 1,
  needsAccount: false,
  subjectsKey: "testlocal",
  webLinks: false,
};

const githubRef: PrRefPayload = {
  locator: "github:github.com:acme/api#10",
  repoPath: "acme/api",
  repoName: "api",
  repoOwner: "acme",
  number: 10,
  needsAccount: true,
  subjectsKey: "github",
  webLinks: true,
};

const GITHUB_ACTING: PrActingPayload = {
  identityKey: "u-octo",
  login: "octocat",
  revision: "rev-a",
  notice: null,
  choices: [],
  scopes: { repo: { key: "acme/api", label: "acme/api" }, owner: { key: "acme", label: "acme" } },
};

const json = (body: unknown, revision?: string): Response => {
  const text = JSON.stringify(body);
  const response = new Response(text, {
    status: 200,
    headers: {
      "content-type": "application/json",
      ...(revision === undefined ? {} : { "x-purr-account": revision }),
    },
  });
  response.json = () => Promise.resolve(JSON.parse(text));
  return response;
};

/** Every request the window sent, as `METHOD path` without its query. */
const sent: string[] = [];

let online: typeof import("@tanstack/react-query").onlineManager | undefined;
let uninstall: (() => void) | undefined;
afterEach(() => {
  online?.setOnline(true);
  online = undefined;
  uninstall?.();
  uninstall = undefined;
  vi.unstubAllGlobals();
});

/** How a boot differs: its locator's resolution answered by `resolve`, its cache seeded by `seed`. */
interface BootOptions {
  readonly resolve?: () => Response;
  readonly seed?: (client: import("@tanstack/react-query").QueryClient) => void;
}

/**
 * Boots a window, offline, whose saved strip holds `ref`'s change by its locator alone, against a
 * server that describes it as `ref` and answers its reads; renders what the change's views wait
 * on: its revision, then its session once the revision is known.
 */
const bootOffline = async (ref: PrRefPayload, options: BootOptions = {}) => {
  sent.length = 0;
  location.hash = "";
  vi.resetModules();
  const api = prApiPath(ref);
  // Loaded once the store has booted: the fixtures import the store.
  let fixtures: typeof import("./test/fixtures.tsx") | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      sent.push(`${(init?.method ?? "GET").toUpperCase()} ${path.split("?")[0]}`);
      if (path === "/api/ui-state") {
        return Promise.resolve(
          json({
            global: {},
            session: { tabs: [{ locator: ref.locator }], activeTab: ref.locator },
            prs: {},
          }),
        );
      }
      if (path === "/api/prs/resolve") {
        return Promise.resolve(
          options.resolve?.() ?? json({ ref: { ...ref, capabilities: {}, providerName: "Test" } }),
        );
      }
      if (path === `${api}/acting`) return Promise.resolve(json(GITHUB_ACTING, "rev-a"));
      if (path.startsWith(`${api}/session`) && fixtures !== undefined) {
        return Promise.resolve(json(fixtures.makeSession({ ref, repo: ref.repoPath }), "rev-a"));
      }
      return Promise.resolve(json({}));
    }),
  );
  const { QueryClientProvider, onlineManager, useQuery } = await import("@tanstack/react-query");
  online = onlineManager;
  onlineManager.setOnline(false);
  const uiState = await import("./lib/uiState.ts");
  await uiState.loadUiState();
  const { useUi } = await import("./store.ts");
  fixtures = await import("./test/fixtures.tsx");
  const acting = await import("./queries/acting.ts");
  const { sessionQuery } = await import("./queries/session.ts");
  const { queryClient } = await import("./queryClient.ts");
  uninstall = acting.installPrScope();
  options.seed?.(queryClient);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  const view = renderHook(
    () => {
      const pr = useUi((state) => state.pr);
      const { revision } = acting.useActivePrValues(pr).revision;
      // The session read as the PR's views make it: once the revision is known.
      const session = useQuery({
        ...sessionQuery(pr ?? ref, revision),
        enabled: pr !== null && revision !== undefined,
      });
      return { revision, session: session.status };
    },
    { wrapper },
  );
  return { view, queryClient };
};

/** The requests sent for the change's own routes. */
const toChange = (ref: PrRefPayload): string[] =>
  sent.filter((request) => request.includes(`${prApiPath(ref)}/`));

describe("a tab known only by its locator, opened while the browser is offline", () => {
  it("reads a local change: its server describes it, and its first read runs", async () => {
    const { view } = await bootOffline(localRef);

    await waitFor(() => expect(view.result.current.session).toBe("success"));
    expect(view.result.current.revision).toBeNull();
    expect(toChange(localRef)).toEqual([`GET ${prApiPath(localRef)}/session`]);
  });

  it("waits for the browser to read a GitHub PR, and reads it once the browser is back", async () => {
    const { view, queryClient } = await bootOffline(githubRef);
    await new Promise((settle) => setTimeout(settle, 100));

    expect(toChange(githubRef)).toEqual([]);
    expect(view.result.current.revision).toBeUndefined();
    expect(view.result.current.session).toBe("pending");
    // Its acting read, which the PR's views wait on, is paused until the browser is back.
    const acting = queryClient
      .getQueryCache()
      .findAll({ queryKey: ["pr", githubRef.locator, "acting"] });
    expect(acting.map((query) => query.state.fetchStatus)).toEqual(["paused"]);

    online?.setOnline(true);

    await waitFor(() => expect(view.result.current.session).toBe("success"));
    expect(view.result.current.revision).toBe("rev-a");
    expect(toChange(githubRef)).toEqual([
      `GET ${prApiPath(githubRef)}/acting`,
      `GET ${prApiPath(githubRef)}/session`,
    ]);
  });
});

describe("a tab known only by its locator, described", () => {
  it("by a ref a cached batch already holds: adopted from it, its locator never resolved", async () => {
    const described: PrRefPayload = {
      ...localRef,
      capabilities: GITHUB_CAPABILITIES,
      providerName: "Test",
    };
    const { view } = await bootOffline(localRef, {
      seed: (client) => {
        const activity: PrActivityPayload = {
          updatedAt: "2026-09-01T00:00:00Z",
          headOid: "a",
          checksOverall: "none",
          events: [],
          ref: described,
        };
        client.setQueryData(
          activityKey([localRef]),
          heldActivity({ [localRef.locator]: activity }),
        );
      },
    });

    await waitFor(() => expect(view.result.current.session).toBe("success"));
    expect(view.result.current.revision).toBeNull();
    expect(sent).not.toContain("POST /api/prs/resolve");
  });

  it("by its locator's resolution, asked again after a transient failure", async () => {
    let failing = true;
    const { view } = await bootOffline(localRef, {
      resolve: () =>
        failing
          ? new Response("{}", { status: 503 })
          : json({ ref: { ...localRef, capabilities: {}, providerName: "Test" } }),
    });
    await waitFor(() => expect(sent).toContain("POST /api/prs/resolve"));
    await new Promise((settle) => setTimeout(settle, 100));
    expect(view.result.current.session).toBe("pending");
    failing = false;

    await waitFor(() => expect(view.result.current.session).toBe("success"), { timeout: 8000 });
    expect(view.result.current.revision).toBeNull();
  }, 15_000);
});

describe("the app, signed out, once the browser is offline", () => {
  it("opens a local tab known only by its locator: its server describes it, and its first reads run", async () => {
    sent.length = 0;
    location.hash = "";
    vi.resetModules();
    const api = prApiPath(localRef);
    let fixtures: typeof import("./test/fixtures.tsx") | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) => {
        sent.push(`${(init?.method ?? "GET").toUpperCase()} ${path.split("?")[0]}`);
        if (path === "/api/ui-state") {
          // The strip a GitHub PR, which the Sign in screen stands in front of.
          return Promise.resolve(
            json({
              global: {},
              session: { tabs: [githubRef], activeTab: githubRef.locator },
              prs: {},
            }),
          );
        }
        if (path === "/api/prs/resolve") {
          return Promise.resolve(
            json({ ref: { ...localRef, capabilities: {}, providerName: "Test" } }),
          );
        }
        // The launch as the server answers it: no local change offered on the landing.
        if (path === "/api/launch") return Promise.resolve(json({ localChanges: [] }));
        if (fixtures !== undefined) {
          if (isHostsUrl(path)) {
            return Promise.resolve(
              json(hostsAnswer(readyHost(fixtures.makeAuth({ state: "signed-out", login: null })))),
            );
          }
          if (path.startsWith(`${api}/session`)) {
            return Promise.resolve(
              json(fixtures.makeSession({ ref: localRef, repo: localRef.repoPath })),
            );
          }
          if (path.startsWith(`${api}/review`)) return Promise.resolve(json(fixtures.emptyReview));
        }
        return Promise.resolve(json({}));
      }),
    );
    const { QueryClientProvider, onlineManager } = await import("@tanstack/react-query");
    online = onlineManager;
    const uiState = await import("./lib/uiState.ts");
    await uiState.loadUiState();
    fixtures = await import("./test/fixtures.tsx");
    const acting = await import("./queries/acting.ts");
    const { heldAuth } = await import("./test/hosts.ts");
    const { openPr } = await import("./actions.ts");
    const { queryClient } = await import("./queryClient.ts");
    const { App } = await import("./App.tsx");
    uninstall = acting.installPrScope();
    // The window's one query client, as the app is rendered outside tests.
    const view = render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(App)),
    );
    try {
      await waitFor(() => expect(heldAuth()).toMatchObject({ state: "signed-out" }));
      onlineManager.setOnline(false);
      act(() => openPr({ locator: localRef.locator }));

      await waitFor(() => expect(toChange(localRef)).toContain(`GET ${api}/session`));
    } finally {
      view.unmount();
    }
  });
});
