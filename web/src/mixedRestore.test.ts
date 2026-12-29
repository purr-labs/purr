// A relaunched window whose strip holds a GitHub PR beside a change a local provider serves.
// The strip comes back signed out and keeps the local change through a GitHub account switch.
// The local tab keeps its pending comment through a reload, and nothing it does asks for an
// account: no acting answer, no global profile read, no identity or account header, and the
// server judges its images with no account behind the request.

import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import {
  prApiPath,
  type PrActingPayload,
  type PrRefPayload,
  type UiStatePayload,
} from "@purr/api-types";
import { hostsAnswer, isHostsUrl, readyHost, TEST_HOST } from "./test/hosts.ts";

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

const LOCAL = prApiPath(localRef);
const GITHUB = prApiPath(githubRef);
/** The GitHub PR's acting answer: octocat, under the account's revision `rev-a`. */
const GITHUB_ACTING: PrActingPayload = {
  identityKey: "u-octo",
  login: "octocat",
  revision: "rev-a",
  notice: null,
  choices: [],
  scopes: { repo: { key: "acme/api", label: "acme/api" }, owner: { key: "acme", label: "acme" } },
};
const PENDING = "Pending on the local change: why 150?";
const DRAFT_KEY = "file|README.md";

/** One request the client sent: what it asked and which account and identity it named. */
interface Sent {
  path: string;
  method: string;
  identity: string | null;
  account: string | null;
  body: string | null;
}
const sent: Sent[] = [];

const json = (body: unknown, status = 200, revision?: string): Response => {
  const text = JSON.stringify(body);
  const response = new Response(text, {
    status,
    headers: {
      "content-type": "application/json",
      ...(revision === undefined ? {} : { "x-purr-account": revision }),
    },
  });
  response.json = () => Promise.resolve(JSON.parse(text));
  return response;
};

/** The saved strip: the GitHub PR, then the local change, which is active. */
const saved = (localPrs: Record<string, unknown> = {}): Partial<UiStatePayload> => ({
  global: {},
  session: { tabs: [githubRef, localRef], activeTab: localRef.locator },
  prs: {
    [githubRef.locator]: { scope: "head", path: "src/app.ts", dir: null },
    [localRef.locator]: { scope: "head", path: "README.md", dir: null, ...localPrs },
  },
});

/**
 * Reloads the module graph with `served` as the ui-state store, as a relaunched window boots,
 * against a server that answers what the window asks of these two PRs, signed out.
 */
/** A test's own answer to a request, before the strip's; undefined leaves it to the strip's. */
type Respond = (
  path: string,
  method: string,
  fixtures: () => typeof import("./test/fixtures.tsx"),
) => Response | undefined;

const boot = async (served: Partial<UiStatePayload>, respond: Respond = () => undefined) => {
  sent.length = 0;
  location.hash = "";
  vi.resetModules();
  // Loaded once the store has booted: the fixtures import the store.
  let fx: typeof import("./test/fixtures.tsx") | undefined;
  const fixtures = (): typeof import("./test/fixtures.tsx") => {
    if (fx === undefined) throw new Error("asked before the store booted");
    return fx;
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const method = (init?.method ?? "GET").toUpperCase();
      sent.push({
        path,
        method,
        identity: headers.get("X-Purr-Identity"),
        account: headers.get("X-Purr-Account"),
        body: typeof init?.body === "string" ? init.body : null,
      });
      const answer = respond(path, method, fixtures);
      if (answer !== undefined) return Promise.resolve(answer);
      if (path === "/api/ui-state") return Promise.resolve(json(served));
      if (path.startsWith("/api/ui-state")) return Promise.resolve(json({}));
      if (isHostsUrl(path)) {
        return Promise.resolve(
          json(hostsAnswer(readyHost(fixtures().makeAuth({ state: "signed-out", login: null })))),
        );
      }
      if (path.startsWith(`${LOCAL}/session`)) {
        return Promise.resolve(
          json(fixtures().makeSession({ ref: localRef, repo: localRef.repoPath })),
        );
      }
      if (path === `${GITHUB}/acting`) return Promise.resolve(json(GITHUB_ACTING, 200, "rev-a"));
      if (path.startsWith(`${GITHUB}/review`)) {
        return Promise.resolve(json(fixtures().emptyReview, 200, "rev-a"));
      }
      if (path.startsWith(`${LOCAL}/review`)) return Promise.resolve(json(fixtures().emptyReview));
      if (path === `${LOCAL}/asset-urls`) {
        return Promise.resolve(json({ urls: [{ kind: "direct" }] }));
      }
      if (path.startsWith(`${LOCAL}/user/`)) {
        return Promise.resolve(json({ error: "unsupported", code: "unsupported" }, 404));
      }
      return Promise.resolve(json({ error: "not found" }, 404));
    }),
  );
  const uiState = await import("./lib/uiState.ts");
  await uiState.loadUiState();
  const store = await import("./store.ts");
  fx = await import("./test/fixtures.tsx");
  const { makeAuth } = fx;
  const acting = await import("./queries/acting.ts");
  const auth = await import("./queries/auth.ts");
  const { sessionQuery } = await import("./queries/session.ts");
  const { reviewQuery } = await import("./queries/review.ts");
  const { assetUrlsQuery } = await import("./queries/assetUrls.ts");
  const { userProfileQuery } = await import("./queries/userProfile.ts");
  const { prReadScope } = await import("./lib/prRef.ts");
  const { queryClient } = await import("./queryClient.ts");
  const hosts = await import("./test/hosts.ts");
  const queries = await import("./queries.ts");
  const { QueryClientProvider, onlineManager } = await import("@tanstack/react-query");
  online = onlineManager;
  /** What the app wraps every hook in: the window's one query client. */
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  const uninstall = acting.installPrScope();
  return {
    uiState,
    store,
    acting,
    auth,
    sessionQuery,
    reviewQuery,
    assetUrlsQuery,
    userProfileQuery,
    prReadScope,
    queryClient,
    hosts,
    queries,
    makeAuth,
    wrapper,
    uninstall,
  };
};

/** The booted window's online manager, put back online after each test. */
let online: typeof import("@tanstack/react-query").onlineManager | undefined;

/** Every request that named the local change. */
const toLocal = (): Sent[] => sent.filter((r) => r.path.startsWith(`${LOCAL}/`));

let uninstall: (() => void) | undefined;
afterEach(() => {
  online?.setOnline(true);
  online = undefined;
  uninstall?.();
  uninstall = undefined;
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("a strip with a GitHub PR and a local change, relaunched", () => {
  it("restores both signed out, and asks no account of the local change", async () => {
    const w = await boot(saved());
    uninstall = w.uninstall;
    const state = w.store.useUi.getState();
    expect(state.tabs.map((tab) => tab.locator)).toEqual([githubRef.locator, localRef.locator]);
    expect(state.pr?.locator).toBe(localRef.locator);
    // The launch, as the app applies it: it named no other change.
    w.store.useUi.setState({ routeSettled: true });

    // Signed out, the local change is shown, not the sign-in screen; the GitHub PR beside it
    // still gets the screen when it is the one shown.
    const signedOut = w.makeAuth({ state: "signed-out", login: null });
    const screen = renderHook(() => w.auth.useSignInScreen(signedOut, null), {
      wrapper: w.wrapper,
    });
    expect(screen.result.current).toBe(false);
    w.store.openTab(githubRef);
    screen.rerender();
    expect(screen.result.current).toBe(true);
    w.store.openTab(localRef);
    screen.rerender();
    expect(screen.result.current).toBe(false);

    // Its session, a profile on it and its images are read with no account behind them, though
    // the window holds the signed-out account's revision.
    await w.hosts.setAccountRevision(signedOut.revision);
    await w.queryClient.fetchQuery(w.sessionQuery(localRef));
    await expect(
      w.queryClient.fetchQuery(w.userProfileQuery(w.prReadScope(localRef), "hubot")),
    ).resolves.toBeNull();
    await expect(
      w.queryClient.fetchQuery(
        w.assetUrlsQuery(localRef, "", ["https://example.com/a.png"], "published"),
      ),
    ).resolves.toEqual([{ kind: "direct" }]);
    expect(await w.acting.ensureActing(localRef)).toBeNull();

    expect(toLocal().map((r) => `${r.method} ${r.path.split("?")[0]}`)).toEqual([
      `GET ${LOCAL}/session`,
      `GET ${LOCAL}/user/hubot`,
      `POST ${LOCAL}/asset-urls`,
    ]);
    expect(toLocal().filter((r) => r.identity !== null || r.account !== null)).toEqual([]);
    expect(sent.filter((r) => r.path.endsWith("/acting"))).toEqual([]);
    expect(sent.filter((r) => r.path.startsWith("/api/hosts/github.com/user/"))).toEqual([]);
  });

  it("keeps the local change's pending comment through a reload", async () => {
    const first = await boot(saved());
    uninstall = first.uninstall;
    first.store.saveDraft(DRAFT_KEY, PENDING);
    await first.uiState.flushUiState();
    const put = sent.find(
      (r) =>
        r.method === "PUT" && r.path === `/api/ui-state/pr/${encodeURIComponent(localRef.locator)}`,
    );
    expect(put, "the draft is saved to the local change's own bucket").toBeDefined();
    expect(put?.account ?? null).toBeNull();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own patch
    const patch = JSON.parse(put?.body ?? "{}") as Record<string, unknown>;
    uninstall();

    const second = await boot(saved(patch));
    uninstall = second.uninstall;
    expect(second.store.useUi.getState().pr?.locator).toBe(localRef.locator);
    expect(second.store.useUi.getState().drafts).toEqual({ [DRAFT_KEY]: PENDING });
  });

  it("keeps the local change through a GitHub account switch", async () => {
    const w = await boot(saved({ drafts: { [DRAFT_KEY]: PENDING } }));
    uninstall = w.uninstall;
    await w.hosts.setAccountRevision("rev-a");
    // Each PR's review as the window read it: the GitHub PR's under the account's revision.
    const local = w.reviewQuery(localRef);
    const github = w.reviewQuery(githubRef, "rev-a");
    await w.queryClient.fetchQuery(local);
    await w.queryClient.fetchQuery(github);

    // The GitHub account changes: what the PRs it served read as the old account goes; the
    // local change was served by none, so its answers, its draft and its tab stay.
    await w.hosts.setAccountRevision("rev-b");
    await w.queries.handleAccountRevisionChange(TEST_HOST);

    expect(w.queryClient.getQueryData(local.queryKey)).toBeDefined();
    expect(w.queryClient.getQueryData(github.queryKey)).toBeUndefined();
    const state = w.store.useUi.getState();
    expect(state.tabs.map((tab) => tab.locator)).toEqual([githubRef.locator, localRef.locator]);
    expect(state.pr?.locator).toBe(localRef.locator);
    expect(state.drafts).toEqual({ [DRAFT_KEY]: PENDING });
    expect(sent.filter((r) => r.path === `${LOCAL}/acting`)).toEqual([]);
  });
});

/** Whether `work` settled within a moment, or was still waiting (paused for the browser). */
const settles = (work: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    work.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
  ]);

/** The local change's server: its refresh, its activity, and its conversation posts (`post`). */
const localServer =
  (post?: (review: Response) => Response): Respond =>
  (path, method, fixtures) => {
    if (method === "POST" && path === `${LOCAL}/refresh`) {
      return json(fixtures().makeSession({ ref: localRef, repo: localRef.repoPath }));
    }
    if (method === "POST" && path.startsWith(`${LOCAL}/review/conversation`) && post) {
      return post(json(fixtures().emptyReview));
    }
    if (path.startsWith("/api/lists/activity")) return json({});
    return undefined;
  };

describe("a relaunched local change, while the browser is offline", () => {
  it("reads its review: purr's own server answers it, whatever the browser's internet says", async () => {
    const w = await boot(saved());
    uninstall = w.uninstall;
    online?.setOnline(false);

    expect(await settles(w.queryClient.fetchQuery(w.reviewQuery(localRef)))).toBe(true);
    expect(toLocal().map((r) => `${r.method} ${r.path.split("?")[0]}`)).toEqual([
      `GET ${LOCAL}/review`,
    ]);
  });

  it("refreshes, and reads the review the refresh waits on", async () => {
    const w = await boot(saved(), localServer());
    uninstall = w.uninstall;
    await w.queryClient.fetchQuery(w.sessionQuery(localRef));
    const { refreshPr } = await import("./actions.ts");
    online?.setOnline(false);

    expect(await settles(refreshPr(localRef, false, { quiet: true }))).toBe(true);
    expect(toLocal().map((r) => `${r.method} ${r.path.split("?")[0]}`)).toEqual([
      `GET ${LOCAL}/session`,
      `POST ${LOCAL}/refresh`,
      `GET ${LOCAL}/review`,
    ]);
  });

  it("sends a conversation post again after another owner took the change, reading its session first", async () => {
    let posts = 0;
    const w = await boot(
      saved(),
      localServer((review) => {
        posts++;
        return posts === 2
          ? json({ error: "another owner", code: "stale_epoch", epoch: null }, 409)
          : review;
      }),
    );
    uninstall = w.uninstall;
    const { addConversationComment } = await import("./actions.ts");
    expect(await addConversationComment("first, online")).toBe(true);
    online?.setOnline(false);
    sent.length = 0;

    const second = addConversationComment("second, offline");
    expect(await settles(second)).toBe(true);
    expect(await second).toBe(true);
    // What the post waited on, in order (a review read reconciles after it).
    expect(
      toLocal()
        .map((r) => `${r.method} ${r.path.split("?")[0]}`)
        .slice(0, 3),
    ).toEqual([
      `POST ${LOCAL}/review/conversation`,
      `GET ${LOCAL}/session`,
      `POST ${LOCAL}/review/conversation`,
    ]);
  });

  it("runs every write its actions wait on under the change's key, so none waits for the browser", async () => {
    const w = await boot(
      saved(),
      localServer((review) => review),
    );
    uninstall = w.uninstall;
    await w.queryClient.fetchQuery(w.sessionQuery(localRef));
    const actions = await import("./actions.ts");
    const built: { key: readonly unknown[] | undefined; networkMode: unknown }[] = [];
    const off = w.queryClient.getMutationCache().subscribe((event) => {
      if (event.type === "added") {
        built.push({
          key: event.mutation.options.mutationKey,
          networkMode: event.mutation.options.networkMode,
        });
      }
    });
    online?.setOnline(false);
    const ran = await settles(
      (async () => {
        await actions.refreshPr(localRef, false, { quiet: true });
        await actions.addConversationComment("offline");
      })(),
    );
    off();

    expect(ran).toBe(true);

    expect(built.length).toBeGreaterThanOrEqual(2);
    for (const mutation of built) {
      expect(mutation.key?.slice(0, 2)).toEqual(["pr", localRef.locator]);
      expect(mutation.networkMode).toBe("always");
    }
  });
});
