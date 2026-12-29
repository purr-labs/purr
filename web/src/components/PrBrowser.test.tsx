// `PrBrowser` — the PR dashboard's table (design §3, feedback #18).
//
// A real QueryClient against a stubbed global `fetch`: the mock reads
// `filter=` off the request URL to answer the RIGHT canned payload, so a
// filter click's refetch and a refinement toggle's NON-refetch are both
// observable as fetch-call counts, not just rendered text.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler, type ReactElement } from "react";
import {
  ALL_SCOPE,
  type AuthPayload,
  type BrowsePrRow,
  type BrowseSource,
  type PrRefPayload,
  type ProviderCapabilities,
  type RemoteSearchState,
} from "@purr/api-types";

import {
  GITHUB_CAPABILITIES,
  capabilitiesWithout,
  makeComment,
  makeReview,
  makeReviewer,
  makeReviewState,
  makeSession,
  makeAuth,
  makeThread,
  resetUi,
  testRef,
} from "../test/fixtures.tsx";
import {
  heldAuth,
  hostsAnswer,
  isHostsUrl,
  readyHost,
  resetAccountRevisionForTests,
  seedAuth,
  setAccountRevision,
  launchAnswer,
  accountRevision,
} from "../test/hosts.ts";
import { ownerScope, repoScope, scoped } from "../test/scopes.ts";
import { persistGlobal, persistSession, readGlobal } from "../lib/uiState.ts";
import { setLandingScope } from "../lib/landingScope.ts";
import {
  launchKey,
  browsePrsQuery,
  browsePrefix,
  recentPrsKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { activityQuery } from "../queries/activity.ts";
import { WebOriginContext } from "../queries/auth.ts";
import { rereadHost } from "../queries/hosts.ts";
import { sortRows } from "../lib/prSort.ts";
import { queryClient } from "../queryClient.ts";
import { dismissToast, useUi } from "../store.ts";
import { PrBrowser, labelChipClass, labelsClusterClass, labelsMoreClass } from "./PrBrowser.tsx";
import { OpenTabRevisionsProvider } from "./PrRevisionProvider.tsx";
import { listsFetch, heldActivity, heldRecents, type FoundRows } from "../test/lists.ts";

// The court sort, observed so a test can tell whether its memo re-ran.
vi.mock("../lib/prSort.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/prSort.ts")>();
  return { ...actual, sortRows: vi.fn(actual.sortRows) };
});

const source = readFileSync(join(dirname(__filename), "PrBrowser.tsx"), "utf-8");

/**
 * A browse row. Its locator is arbitrary but distinct per PR: `L<number>` in `octo/purr` (as
 * `testRef` names it), otherwise prefixed with the repo path.
 */
const row = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => {
  const repoPath = overrides.repoPath ?? "octo/purr";
  const number = overrides.number ?? 1;
  return scoped({
    locator: repoPath === "octo/purr" ? `L${number}` : `L:${repoPath}#${number}`,
    repoPath,
    repoName: repoPath.slice(repoPath.indexOf("/") + 1),
    repoOwner: repoPath.slice(0, repoPath.indexOf("/")),
    number,
    needsAccount: true,
    subjectsKey: "github",
    webLinks: true,
    source: "scope",
    title: "Fix the bug",
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-30T00:00:00Z",
    isDraft: false,
    headRefName: "fix-bug",
    reviewDecision: null,
    checks: null,
    mergeable: "UNKNOWN",
    state: "OPEN",
    closedAt: null,
    mergedAt: null,
    baseRefName: "main",
    commentsCount: 0,
    labels: [],
    reviewRequests: [],
    latestReviews: [],
    lastCommitAt: null,
    ...overrides,
  });
};

const okPayload = (rows: BrowsePrRow[], total = rows.length): FoundRows => ({
  rows,
  total,
  remote: { status: "ok" },
});

/**
 * Stubs `fetch` for `/api/lists/browse` (the only path this component's own
 * hooks ever call once `launch`/`recent-prs` are pre-seeded): `answerFor` maps
 * the request URL's `filter=` value to a payload. Returns `calls` — every
 * `/api/lists/browse` URL requested, in order — rather than a bare spy, so a
 * test's "does this refetch" question is answered by BROWSE traffic
 * specifically: an incidental call to another path (a debounced `uiState`
 * flush left over from a `persistGlobal` this same click triggers, say)
 * must not read as a second browse fetch.
 */
const stubBrowseFetch = (answerFor: (filter: string) => FoundRows): { calls: string[] } => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      listsFetch((path: string) => {
        const url = new URL(path, "http://localhost");
        if (url.pathname === "/api/lists/recent") {
          return Promise.resolve(new Response(JSON.stringify({ prs: [] })));
        }
        if (url.pathname !== "/api/lists/browse") {
          // Anything else (a `uiState` PUT, say) is answered harmlessly rather
          // than rejected: this component's own click handlers legitimately
          // persist prefs alongside refetching, and that write is not what
          // these tests are about.
          return Promise.resolve(new Response("{}"));
        }
        calls.push(path);
        const filter = url.searchParams.get("filter") ?? "involves";
        return Promise.resolve(new Response(JSON.stringify(answerFor(filter))));
      }),
    ),
  );
  return { calls };
};

/** The dashboard's filter box. */
const filterBox = (): HTMLElement => screen.getByLabelText("Filter visible pull requests");

/** The browse requests that carry search text. */
const searchTextCalls = (calls: string[]): string[] => calls.filter((url) => url.includes("q="));

const renderBrowser = (
  viewer: string | null = "octo",
  capabilities: ProviderCapabilities = GITHUB_CAPABILITIES,
  auth: AuthPayload | null = viewer === null ? null : makeAuth({ login: viewer, capabilities }),
  revisions?: Readonly<Record<string, string | null>>,
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  }),
): { client: QueryClient; container: HTMLElement } => {
  // The signed-in account's host, which author avatars load from.
  // Without a viewer the page knows of the account only that there is one.
  if (auth === null) void setAccountRevision("rev.1");
  else seedAuth(auth, undefined, revisions);
  client.setQueryData(launchKey, launchAnswer());
  client.setQueryData(recentPrsKey(), heldRecents());
  const { container } = render(
    <QueryClientProvider client={client}>
      <OpenTabRevisionsProvider>
        {/* The app root's web origin, from the auth answer seeded above (none: unknown). */}
        <WebOriginContext.Provider value={viewer !== null ? "https://github.com" : undefined}>
          <PrBrowser />
        </WebOriginContext.Provider>
      </OpenTabRevisionsProvider>
    </QueryClientProvider>,
  );
  return { client, container };
};

/** What `App.tsx` does with the dashboard: it is on screen only while no PR is
 * open, so a plain row click UNMOUNTS it in the same commit. */
const AppLike = (): ReactElement | null => {
  const pr = useUi((state) => state.pr);
  return pr ? null : <PrBrowser />;
};

describe("PrBrowser", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => vi.unstubAllGlobals());

  it("filter click refetches with the right key (a different URL, a new call)", async () => {
    const { calls } = stubBrowseFetch((filter) =>
      filter === "author"
        ? okPayload([row({ number: 2, title: "My own PR" })])
        : okPayload([row()]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(calls).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    await waitFor(() => expect(screen.getByText("My own PR")).toBeDefined());
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]!, "http://localhost").searchParams.get("filter")).toBe("author");
  });

  it("a refinement toggle never refetches, and actually narrows the table — not a no-op either way", async () => {
    // Coverage gap named by the adversarial review: the previous version of
    // this test declined to assert WHICH of "narrows to the row" or "hides
    // it" happened, so a predicate mutated to its own inverse (matching PRs
    // hidden, non-matching ones kept) would have passed just as silently as
    // the correct behavior — only the network-call count was pinned.
    const { calls } = stubBrowseFetch(() =>
      okPayload([row({ isDraft: true }), row({ number: 2, title: "Not a draft", isDraft: false })]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(screen.getByText("Not a draft")).toBeDefined();
    expect(calls).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Draft" }));
    // No SECOND network call: refinements are pure local predicates.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(1);
    // The draft row stays (it MATCHES); the non-draft row is hidden (it
    // doesn't) — the actual narrowing effect, not just "something happened
    // or didn't".
    expect(screen.getByText("Fix the bug")).toBeDefined();
    expect(screen.queryByText("Not a draft")).toBeNull();
  });

  it("Enter opens the active row non-blocking (activates the tab)", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    // F6: the container claims focus on mount specifically so the keyboard
    // layer is live without an explicit click first — asserting that here
    // (rather than dispatching the event straight at `.pr-browser`
    // regardless of what's actually focused, which would pass even if the
    // container had no `tabIndex` at all) is what proves the fix, not just
    // that the handler function itself does the right thing once called.
    const browser = container.querySelector("[data-pr-browser]");
    expect(browser).not.toBeNull();
    expect(document.activeElement).toBe(browser);
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(useUi.getState().pr).toEqual(testRef(1));
  });

  it("copies and opens the row's link on the Enterprise origin, by button and by shortcut", async () => {
    stubBrowseFetch(() => okPayload([row({ host: "ghe.example:8443" })]));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedAuth(
      makeAuth({ login: "octo", host: "ghe.example:8443", webOrigin: "https://ghe.example:8443" }),
    );
    client.setQueryData(launchKey, launchAnswer());
    client.setQueryData(recentPrsKey(), heldRecents());
    const { container } = render(
      <QueryClientProvider client={client}>
        <WebOriginContext.Provider value="https://ghe.example:8443">
          <PrBrowser />
        </WebOriginContext.Provider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const url = "https://ghe.example:8443/octo/purr/pull/1";
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Copy link to octo/purr#1" }));
      fireEvent.keyDown(container.querySelector("[data-pr-browser]")!, { key: "y" });
      expect(writeText.mock.calls).toEqual([[url], [url]]);
      fireEvent.click(screen.getByRole("button", { name: "Open octo/purr#1 on GitHub" }));
      expect(openSpy).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("offers no Open or Copy link while the web origin is unknown, by button or shortcut", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    const { container } = renderBrowser(null);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    try {
      const copy = screen.getByRole("button", { name: "Copy link to octo/purr#1" });
      const open = screen.getByRole("button", { name: "Open octo/purr#1 on GitHub" });
      expect(copy).toHaveProperty("disabled", true);
      expect(open).toHaveProperty("disabled", true);
      fireEvent.click(copy);
      fireEvent.click(open);
      fireEvent.keyDown(container.querySelector("[data-pr-browser]")!, { key: "y" });
      expect(writeText).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("claims focus on mount without scrolling the page to the table", async () => {
    // The landing puts Open sessions ABOVE this table; a plain focus()
    // scrolled the page down to the table on every load and hid that list.
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    stubBrowseFetch(() => okPayload([row()]));
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const browser = container.querySelector("[data-pr-browser]");
    const mountFocus = focusSpy.mock.contexts.findIndex((element) => element === browser);
    expect(mountFocus).toBeGreaterThanOrEqual(0);
    expect(focusSpy.mock.calls[mountFocus]?.[0]).toEqual({ preventScroll: true });
    focusSpy.mockRestore();
  });

  it("a modifier held with a shortcut key is ignored, and pruned 1-7 / o keys do nothing (F7)", async () => {
    const { calls } = stubBrowseFetch(() => okPayload([row()]));
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const browser = container.querySelector("[data-pr-browser]");

    // Bare "2" and Ctrl+2 both leave filters untouched now that 1-7 are pruned.
    fireEvent.keyDown(browser!, { key: "2", ctrlKey: true });
    fireEvent.keyDown(browser!, { key: "2" });
    expect(calls).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Created" })).toHaveProperty("ariaPressed", "false");

    // Neither bare "o" nor Cmd+O opens the row on GitHub.
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    fireEvent.keyDown(browser!, { key: "o" });
    fireEvent.keyDown(browser!, { key: "o", metaKey: true });
    expect(openSpy).not.toHaveBeenCalled();

    // Ctrl+Y is ignored while bare "y" copies the row's link.
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      fireEvent.keyDown(browser!, { key: "y", ctrlKey: true });
      expect(writeText).not.toHaveBeenCalled();
      fireEvent.keyDown(browser!, { key: "y" });
      expect(writeText).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("a persisted unresolved refinement doesn't empty the table under a filter where its button is disabled (F8)", async () => {
    // Simulates a relaunch: "Unresolved" was toggled on under Created in a
    // PRIOR session and persisted, but the default filter on THIS load is
    // Involved, where the button is disabled (`unresolvedThreads` is only
    // ever fetched under Created) — the row below never carries the field.
    persistGlobal({ browseRefinements: ["unresolved"] });
    stubBrowseFetch(() => okPayload([row()]));
    renderBrowser();
    // Before the fix, the stale `unresolved: true` still applied under
    // Involved: `(pr.unresolvedThreads ?? 0) > 0` failed for every row
    // (the field was never fetched here), silently emptying the table
    // behind a disabled button.
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const unresolvedButton = screen.getByRole("button", { name: "Unresolved" });
    expect(unresolvedButton).toHaveProperty("disabled", true);
  });

  it("a host without draft PRs offers no Draft refinement, and a persisted one hides nothing", async () => {
    persistGlobal({ browseRefinements: ["draft"] });
    stubBrowseFetch(() => okPayload([row({ isDraft: false })]));
    renderBrowser("octo", capabilitiesWithout("draftState"));
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(screen.queryByRole("button", { name: "Draft" })).toBeNull();
  });

  it("before the auth answer, no Draft refinement is offered and a persisted one hides nothing", async () => {
    persistGlobal({ browseRefinements: ["draft"] });
    stubBrowseFetch(() => okPayload([row({ isDraft: false })]));
    // No auth answer yet: what the host's provider supports is unknown.
    renderBrowser(null);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(screen.queryByRole("button", { name: "Draft" })).toBeNull();
    // The answer arrives: the saved refinement applies, and the non-draft row is hidden.
    act(() => void seedAuth(makeAuth({ login: "octo" })));
    const draft = await screen.findByRole("button", { name: "Draft" });
    expect(draft.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("Fix the bug")).toBeNull();
  });

  it("⌘-click opens in the background and keeps the landing", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    renderBrowser();
    const title = await screen.findByText("Fix the bug");
    const tr = title.closest("tr");
    expect(tr).not.toBeNull();

    fireEvent.click(tr!, { metaKey: true });
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().tabs).toEqual([testRef(1)]);
    // The row's own facts ride along as the new tab's identity snapshot
    // (tab-identity design §5) — free, and the only thing a BACKGROUND tab
    // (no session, possibly ever) has to name itself with.
    expect(useUi.getState().identities["L1"]).toMatchObject({ title: "Fix the bug" });
  });

  it("a PLAIN click seeds the identity even when the dashboard unmounts immediately", async () => {
    // Isolates the CLICK path from the rows→identity effect, which otherwise
    // covers for it: in the real app a plain click activates the tab and
    // `App.tsx` replaces the dashboard, so that effect never gets a commit in
    // which the row is an open tab. This wrapper reproduces exactly that —
    // unmount the moment `pr` is set — so the only thing that can have written
    // the snapshot is `onRowClick` itself.
    stubBrowseFetch(() => okPayload([row()]));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedAuth(makeAuth());
    client.setQueryData(launchKey, launchAnswer());
    client.setQueryData(recentPrsKey(), heldRecents());
    render(
      <QueryClientProvider client={client}>
        <AppLike />
      </QueryClientProvider>,
    );
    const title = await screen.findByText("Fix the bug");
    const tr = title.closest("tr");
    fireEvent.click(tr!);

    expect(useUi.getState().pr).toEqual(testRef(1));
    // The dashboard is gone, so no row-render effect can be responsible.
    expect(screen.queryByText("Fix the bug")).toBeNull();
    expect(useUi.getState().identities["L1"]).toMatchObject({ title: "Fix the bug" });
  });

  it("a fetched row that is ALREADY an open tab refreshes that tab's snapshot", async () => {
    // Free consistency: the dashboard paid for these rows anyway. The tab is
    // open with a STALE snapshot; rendering the row it belongs to updates it.
    resetUi({
      pr: null,
      tabs: [testRef(1)],
      identities: {
        L1: { title: "An old title", asOf: "2026-09-01T00:00:00Z" },
      },
    });
    stubBrowseFetch(() => okPayload([row()]));
    renderBrowser();
    await screen.findByText("Fix the bug");
    await waitFor(() => expect(useUi.getState().identities["L1"]?.title).toBe("Fix the bug"));
  });

  it("empty copy names both the filter and the scope", async () => {
    stubBrowseFetch(() => okPayload([]));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(launchKey, launchAnswer({ currentRepo: "faux-org/demo" }));
    client.setQueryData(recentPrsKey(), heldRecents());
    render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText(/faux-org\/demo/)).toBeDefined());
    expect(screen.getByText(/involved/i)).toBeDefined();
  });

  it("a group header's colSpan matches the real column count, not off by one (F11)", async () => {
    stubBrowseFetch(() =>
      okPayload([
        row({ number: 1, repoPath: "octo/one", title: "In repo one" }),
        row({ number: 2, repoPath: "octo/two", title: "In repo two" }),
      ]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("In repo one")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Group by repo" }));
    const headerRow = await waitFor(() => {
      const found = document.querySelector('[data-browse-part="group-header"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const headerCell = headerRow.querySelector("td");
    expect(headerCell).not.toBeNull();
    expect(["octo/one", "octo/two"]).toContain(
      headerCell?.querySelector('[data-browse-part="repo-group-name"]')?.textContent,
    );
    // The real header row: Court, Repo, #, Title, Author, Size, role, Rev, CI,
    // 💬, Created, Updated, Actions — 13 in this (non-repo) scope.
    expect(headerCell).toHaveProperty("colSpan", 13);
  });

  it("an empty result from the SEARCH TEXT names the search, not refinements, and 'clear' actually clears it (F12)", async () => {
    stubBrowseFetch(() => okPayload([row({ title: "Fix the bug" })]));
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    fireEvent.change(screen.getByLabelText("Filter visible pull requests"), {
      target: { value: "nothing matches this" },
    });
    await waitFor(() => expect(screen.queryByText("Fix the bug")).toBeNull());
    expect(screen.getByText(/No pull requests match/)).toBeDefined();
    expect(screen.getByText(/nothing matches this/)).toBeDefined();
    // NOT the refinements message — no active refinement is what hid this.
    expect(screen.queryByText(/hidden by refinements/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "clear search" }));
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
  });

  it("an empty result from REFINEMENTS names refinements, singular when it's exactly one row (F12)", async () => {
    stubBrowseFetch(() => okPayload([row({ title: "Fix the bug", isDraft: false })]));
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Draft" }));
    await waitFor(() => expect(screen.queryByText("Fix the bug")).toBeNull());
    expect(screen.getByText("1 pull request hidden by refinements —")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "clear" }));
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
  });

  it("a rate-limited/degraded fetch of the SAME key keeps its own last good rows and shows a banner", async () => {
    let degradeNext = false;
    const { calls } = stubBrowseFetch((filter) => {
      if (filter === "involves" && !degradeNext) return okPayload([row({ title: "Still here" })]);
      return { rows: [], total: 0, viewer: "octo", remote: { status: "rate-limited" } };
    });
    const { client } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Still here")).toBeDefined());

    degradeNext = true;
    // A BACKGROUND refresh of the SAME key (still Involved, no filter
    // click) degrades — this is the legitimate case the last good page exists
    // for: purr already knows this row, show it rather than blank the
    // table on a transient failure.
    await act(() => client.refetchQueries({ queryKey: browsePrefix() }));
    await waitFor(() => expect(screen.getByRole("status")).toBeDefined());
    expect(calls).toHaveLength(2);
    expect(screen.getByText("Still here")).toBeDefined();
  });

  it("a rate-limited banner shows a live countdown from resetAt, not a static message (F17)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubBrowseFetch(() => ({
      rows: [],
      total: 0,
      viewer: "octo",
      remote: { status: "rate-limited", resetAt: new Date(Date.now() + 45_000).toISOString() },
    }));
    renderBrowser();
    await waitFor(() => expect(screen.getByRole("status")).toBeDefined());
    expect(screen.getByText(/retry in 45s/)).toBeDefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.getByText(/retry in 35s/)).toBeDefined();
    vi.useRealTimers();
  });

  it("hovering a row never moves the keyboard cursor — only a click does (F17)", async () => {
    stubBrowseFetch(() => okPayload([row({ title: "Row A" }), row({ number: 2, title: "Row B" })]));
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Row A")).toBeDefined());

    const rows = container.querySelectorAll("tr[data-browse-row]");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.hasAttribute("data-active")).toBe(true);

    fireEvent.mouseEnter(rows[1]!);
    // Still row 0 — hover alone must not have moved the cursor.
    expect(rows[0]?.hasAttribute("data-active")).toBe(true);
    expect(rows[1]?.hasAttribute("data-active")).toBe(false);
  });

  it("shows skeleton rows (not an empty table) while the first page is still in flight", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(launchKey, launchAnswer({ currentRepo: "faux-org/demo" }));
    client.setQueryData(recentPrsKey(), heldRecents());
    const { container } = render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(container.querySelectorAll("[data-skeleton-row]").length).toBeGreaterThan(0);
    // No actual `<table>` yet — the skeleton stands in for it, not alongside it.
    expect(container.querySelector("[data-browse-table]")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("an empty result under a narrow scope offers a widen link (F17)", async () => {
    stubBrowseFetch(() => okPayload([]));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(launchKey, launchAnswer({ currentRepo: "faux-org/demo" }));
    client.setQueryData(recentPrsKey(), heldRecents());
    render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    expect(screen.getByRole("button", { name: /Widen to/ })).toBeDefined();
  });

  /**
   * Live review (F3): at global scope the chip renders NOTHING (there is no
   * label to show), and `widenLink` only ever widens — the only way to
   * narrow was Tab on a highlighted row inside the ⌘K modal, which is real
   * but undiscoverable without already knowing it. This is the visible
   * stand-in for the chip: same menu, reached the same way.
   */
  it("offers a discoverable way to narrow FROM global scope", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    // No chip at all at global scope — the plain "Scope: …" query would fail.
    expect(screen.queryByRole("button", { name: /^Scope:/ })).toBeNull();
    const narrow = screen.getByRole("button", { name: "Search in a repo or owner" });
    expect(narrow.textContent).toContain("Search in owner/repo…");
    fireEvent.click(narrow);
    // The same scope menu the chip's own name button opens elsewhere —
    // "Everywhere" is always in it, a no-op here but proof it's the real menu.
    expect(container.querySelector('[data-scope-menu-part="menu"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: "Everywhere" })).toBeDefined();
  });

  /**
   * Live review, second pass (F3, verified live): this menu had NONE of
   * `PrSelector.tsx`'s own chip menu's interactivity — no focus-on-open, no
   * arrow-key navigation, no Escape dismissal, no outside-click dismissal.
   * Now shared via `components/ScopeMenu.tsx`, so the two can't drift again.
   */
  it("the scope menu is fully keyboard-operable: focused on open, arrows walk and wrap", async () => {
    resetUi({ pr: null, tabs: [testRef(3, { repoPath: "acme/widgets" })] });
    stubBrowseFetch(() => okPayload([row()]));
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Search in a repo or owner" }));
    const menu = screen.getByRole("list", { name: "Choose a scope" });
    const items = (): HTMLElement[] => [...menu.querySelectorAll("button")] as HTMLElement[];
    expect(items()).toHaveLength(2); // acme/widgets, then Everywhere

    // Opening focuses the first choice, so the list is discoverable at all.
    expect(document.activeElement).toBe(items()[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items()[1]);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(items()[0]);
    fireEvent.keyDown(menu, { key: "ArrowUp" }); // wraps to the last
    expect(document.activeElement).toBe(items().at(-1));
  });

  it("Escape closes the scope menu and returns focus to its trigger; an outside click does too", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const trigger = screen.getByRole("button", { name: "Search in a repo or owner" });

    fireEvent.click(trigger);
    expect(container.querySelector('[data-scope-menu-part="menu"]')).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(container.querySelector('[data-scope-menu-part="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    expect(container.querySelector('[data-scope-menu-part="menu"]')).not.toBeNull();
    fireEvent.mouseDown(document.body);
    expect(container.querySelector('[data-scope-menu-part="menu"]')).toBeNull();

    // A click on the menu itself does NOT dismiss it (same convention as
    // `PrSelector.tsx`'s own chip menu).
    fireEvent.click(trigger);
    fireEvent.mouseDown(screen.getByRole("list", { name: "Choose a scope" }));
    expect(container.querySelector('[data-scope-menu-part="menu"]')).not.toBeNull();
  });

  it("switching filters into a NEW key's degraded fetch does NOT leak the previous key's rows (F5)", async () => {
    const { calls } = stubBrowseFetch((filter) => {
      if (filter === "involves") return okPayload([row({ title: "Involved's own row" })]);
      // Created's FIRST-EVER fetch degrades — it never had a success of its
      // own to fall back on. Under the old (unkeyed) last-good bug,
      // Involved's row (the last ANY-key success) would leak through under
      // Created's pressed button instead of the table going empty.
      return { rows: [], total: 0, viewer: "octo", remote: { status: "rate-limited" } };
    });
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Involved's own row")).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    await waitFor(() => expect(screen.getByRole("status")).toBeDefined());
    expect(calls).toHaveLength(2);
    expect(screen.queryByText("Involved's own row")).toBeNull();
  });

  it("with no signed-in viewer, the court column and Waiting-on-you disable rather than crash", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    renderBrowser(null);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const waitingOnYou = screen.getByRole("button", { name: "Waiting on you" });
    expect(waitingOnYou).toHaveProperty("disabled", true);
  });

  it("an open-tab row reuses the header's full-fidelity court verdict instead of disagreeing with it (item 6)", async () => {
    // The exact live-confirmed scenario (final-batch review, item 6): a PR
    // whose latest review is a STALE changes-requested — thread-blind, that
    // reads as R6 ("pushed after ... requested changes", reviewers' court).
    // But there's ALSO a real unresolved thread awaiting the author (R5,
    // author's court) — a rule that can only fire with real thread data,
    // which `browseCourt.ts`'s adapter never has. Two different verdicts
    // for the SAME PR would show up on screen (the header vs. this row)
    // without the fix.
    const openTabRef = testRef(7);
    stubBrowseFetch(() =>
      okPayload([
        row({
          ...openTabRef,
          title: "Open tab PR",
          latestReviews: [
            {
              author: "reviewer1",
              state: "CHANGES_REQUESTED",
              submittedAt: "2026-08-01T00:00:00Z",
            },
          ],
          lastCommitAt: "2026-08-05T00:00:00Z", // after the review — stale
        }),
        row({
          number: 8,
          title: "Not a tab PR",
          latestReviews: [
            {
              author: "reviewer1",
              state: "CHANGES_REQUESTED",
              submittedAt: "2026-08-01T00:00:00Z",
            },
          ],
          lastCommitAt: "2026-08-05T00:00:00Z",
        }),
      ]),
    );
    resetUi({ pr: null, tabs: [openTabRef] });
    const { client } = renderBrowser();

    const baseSession = makeSession();
    client.setQueryData(sessionKey(openTabRef), {
      ...baseSession,
      pr: {
        ...baseSession.pr,
        number: 7,
        review: makeReviewState({
          reviewers: [
            makeReviewer({
              state: "CHANGES_REQUESTED",
              stale: true,
              submittedAt: "2026-08-01T00:00:00Z",
            }),
          ],
        }),
      },
    });
    client.setQueryData(
      reviewKey(openTabRef),
      makeReview({
        threads: [makeThread({ comments: [makeComment({ author: "alice", body: "please fix" })] })],
      }),
    );

    await waitFor(() => expect(screen.getByText("Open tab PR")).toBeDefined());
    const openTabDot = screen
      .getByText("Open tab PR")
      .closest("tr")
      ?.querySelector('[data-browse-part="court-dot"]');
    const otherDot = screen
      .getByText("Not a tab PR")
      .closest("tr")
      ?.querySelector('[data-browse-part="court-dot"]');

    // The open tab: full-fidelity R5 (thread data available), never
    // presented as thread-blind.
    await waitFor(() => {
      expect(openTabDot?.getAttribute("aria-label")).toContain("unresolved thread");
    });
    expect(openTabDot?.getAttribute("aria-label")).not.toContain("without thread data");

    // The row with no cached session/review: the best `browseCourt.ts` can
    // do (R6, thread-blind) — and its tooltip says so honestly.
    expect(otherDot?.getAttribute("aria-label")).toContain("requested changes");
    expect(otherDot?.getAttribute("aria-label")).toContain("without thread data");
  });

  it("the Recently closed toggle changes the fetch key (state=closed, recentlyClosed=1)", async () => {
    const { calls } = stubBrowseFetch((filter) =>
      okPayload([row({ title: filter === "involves" ? "Open one" : "n/a" })]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Open one")).toBeDefined());
    expect(calls).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Recently closed" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    const url = new URL(calls[1]!, "http://localhost");
    expect(url.searchParams.get("state")).toBe("closed");
    expect(url.searchParams.get("recentlyClosed")).toBe("1");
  });

  it("a recently-closed row carries a merged/closed badge, not just an open one left bare (F15)", async () => {
    stubBrowseFetch(() =>
      okPayload([
        row({ number: 1, title: "Merged one", state: "MERGED", mergedAt: "2026-08-30T00:00:00Z" }),
        row({ number: 2, title: "Closed one", state: "CLOSED", closedAt: "2026-08-30T00:00:00Z" }),
        row({ number: 3, title: "Open one", state: "OPEN" }),
      ]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Merged one")).toBeDefined());

    const mergedRow = screen.getByText("Merged one").closest("tr");
    const closedRow = screen.getByText("Closed one").closest("tr");
    const openRow = screen.getByText("Open one").closest("tr");
    expect(mergedRow?.textContent).toContain("merged");
    expect(closedRow?.textContent).toContain("closed");
    // An OPEN row gets no lifecycle badge at all — nothing to say.
    expect(openRow?.querySelector("[data-state]")).toBeNull();
  });

  it("a merged/closed row's court dot renders nobody's court, and never as yours (coverage gap)", async () => {
    // `deriveCourtForRow`'s `nobody` side (R1 merged, R2 closed) had 12 pure
    // `deriveCourt`/`deriveCourtForRow` unit tests but ZERO coverage of the
    // actual wiring into this component — a mutation that broke the
    // side/dot styling specifically for merged/closed rows (as opposed to
    // the author/reviewers sides other tests here DO exercise) could have
    // shipped unnoticed.
    stubBrowseFetch(() =>
      okPayload([
        row({
          number: 1,
          title: "Merged one",
          author: "octo", // the viewer — proves `yours` stays false regardless
          state: "MERGED",
          mergedAt: "2026-08-30T00:00:00Z",
          mergedByLogin: "carol",
        }),
        row({ number: 2, title: "Closed one", state: "CLOSED", closedAt: "2026-08-30T00:00:00Z" }),
      ]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Merged one")).toBeDefined());

    const mergedDot = screen
      .getByText("Merged one")
      .closest("tr")
      ?.querySelector('[data-browse-part="court-dot"]');
    const closedDot = screen
      .getByText("Closed one")
      .closest("tr")
      ?.querySelector('[data-browse-part="court-dot"]');

    expect(mergedDot?.getAttribute("data-side")).toBe("nobody");
    expect(mergedDot?.hasAttribute("data-yours")).toBe(false);
    expect(mergedDot?.getAttribute("aria-label")).toContain("Merged by carol");

    expect(closedDot?.getAttribute("data-side")).toBe("nobody");
    expect(closedDot?.hasAttribute("data-yours")).toBe(false);
    expect(closedDot?.getAttribute("aria-label")).toContain("Closed");

    // "Waiting on you" must never match a nobody's-court row, even though
    // the viewer is literally the merged PR's own author.
    fireEvent.click(screen.getByRole("button", { name: "Waiting on you" }));
    await waitFor(() => expect(screen.queryByText("Merged one")).toBeNull());
    expect(screen.queryByText("Closed one")).toBeNull();
  });

  it("load more fetches the next page with the cursor and appends its rows", async () => {
    // Both the initial fetch AND the imperative "load more" fetch land on
    // `/api/lists/browse` — distinguished here by `after=`, since `answerFor`
    // only sees `filter=`.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          const after = url.searchParams.get("after");
          const payload: FoundRows =
            after === "CURSOR2"
              ? {
                  rows: [row({ number: 2, title: "Page two" })],
                  total: 2,
                  remote: { status: "ok" },
                }
              : {
                  rows: [row({ number: 1, title: "Page one" })],
                  total: 2,
                  cursor: "CURSOR2",
                  remote: { status: "ok" },
                };
          return Promise.resolve(new Response(JSON.stringify(payload)));
        }),
      ),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Page one")).toBeDefined());
    expect(screen.getByText(/Showing the 1 most recently updated of 2 open PRs/)).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "load more" }));
    await waitFor(() => expect(screen.getByText("Page two")).toBeDefined());
    expect(screen.getByText("Page one")).toBeDefined();
  });

  it("the Unresolved refinement adds unresolved=1 only once BOTH it and the Created filter are active", async () => {
    const { calls } = stubBrowseFetch(() => okPayload([row({ author: "octo" })]));
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(new URL(calls[0]!, "http://localhost").searchParams.get("unresolved")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    const unresolvedButton = screen.getByRole("button", { name: "Unresolved" });
    expect(unresolvedButton).toHaveProperty("disabled", false);

    fireEvent.click(unresolvedButton);
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(new URL(calls[2]!, "http://localhost").searchParams.get("unresolved")).toBe("1");
  });

  it("a degraded fetch pauses the background refresh even past the 60s interval", async () => {
    vi.useFakeTimers();
    try {
      const { calls } = stubBrowseFetch(() => ({
        rows: [],
        total: 0,
        viewer: "octo",
        remote: { status: "rate-limited", resetAt: "2099-01-01T00:00:00Z" },
      }));
      renderBrowser();
      // Under fake timers, `waitFor`'s own real-timer polling can't be used
      // to await the initial fetch — flush the pending microtasks instead.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(calls).toHaveLength(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      // The finder keeps priority: a fetch that itself came back rate-limited
      // must not be retried on the ordinary 60s cadence.
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// `Tooltip` (components/Tooltip.tsx) wraps a DISABLED trigger in an extra
// `<span>` (a disabled element can't reliably receive the hover/focus
// events a tooltip needs in every browser) and clones the ENABLED trigger
// directly otherwise — two different element shapes at the same JSX
// position, so React unmounts and remounts a fresh DOM node every time this
// button's `disabled` flips. A reference captured before the click is that
// OLD, now-detached node; every check in the describe below re-queries by
// role instead of reusing one.
const refreshButton = (): HTMLElement => screen.getByRole("button", { name: /^Refresh/ });

describe("PrBrowser toolbar refresh icon", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => vi.unstubAllGlobals());

  it("spins only for a user-initiated refresh, never for a background poll", async () => {
    // The FIRST call (the mount's own fetch) resolves normally; the
    // SECOND — the background poll's own refetch, triggered below — is
    // held open with a deferred promise, so its in-flight window is
    // actually observable instead of skipped past by an `await` that only
    // checks once it has already settled (the bug this test used to have:
    // asserting after `client.refetchQueries(...)` resolved passed even
    // with the icon wired to spin on bare `browse.isFetching`, since by
    // then `isFetching` was already back to false again).
    let resolveBackground: ((value: Response) => void) | undefined;
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          calls += 1;
          if (calls === 1) return Promise.resolve(new Response(JSON.stringify(okPayload([row()]))));
          return new Promise<Response>((resolve) => {
            resolveBackground = resolve;
          });
        }),
      ),
    );
    const { client } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    expect(refreshButton().hasAttribute("data-spinning")).toBe(false);

    // A background refetch of the same key (no click on this button) is
    // exactly what the design's poll does every N seconds — it must not
    // animate chrome the user never asked to move, including WHILE its own
    // fetch is genuinely in flight, not just once it has already settled.
    const backgroundRefetch = client.refetchQueries({ queryKey: browsePrefix() });
    await waitFor(() => expect(calls).toBe(2)); // the poll's fetch actually dispatched, and hanging
    expect(refreshButton().hasAttribute("data-spinning")).toBe(false);
    expect(refreshButton().getAttribute("aria-label")).toBe("Refresh");

    resolveBackground?.(new Response(JSON.stringify(okPayload([row()]))));
    await act(() => backgroundRefetch);
    // `refetchQueries()`'s own promise resolving is not quite the same
    // instant its subscribers (this component's `useQuery`) have re-rendered
    // off the settled state — react-query batches that notification — so
    // `disabled` (tied to `browse.isFetching`) needs its own `waitFor`
    // rather than being assumed synchronous with the promise above.
    await waitFor(() => expect(refreshButton().hasAttribute("disabled")).toBe(false));
    expect(refreshButton().hasAttribute("data-spinning")).toBe(false);

    // Hang the next fetch so the click's OWN refetch is observably in
    // flight — this is the case the icon should visibly spin for.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    fireEvent.click(refreshButton());
    await waitFor(() => expect(refreshButton().hasAttribute("data-spinning")).toBe(true));
    expect(refreshButton().getAttribute("aria-label")).toBe("Refreshing…");
  });

  it("stops spinning once the user-initiated refresh settles", async () => {
    let resolveSecond: ((value: Response) => void) | undefined;
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          calls += 1;
          if (calls === 1) return Promise.resolve(new Response(JSON.stringify(okPayload([row()]))));
          return new Promise<Response>((resolve) => {
            resolveSecond = resolve;
          });
        }),
      ),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    fireEvent.click(refreshButton());
    await waitFor(() => expect(refreshButton().hasAttribute("data-spinning")).toBe(true));

    resolveSecond?.(new Response(JSON.stringify(okPayload([row()]))));
    await waitFor(() => expect(refreshButton().hasAttribute("data-spinning")).toBe(false));
  });

  it("spins while a filter change loads, and stops once its rows land", async () => {
    let resolveFiltered: ((value: Response) => void) | undefined;
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          calls += 1;
          if (calls === 1) return Promise.resolve(new Response(JSON.stringify(okPayload([row()]))));
          return new Promise<Response>((resolve) => {
            resolveFiltered = resolve;
          });
        }),
      ),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(refreshButton().hasAttribute("data-spinning")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Recently closed" }));
    await waitFor(() => expect(refreshButton().hasAttribute("data-spinning")).toBe(true));
    expect(refreshButton().getAttribute("aria-label")).toBe("Refreshing…");

    resolveFiltered?.(new Response(JSON.stringify(okPayload([row({ title: "Closed one" })]))));
    await waitFor(() => expect(screen.getByText("Closed one")).toBeDefined());
    expect(refreshButton().hasAttribute("data-spinning")).toBe(false);
  });

  describe("stack chip and grouping (task 5)", () => {
    it("a stacked row shows the Stack #n · p/s chip", async () => {
      stubBrowseFetch(() =>
        okPayload([
          row({
            title: "Layer two",
            stack: { key: "S131", number: 131, size: 2, position: 2, baseRefName: "main" },
          }),
        ]),
      );
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Layer two")).toBeDefined());
      expect(screen.getByText("Stack #131 · 2/2")).toBeDefined();
    });

    it("a row with no stack shows no stack chip", async () => {
      stubBrowseFetch(() => okPayload([row({ title: "Not stacked" })]));
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Not stacked")).toBeDefined());
      expect(screen.queryByText(/^Stack #/)).toBeNull();
    });

    it("rows sharing a stack key render adjacent as one card, top layer first, anchored at the first member's index", async () => {
      // Fetch/sort order (updated desc): B (newest), X (no stack), A
      // (oldest) — the group must still land ADJACENT, TOP layer first so
      // the layers read down to the base branch, anchored where B (the
      // first member encountered) sits.
      const rowB = row({
        number: 2,
        title: "Row B",
        updatedAt: "2026-08-30T00:00:00Z",
        stack: { key: "S131", number: 131, size: 2, position: 2, baseRefName: "main" },
      });
      const rowX = row({
        number: 3,
        title: "Row X",
        updatedAt: "2026-08-20T00:00:00Z",
      });
      const rowA = row({
        number: 1,
        title: "Row A",
        updatedAt: "2026-08-10T00:00:00Z",
        stack: { key: "S131", number: 131, size: 2, position: 1, baseRefName: "main" },
      });
      stubBrowseFetch(() => okPayload([rowB, rowX, rowA]));
      const { container } = renderBrowser();
      await waitFor(() => expect(screen.getByText("Row A")).toBeDefined());

      const titles = [...container.querySelectorAll('[data-browse-part="title-text"]')].map(
        (el) => el.textContent,
      );
      expect(titles).toEqual(["Row B", "Row A", "Row X"]);

      const header = container.querySelector('[data-browse-part="stack-header"]');
      expect(header).not.toBeNull();
      // The header's first cell (Court's slot) is empty and its label lives
      // in the SECOND cell, spanning the rest, so the card's left edge is
      // every row's first cell.
      const headerCells = header ? [...header.querySelectorAll("td")] : [];
      expect(headerCells).toHaveLength(2);
      expect(headerCells[0]?.textContent).toBe("");
      expect(headerCells[1]?.textContent).toBe("Stack #1312 layersOpen all as group");
      expect(headerCells[1]).toHaveProperty("colSpan", 12);
      // The header sits right before its group's top layer (Row B).
      expect(header?.nextElementSibling?.textContent).toContain("Row B");

      // The footer closes the card right after the bottom layer (Row A) and
      // names the base branch the stack lands on.
      const footer = container.querySelector('[data-browse-part="stack-footer"]');
      expect(footer?.previousElementSibling?.textContent).toContain("Row A");
      expect(footer?.textContent).toBe("lands on main");

      // Each member row carries the member attribute and a layer badge naming
      // its own position; the per-row stack chip is gone inside the card.
      const memberRows = [...container.querySelectorAll("[data-stack-member]")];
      expect(memberRows).toHaveLength(2);
      const rowATitleInner = screen.getByText("Row A").closest('[data-browse-part="title-inner"]');
      const rowBTitleInner = screen.getByText("Row B").closest('[data-browse-part="title-inner"]');
      expect(rowATitleInner?.closest("tr")?.hasAttribute("data-stack-member")).toBe(true);
      expect(rowATitleInner?.querySelector('[data-browse-part="stack-layer"]')?.textContent).toBe(
        "1",
      );
      expect(rowBTitleInner?.closest("tr")?.hasAttribute("data-stack-member")).toBe(true);
      expect(screen.getByLabelText("Layer 2")).toBeDefined();
      expect(screen.queryByText(/^Stack #131 · /)).toBeNull();

      // Row X isn't stacked at all, so it gets neither treatment.
      const rowXTitleInner = screen.getByText("Row X").closest('[data-browse-part="title-inner"]');
      expect(rowXTitleInner?.closest("tr")?.hasAttribute("data-stack-member")).toBe(false);
      expect(rowXTitleInner?.textContent?.startsWith("Row X")).toBe(true);
    });

    it("shows combined diff size on the stack header and sorts layers inside stacks by the active sort", async () => {
      const smallLayer = row({
        number: 1,
        title: "Small layer",
        updatedAt: "2026-08-10T00:00:00Z",
        additions: 20,
        deletions: 5,
        changedFiles: 2,
        stack: { key: "S131", number: 131, size: 2, position: 2, baseRefName: "main" },
      });
      const bigLayer = row({
        number: 2,
        title: "Big layer",
        updatedAt: "2026-08-30T00:00:00Z",
        additions: 300,
        deletions: 50,
        changedFiles: 8,
        stack: { key: "S131", number: 131, size: 2, position: 1, baseRefName: "main" },
      });
      stubBrowseFetch(() => okPayload([smallLayer, bigLayer]));
      const { container } = renderBrowser();
      await waitFor(() => expect(screen.getByText("Big layer")).toBeDefined());

      // Default sort is Updated desc: Big layer (Aug 30) sorts ahead of Small layer (Aug 10)
      // even though Big layer is position 1 and Small layer is position 2.
      const titlesDesc = [...container.querySelectorAll('[data-browse-part="title-text"]')].map(
        (el) => el.textContent,
      );
      expect(titlesDesc).toEqual(["Big layer", "Small layer"]);

      // Stack header displays the combined diff size (+320 −55, 10f, M).
      const header = container.querySelector('[data-browse-part="stack-header"]');
      const headerSize = header?.querySelector("[data-diff-size]");
      expect(headerSize?.getAttribute("aria-label")).toBe(
        "320 additions, 55 deletions, 10 files, Medium diff",
      );

      // Flipping direction to asc reverses the order INSIDE the stack too.
      fireEvent.click(screen.getByRole("button", { name: /Sort: Updated/ }));
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Ascending" }));
      const titlesAsc = [...container.querySelectorAll('[data-browse-part="title-text"]')].map(
        (el) => el.textContent,
      );
      expect(titlesAsc).toEqual(["Small layer", "Big layer"]);
    });

    it("Open all as group opens all stack group rows and creates a tab group", async () => {
      const rowA = row({
        title: "Row A",
        number: 101,
        stack: { key: "S131", number: 131, size: 2, position: 1, baseRefName: "main" },
      });
      const rowB = row({
        title: "Row B",
        number: 102,
        stack: { key: "S131", number: 131, size: 2, position: 2, baseRefName: "main" },
      });
      stubBrowseFetch(() => okPayload([rowA, rowB]));
      const { container } = renderBrowser();
      await waitFor(() => expect(screen.getByText("Row A")).toBeDefined());

      const header = container.querySelector('[data-browse-part="stack-header"]');
      const openAllBtn = header?.querySelector<HTMLButtonElement>(
        '[data-browse-part="open-all-group-btn"]',
      );
      expect(openAllBtn).not.toBeNull();
      fireEvent.click(openAllBtn!);

      expect(useUi.getState().tabGroups).toHaveLength(1);
      expect(useUi.getState().tabGroups[0]?.name).toBe("Stack #131");
      expect(useUi.getState().tabs).toHaveLength(2);
    });

    it("header, members and footer form one contiguous card: every member carries the block attribute and the footer closes it", async () => {
      const rowB = row({
        number: 2,
        title: "Row B",
        updatedAt: "2026-08-30T00:00:00Z",
        stack: { key: "S131", number: 131, size: 2, position: 2, baseRefName: "main" },
      });
      const rowA = row({
        number: 1,
        title: "Row A",
        updatedAt: "2026-08-10T00:00:00Z",
        stack: { key: "S131", number: 131, size: 2, position: 1, baseRefName: "main" },
      });
      stubBrowseFetch(() => okPayload([rowB, rowA]));
      const { container } = renderBrowser();
      await waitFor(() => expect(screen.getByText("Row A")).toBeDefined());

      const header = container.querySelector('[data-browse-part="stack-header"]');
      expect(header).not.toBeNull();

      const rowATr = screen.getByText("Row A").closest("tr");
      const rowBTr = screen.getByText("Row B").closest("tr");
      // Header, then Row B (top layer), Row A (bottom layer), then the footer.
      expect(header?.nextElementSibling).toBe(rowBTr);
      expect(rowBTr?.nextElementSibling).toBe(rowATr);
      expect(rowATr?.nextElementSibling?.getAttribute("data-browse-part")).toBe("stack-footer");
      expect(rowATr?.hasAttribute("data-stack-member")).toBe(true);
      expect(rowBTr?.hasAttribute("data-stack-member")).toBe(true);
    });

    it("a lone visible stack row (no header) carries none of the block attributes", async () => {
      stubBrowseFetch(() =>
        okPayload([
          row({
            title: "Lone layer",
            stack: { key: "S131", number: 131, size: 3, position: 2, baseRefName: "main" },
          }),
        ]),
      );
      const { container } = renderBrowser();
      await waitFor(() => expect(screen.getByText("Lone layer")).toBeDefined());
      const tr = screen.getByText("Lone layer").closest("tr");
      expect(tr?.hasAttribute("data-stack-member")).toBe(false);
      expect(container.querySelector('[data-browse-part="stack-header"]')).toBeNull();
      expect(container.querySelector('[data-browse-part="stack-footer"]')).toBeNull();
    });

    it("a stack with only one VISIBLE row shows the chip but no header", async () => {
      stubBrowseFetch(() =>
        okPayload([
          row({
            title: "Lone layer",
            stack: { key: "S131", number: 131, size: 3, position: 2, baseRefName: "main" },
          }),
        ]),
      );
      const { container } = renderBrowser();
      await waitFor(() => expect(screen.getByText("Lone layer")).toBeDefined());
      expect(screen.getByText("Stack #131 · 2/3")).toBeDefined();
      expect(container.querySelector('[data-browse-part="stack-header"]')).toBeNull();
      // No header to nest under, so no member indentation/prefix either —
      // only a >1-visible-member group gets the SessionsMenu-style nesting.
      expect(container.querySelector("[data-stack-member]")).toBeNull();
      const titleInner = screen.getByText("Lone layer").closest('[data-browse-part="title-inner"]');
      expect(titleInner?.textContent?.startsWith("Lone layer")).toBe(true);
    });

    it("keyboard nav (j) walks rows in DISPLAY order, not fetch/sort order", async () => {
      const rowB = row({
        number: 2,
        title: "Row B",
        updatedAt: "2026-08-30T00:00:00Z",
        stack: { key: "S131", number: 131, size: 2, position: 2, baseRefName: "main" },
      });
      const rowX = row({
        number: 3,
        title: "Row X",
        updatedAt: "2026-08-20T00:00:00Z",
      });
      const rowA = row({
        number: 1,
        title: "Row A",
        updatedAt: "2026-08-10T00:00:00Z",
        stack: { key: "S131", number: 131, size: 2, position: 1, baseRefName: "main" },
      });
      stubBrowseFetch(() => okPayload([rowB, rowX, rowA]));
      const { container } = renderBrowser();
      await waitFor(() => expect(screen.getByText("Row A")).toBeDefined());

      const activeTitle = (): string | null | undefined =>
        container.querySelector('tr[data-browse-row][data-active] [data-browse-part="title-text"]')
          ?.textContent;
      // Display order is B, A, X (the stack card lists its top layer first;
      // see the grouping test above) — the keyboard cursor defaults to row 0
      // (B), then walks A, then X.
      expect(activeTitle()).toBe("Row B");
      fireEvent.keyDown(document.activeElement!, { key: "j" });
      expect(activeTitle()).toBe("Row A");
      fireEvent.keyDown(document.activeElement!, { key: "j" });
      expect(activeTitle()).toBe("Row X");

      // A CLICK sets `activeKey` directly (bypassing the j/k step counter),
      // so this specifically pins that `rowKeys` (what a later render looks
      // that key back up in) is built from `displayRows`, not `sorted`: Row
      // X sits at sort-order index 1 but display-order index 2 — clicking
      // it must highlight Row X itself, not whatever else sits at
      // sort-order index 1 (Row B).
      const rowXTr = screen.getByText("Row X").closest("tr");
      fireEvent.click(rowXTr!, { metaKey: true }); // metaKey: background-open, stays on the dashboard
      expect(activeTitle()).toBe("Row X");
    });

    it("renders a clear Open session badge and data-open-tab on rows that are already open in a session", async () => {
      const openRef: PrRefPayload = testRef(1);
      resetUi({
        pr: null,
        tabs: [openRef],
      });
      stubBrowseFetch(() =>
        okPayload([row({ number: 1, title: "Open PR" }), row({ number: 2, title: "Other PR" })]),
      );
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Open PR")).toBeDefined());

      const openTr = screen.getByText("Open PR").closest("tr");
      expect(openTr?.hasAttribute("data-open-tab")).toBe(true);
      expect(
        openTr?.querySelector('[data-browse-part="open-session-chip"]')?.textContent,
      ).toContain("Open");

      const otherTr = screen.getByText("Other PR").closest("tr");
      expect(otherTr?.hasAttribute("data-open-tab")).toBe(false);
      expect(otherTr?.querySelector('[data-browse-part="open-session-chip"]')).toBeNull();
    });

    it("allows adding a PR to a group or creating a new group from the row actions menu without navigating away", async () => {
      resetUi({
        pr: null,
        tabs: [],
        tabGroups: [
          {
            id: "group-1",
            name: "Core Features",
            color: "teal",
            keys: [],
          },
        ],
      });
      stubBrowseFetch(() => okPayload([row({ number: 1, title: "Feature PR" })]));
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Feature PR")).toBeDefined());

      // Open ⋯ menu on row
      const actionsMenuBtn = screen.getByRole("button", { name: "Actions for octo/purr#1" });
      fireEvent.click(actionsMenuBtn);

      const addToGroupItem = await screen.findByRole("menuitem", { name: "Core Features" });
      expect(addToGroupItem.querySelector('[data-group-color="teal"]')).not.toBeNull();

      fireEvent.click(addToGroupItem);

      // Verify PR was added to tabs in background and added to group
      const state = useUi.getState();
      expect(state.pr).toBeNull(); // Still on browse view, not navigated away!
      expect(state.tabs).toHaveLength(1);
      expect(state.tabs[0]?.number).toBe(1);
      expect(state.tabGroups[0]?.keys).toContain("L1");
    });
  });
});

describe("PrBrowser All filter, grouped controls and menus", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => vi.unstubAllGlobals());

  it("All button is disabled at global scope with tooltip and enabled under repo scope", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    setLandingScope(ALL_SCOPE);
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const allBtn = screen.getByRole("button", { name: "All" });
    expect(allBtn).toHaveProperty("disabled", true);

    // Switch to repo scope
    act(() => setLandingScope(repoScope("octo/purr")));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "All" })).toHaveProperty("disabled", false);
    });
  });

  it("shows needs-scope message and toggles scope menu when All is selected at global scope", async () => {
    stubBrowseFetch(() => ({
      rows: [],
      total: 0,
      viewer: "octo",
      remote: { status: "skipped", code: "needs-scope" },
    }));
    persistGlobal({ browseFilter: "all" });
    setLandingScope(ALL_SCOPE);
    renderBrowser();

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Pick an org or repo to see all PRs." }),
      ).toBeDefined(),
    );

    const link = screen.getByRole("button", { name: "Pick an org or repo to see all PRs." });
    expect(link.getAttribute("data-scope-menu-part")).toBe("trigger");

    // Clicking it opens the scope menu; closing it returns focus to the link.
    fireEvent.click(link);
    const menu = await screen.findByRole("list", { name: "Choose a scope" });
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("list", { name: "Choose a scope" })).toBeNull());
    expect(document.activeElement).toBe(link);

    // Opened from the link, closed from the toolbar's stand-in, reopened from
    // the stand-in: closing now returns focus to the stand-in, not the link.
    const standIn = screen.getByRole("button", { name: "Search in a repo or owner" });
    fireEvent.click(link);
    await screen.findByRole("list", { name: "Choose a scope" });
    fireEvent.click(standIn);
    await waitFor(() => expect(screen.queryByRole("list", { name: "Choose a scope" })).toBeNull());
    fireEvent.click(standIn);
    const reopened = await screen.findByRole("list", { name: "Choose a scope" });
    fireEvent.keyDown(reopened, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("list", { name: "Choose a scope" })).toBeNull());
    expect(document.activeElement).toBe(standIn);
  });

  it("filters rows using the single-select Review segmented group", async () => {
    const approvedRow = row({
      number: 1,
      title: "Approved PR",
      latestReviews: [{ author: "alice", state: "APPROVED", submittedAt: "2026-08-01T00:00:00Z" }],
    });
    const changesRow = row({
      number: 2,
      title: "Needs changes PR",
      latestReviews: [
        { author: "alice", state: "CHANGES_REQUESTED", submittedAt: "2026-08-01T00:00:00Z" },
      ],
    });
    stubBrowseFetch(() => okPayload([approvedRow, changesRow]));
    renderBrowser();

    await waitFor(() => {
      expect(screen.getByText("Approved PR")).toBeDefined();
      expect(screen.getByText("Needs changes PR")).toBeDefined();
    });

    const anyBtn = screen.getByRole("button", { name: "Any" });
    const approvedBtn = screen.getByRole("button", { name: "Approved" });
    const changesBtn = screen.getByRole("button", { name: "Changes requested" });

    expect(anyBtn.getAttribute("aria-pressed")).toBe("true");
    expect(approvedBtn.getAttribute("aria-pressed")).toBe("false");

    // Click Approved -> only Approved PR visible
    fireEvent.click(approvedBtn);
    expect(approvedBtn.getAttribute("aria-pressed")).toBe("true");
    expect(anyBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("Approved PR")).toBeDefined();
    expect(screen.queryByText("Needs changes PR")).toBeNull();

    // Click Changes requested -> only Needs changes PR visible
    fireEvent.click(changesBtn);
    expect(changesBtn.getAttribute("aria-pressed")).toBe("true");
    expect(approvedBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByText("Approved PR")).toBeNull();
    expect(screen.getByText("Needs changes PR")).toBeDefined();
  });

  it("renders capped-results notice under refine row with correct wording for sort, state, and scope", async () => {
    stubBrowseFetch(() => okPayload([row()], 5));
    setLandingScope(repoScope("octo/purr"));
    renderBrowser();

    await waitFor(() => {
      expect(
        screen.getByText(
          /Showing the 1 most recently updated of 5 open PRs in octo\/purr — add a filter to narrow the list\./,
        ),
      ).toBeDefined();
    });

    // Flip to created sort via Sort menu
    const sortBtn = screen.getByRole("button", { name: /Sort: Updated/ });
    fireEvent.click(sortBtn);
    const createdItem = await screen.findByRole("menuitemradio", { name: "Created" });
    fireEvent.click(createdItem);

    await waitFor(() => {
      expect(
        screen.getByText(
          /Showing the 1 newest of 5 open PRs in octo\/purr — add a filter to narrow the list\./,
        ),
      ).toBeDefined();
    });

    // Flip to Recently closed
    const closedBtn = screen.getByRole("button", { name: "Recently closed" });
    fireEvent.click(closedBtn);

    await waitFor(() => {
      expect(
        screen.getByText(
          /Showing the 1 newest of 5 recently closed PRs in octo\/purr — add a filter to narrow the list\./,
        ),
      ).toBeDefined();
    });
  });

  it("drives sort and stale threshold via purr menus", async () => {
    stubBrowseFetch(() => okPayload([row()]));
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    // Sort trigger lives in toolbar-right alongside the refresh button
    const toolbarRight = container.querySelector('[data-browse-part="toolbar-right"]');
    expect(toolbarRight?.querySelector('[data-browse-part="sort-trigger"]')).not.toBeNull();

    // Sort trigger
    const sortTrigger = screen.getByRole("button", { name: "Sort: Updated, descending" });
    fireEvent.click(sortTrigger);

    const fieldGroup = await screen.findByRole("group", { name: "Sort field" });
    expect(fieldGroup).toBeDefined();
    const dirGroup = screen.getByRole("group", { name: "Sort direction" });
    expect(dirGroup).toBeDefined();

    // Change to Ascending
    const ascItem = screen.getByRole("menuitemradio", { name: "Ascending" });
    fireEvent.click(ascItem);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Sort: Updated, ascending" })).toBeDefined();
    });

    // Stale toggle and attached threshold menu
    expect(screen.queryByRole("button", { name: "Stale threshold" })).toBeNull();
    const staleToggle = screen.getByRole("button", { name: "Stale" });
    fireEvent.click(staleToggle);

    const staleTrigger = await screen.findByRole("button", { name: "Stale threshold" });
    expect(staleTrigger.textContent).toContain("7d");

    fireEvent.click(staleTrigger);
    const staleOption = await screen.findByRole("menuitemradio", { name: "3d" });
    fireEvent.click(staleOption);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Stale threshold" }).textContent).toContain("3d");
    });
  });

  it("keys pressed inside the Sort menu stay in the menu (no row cursor move, no row open)", async () => {
    stubBrowseFetch(() =>
      okPayload([row({ number: 1, title: "First" }), row({ number: 2, title: "Second" })]),
    );
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Second")).toBeDefined());
    const activeTitle = (): string | null | undefined =>
      container.querySelector("tr[data-active]")?.textContent;
    const before = activeTitle();

    fireEvent.click(screen.getByRole("button", { name: /Sort: Updated/ }));
    const created = await screen.findByRole("menuitemradio", { name: "Created" });
    fireEvent.keyDown(created, { key: "ArrowDown" });
    expect(activeTitle()).toBe(before);
    fireEvent.keyDown(created, { key: "Enter" });
    expect(useUi.getState().pr).toBeNull();
  });

  it("clicking involvement buttons picks Reviewed by me, and All enables only when a scope is chosen", async () => {
    const { calls } = stubBrowseFetch(() => okPayload([row()]));
    setLandingScope(ALL_SCOPE);
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Reviewed by me" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Reviewed by me" }).getAttribute("aria-pressed"),
      ).toBe("true"),
    );

    const allButton = screen.getByRole("button", { name: "All" });
    expect(allButton).toHaveProperty("disabled", true);
    const fetchesBefore = calls.length;
    fireEvent.click(allButton);
    expect(allButton.getAttribute("aria-pressed")).toBe("false");
    expect(calls.length).toBe(fetchesBefore);

    act(() => setLandingScope(repoScope("octo/purr")));
    expect(screen.getByRole("button", { name: "All" })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true"),
    );
  });

  it("an empty All list says which pull requests are missing", async () => {
    stubBrowseFetch(() => okPayload([]));
    persistGlobal({ browseFilter: "all" });
    setLandingScope(repoScope("octo/purr"));
    renderBrowser();
    await waitFor(() =>
      expect(screen.getByText("No open pull requests in octo/purr.")).toBeDefined(),
    );
  });
});

describe("PrBrowser author filter and remote typed search", () => {
  beforeEach(() => {
    resetUi({ pr: null, tabs: [] });
    persistGlobal({
      browseFilter: "involves",
      browseAuthors: [],
      browseState: "open",
      browseSortField: "updated",
      browseSortDirection: "desc",
      browseGroupByRepo: false,
      browseRefinements: [],
      browseReview: "any",
      browseStaleDays: 7,
    });
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("suggests authors from the unfiltered view even after picking an author, filters by typed text, offers 'Use …' only for valid logins, supports multi-select, Anyone/× clear (restoring focus), persists, and clears on scope change without a stale-author fetch", async () => {
    const allRows = [
      row({ number: 1, author: "alice", title: "Alice one" }),
      row({ number: 2, author: "alice", title: "Alice two" }),
      row({ number: 3, author: "bob", title: "Bob one" }),
    ];
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          calls.push(path);
          const authorsParam = url.searchParams.get("authors");
          const selected = authorsParam ? authorsParam.split(",") : [];
          const matching =
            selected.length === 0
              ? allRows
              : allRows.filter((r) => r.author && selected.includes(r.author));
          return Promise.resolve(new Response(JSON.stringify(okPayload(matching))));
        }),
      ),
    );

    setLandingScope(repoScope("octo/purr"));
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Alice one")).toBeDefined());

    const trigger = screen.getByRole("button", { name: /^Author:/ });
    expect(trigger.textContent).toBe("Author: anyone");
    expect(trigger.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(trigger);
    const aliceItem = await screen.findByRole("menuitemcheckbox", { name: /alice/ });
    const bobItem = screen.getByRole("menuitemcheckbox", { name: /bob/ });
    expect(aliceItem.textContent).toContain("2 PRs here");
    expect(bobItem.textContent).toContain("1 PR here");

    // Typed filter narrows suggestions and offers "Use …" only for valid unlisted logins:
    const authorInput = screen.getByLabelText("Filter or type a GitHub username");
    fireEvent.change(authorInput, { target: { value: "ali" } });
    expect(screen.queryByRole("menuitemcheckbox", { name: /bob/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: /Use “ali”/ }).textContent).toContain(
      "any GitHub user",
    );

    // Invalid login does NOT offer "Use …":
    fireEvent.change(authorInput, { target: { value: "-invalid--login" } });
    expect(screen.queryByRole("menuitem", { name: /Use “/ })).toBeNull();

    // Clear filter input and select alice:
    fireEvent.change(authorInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /alice/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe("Author: alice"),
    );
    await waitFor(() => expect(screen.queryByText("Bob one")).toBeNull());
    // Even though the current table rows only have alice's PRs now, bob is STILL
    // suggested from the passive unfiltered browse query with "1 PR here":
    expect(screen.getByRole("menuitemcheckbox", { name: /bob/ }).textContent).toContain(
      "1 PR here",
    );

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /bob/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe(
        "Author: alice, bob",
      ),
    );
    expect(calls.some((url) => url.includes("authors=alice%2Cbob"))).toBe(true);

    // Selecting "Use “charlie-dev”" adds a custom valid login:
    fireEvent.change(authorInput, { target: { value: "charlie-dev" } });
    fireEvent.click(screen.getByRole("menuitem", { name: /Use “charlie-dev”/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe(
        "Author: alice, bob, charlie-dev",
      ),
    );

    // "Anyone" clears the selection:
    fireEvent.click(screen.getByRole("menuitem", { name: "Anyone" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe("Author: anyone"),
    );

    // Re-select alice, then clear via × button and verify focus returns to Author trigger:
    fireEvent.click(screen.getByRole("button", { name: /^Author:/ }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /alice/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe("Author: alice"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Clear author filter" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe("Author: anyone"),
    );
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Author:/ }));

    // Re-select alice (menu is still open), verify persistence, then change scope ->
    // clears authors on the very first frame (no user:octo fetch with authors=alice):
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /alice/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe("Author: alice"),
    );
    expect(readGlobal().browseAuthors).toEqual(["alice"]);
    const callsBeforeWiden = calls.length;
    fireEvent.click(screen.getByRole("button", { name: /Widen scope from octo\/purr/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe("Author: anyone"),
    );
    expect(readGlobal().browseAuthors).toEqual([]);
    const widenCalls = calls.slice(callsBeforeWiden);
    expect(widenCalls.some((url) => url.includes("authors="))).toBe(false);
  });

  it("takes the repo purr was started in when it is known late, keeping the author picked meanwhile", async () => {
    persistGlobal({ browseAuthors: ["alice"] });
    const { calls } = stubBrowseFetch(() => okPayload([]));
    const { client } = renderBrowser();
    await waitFor(() => expect(calls.at(-1)).toContain("authors=alice"));
    expect(calls.at(-1)).not.toContain("faux-org");
    act(() => void client.setQueryData(launchKey, launchAnswer({ currentRepo: "faux-org/demo" })));
    await waitFor(() => expect(calls.at(-1)).toContain("faux-org"));
    expect(calls.at(-1)).toContain("authors=alice");
  });

  it("keeps the scope the user chose when the repo purr was started in is known late", async () => {
    const { calls } = stubBrowseFetch(() => okPayload([]));
    const { client } = renderBrowser();
    act(() => setLandingScope(ownerScope("octo")));
    await waitFor(() => expect(calls.at(-1)).toContain("octo"));
    act(() => void client.setQueryData(launchKey, launchAnswer({ currentRepo: "faux-org/demo" })));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(calls.some((url) => url.includes("faux-org"))).toBe(false);
    expect(screen.getByLabelText("Scope: octo. Change scope")).toBeDefined();
  });

  it("asks for no list while the server reads the saved scope, and keeps the author saved with it", async () => {
    persistGlobal({ browseAuthors: ["alice"] });
    persistSession({ finderScope: { inline: "repo:octo/purr" } });
    const { calls } = stubBrowseFetch(() => okPayload([]));
    const others = globalThis.fetch;
    const read = Promise.withResolvers<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) =>
        path === "/api/scopes/resolve" ? read.promise : others(path, init),
      ),
    );
    renderBrowser();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(calls).toEqual([]);
    expect(screen.queryByText(/No open pull requests/)).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh" })).toHaveProperty("disabled", true);
    read.resolve(Response.json(repoScope("octo/purr")));
    await screen.findByLabelText("Scope: octo/purr. Change scope");
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toContain("scope=repo%3Agithub.com%2Focto%2Fpurr");
    expect(calls[0]).toContain("authors=alice");
  });

  it("a saved scope whose read failed is said, and is read again or left for another", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    persistSession({ finderScope: { inline: "repo:octo/purr" } });
    const { calls } = stubBrowseFetch(() => okPayload([]));
    const others = globalThis.fetch;
    let failing = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path !== "/api/scopes/resolve") return await others(path, init);
        return failing
          ? Response.json({ error: "the disk is full" }, { status: 500 })
          : Response.json(repoScope("octo/purr"));
      }),
    );
    const failed = async (): Promise<void> => {
      // Past the retries a failed read gets by itself.
      await act(async () => await vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getByRole("alert").textContent).toContain(
        "Could not read the saved scope: the disk is full",
      );
    };
    renderBrowser();
    await failed();
    expect(calls).toEqual([]);
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByText(/No open pull requests/)).toBeNull();
    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByLabelText("Scope: octo/purr. Change scope");
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(calls).toHaveLength(1));
    cleanup();

    failing = true;
    renderBrowser();
    await failed();
    fireEvent.click(screen.getByRole("button", { name: "Search in a repo or owner" }));
    fireEvent.click(screen.getByRole("button", { name: "Everywhere" }));
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(calls.at(-1)).toContain("scope=all"));
  });

  it("the list has the focus after Try again on a saved scope", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    persistSession({ finderScope: { inline: "repo:octo/purr" } });
    stubBrowseFetch(() => okPayload([row()]));
    const others = globalThis.fetch;
    let failing = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path !== "/api/scopes/resolve") return await others(path, init);
        return failing
          ? Response.json({ error: "the disk is full" }, { status: 500 })
          : Response.json(repoScope("octo/purr"));
      }),
    );
    const { container } = renderBrowser();
    await act(async () => await vi.advanceTimersByTimeAsync(10_000));
    failing = false;
    const again = screen.getByRole("button", { name: "Try again" });
    again.focus();
    fireEvent.click(again);
    await screen.findByText("Fix the bug");
    expect(document.activeElement).toBe(container.querySelector("[data-pr-browser]"));
  });

  it("the chip of a server purr no longer has stays, says so, and opens nothing typed under it", async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch(async (path: string) => {
          asked.push(path);
          return path.startsWith("/api/lists/browse")
            ? Response.json(
                { error: "purr serves no server gone.example.com", code: "unserved-host" },
                { status: 404 },
              )
            : Response.json({ prs: [] });
        }),
      ),
    );
    setLandingScope(
      repoScope("octo/purr", { host: "gone.example.com", several: true, unserved: true }),
    );
    renderBrowser();
    expect(await screen.findByText(/purr serves no server gone\.example\.com/)).toBeDefined();
    expect(
      screen.getByLabelText("Scope: octo/purr · gone.example.com. Change scope"),
    ).toBeDefined();
    asked.length = 0;
    const filter = screen.getByPlaceholderText("Filter…");
    for (const text of ["#42", "42", "octo", "gone"]) {
      fireEvent.change(filter, { target: { value: text } });
      fireEvent.keyDown(filter, { key: "Enter" });
    }
    // oxlint-disable-next-line no-promise-executor-return -- past the debounce
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 400)));
    expect(asked).toEqual([]);
    expect(useUi.getState().pr).toBeNull();
  });

  it("disables the Author control under 'Created' with a tooltip, omits authors from the request, and restores them when switching back", async () => {
    const { calls } = stubBrowseFetch(() =>
      okPayload([row({ number: 1, author: "alice", title: "Alice one" })]),
    );
    persistGlobal({ browseAuthors: ["alice"] });
    setLandingScope(repoScope("octo/purr"));
    renderBrowser();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe("Author: alice"),
    );
    expect(calls[0]).toContain("authors=alice");

    // Switch to "Created" (filter=author): Author control is disabled with tooltip,
    // and the fetch omits authors=:
    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    const disabledTrigger = await waitFor(() => {
      const btn = screen.getByRole("button", { name: /^Author:/ });
      expect(btn.hasAttribute("disabled")).toBe(true);
      return btn;
    });
    expect(disabledTrigger.textContent).toBe("Author: anyone");
    expect(screen.queryByRole("button", { name: "Clear author filter" })).toBeNull();
    expect(calls.at(-1)).toContain("filter=author");
    expect(calls.at(-1)).not.toContain("authors=");

    // Hovering the disabled Author button shows the tooltip "Created already means your own PRs":
    fireEvent.mouseEnter(disabledTrigger.parentElement!);
    expect(await screen.findByText("Created already means your own PRs")).toBeDefined();

    // Switching back to "Involved" restores the remembered "alice" selection:
    fireEvent.click(screen.getByRole("button", { name: "Involved" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe("Author: alice"),
    );
  });

  it("shows bot rows as <slug>[bot] in the table and Author filter, supports partial app/ search and Enter on sole bot match", async () => {
    const { calls } = stubBrowseFetch(() =>
      okPayload([
        row({ number: 1, author: "dependabot", authorIsBot: true, title: "Bump vite" }),
        row({ number: 2, author: "alice", title: "Human PR" }),
      ]),
    );
    setLandingScope(repoScope("octo/purr"));
    renderBrowser();
    await screen.findByText("Bump vite");
    // The PR table itself displays `<slug>[bot]` for bot authors:
    expect(screen.getByText("dependabot[bot]")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: /^Author:/ }));
    const authorInput = await screen.findByLabelText("Filter or type a GitHub username");

    // Partial `app/` prefix keeps matching bots visible in the dropdown:
    fireEvent.change(authorInput, { target: { value: "app/dep" } });
    expect(screen.getByRole("menuitemcheckbox", { name: /dependabot\[bot\]/ })).toBeDefined();

    // Typing the bare bot slug and pressing Enter selects the sole matching bot suggestion:
    fireEvent.change(authorInput, { target: { value: "dependabot" } });
    fireEvent.keyDown(authorInput, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe(
        "Author: dependabot[bot]",
      ),
    );
    expect(calls.some((url) => url.includes("authors=dependabot%5Bbot%5D"))).toBe(true);

    // Typing `app/dependabot` matches the existing `dependabot[bot]` suggestion without offering a duplicate:
    fireEvent.change(authorInput, { target: { value: "app/dependabot" } });
    expect(screen.getByRole("menuitemcheckbox", { name: /dependabot\[bot\]/ })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: /Use/ })).toBeNull();

    // Typing `app/renovate` offers `Use “renovate[bot]”` and selects `renovate[bot]`:
    fireEvent.change(authorInput, { target: { value: "app/renovate" } });
    fireEvent.click(screen.getByRole("menuitem", { name: /Use “renovate\[bot\]”/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Author:/ }).textContent).toBe(
        "Author: dependabot[bot], renovate[bot]",
      ),
    );
    expect(
      calls.some((url) => url.includes("authors=dependabot%5Bbot%5D%2Crenovate%5Bbot%5D")),
    ).toBe(true);
  });

  it("waits for a new filter's first page to resolve before firing q, skips q if that page is complete, and does not refetch q on window focus", async () => {
    let resolveAssignedPage!: (res: Response) => void;
    let resolveMentionsPage!: (res: Response) => void;
    const calls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          calls.push(path);
          const filter = url.searchParams.get("filter");
          const q = url.searchParams.get("q");
          if (filter === "assignee" && !q) {
            return new Promise<Response>((resolve) => {
              resolveAssignedPage = resolve;
            });
          }
          if (filter === "mentions" && !q) {
            return new Promise<Response>((resolve) => {
              resolveMentionsPage = resolve;
            });
          }
          return Promise.resolve(
            new Response(
              JSON.stringify(
                okPayload(
                  [row({ number: 1, title: "Cache item" })],
                  250, // incomplete on initial "involves" filter
                ),
              ),
            ),
          );
        }),
      ),
    );

    setLandingScope(ownerScope("octo"));
    const { client } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Cache item")).toBeDefined());

    // Type "cache" and wait for the initial q search on "involves":
    fireEvent.change(screen.getByLabelText("Filter visible pull requests"), {
      target: { value: "cache" },
    });
    await waitFor(() =>
      expect(calls.some((u) => u.includes("filter=involves") && u.includes("q=cache"))).toBe(true),
    );
    const qCallsForInvolved = calls.filter(
      (u) => u.includes("filter=involves") && u.includes("q=cache"),
    ).length;
    expect(qCallsForInvolved).toBe(1);

    // Mark the q cache entry stale (refetchType: "none") and refocus via focusManager:
    // because `browsePrsQuery` sets `refetchOnWindowFocus: false` and omits
    // `recoverOnReconnect` when `q` is present, window focus never refetches `q`:
    const qDef = browsePrsQuery({
      scope: "owner:github.com/octo",
      filter: "involves",
      state: "open",
      sort: "updated-desc",
      recentlyClosed: false,
      unresolvedThreads: false,
      q: "cache",
    });
    expect(qDef.refetchOnWindowFocus).toBe(false);
    expect(qDef.meta.recoverOnReconnect).toBeUndefined();
    await client.invalidateQueries({ queryKey: qDef.queryKey, refetchType: "none" });
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.filter((u) => u.includes("filter=involves") && u.includes("q=cache")).length).toBe(
      1,
    );

    // Click "Assigned": while the new first page is in flight, NO q request for "assignee" may fire:
    fireEvent.click(screen.getByRole("button", { name: "Assigned" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.some((u) => u.includes("filter=assignee") && !u.includes("q="))).toBe(true);
    expect(calls.some((u) => u.includes("filter=assignee") && u.includes("q=cache"))).toBe(false);

    // Resolve "Assigned" first page as COMPLETE (total = 1): still NO q request fires!
    resolveAssignedPage(
      new Response(JSON.stringify(okPayload([row({ number: 2, title: "Cache assigned" })], 1))),
    );
    await waitFor(() => expect(screen.getByText("Cache assigned")).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.some((u) => u.includes("filter=assignee") && u.includes("q=cache"))).toBe(false);

    // Click "Mentioned": while its first page is in flight, no q request fires;
    // once its first page resolves as INCOMPLETE (total = 120), the q request fires:
    fireEvent.click(screen.getByRole("button", { name: "Mentioned" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.some((u) => u.includes("filter=mentions") && u.includes("q=cache"))).toBe(false);

    resolveMentionsPage(
      new Response(JSON.stringify(okPayload([row({ number: 3, title: "Cache mentioned" })], 120))),
    );
    await waitFor(() =>
      expect(calls.some((u) => u.includes("filter=mentions") && u.includes("q=cache"))).toBe(true),
    );
  });

  it("a background refresh of the first page does not refetch the text search", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          calls.push(path);
          // A real poll takes a while; a page that answers in the same tick
          // would never render the "first page is refetching" state at all.
          return new Promise<Response>((resolve) => {
            setTimeout(
              () =>
                resolve(
                  new Response(
                    JSON.stringify(okPayload([row({ number: 1, title: "Cache item" })], 250)),
                  ),
                ),
              30,
            );
          });
        }),
      ),
    );
    setLandingScope(ownerScope("octo"));
    const { client } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Cache item")).toBeDefined());
    fireEvent.change(screen.getByLabelText("Filter visible pull requests"), {
      target: { value: "cache" },
    });
    const textCalls = (): number => calls.filter((u) => u.includes("q=cache")).length;
    await waitFor(() => expect(textCalls()).toBe(1));

    // The text answer goes stale, then the once-a-minute poll refetches the
    // first page: only the first page may go out again.
    const params = {
      scope: "owner:github.com/octo",
      filter: "involves" as const,
      state: "open" as const,
      sort: "updated-desc" as const,
      recentlyClosed: false,
      unresolvedThreads: false,
    };
    const textKey = browsePrsQuery({ ...params, q: "cache" }).queryKey;
    await client.invalidateQueries({ queryKey: textKey, refetchType: "none" });
    const pagesBefore = calls.filter((u) => !u.includes("q=")).length;
    void client.refetchQueries({ queryKey: browsePrsQuery(params).queryKey, exact: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls.filter((u) => !u.includes("q=")).length).toBeGreaterThan(pagesBefore);
    expect(textCalls()).toBe(1);
  });

  describe("pasted links in the filter (an incomplete page, where remote search would run)", () => {
    const incomplete = () =>
      stubBrowseFetch(() => okPayload([row({ number: 1, title: "Fix the bug" })], 250));
    afterEach(() => vi.unstubAllGlobals());

    it("offers another host's link in the browser, sends no request with it, and Enter never opens the highlighted row", async () => {
      const { calls } = incomplete();
      const openSpy = vi.fn();
      vi.stubGlobal("open", openSpy);
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
      fireEvent.change(filterBox(), { target: { value: "https://evil.example/o/r/pull/1" } });
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(searchTextCalls(calls)).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: "Open in browser" }));
      fireEvent.keyDown(filterBox(), { key: "Enter" });
      expect(openSpy.mock.calls).toEqual([
        ["https://evil.example/o/r/pull/1", "_blank", "noopener,noreferrer"],
        ["https://evil.example/o/r/pull/1", "_blank", "noopener,noreferrer"],
      ]);
      expect(useUi.getState().pr).toBeNull();
    });

    it("does nothing on Enter for held input, and sends none of it", async () => {
      const { calls } = incomplete();
      const openSpy = vi.fn();
      vi.stubGlobal("open", openSpy);
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
      fireEvent.change(filterBox(), {
        target: { value: "https://user:secret@github.com/octo/purr/pull/1" },
      });
      await new Promise((resolve) => setTimeout(resolve, 350));
      fireEvent.keyDown(filterBox(), { key: "Enter" });
      expect(openSpy).not.toHaveBeenCalled();
      expect(useUi.getState().pr).toBeNull();
      expect(searchTextCalls(calls)).toEqual([]);
      expect(screen.queryByRole("button", { name: "Open in browser" })).toBeNull();
    });

    it("never sends input carrying a link among other words, and Enter does nothing", async () => {
      for (const value of [
        "https://u:secret@host.test/private report",
        "see https://u:secret@host.test/private report",
        "<https://files.example/report?signature=secret>",
        "[Report](https://files.example/report?signature=secret)",
        "**https://files.example/report?signature=secret**",
        "“https://files.example/report?signature=secret”",
        "//cdn.example.test/report?signature=secret",
        "+https://files.example/report?signature=secret",
      ]) {
        const { calls } = incomplete();
        const openSpy = vi.fn();
        vi.stubGlobal("open", openSpy);
        renderBrowser();
        await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
        fireEvent.change(filterBox(), { target: { value } });
        await new Promise((resolve) => setTimeout(resolve, 350));
        fireEvent.keyDown(filterBox(), { key: "Enter" });
        expect(openSpy, value).not.toHaveBeenCalled();
        expect(useUi.getState().pr, value).toBeNull();
        expect(
          calls.some((url) => url.includes("secret")),
          value,
        ).toBe(false);
        cleanup();
      }
    });

    it("searches text with colons that is not a link", async () => {
      const { calls } = incomplete();
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
      fireEvent.change(filterBox(), { target: { value: "std::vector" } });
      await waitFor(() =>
        expect(searchTextCalls(calls).some((url) => url.includes("q=std%3A%3Avector"))).toBe(true),
      );
    });

    it("sends no URL while the origin is unknown", async () => {
      const { calls } = incomplete();
      renderBrowser(null);
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
      fireEvent.change(filterBox(), { target: { value: "https://github.com/octo/purr/pull/1" } });
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(searchTextCalls(calls)).toEqual([]);
    });

    it("never sends a pasted URL that had settled, while text replacing it is still debouncing", async () => {
      const { calls } = incomplete();
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
      fireEvent.change(filterBox(), { target: { value: "https://evil.example/o/r/pull/1" } });
      await new Promise((resolve) => setTimeout(resolve, 350));
      fireEvent.change(filterBox(), { target: { value: "cache" } });
      await waitFor(() => expect(searchTextCalls(calls).length).toBeGreaterThan(0));
      expect(calls.some((url) => url.includes("evil"))).toBe(false);
    });

    it("shows no search in progress while a pasted link is in the box", async () => {
      const { calls } = incomplete();
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
      fireEvent.change(filterBox(), { target: { value: "cache" } });
      await waitFor(() => expect(searchTextCalls(calls).length).toBeGreaterThan(0));
      fireEvent.change(filterBox(), { target: { value: "https://evil.example/o/r/pull/1" } });
      expect(screen.queryByText("Searching GitHub…")).toBeNull();
      expect(screen.getByRole("button", { name: "Open in browser" })).toBeDefined();
    });

    it("sends only the text that replaced a pasted URL", async () => {
      const { calls } = incomplete();
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
      fireEvent.change(filterBox(), { target: { value: "https://evil.example/o/r/pull/1" } });
      await new Promise((resolve) => setTimeout(resolve, 100));
      fireEvent.change(filterBox(), { target: { value: "cache" } });
      await waitFor(() => expect(searchTextCalls(calls).length).toBeGreaterThan(0));
      expect(searchTextCalls(calls).every((url) => url.includes("q=cache"))).toBe(true);
      expect(calls.some((url) => url.includes("evil"))).toBe(false);
    });

    it("typed text, a typed PR reference included, keeps Enter on the highlighted row and still searches", async () => {
      const { calls } = incomplete();
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
      fireEvent.change(filterBox(), { target: { value: "octo/purr#1" } });
      await waitFor(() =>
        expect(searchTextCalls(calls).some((url) => url.includes("q=octo%2Fpurr%231"))).toBe(true),
      );
      // A typed reference to another PR is not opened from the filter: Enter belongs to the rows
      // (none match it here), as before.
      fireEvent.change(filterBox(), { target: { value: "a/b#2" } });
      fireEvent.keyDown(filterBox(), { key: "Enter" });
      expect(useUi.getState().pr).toBeNull();
      // Typed text keeps Enter on the highlighted row, as before.
      fireEvent.change(filterBox(), { target: { value: "fix" } });
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
      fireEvent.keyDown(filterBox(), { key: "Enter" });
      await waitFor(() => expect(useUi.getState().pr).toEqual(testRef(1)));
    });

    it("opens a PR URL on the origin from the filter's Enter", async () => {
      incomplete();
      // The server names the PR the text refers to; the client opens the ref it answers.
      const opened = testRef(9, { repoPath: "a/b" });
      const browse = vi.mocked(fetch);
      const openBodies: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((path: string, init?: RequestInit) => {
          if (path !== "/api/pr/open") return browse(path, init);
          if (typeof init?.body === "string") openBodies.push(JSON.parse(init.body));
          return Promise.resolve(
            new Response(JSON.stringify({ ref: opened }), {
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      );
      renderBrowser();
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
      fireEvent.change(filterBox(), { target: { value: "https://github.com/a/b/pull/9" } });
      fireEvent.keyDown(filterBox(), { key: "Enter" });
      await waitFor(() => expect(useUi.getState().pr).toEqual(opened));
      expect(openBodies).toEqual([{ ref: "a/b#9" }]);
    });
  });

  it("sends no remote text search when the scope is fully loaded (rows.length >= total)", async () => {
    const { calls } = stubBrowseFetch(() =>
      okPayload([row({ number: 1, title: "Cache layer" })], 1),
    );
    setLandingScope(repoScope("octo/purr"));
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Cache layer")).toBeDefined());

    fireEvent.change(screen.getByLabelText("Filter visible pull requests"), {
      target: { value: "cache" },
    });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(calls.some((url) => url.includes("q=cache"))).toBe(false);
    expect(screen.queryByText("Searching GitHub…")).toBeNull();
  });

  it("searches GitHub after debounce when the scope is incomplete, merges and dedupes hits into the single sorted table, applies refinements, and shows Searching/paused status lines", async () => {
    let resolveSearch!: (res: Response) => void;
    let searchDegraded = false;
    const calls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          calls.push(path);
          const q = url.searchParams.get("q");
          if (q === "session cache") {
            return new Promise<Response>((resolve) => {
              resolveSearch = resolve;
            });
          }
          if (q === "rate-me" && searchDegraded) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  rows: [],
                  total: 0,
                  viewer: "octo",
                  remote: {
                    status: "rate-limited",
                    resetAt: new Date(Date.now() + 45_000).toISOString(),
                  },
                }),
              ),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify(
                okPayload(
                  [
                    row({
                      number: 10,
                      title: "Fix session cache invalidation",
                      updatedAt: "2026-08-29T00:00:00Z",
                      isDraft: false,
                    }),
                  ],
                  250, // total > rows.length (incomplete scope!)
                ),
              ),
            ),
          );
        }),
      ),
    );

    setLandingScope(ownerScope("octo"));
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix session cache invalidation")).toBeDefined());

    // Type a query in an incomplete scope: shows "Searching GitHub…" immediately:
    const filterInput = screen.getByLabelText("Filter visible pull requests");
    fireEvent.change(filterInput, { target: { value: "session cache" } });
    expect(screen.getByText("Searching GitHub…")).toBeDefined();

    // Wait for the 300ms debounce to fire the request:
    await waitFor(() => expect(calls.some((url) => url.includes("q=session+cache"))).toBe(true));
    expect(screen.getByText("Searching GitHub…")).toBeDefined();

    // Resolve the remote search with a duplicate (#10) and a newer body-matched PR (#20, draft):
    resolveSearch(
      new Response(
        JSON.stringify(
          okPayload(
            [
              row({
                number: 10,
                title: "Stale title that loaded row should beat",
                updatedAt: "2026-08-29T00:00:00Z",
                searchRank: 1,
              }),
              row({
                number: 20,
                title: "Move pricing lookup behind a service",
                updatedAt: "2026-08-30T12:00:00Z",
                isDraft: true,
                searchRank: 0,
              }),
            ],
            2,
          ),
        ),
      ),
    );

    // Merged into the single table, deduped (#10 keeps loaded title), and sorted by Updated desc (#20 before #10):
    await waitFor(() =>
      expect(screen.getByText("Move pricing lookup behind a service")).toBeDefined(),
    );
    expect(screen.queryByText("Searching GitHub…")).toBeNull();
    const titles = [...document.querySelectorAll('[data-browse-part="title-text"]')].map(
      (el) => el.textContent,
    );
    expect(titles).toEqual([
      "Move pricing lookup behind a service",
      "Fix session cache invalidation",
    ]);

    // Refinements (Draft) apply to the merged set just like loaded rows:
    fireEvent.click(screen.getByRole("button", { name: "Draft" }));
    await waitFor(() => expect(screen.queryByText("Fix session cache invalidation")).toBeNull());
    expect(screen.getByText("Move pricing lookup behind a service")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Draft" }));

    // Degraded text search shows "GitHub search paused — filtering loaded PRs only" with countdown:
    searchDegraded = true;
    fireEvent.change(filterInput, { target: { value: "rate-me" } });
    await waitFor(() =>
      expect(screen.getByText(/GitHub search paused — filtering loaded PRs only/)).toBeDefined(),
    );
    expect(screen.getByText(/retry in \d+s/)).toBeDefined();
  });
});

describe("PrBrowser session-ledger parity (badges, group rollups/collapse, live bridge, multi-select)", () => {
  beforeEach(() => {
    persistGlobal({ browseGroupByRepo: false, browseRefinements: [], browseReview: "any" });
    resetUi({ pr: null, tabs: [], tabGroups: [], lastSeen: {} });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("renders unified state badges (ready to merge, queued, auto-merge, conflicts), non-default target branches, and author avatars", async () => {
    stubBrowseFetch(() =>
      okPayload([
        row({
          number: 1,
          title: "Ready PR",
          author: "alice",
          readyToMerge: true,
          baseRefName: "release/2.x",
        }),
        row({ number: 2, title: "Queued PR", inMergeQueue: true }),
        row({ number: 3, title: "Auto PR", autoMergeEnabled: true }),
        row({ number: 4, title: "Conflicting PR", mergeable: "CONFLICTING" }),
        row({
          number: 5,
          title: "Bot PR",
          author: "dependabot",
          authorIsBot: true,
          authorAvatarUrl: "https://avatars.githubusercontent.com/in/29110?v=4",
        }),
      ]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Ready PR")).toBeDefined());

    const r1 = screen.getByText("Ready PR").closest("tr")!;
    expect(r1.querySelector('[data-state="ready"]')?.textContent).toContain("ready to merge");
    expect(r1.textContent).toContain("release/2.x");
    expect(r1.querySelector('img[src*="github.com/alice.png"]')).not.toBeNull();

    const r2 = screen.getByText("Queued PR").closest("tr")!;
    expect(r2.querySelector('[data-state="queued"]')?.textContent).toContain("queued");

    const r3 = screen.getByText("Auto PR").closest("tr")!;
    expect(r3.querySelector('[data-state="auto-merge"]')?.textContent).toContain("auto-merge");

    const r4 = screen.getByText("Conflicting PR").closest("tr")!;
    expect(r4.querySelector('[data-state="conflicts"]')?.textContent).toContain("conflicts");

    // A row's own avatar URL is used as is: a bot's real picture, no lookup.
    const r5 = screen.getByText("Bot PR").closest("tr")!;
    expect(r5.querySelector("img")?.getAttribute("src")).toBe(
      "https://avatars.githubusercontent.com/in/29110?v=4&s=32",
    );
  });

  it("collapses repo and stack headers, surfaces group rollup pills, and skips collapsed rows during keyboard navigation", async () => {
    stubBrowseFetch(() =>
      okPayload([
        row({
          repoPath: "octo/alpha",
          number: 10,
          title: "Alpha ready",
          readyToMerge: true,
          updatedAt: "2026-09-02T10:00:00Z",
        }),
        row({
          repoPath: "octo/alpha",
          number: 11,
          title: "Alpha failing",
          checks: "FAILURE",
          updatedAt: "2026-09-02T09:00:00Z",
        }),
        row({
          repoPath: "octo/beta",
          number: 20,
          title: "Beta stack L1",
          updatedAt: "2026-09-02T08:00:00Z",
          stack: { key: "S7", number: 7, size: 2, position: 1, baseRefName: "main" },
        }),
        row({
          repoPath: "octo/beta",
          number: 21,
          title: "Beta stack L2",
          readyToMerge: true,
          updatedAt: "2026-09-02T08:30:00Z",
          stack: { key: "S7", number: 7, size: 2, position: 2, baseRefName: "main" },
        }),
      ]),
    );
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Alpha ready")).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Group by repo" }));
    const alphaToggle = await waitFor(() =>
      screen.getByRole("button", { name: /^octo\/alpha\b/i }),
    );
    expect(alphaToggle.getAttribute("aria-expanded")).toBe("true");
    // Repo header shows "Open all as group" button text and rollup counts (1 ready, 1 failing)
    const alphaHeader = alphaToggle.closest("tr")!;
    expect(alphaHeader.textContent).toContain("Open all as group");
    expect(alphaHeader.textContent).toContain("ready to merge");
    expect(alphaHeader.textContent).toContain("failing");

    // Collapse octo/alpha -> its rows unmount and j/k walks only octo/beta's stack rows
    fireEvent.click(alphaToggle);
    expect(alphaToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Alpha ready")).toBeNull();
    expect(screen.getByText("Beta stack L2")).toBeDefined();

    // Pressing 'j' advances active row among visible octo/beta stack rows
    const browserRoot = container.querySelector('[tabindex="-1"]')!;
    fireEvent.keyDown(browserRoot, { key: "j" });
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toContain("Beta stack");

    // Collapse Stack #7 inside octo/beta
    const stackToggle = screen.getByRole("button", { name: /Stack #7/i });
    expect(stackToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(stackToggle);
    expect(stackToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Beta stack L2")).toBeNull();
    // Only the 2 repo headers + 1 collapsed stack header remain; 0 PR data rows!
    expect(container.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(container.querySelectorAll("tr[data-browse-row]")).toHaveLength(0);
  });

  it("bridges live open-session unseen activity, live state updates, and context-aware row menu actions", async () => {
    const openRef: PrRefPayload = testRef(1);
    resetUi({
      pr: null,
      tabs: [openRef],
      tabGroups: [{ id: "g1", name: "Already In", color: "blue", keys: ["L1"] }],
      lastSeen: {
        L1: {
          seenAt: "2026-08-30T00:00:00Z",
          updatedAt: "2026-08-30T00:00:00Z",
          headOid: "old-head",
        },
      },
    });
    stubBrowseFetch(() =>
      okPayload([
        row({
          number: 1,
          title: "Tracked PR",
          updatedAt: "2026-08-30T00:00:00Z",
          readyToMerge: false,
        }),
      ]),
    );
    const { client } = renderBrowser();
    act(() => {
      client.setQueryData(
        activityQuery([openRef]).queryKey,
        heldActivity({
          L1: {
            headOid: "new-head",
            updatedAt: "2099-01-01T00:00:00Z",
            prState: "OPEN",
            isDraft: false,
            checksOverall: "success",
            readyToMerge: true,
            events: [
              { type: "commits", at: "2099-01-01T00:00:00Z", from: "old-head", to: "new-head" },
            ],
          },
        }),
      );
    });

    await waitFor(() => expect(screen.getByText("Tracked PR")).toBeDefined());
    const trackedTr = screen.getByText("Tracked PR").closest("tr")!;
    // Live activity promoted row to ready to merge AND surfaced unseen commits pill!
    expect(trackedTr.querySelector('[data-state="ready"]')).not.toBeNull();
    expect(trackedTr.querySelector('[data-kind="commits"]')?.textContent).toContain("new commits");

    // Context-aware ⋯ menu omits "Already In", offers "Remove from group" and "Close session"
    fireEvent.click(screen.getByRole("button", { name: "Actions for octo/purr#1" }));
    expect(await screen.findByRole("menuitem", { name: "Remove from group" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "Already In" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Close session" }));
    expect(useUi.getState().tabs).toHaveLength(0);
  });

  it("supports Shift+click range multi-select, batch Open in background, and inline GroupEditor creation", async () => {
    stubBrowseFetch(() =>
      okPayload([
        row({ number: 1, title: "PR One", updatedAt: "2026-09-03T00:00:00Z" }),
        row({ number: 2, title: "PR Two", updatedAt: "2026-09-02T00:00:00Z" }),
        row({ number: 3, title: "PR Three", updatedAt: "2026-09-01T00:00:00Z" }),
      ]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("PR One")).toBeDefined());

    // Checkboxes appear only once selecting, with actions that wait for a selection.
    expect(screen.queryByRole("checkbox")).toBeNull();
    const select = screen.getByRole("button", { name: "Select" });
    fireEvent.click(select);
    expect(select.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("0 selected")).toBeDefined();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Open in background" }).disabled,
    ).toBe(true);
    // The bar stands in the header row, so the rows below keep their place.
    const bar = screen.getByRole("region", { name: "Selected pull requests" });
    expect(bar.closest("thead")).not.toBeNull();

    // Click #1, then Shift+click #3 -> selects all 3 rows!
    fireEvent.click(screen.getByRole("checkbox", { name: "Select octo/purr#1" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select octo/purr#3" }), {
      shiftKey: true,
    });
    expect(screen.getByText("3 selected")).toBeDefined();

    // Open inline GroupEditor, name the group, and create it
    fireEvent.click(screen.getByRole("button", { name: "Group selected" }));
    const groupInput = screen.getByPlaceholderText("Group name");
    fireEvent.change(groupInput, { target: { value: "Triage Batch" } });
    fireEvent.click(screen.getByRole("button", { name: "Create group" }));

    const state = useUi.getState();
    expect(state.pr).toBeNull();
    expect(state.tabs.map((t) => t.number)).toEqual([1, 2, 3]);
    expect(state.tabGroups).toHaveLength(1);
    expect(state.tabGroups[0]?.name).toBe("Triage Batch");
    expect(state.tabGroups[0]?.keys).toEqual(["L1", "L2", "L3"]);
    expect(screen.queryByText(/selected/)).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("columnheader", { name: "Title" })).toBeDefined();
  });

  it("leaves selection by Select again, Cancel or Escape, dropping what was selected", async () => {
    stubBrowseFetch(() => okPayload([row({ number: 1, title: "PR One" })]));
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("PR One")).toBeDefined());
    const browserRoot = container.querySelector('[tabindex="-1"]')!;
    const leaves: (() => void)[] = [
      () => fireEvent.click(screen.getByRole("button", { name: "Select" })),
      () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })),
      () => fireEvent.keyDown(browserRoot, { key: "Escape" }),
    ];
    for (const leave of leaves) {
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      expect(screen.getByText("0 selected")).toBeDefined();
      fireEvent.click(screen.getByRole("checkbox", { name: "Select octo/purr#1" }));
      expect(screen.getByText("1 selected")).toBeDefined();
      leave();
      expect(screen.queryByText(/selected/)).toBeNull();
      expect(screen.queryByRole("checkbox")).toBeNull();
    }
    expect(useUi.getState().tabs).toHaveLength(0);
  });

  it("keeps selecting while a filter hides what was selected, and leaves nothing behind it", async () => {
    stubBrowseFetch(() =>
      okPayload([row({ number: 1, title: "Alpha" }), row({ number: 2, title: "Bravo" })]),
    );
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Alpha")).toBeDefined());
    const browserRoot = container.querySelector('[tabindex="-1"]')!;
    const filterTo = async (value: string, shown: string): Promise<void> => {
      fireEvent.change(screen.getByLabelText("Filter visible pull requests"), {
        target: { value },
      });
      await waitFor(() => {
        expect(screen.getByText(shown)).toBeDefined();
        expect(screen.queryByText("Alpha") === null).toBe(value !== "");
      });
    };

    fireEvent.click(screen.getByText("Bravo"), { ctrlKey: true });
    fireEvent.keyDown(browserRoot, { key: "k" });
    fireEvent.keyDown(browserRoot, { key: "x" });
    expect(screen.getByText("1 selected")).toBeDefined();
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /#1$/ }).checked).toBe(true);

    await filterTo("Bravo", "Bravo");
    expect(screen.getByText("0 selected")).toBeDefined();
    const select = screen.getByRole("button", { name: "Select" });
    expect(select.getAttribute("aria-pressed")).toBe("true");
    // Leaving and starting again drops the hidden one too.
    fireEvent.click(select);
    fireEvent.click(select);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select octo/purr#2" }));
    await filterTo("", "Alpha");
    expect(screen.getByText("1 selected")).toBeDefined();
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /#1$/ }).checked).toBe(false);
  });

  it("names every column while selecting", async () => {
    stubBrowseFetch(() => okPayload([row({ number: 1, title: "PR One" })]));
    renderBrowser();
    await waitFor(() => expect(screen.getByText("PR One")).toBeDefined());
    const names = (): string[] =>
      screen
        .getAllByRole("columnheader")
        .map((th) => th.getAttribute("aria-label") ?? th.textContent ?? "");
    const before = names();
    expect(before).toContain("Author");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(names()).toEqual(before);
  });

  it("selects by a click anywhere in a row while selecting, and opens the row otherwise", async () => {
    stubBrowseFetch(() =>
      okPayload([
        row({ number: 1, title: "PR One", updatedAt: "2026-09-03T00:00:00Z" }),
        row({ number: 2, title: "PR Two", updatedAt: "2026-09-02T00:00:00Z" }),
        row({ number: 3, title: "PR Three", updatedAt: "2026-09-01T00:00:00Z" }),
      ]),
    );
    renderBrowser();
    await waitFor(() => expect(screen.getByText("PR One")).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByText("PR One"));
    expect(screen.getByText("1 selected")).toBeDefined();
    fireEvent.click(screen.getByText("PR Three"), { shiftKey: true });
    expect(screen.getByText("3 selected")).toBeDefined();
    fireEvent.click(screen.getByText("PR Two"));
    expect(screen.getByText("2 selected")).toBeDefined();
    expect(useUi.getState().tabs).toHaveLength(0);

    // Ctrl/Cmd-click keeps its meaning, and the selection.
    fireEvent.click(screen.getByText("PR Two"), { ctrlKey: true });
    expect(useUi.getState().tabs.map((t) => t.number)).toEqual([2]);
    expect(useUi.getState().pr).toBeNull();
    expect(screen.getByText("2 selected")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByText("PR One"));
    await waitFor(() => expect(useUi.getState().pr?.number).toBe(1));
  });

  it("reconciles fresher open-session activity upstream so Ready to merge chip, ChecksGlyph, and conflict badge agree", async () => {
    const openRef: PrRefPayload = testRef(1);
    resetUi({ pr: null, tabs: [openRef] });
    stubBrowseFetch(() =>
      okPayload([
        row({
          number: 1,
          title: "Freshly Ready PR",
          updatedAt: "2026-08-30T00:00:00Z",
          checks: "FAILURE",
          mergeable: "CONFLICTING",
          readyToMerge: false,
        }),
      ]),
    );
    const { client } = renderBrowser();
    act(() => {
      client.setQueryData(
        activityQuery([openRef]).queryKey,
        heldActivity({
          L1: {
            headOid: "new-head",
            updatedAt: "2099-01-01T00:00:00Z",
            prState: "OPEN",
            isDraft: false,
            checksOverall: "success",
            readyToMerge: true,
            events: [],
          },
        }),
      );
    });

    await waitFor(() => expect(screen.getByText("Freshly Ready PR")).toBeDefined());
    const tr = screen.getByText("Freshly Ready PR").closest("tr")!;
    expect(tr.querySelector('[data-state="ready"]')).not.toBeNull();
    expect(tr.querySelector('[data-state="conflicts"]')).toBeNull();
    expect(tr.querySelector('[aria-label="Checks passing"]')).not.toBeNull();

    // Upstream overlay means clicking the "Ready to merge" filter chip keeps the row visible!
    fireEvent.click(screen.getByRole("button", { name: "Ready to merge" }));
    expect(screen.getByText("Freshly Ready PR")).toBeDefined();
  });

  it("supports keyboard k-from-unfocused, x / Shift+x selection, and idempotent Open all as group", async () => {
    stubBrowseFetch(() =>
      okPayload([
        row({
          repoPath: "octo/alpha",
          number: 1,
          title: "Alpha One",
          updatedAt: "2026-09-03T00:00:00Z",
        }),
        row({
          repoPath: "octo/alpha",
          number: 2,
          title: "Alpha Two",
          updatedAt: "2026-09-02T00:00:00Z",
        }),
        row({
          repoPath: "octo/alpha",
          number: 3,
          title: "Alpha Three",
          updatedAt: "2026-09-01T00:00:00Z",
        }),
      ]),
    );
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Alpha One")).toBeDefined());

    const browserRoot = container.querySelector('[tabindex="-1"]')!;
    // Pressing 'k' before any row is active wraps cleanly to the last row (#3)
    fireEvent.keyDown(browserRoot, { key: "k" });
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toContain("Alpha Three");

    // 'x' selects active row (#3), 'k' -> 'k' moves to #1, 'Shift+X' range-selects #1..#3
    fireEvent.keyDown(browserRoot, { key: "x" });
    expect(screen.getByText("1 selected")).toBeDefined();
    fireEvent.keyDown(browserRoot, { key: "k" });
    fireEvent.keyDown(browserRoot, { key: "k" });
    expect(container.querySelector("tr[data-active]")?.textContent).toContain("Alpha One");
    // The rows assistive technology hears as selected are the ones checked, not the cursor's.
    expect(
      [...container.querySelectorAll('tr[aria-selected="true"]')].map((r) => r.textContent),
    ).toEqual([expect.stringContaining("Alpha Three")]);
    fireEvent.keyDown(browserRoot, { key: "X", shiftKey: true });
    expect(screen.getByText("3 selected")).toBeDefined();

    fireEvent.keyDown(browserRoot, { key: "Escape" });
    expect(screen.queryByText(/selected/)).toBeNull();

    // Group by repo and click "Open all as group" twice -> updates existing group rather than duplicating
    fireEvent.click(screen.getByRole("button", { name: "Group by repo" }));
    const openAllBtn = await waitFor(() =>
      screen.getByRole("button", { name: "Open all as group" }),
    );
    fireEvent.click(openAllBtn);
    fireEvent.click(openAllBtn);
    expect(useUi.getState().tabGroups).toHaveLength(1);
    expect(useUi.getState().tabGroups[0]?.name).toBe("octo/alpha");
  });

  it("keeps the label cluster aligned with DiffPane's chip-cluster offset and puts the collapse chip outside it", () => {
    expect(labelsClusterClass).toBeTruthy();
    expect(labelsMoreClass).toBeTruthy();
    expect(labelChipClass).toBeTruthy();
    expect(source).toContain('data-browse-part="labels-cluster"');
    expect(source).toContain('data-browse-part="labels-more"');
    expect(source).toMatch(/flex:\s*"\[0 0 auto\]"/);
    expect(source).toMatch(/maxWidth:\s*"\[calc\(14ch \+ 18px\)\]"/);
    expect(source).toMatch(
      /marginLeft:\s*"\[calc\(var\(--chip-cluster-offset, \{spacing\.4\}\) - \{spacing\.3\}\)\]"/,
    );
    expect(source).toMatch(
      /marginLeft:\s*"\[calc\(var\(--chip-cluster-gap, \{spacing\.2\}\) - \{spacing\.3\}\)\]"/,
    );
  });
});

const sourcesOf = (...identityKeys: string[]) =>
  identityKeys.map((identityKey) => ({ identityKey, status: "ok" as const }));

describe("PrBrowser row identity routing (spec §8.1 step 3)", () => {
  beforeEach(() => {
    persistGlobal({
      browseFilter: "involves",
      browseGroupByRepo: false,
      browseRefinements: [],
      browseReview: "any",
    });
    resetUi({ pr: null, tabs: [], tabGroups: [] });
  });
  afterEach(() => vi.unstubAllGlobals());
  /** The two accounts the rows were read as. */
  const homeAndWork = (): AuthPayload =>
    makeAuth({
      login: "octo",
      identities: ["u-work", "u-home"].map((identityKey, n) => ({
        identityKey,
        login: identityKey,
        source: "gh" as const,
        status: n === 0 ? ("active" as const) : ("available" as const),
        confirmed: true,
      })),
    });
  const renderHomeAndWork = () => renderBrowser("octo", undefined, homeAndWork());

  it("a tab opened from a row asks with via and binds to it without a notice", async () => {
    const { ensureActing, installPrScope } = await import("../queries/acting.ts");
    const { openPr, openPrFromText } = await import("../actions.ts");
    const { readSession } = await import("../lib/uiState.ts");
    const uninstall = installPrScope();
    const actingCalls: string[] = [];
    const asked: string[] = [];
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          listsFetch((path: string) => {
            const url = new URL(path, "http://localhost");
            if (url.pathname === "/api/lists/browse") {
              const filter = url.searchParams.get("filter") ?? "involves";
              asked.push(filter);
              // A complete row carries its `via` (the server decided); an incomplete one, and
              // every row of the All page, carries none.
              const decided = (identityKeys: string[]): Partial<BrowsePrRow> =>
                filter === "all" ? {} : { as: identityKeys, via: identityKeys };
              const payload = {
                ...okPayload([
                  row({ number: 1, title: "Row one", ...decided(["u-work"]) }),
                  row({ number: 2, title: "Row two", ...decided(["u-work", "u-home"]) }),
                  row({
                    number: 3,
                    title: "Row three",
                    ...(filter === "all" ? {} : { as: ["u-work"] }),
                  }),
                ]),
                sources: [
                  { identityKey: "u-work", status: "ok" as const },
                  { identityKey: "u-home", status: "ok" as const },
                ],
              };
              return Promise.resolve(new Response(JSON.stringify(payload)));
            }
            if (url.pathname.endsWith("/acting")) {
              actingCalls.push(url.pathname + url.search);
              const via = url.searchParams.get("via");
              const payload = {
                identityKey: via ?? "u-work",
                login: "work",
                revision: "rev-work",
                notice: via ? null : { reason: "default", from: null },
                choices: [{ identityKey: "u-home", login: "home" }],
                remembered: null,
              };
              return Promise.resolve(
                new Response(JSON.stringify(payload), {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "x-purr-account": "rev-work",
                  },
                }),
              );
            }
            if (url.pathname === "/api/pr/open") {
              return Promise.resolve(
                new Response(JSON.stringify({ ref: testRef(9) }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return Promise.resolve(new Response("{}"));
          }),
        ),
      );

      setLandingScope(repoScope("octo/purr"));
      renderHomeAndWork();
      await waitFor(() => expect(screen.getByText("Row one")).toBeDefined());

      // ⌘-click opens in background and records the row's `via` in memory (never persisted),
      // unchanged; plain click opens #1. An incomplete row (#3) records none.
      fireEvent.click(screen.getByText("Row two").closest("tr")!, { metaKey: true });
      fireEvent.click(screen.getByText("Row three").closest("tr")!, { metaKey: true });
      fireEvent.click(screen.getByText("Row one").closest("tr")!);

      expect(useUi.getState().tabRouteVia).toEqual({
        L1: ["u-work"],
        L2: ["u-work", "u-home"],
      });
      expect("tabRouteVia" in readSession()).toBe(false);

      const answer1 = await ensureActing(testRef(1));
      expect(actingCalls).toEqual(["/api/pr/L1/acting?via=u-work"]);
      expect(answer1?.identityKey).toBe("u-work");
      expect(answer1?.notice).toBeNull();

      // Activating background tab #2 without passing `via` still consumes its row `via`.
      openPr(testRef(2));
      const answer2 = await ensureActing(testRef(2));
      expect(actingCalls).toEqual([
        "/api/pr/L1/acting?via=u-work",
        "/api/pr/L2/acting?via=u-work&via=u-home",
      ]);
      expect(answer2?.notice).toBeNull();

      // An incomplete row sends no via: routing runs as for a directly opened PR.
      actingCalls.length = 0;
      openPr(testRef(3));
      await ensureActing(testRef(3));
      expect(actingCalls).toEqual(["/api/pr/L3/acting"]);

      // The All page, finder hits (`openPr`), and typed URLs (`openPrFromText`) send no `via`.
      queryClient.clear();
      seedAuth(homeAndWork());
      resetUi({ pr: null, tabs: [] });
      fireEvent.click(screen.getByRole("button", { name: "All" }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe(
          "true",
        ),
      );
      await waitFor(() => expect(asked).toContain("all"));
      await act(async () => {});
      fireEvent.click(screen.getByText("Row one").closest("tr")!);
      openPr(testRef(8));
      await openPrFromText("octo/purr#9");

      actingCalls.length = 0;
      await ensureActing(testRef(1));
      await ensureActing(testRef(8));
      await ensureActing(testRef(9));
      expect(actingCalls).toEqual(["/api/pr/L1/acting", "/api/pr/L8/acting", "/api/pr/L9/acting"]);
    } finally {
      queryClient.clear();
      uninstall();
    }
  });

  it("Load more turns a first-page row's single chip into two and drops its via; a row only the first page has keeps it; a Load-more row has none (R2)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          const after = url.searchParams.get("after");
          const payload =
            after === "CURSOR2"
              ? {
                  rows: [
                    row({ number: 1, title: "Shared row", as: ["u-home"] }),
                    row({ number: 2, title: "Second-only row", as: ["u-home"] }),
                  ],
                  total: 3,
                  viewer: "octo",
                  remote: { status: "ok" as const },
                  sources: sourcesOf("u-work", "u-home"),
                }
              : {
                  rows: [
                    row({ number: 1, title: "Shared row", as: ["u-work"], via: ["u-work"] }),
                    row({ number: 3, title: "First-only row", as: ["u-work"], via: ["u-work"] }),
                  ],
                  total: 3,
                  cursor: "CURSOR2",
                  viewer: "octo",
                  remote: { status: "ok" as const },
                  sources: sourcesOf("u-work", "u-home"),
                };
          return Promise.resolve(new Response(JSON.stringify(payload)));
        }),
      ),
    );

    renderHomeAndWork();
    await waitFor(() => expect(screen.getByText("Shared row")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "load more" }));
    await waitFor(() => expect(screen.getByText("Second-only row")).toBeDefined());

    fireEvent.click(screen.getByText("Shared row").closest("tr")!, { metaKey: true });
    fireEvent.click(screen.getByText("Second-only row").closest("tr")!, { metaKey: true });
    fireEvent.click(screen.getByText("First-only row").closest("tr")!, { metaKey: true });

    expect(useUi.getState().tabRouteVia).toEqual({ L3: ["u-work"] });
    // The last page (no cursor) ends Load more: no button, no footer.
    expect(screen.queryByRole("button", { name: "load more" })).toBeNull();
    expect(screen.queryByText(/Showing the/)).toBeNull();
  });

  it("a merged answer's Load more follows the cursor, not the upper-bound total; one identity keeps the count rule", async () => {
    const merged = (cursor?: string) => ({
      ...okPayload([row({ number: 1, title: "Only row", as: ["u-work"] })], 5),
      ...(cursor === undefined ? {} : { cursor }),
      sources: sourcesOf("u-work", "u-home"),
    });
    stubBrowseFetch(() => merged());
    const first = renderHomeAndWork();
    await waitFor(() => expect(screen.getByText("Only row")).toBeDefined());
    expect(screen.queryByRole("button", { name: "load more" })).toBeNull();
    expect(screen.queryByText(/Showing the 1/)).toBeNull();
    first.container.remove();
    cleanup();

    stubBrowseFetch(() => merged("CURSOR2"));
    renderHomeAndWork();
    await waitFor(() => expect(screen.getByRole("button", { name: "load more" })).toBeDefined());
    cleanup();

    stubBrowseFetch(() => okPayload([row({ number: 1, title: "Only row" })], 5));
    renderHomeAndWork();
    await waitFor(() => expect(screen.getByText(/Showing the 1/)).toBeDefined());
  });

  it("hubot degraded on a refresh after Load more: no shared-window row carries via; a gap row (off the refreshed first page, still on a Load-more page) carries none (R2)", async () => {
    let refreshed = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          const after = url.searchParams.get("after");
          const payload =
            after === "CURSOR2"
              ? {
                  rows: [row({ number: 2, title: "Gap row", as: ["u-home"] })],
                  total: 2,
                  viewer: "octo",
                  remote: { status: "ok" as const },
                  sources: sourcesOf("u-work", "u-home"),
                }
              : refreshed
                ? {
                    // The server recomputed the first page with hubot degraded: no via anywhere.
                    rows: [row({ number: 1, title: "Shared row", as: ["u-work"] })],
                    total: 2,
                    cursor: "CURSOR2",
                    viewer: "octo",
                    remote: { status: "ok" as const },
                    sources: [
                      { identityKey: "u-work", status: "ok" as const },
                      { identityKey: "u-home", status: "rate-limited" as const },
                    ],
                  }
                : {
                    rows: [
                      row({ number: 1, title: "Shared row", as: ["u-work"], via: ["u-work"] }),
                      row({ number: 2, title: "Gap row", as: ["u-work"], via: ["u-work"] }),
                    ],
                    total: 2,
                    cursor: "CURSOR2",
                    viewer: "octo",
                    remote: { status: "ok" as const },
                    sources: sourcesOf("u-work", "u-home"),
                  };
          return Promise.resolve(new Response(JSON.stringify(payload)));
        }),
      ),
    );

    const { client } = renderHomeAndWork();
    await waitFor(() => expect(screen.getByText("Shared row")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "load more" }));
    await waitFor(() => expect(screen.getAllByText("Gap row").length).toBeGreaterThan(0));

    refreshed = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: browsePrefix() });
    });
    await waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.filter(([p]) => typeof p === "string" && !p.includes("after="))
          .length,
      ).toBeGreaterThan(1),
    );
    await act(async () => {});

    fireEvent.click(screen.getByText("Shared row").closest("tr")!, { metaKey: true });
    fireEvent.click(screen.getByText("Gap row").closest("tr")!, { metaKey: true });
    expect(useUi.getState().tabRouteVia).toEqual({});
  });

  it("every source degraded on a refresh: the server's own last good rows show, and opening one records no via", async () => {
    let degraded = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          const payload = degraded
            ? {
                rows: [row({ number: 1, title: "Shared row", as: ["u-work"] })],
                total: 1,
                viewer: "octo",
                remote: { status: "rate-limited" as const },
                sources: [
                  { identityKey: "u-work", status: "rate-limited" as const },
                  { identityKey: "u-home", status: "rate-limited" as const },
                ],
              }
            : {
                rows: [row({ number: 1, title: "Shared row", as: ["u-work"], via: ["u-work"] })],
                total: 1,
                viewer: "octo",
                remote: { status: "ok" as const },
                sources: sourcesOf("u-work", "u-home"),
              };
          return Promise.resolve(new Response(JSON.stringify(payload)));
        }),
      ),
    );

    const { client } = renderHomeAndWork();
    await waitFor(() => expect(screen.getByText("Shared row")).toBeDefined());
    degraded = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: browsePrefix() });
    });
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(1));
    await act(async () => {});
    await waitFor(() => expect(screen.getByText("Shared row")).toBeDefined());
    fireEvent.click(screen.getByText("Shared row").closest("tr")!, { metaKey: true });
    expect(useUi.getState().tabRouteVia).toEqual({});
  });

  it("on the degraded path the last good page's rows stay and still merge with the Load-more pages", async () => {
    let degraded = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          const after = url.searchParams.get("after");
          const payload =
            after === "CURSOR2"
              ? {
                  rows: [row({ number: 1, title: "Shared row", as: ["u-home"] })],
                  total: 1,
                  viewer: "octo",
                  remote: { status: "ok" as const },
                  sources: sourcesOf("u-work", "u-home"),
                }
              : degraded
                ? {
                    rows: [row({ number: 1, title: "Shared row", as: ["u-work"] })],
                    total: 1,
                    viewer: "octo",
                    remote: { status: "rate-limited" as const },
                    sources: [
                      { identityKey: "u-work", status: "rate-limited" as const },
                      { identityKey: "u-home", status: "rate-limited" as const },
                    ],
                  }
                : {
                    rows: [
                      row({ number: 1, title: "Shared row", as: ["u-work"], via: ["u-work"] }),
                    ],
                    total: 1,
                    cursor: "CURSOR2",
                    viewer: "octo",
                    remote: { status: "ok" as const },
                    sources: sourcesOf("u-work", "u-home"),
                  };
          return Promise.resolve(new Response(JSON.stringify(payload)));
        }),
      ),
    );

    const { client } = renderHomeAndWork();
    await waitFor(() => expect(screen.getByText("Shared row")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "load more" }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(1));
    await act(async () => {});

    degraded = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: browsePrefix() });
    });
    await act(async () => {});
    expect(screen.getByText("Shared row")).toBeDefined();
    fireEvent.click(screen.getByText("Shared row").closest("tr")!, { metaKey: true });
    // The last good page's row merged with the Load-more page: two identities, so no via.
    expect(useUi.getState().tabRouteVia).toEqual({});
  });

  it("keyboard open, multi-select, group open, row menu open and remote search all forward via", async () => {
    resetUi({
      pr: null,
      tabs: [testRef(99)],
      tabGroups: [{ id: "g1", name: "Existing", color: "teal", keys: ["L99"] }],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          const q = url.searchParams.get("q");
          const payload = q
            ? {
                rows: [row({ number: 5, title: "Remote hit", searchRank: 0 })],
                total: 1,
                viewer: "octo",
                remote: { status: "ok" as const },
              }
            : {
                rows: [
                  row({
                    number: 1,
                    title: "First row",
                    updatedAt: "2026-09-04T00:00:00Z",
                    as: ["u-work"],
                    via: ["u-work"],
                    stack: { key: "S9", number: 9, size: 2, position: 2, baseRefName: "main" },
                  }),
                  row({
                    number: 2,
                    title: "Second row",
                    updatedAt: "2026-09-03T00:00:00Z",
                    as: ["u-work"],
                    via: ["u-work"],
                    stack: { key: "S9", number: 9, size: 2, position: 1, baseRefName: "main" },
                  }),
                  row({
                    number: 3,
                    title: "Third row",
                    updatedAt: "2026-09-02T00:00:00Z",
                    as: ["u-work"],
                    via: ["u-work"],
                  }),
                  row({
                    number: 4,
                    title: "Fourth row",
                    updatedAt: "2026-09-01T00:00:00Z",
                    as: ["u-work"],
                    via: ["u-work"],
                  }),
                ],
                total: 50,
                viewer: "octo",
                remote: { status: "ok" as const },
              };
          return Promise.resolve(new Response(JSON.stringify(payload)));
        }),
      ),
    );

    setLandingScope(ownerScope("octo"));
    const { container } = renderHomeAndWork();
    await waitFor(() => expect(screen.getByText("First row")).toBeDefined());

    // 1. Stack header "Open all as group" forwards `via` for #1 and #2.
    const stackOpenBtn = container.querySelector<HTMLButtonElement>(
      '[data-browse-part="open-all-group-btn"]',
    )!;
    fireEvent.click(stackOpenBtn);
    expect(useUi.getState().tabRouteVia).toEqual({
      L1: ["u-work"],
      L2: ["u-work"],
    });

    // 2. Multi-select (#3) + "Open in background" forwards `via`.
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select octo/purr#3" }));
    fireEvent.click(screen.getByRole("button", { name: "Open in background" }));
    expect(useUi.getState().tabRouteVia["L3"]).toEqual(["u-work"]);

    // 3. Row ⋯ menu ("Add to group" → Existing) on unopened #4 calls `onEnsureOpen` with `via`.
    fireEvent.click(screen.getByRole("button", { name: "Actions for octo/purr#4" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Existing" }));
    expect(useUi.getState().tabRouteVia["L4"]).toEqual(["u-work"]);

    // 4. A remote search hit (#5) is a ranked text answer: it carries no `via`, so opening it by
    //    keyboard `⇧Enter` and `Enter` relays none.
    fireEvent.change(screen.getByLabelText("Filter visible pull requests"), {
      target: { value: "Remote hit" },
    });
    await waitFor(() => expect(screen.getByText("Remote hit")).toBeDefined());
    const browserRoot = container.querySelector('[tabindex="-1"]')!;
    fireEvent.keyDown(browserRoot, { key: "Enter", shiftKey: true });
    expect(useUi.getState().tabRouteVia["L5"]).toBeUndefined();

    resetUi({ pr: null, tabs: [] });
    fireEvent.keyDown(browserRoot, { key: "Enter" });
    expect(useUi.getState().tabRouteVia["L5"]).toBeUndefined();
  });
});

const titlesInOrder = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('[data-browse-part="title-text"]')].map(
    (node) => node.textContent ?? "",
  );
const roleCellOf = (title: string): string | undefined =>
  [...(screen.getByText(title).closest("tr")?.querySelectorAll("td") ?? [])]
    .map((cell) => cell.textContent ?? "")
    .find((text) => /^[ARVM]+$/.test(text));
const courtDotOf = (title: string): Element | null | undefined =>
  screen.getByText(title).closest("tr")?.querySelector('[data-browse-part="court-dot"]');

describe("PrBrowser: you as every identity (spec §4)", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => vi.unstubAllGlobals());

  it("browse row: Waiting on you is on when only the second identity is requested; court sort ranks it with yours; an unrelated re-render hands the sort the same set", async () => {
    persistGlobal({ browseSortField: "court", browseSortDirection: "desc" });
    stubBrowseFetch(() =>
      okPayload([
        row({
          number: 1,
          title: "Asks dave",
          author: "carol",
          updatedAt: "2026-08-30T00:00:00Z",
          reviewRequests: [{ login: "dave", asCodeOwner: false }],
        }),
        row({
          number: 2,
          title: "Asks hubot",
          author: "carol",
          updatedAt: "2026-08-10T00:00:00Z",
          reviewRequests: [{ login: "hubot", asCodeOwner: false }],
        }),
        row({
          number: 3,
          title: "Octo's draft",
          author: "octo",
          isDraft: true,
          updatedAt: "2026-08-20T00:00:00Z",
        }),
      ]),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedAuth(makeAuth({ login: "octo", you: ["octo", "hubot"] }));
    client.setQueryData(launchKey, launchAnswer());
    client.setQueryData(recentPrsKey(), heldRecents());
    const { container } = render(
      <QueryClientProvider client={client}>
        <OpenTabRevisionsProvider>
          <PrBrowser />
        </OpenTabRevisionsProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText("Asks hubot")).toBeDefined());

    // Court sort: both of yours first (newest first among them), then the reviewers' court.
    expect(titlesInOrder(container)).toEqual(["Octo's draft", "Asks hubot", "Asks dave"]);
    expect(courtDotOf("Asks hubot")?.hasAttribute("data-yours")).toBe(true);
    expect(courtDotOf("Asks dave")?.hasAttribute("data-yours")).toBe(false);

    // An unrelated re-render hands the sort the same set: a new auth answer with the same `you`
    // re-renders the dashboard, and structural sharing keeps the set's array, so nothing the sort
    // reads is another than before and it doesn't run again.
    const sorted = vi.mocked(sortRows).mock.calls.length;
    act(() => {
      seedAuth(makeAuth({ login: "octo", warning: "unrelated", you: ["octo", "hubot"] }));
    });
    expect(vi.mocked(sortRows).mock.calls.length).toBe(sorted);
    expect(vi.mocked(sortRows).mock.lastCall?.[3]).toEqual([
      { host: "github.com", you: ["octo", "hubot"] },
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Waiting on you" }));
    await waitFor(() => expect(screen.queryByText("Asks dave")).toBeNull());
    expect(screen.getByText("Asks hubot")).toBeDefined();
    expect(screen.getByText("Octo's draft")).toBeDefined();
  });

  it("role letters: R for a request to either identity; A for either as author", async () => {
    stubBrowseFetch(() =>
      okPayload([
        row({
          number: 1,
          title: "Asks hubot",
          author: "carol",
          reviewRequests: [{ login: "HUBOT", asCodeOwner: false }],
        }),
        row({ number: 2, title: "Hubot's own", author: "hubot" }),
        row({
          number: 3,
          title: "Octo's own, hubot reviewed",
          author: "octo",
          latestReviews: [
            { author: "hubot", state: "APPROVED", submittedAt: "2026-08-01T00:00:00Z" },
          ],
        }),
        row({ number: 4, title: "Carol's", author: "carol" }),
      ]),
    );
    renderBrowser("octo");
    act(() => {
      seedAuth(makeAuth({ login: "octo", you: ["octo", "hubot"] }));
    });
    await waitFor(() => expect(screen.getByText("Carol's")).toBeDefined());
    await waitFor(() => expect(roleCellOf("Asks hubot")).toBe("R"));
    expect(roleCellOf("Hubot's own")).toBe("A");
    expect(roleCellOf("Octo's own, hubot reviewed")).toBe("AV");
    expect(roleCellOf("Carol's")).toBeUndefined();
  });
});

// The identity list UI (PR 5b, Task B3): the As column, the Identity filter row with each
// source's status, Load, and the prompt. A merged answer is one with `sources`.
const octo = {
  identityKey: "u-octo",
  login: "octo",
  source: "gh" as const,
  status: "active" as const,
  confirmed: true,
};
const hubot = {
  identityKey: "u-hubot",
  login: "hubot",
  source: "token" as const,
  status: "available" as const,
  confirmed: true,
};
const carol = { ...hubot, identityKey: "u-carol", login: "carol" };
const twoAuth = (extra: Partial<Parameters<typeof makeAuth>[0]> = {}) =>
  makeAuth({ login: "octo", you: ["octo", "hubot"], identities: [octo, hubot], ...extra });
const src = (identityKey: string, rest: Partial<BrowseSource> = {}): BrowseSource => ({
  identityKey,
  status: "ok",
  ...rest,
});
const merged = (
  rows: BrowsePrRow[],
  sources: BrowseSource[],
  rest: Partial<FoundRows> = {},
): FoundRows => ({ ...okPayload(rows), sources, ...rest });

/** Records browse URLs and POST bodies; answers browse with `answer(url, n)`. */
const stubMerged = (
  answer: (url: URL, n: number) => FoundRows,
  post: (path: string, body: unknown) => unknown = () => ({}),
  gate?: Promise<unknown>,
): { calls: string[]; posts: Array<{ path: string; body: unknown }> } => {
  const calls: string[] = [];
  const posts: Array<{ path: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      listsFetch((path: string, init?: RequestInit) => {
        const url = new URL(path, "http://localhost");
        if (url.pathname === "/api/lists/browse") {
          calls.push(path);
          return Promise.resolve(new Response(JSON.stringify(answer(url, calls.length))));
        }
        if (init?.method === "POST") {
          const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
          posts.push({ path: url.pathname, body });
          const result = post(url.pathname, body);
          return (gate ?? Promise.resolve()).then(() =>
            result instanceof Response ? result : new Response(JSON.stringify(result)),
          );
        }
        return Promise.resolve(new Response("{}"));
      }),
    ),
  );
  return { calls, posts };
};

const advance = async (ms: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

const identityRow = (): HTMLElement | null =>
  document.querySelector<HTMLElement>("[data-identity-filter]");
const toggle = (name: string) => within(identityRow()!).getByRole("button", { name });
const carolToggle = (): HTMLElement =>
  identityRow()!.querySelector<HTMLElement>('[data-identity-user="u-carol"]')!;
const hubotToggle = () =>
  identityRow()!.querySelector<HTMLElement>('[data-identity-user="u-hubot"]')!;

describe("PrBrowser identity list (merged answers)", () => {
  const renderMerged = (
    auth = twoAuth(),
    revisions?: Readonly<Record<string, string | null>>,
    client?: QueryClient,
  ) => renderBrowser("octo", undefined, auth, revisions, client);
  /** The time of the row `n`th from the newest. */
  const at = (n: number): string => new Date(Date.UTC(2026, 7, 30) - n * 60_000).toISOString();
  const shownTitles = (): (string | null)[] =>
    [...document.querySelectorAll('[data-browse-part="title-text"]')].map((el) => el.textContent);
  beforeEach(() => {
    persistGlobal({
      browseFilter: "involves",
      browseGroupByRepo: false,
      browseRefinements: [],
      browseReview: "any",
      browseIdentities: [],
    });
    resetUi({ pr: null, tabs: [], tabGroups: [] });
    setLandingScope(repoScope("octo/purr"));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetAccountRevisionForTests();
  });

  it("octocat ok and hubot budget on first load: octocat's rows render, search stays available, the refresh keeps its interval, and hubot's toggle shows the refusal", async () => {
    stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [src("u-octo"), src("u-hubot", { status: "budget", remaining: 0 })],
      ),
    );
    renderMerged();
    await waitFor(() => expect(screen.getByText("Octo row")).toBeDefined());
    // The identity row is a lazy chunk: it lands after the table.
    await waitFor(() => expect(identityRow()).not.toBeNull());
    expect(hubotToggle().getAttribute("data-status")).toBe("budget");
    expect(screen.getByRole("textbox", { name: "Filter visible pull requests" })).toBeDefined();
    expect(screen.queryByText(/rate-limited|budget is spent/i)).toBeNull();
    fireEvent.mouseEnter(hubotToggle());
    expect(await screen.findByText(/hubot didn't answer/)).toBeDefined();
    // The page stays ok (only one source is degraded): the refresh interval is today's.
    const { browseRefetchInterval } = await import("../lib/useBrowseRefresh.ts");
    expect(
      browseRefetchInterval(true, "ok", null, [
        src("u-octo"),
        src("u-hubot", { status: "budget", remaining: 0 }),
      ]),
    ).toBe(60_000);
  });

  it("the Identity row: All identities pressed by default; pressing hubot refetches with identities=u-hubot and persists browseIdentities", async () => {
    const { calls } = stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [src("u-octo"), src("u-hubot")],
      ),
    );
    renderMerged();
    await waitFor(() => expect(identityRow()).not.toBeNull());
    expect(toggle("All identities").getAttribute("aria-pressed")).toBe("true");
    expect(calls[0]).not.toContain("identities=");
    fireEvent.click(hubotToggle());
    await waitFor(() => expect(calls.at(-1)).toContain("identities=u-hubot"));
    expect(readGlobal().browseIdentities).toEqual(["u-hubot"]);
    expect(toggle("All identities").getAttribute("aria-pressed")).toBe("false");
    expect(hubotToggle().getAttribute("aria-pressed")).toBe("true");
    // Deselecting the last identity selects All again.
    fireEvent.click(hubotToggle());
    await waitFor(() => expect(toggle("All identities").getAttribute("aria-pressed")).toBe("true"));
    expect(readGlobal().browseIdentities).toEqual([]);
  });

  it("a not-live source shows Load; clicking posts /api/hosts/github.com/auth/identities/load and refetches the list", async () => {
    let loaded = false;
    const { calls, posts } = stubMerged(
      () =>
        merged(
          [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
          [src("u-octo"), src("u-hubot", { status: loaded ? "ok" : "not-live" })],
        ),
      () => {
        loaded = true;
        return twoAuth();
      },
    );
    renderMerged();
    const load = await screen.findByRole("button", { name: "Load @hubot" });
    const before = calls.length;
    fireEvent.click(load);
    await waitFor(() =>
      expect(posts).toEqual([
        { path: "/api/hosts/github.com/auth/identities/load", body: { identityKey: "u-hubot" } },
      ]),
    );
    await waitFor(() => expect(calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load @hubot" })).toBeNull());
  });

  it("a Load clicked while the account is read again goes as the account shown at the click", async () => {
    stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [src("u-octo"), src("u-hubot", { status: "not-live" })],
      ),
    );
    renderMerged();
    const load = await screen.findByRole("button", { name: "Load @hubot" });
    const answered = fetch;
    const accounts = Promise.withResolvers<Response>();
    const loads: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) => {
        if (isHostsUrl(path)) return accounts.promise;
        if (path.endsWith("/identities/load")) {
          loads.push(new Headers(init?.headers).get("x-purr-account"));
        }
        return answered(path, init);
      }),
    );
    const shown = accountRevision();
    const reread = rereadHost("github.com");
    fireEvent.click(load);
    await act(async () => {
      accounts.resolve(
        new Response(JSON.stringify(hostsAnswer(readyHost(twoAuth({ revision: "rev-other" }))))),
      );
      await reread;
    });
    await waitFor(() => expect(loads).toEqual([shown]));
    expect(accountRevision()).toBe("rev-other");
  });

  it("a signed-out source with three stored identities offers Try again after a keychain refusal, else Settings; two stored offer neither", async () => {
    stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [src("u-octo"), src("u-hubot"), src("u-carol", { status: "signed-out" })],
      ),
    );
    renderMerged(
      twoAuth({
        identities: [octo, hubot, carol],
        warning: "The keychain refused",
        keychainRetry: true,
      }),
    );
    expect(await screen.findByRole("button", { name: "Try again" })).toBeDefined();
    expect(
      identityRow()!.querySelector('[data-identity-user="u-carol"]')!.hasAttribute("disabled"),
    ).toBe(true);
    act(() => {
      seedAuth(twoAuth({ identities: [octo, hubot, carol] }));
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
    expect(screen.getByRole("button", { name: "Settings" })).toBeDefined();
    cleanup();
    stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [src("u-octo"), src("u-hubot", { status: "signed-out" })],
      ),
    );
    renderMerged(twoAuth({ warning: "The keychain refused", keychainRetry: true }));
    await waitFor(() => expect(screen.getByText("Octo row")).toBeDefined());
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
  });

  it("a persisted hubot-only filter with hubot not live shows the prompt with Load and Show all identities", async () => {
    persistGlobal({ browseIdentities: ["u-hubot"] });
    const { calls } = stubMerged((url) =>
      merged(
        url.searchParams.get("identities") === "u-hubot"
          ? []
          : [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [
          src("u-octo", { status: url.searchParams.has("identities") ? "unselected" : "ok" }),
          src("u-hubot", { status: "not-live" }),
        ],
      ),
    );
    renderMerged();
    expect(await screen.findByText(/hubot isn't loaded/)).toBeDefined();
    expect(screen.getAllByRole("button", { name: "Load @hubot" }).length).toBeGreaterThan(0);
    expect(screen.queryByText(/No open pull requests/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all identities" }));
    await waitFor(() => expect(screen.getByText("Octo row")).toBeDefined());
    expect(screen.queryByText(/hubot isn't loaded/)).toBeNull();
    expect(calls.some((call) => call.includes("identities=u-hubot"))).toBe(true);
    expect(readGlobal().browseIdentities).toEqual([]);
  });

  it("a selection naming no stored identity reads as all and sends no identities", async () => {
    persistGlobal({ browseIdentities: ["u-gone"] });
    const { calls } = stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [src("u-octo"), src("u-hubot")],
      ),
    );
    renderMerged();
    await waitFor(() => expect(screen.getByText("Octo row")).toBeDefined());
    expect(calls.every((call) => !call.includes("identities="))).toBe(true);
    expect(toggle("All identities").getAttribute("aria-pressed")).toBe("true");
  });

  it("one identity: a persisted identity selection is never sent and no identity UI renders", async () => {
    persistGlobal({ browseIdentities: ["u-hubot"] });
    const { calls } = stubBrowseFetch(() => okPayload([row({ number: 1, title: "Solo row" })]));
    renderBrowser("octo");
    await waitFor(() => expect(screen.getByText("Solo row")).toBeDefined());
    expect(calls.every((call) => !call.includes("identities="))).toBe(true);
    expect(identityRow()).toBeNull();
    expect(document.querySelector("[data-identity-tag]")).toBeNull();
  });

  it("a loading source re-polls at its retryAfterMs and stops once it answers", async () => {
    // `useVisibleAndFocused` reads `document.hasFocus()` at mount (jsdom says false until
    // something has focus) and the poll is a timer: fake both so the test runs alone, in the
    // file and under load alike.
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.useFakeTimers();
    const { calls } = stubMerged((_url, n) =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [
          src("u-octo"),
          n < 3 ? src("u-hubot", { status: "loading", retryAfterMs: 1000 }) : src("u-hubot"),
        ],
      ),
    );
    renderMerged();
    await advance(0);
    await advance(0);
    expect(calls.length).toBe(1);
    await advance(900);
    expect(calls.length).toBe(1);
    await advance(100);
    await advance(0);
    expect(calls.length).toBe(2);
    await advance(1000);
    await advance(0);
    expect(calls.length).toBe(3);
    await advance(30_000);
    expect(calls.length).toBe(3);
  });

  it("one identity: a failed Load more keeps the button, toasts, and the next click continues", async () => {
    dismissToast();
    let afterCalls = 0;
    stubMerged((url) => {
      if (url.searchParams.get("after") === null) {
        return { ...okPayload([row({ number: 1, title: "Page one" })], 2), cursor: "c2" };
      }
      afterCalls += 1;
      // A failed page: 200, no rows, no cursor, a degraded remote.
      return afterCalls === 1
        ? { ...okPayload([], 2), remote: { status: "offline" } }
        : okPayload([row({ number: 2, title: "Page two" })], 2);
    });
    renderBrowser("octo");
    fireEvent.click(await screen.findByRole("button", { name: "load more" }));
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Could not load more"));
    expect(screen.getByRole("button", { name: "load more" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "load more" }));
    await waitFor(() => expect(screen.getByText("Page two")).toBeDefined());
  });

  describe("one identity: a list opened again, as after a PR", () => {
    /** What the server says next: some rows, or how the read failed. */
    type Said = string[] | RemoteSearchState;
    const OFFLINE: RemoteSearchState = { status: "offline" };
    const EMPTY = /^No involved pull requests/;
    const only = makeAuth({ login: "octo" });
    const signedOut = makeAuth({
      revision: "rev.2",
      state: "signed-out",
      login: null,
      source: null,
      identities: [],
    });
    afterEach(() => {
      cleanup();
      queryClient.clear();
      persistGlobal({ browseState: "open" });
    });

    /**
     * The list, read well as `first`, left and opened again; `away` happens in between, and says
     * what the server answers from then on. `commits` are the rows as each commit left them.
     */
    const openedAgain = async (first: string[], away: () => Said = () => first) => {
      let said: (url: URL) => Said = () => first;
      const { calls } = stubMerged((url) => {
        const now = said(url);
        return Array.isArray(now)
          ? okPayload(now.map((title, index) => row({ number: index + 1, title, author: "octo" })))
          : { ...okPayload([]), remote: now };
      });
      // The app's own client, whose held lists an account's move reaches.
      const client = queryClient;
      renderBrowser("octo", undefined, only, undefined, client);
      if (first.length > 0) await waitFor(() => expect(shownTitles()).toEqual(first));
      else await screen.findByText(EMPTY);
      cleanup();
      const since = away();
      said = () => since;
      // As the page's own: what the reader left is held, and is shown at once.
      const commits: (string | null)[][] = [];
      render(
        <QueryClientProvider client={client}>
          <Profiler id="list" onRender={() => commits.push(shownTitles())}>
            <PrBrowser />
          </Profiler>
        </QueryClientProvider>,
      );
      return {
        calls,
        commits,
        says: (next: Said | ((url: URL) => Said)): void => {
          said = typeof next === "function" ? next : () => next;
        },
        reread: () => act(() => client.refetchQueries({ queryKey: browsePrefix() })),
      };
    };

    it.each<[string, RemoteSearchState, RegExp]>([
      ["offline", OFFLINE, /^Offline — showing what purr already has/],
      ["rate limited", { status: "rate-limited" }, /^GitHub rate-limited.*what purr already has/],
      ["a server error", { status: "error", message: "broke" }, /^broke — showing what purr/],
      [
        "held back for the few requests left",
        { status: "budget", remaining: 450 },
        /^GitHub rate-limited.*what purr already has/,
      ],
    ])("keeps its rows when its first refresh fails: %s", async (_how, failure, notice) => {
      const { calls, says, reread } = await openedAgain(["Held row"]);
      expect(shownTitles()).toEqual(["Held row"]);
      // Only a refresh nobody asked for is held back.
      says((url) =>
        failure.status === "budget" && url.searchParams.get("background") !== "1"
          ? ["Asked for"]
          : failure,
      );
      await reread();
      await screen.findByText(notice);
      expect(calls).toHaveLength(2);
      expect(shownTitles()).toEqual(["Held row"]);
      expect(screen.queryByText(EMPTY)).toBeNull();
      says(["New row"]);
      await reread();
      await waitFor(() => expect(shownTitles()).toEqual(["New row"]));
      expect(screen.queryByText(notice)).toBeNull();
    });

    it("keeps the rows of the list gone back to, not those of the one left", async () => {
      const { says, reread } = await openedAgain(["Involved row"]);
      says(["Created row"]);
      fireEvent.click(screen.getByRole("button", { name: "Created" }));
      await waitFor(() => expect(shownTitles()).toEqual(["Created row"]));
      fireEvent.click(screen.getByRole("button", { name: "Involved" }));
      await waitFor(() => expect(shownTitles()).toEqual(["Involved row"]));
      says(OFFLINE);
      await reread();
      await screen.findByText(/^Offline/);
      expect(shownTitles()).toEqual(["Involved row"]);
    });

    it.each<[string, () => void]>([
      ["filter", () => fireEvent.click(screen.getByRole("button", { name: "Created" }))],
      ["state", () => fireEvent.click(screen.getByRole("button", { name: "Recently closed" }))],
      ["scope", () => act(() => setLandingScope(ownerScope("octo")))],
    ])("shows none of its rows under another %s that can't be read", async (_what, change) => {
      const { calls, says } = await openedAgain(["Held row"]);
      says(OFFLINE);
      change();
      await screen.findByText(/^Offline/);
      expect(calls).toHaveLength(2);
      expect(shownTitles()).toEqual([]);
    });

    const press = (name: string): void => {
      fireEvent.click(screen.getByRole("button", { name }));
    };
    it.each<[string, () => void, () => void]>([
      ["filter", () => press("Created"), () => press("Involved")],
      ["state", () => press("Recently closed"), () => press("Open")],
      [
        "scope",
        () => act(() => setLandingScope(ownerScope("octo"))),
        () => act(() => setLandingScope(repoScope("octo/purr"))),
      ],
    ])(
      "shows none of its rows, in no commit, under another %s that failed before",
      async (_what, change, back) => {
        const { calls, commits, says } = await openedAgain(["Held row"]);
        says(OFFLINE);
        change();
        await screen.findByText(/^Offline/);
        back();
        await waitFor(() => expect(shownTitles()).toEqual(["Held row"]));
        commits.length = 0;
        change();
        await screen.findByText(/^Offline/);
        expect(calls, "both lists are held").toHaveLength(2);
        expect(commits.length).toBeGreaterThan(0);
        expect(commits.flat()).toEqual([]);
      },
    );

    describe.each<[string, AuthPayload, RemoteSearchState]>([
      ["another account", makeAuth({ login: "hubot", revision: "rev.2" }), OFFLINE],
      ["nobody", signedOut, { status: "error", code: "signed-out", message: "Signed out" }],
    ])("shows none of its rows to %s", (_who, auth, failure) => {
      it("signed in while its refresh fails", async () => {
        const { calls, says, reread } = await openedAgain(["Held row"]);
        says(OFFLINE);
        await reread();
        await screen.findByText(/^Offline/);
        expect(shownTitles()).toEqual(["Held row"]);
        says(failure);
        act(() => seedAuth(auth));
        expect(shownTitles()).toEqual([]);
        await waitFor(() => expect(calls).toHaveLength(3));
        await screen.findByText(EMPTY);
      });

      it("signed in while it was left", async () => {
        const { calls } = await openedAgain(["Held row"], () => {
          seedAuth(auth);
          return failure;
        });
        expect(shownTitles()).toEqual([]);
        await screen.findByText(EMPTY);
        expect(calls).toHaveLength(2);
        expect(shownTitles()).toEqual([]);
      });
    });

    it("says that it is empty when it is, also while a refresh fails", async () => {
      const { says, reread } = await openedAgain([]);
      expect(screen.getByText(EMPTY)).toBeDefined();
      says(OFFLINE);
      await reread();
      await screen.findByText(/^Offline/);
      expect(screen.getByText(EMPTY)).toBeDefined();
    });

    it("has no rows once a refresh found none, whatever the next one says", async () => {
      const { says, reread } = await openedAgain(["Held row"]);
      says([]);
      await reread();
      await screen.findByText(EMPTY);
      says(OFFLINE);
      await reread();
      await screen.findByText(/^Offline/);
      expect(shownTitles()).toEqual([]);
      expect(screen.getByText(EMPTY)).toBeDefined();
    });
  });

  it("one identity: a Load more that lands after a filter switch changes nothing", async () => {
    let release: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) => {
          const url = new URL(path, "http://localhost");
          if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
          if (url.searchParams.get("after") !== null) {
            return new Promise<Response>((resolve) => {
              release = resolve;
            });
          }
          const created = url.searchParams.get("filter") !== "involves";
          return Promise.resolve(
            new Response(
              JSON.stringify({
                ...okPayload(
                  [
                    row({
                      number: created ? 5 : 1,
                      title: created ? "Created one" : "Involved one",
                      author: "octo",
                    }),
                  ],
                  9,
                ),
                cursor: created ? "cc" : "ci",
              }),
            ),
          );
        }),
      ),
    );
    renderBrowser("octo");
    fireEvent.click(await screen.findByRole("button", { name: "load more" }));
    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    await waitFor(() => expect(screen.getByText("Created one")).toBeDefined());
    await act(async () => {
      release?.(
        new Response(JSON.stringify(okPayload([row({ number: 2, title: "Late page" })], 9))),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByText("Late page")).toBeNull();
    expect(screen.getByRole("button", { name: "load more" })).toBeDefined();
  });

  it("a source that answers ok after Load more began restarts the list, and text search asks again", async () => {
    let hubotLive = false;
    const { calls } = stubMerged(
      (url) => {
        const hubotSource = src("u-hubot", { status: hubotLive ? "ok" : "not-live" });
        if (url.searchParams.get("after") !== null) {
          return merged(
            [row({ number: 2, title: "Page two", as: ["u-octo"] })],
            [src("u-octo"), hubotSource],
            {
              total: 150,
            },
          );
        }
        return merged(
          [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
          [src("u-octo"), hubotSource],
          {
            total: hubotLive ? 400 : 150,
            cursor: hubotLive ? "c-both" : "c-octo",
            totalExact: false,
          },
        );
      },
      () => {
        hubotLive = true;
        return twoAuth();
      },
    );
    renderMerged();
    fireEvent.click(await screen.findByRole("button", { name: "load more" }));
    await waitFor(() => expect(screen.getByText("Page two")).toBeDefined());
    expect(screen.queryByRole("button", { name: "load more" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Load @hubot" }));
    // The list starts over: the button returns and the extra page is gone.
    await waitFor(() => expect(screen.getByRole("button", { name: "load more" })).toBeDefined());
    expect(screen.queryByText("Page two")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Filter visible pull requests" }), {
      target: { value: "billing" },
    });
    await waitFor(() => expect(calls.some((call) => call.includes("q=billing"))).toBe(true), {
      timeout: 3000,
    });
  });

  it("an account that is late on a poll, then back, leaves the loaded pages as they are", async () => {
    let late = false;
    let newer = false;
    stubMerged((url) => {
      const hubotSource = src("u-hubot", late ? { status: "loading", retryAfterMs: 60_000 } : {});
      if (url.searchParams.get("after") !== null) {
        return merged(
          [
            row({ number: 3, title: "Octo 3", as: ["u-octo"], updatedAt: at(3) }),
            row({ number: 4, title: "Hubot 4", as: ["u-hubot"], updatedAt: at(4) }),
          ],
          [src("u-octo"), hubotSource],
        );
      }
      const hubots = newer
        ? row({ number: 9, title: "Hubot new", as: ["u-hubot"], updatedAt: at(0) })
        : row({ number: 2, title: "Hubot 2", as: ["u-hubot"], updatedAt: at(2) });
      return merged(
        [row({ number: 1, title: "Octo 1", as: ["u-octo"], updatedAt: at(1) }), hubots],
        [src("u-octo"), hubotSource],
        { total: 99, cursor: "c1", totalExact: false },
      );
    });
    const { client } = renderMerged();
    fireEvent.click(await screen.findByRole("button", { name: "load more" }));
    await screen.findByText("Hubot 4");
    const loaded = ["Octo 1", "Hubot 2", "Octo 3", "Hubot 4"];
    expect(shownTitles()).toEqual(loaded);
    late = true;
    await act(() => client.refetchQueries({ queryKey: browsePrefix() }));
    await waitFor(() => expect(hubotToggle().getAttribute("data-status")).toBe("loading"));
    expect(shownTitles()).toEqual(loaded);
    late = false;
    newer = true;
    await act(() => client.refetchQueries({ queryKey: browsePrefix() }));
    await screen.findByText("Hubot new");
    // The first page is what the accounts say now, and the loaded one stays.
    expect(shownTitles()).toEqual(["Hubot new", "Octo 1", "Octo 3", "Hubot 4"]);
  });

  it("an account that can't be read any more takes its loaded pages with it", async () => {
    let left = false;
    stubMerged((url) =>
      url.searchParams.get("after") !== null
        ? merged(
            [row({ number: 2, title: "Hubot 2", as: ["u-hubot"], updatedAt: at(2) })],
            [src("u-octo"), src("u-hubot")],
          )
        : merged(
            [row({ number: 1, title: "Octo 1", as: ["u-octo"], updatedAt: at(1) })],
            [src("u-octo"), src("u-hubot", { status: left ? "signed-out" : "ok" })],
            { total: 99, cursor: "c1", totalExact: false },
          ),
    );
    const { client } = renderMerged();
    fireEvent.click(await screen.findByRole("button", { name: "load more" }));
    await screen.findByText("Hubot 2");
    // The list says so before the page has heard it of the account itself.
    left = true;
    await act(() => client.refetchQueries({ queryKey: browsePrefix() }));
    await waitFor(() => expect(shownTitles()).toEqual(["Octo 1"]));
  });

  it("what typed words found stays while the second account loads, at no more searches", async () => {
    let live = false;
    const { calls } = stubMerged(
      (url) => {
        const sources = [src("u-octo"), src("u-hubot", { status: live ? "ok" : "not-live" })];
        return url.searchParams.get("q") === null
          ? merged([row({ number: 1, title: "Octo row", as: ["u-octo"] })], sources, {
              total: 99,
              cursor: "c1",
              totalExact: false,
            })
          : merged([row({ number: 7, title: "billing found", as: ["u-octo"] })], sources);
      },
      () => {
        live = true;
        return twoAuth();
      },
    );
    const lists = globalThis.fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      isHostsUrl(path)
        ? Promise.resolve(
            Response.json(
              hostsAnswer(readyHost(twoAuth(), undefined, { "u-hubot": live ? "hubot.1" : null })),
            ),
          )
        : lists(path, init),
    );
    // The page's own client: what a list was last read as is looked for in it.
    renderMerged(twoAuth(), { "u-hubot": null }, queryClient);
    await screen.findByText("Octo row");
    fireEvent.change(screen.getByRole("textbox", { name: "Filter visible pull requests" }), {
      target: { value: "billing" },
    });
    await screen.findByText("billing found", undefined, { timeout: 3000 });
    const before = calls.length;
    const seen: boolean[] = [];
    const watch = new MutationObserver(() => {
      seen.push(screen.queryByText("billing found") !== null);
    });
    watch.observe(document.body, { childList: true, subtree: true });
    fireEvent.click(await screen.findByRole("button", { name: "Load @hubot" }));
    await waitFor(() => expect(hubotToggle().getAttribute("data-status")).toBe("ok"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    watch.disconnect();
    expect(seen).not.toContain(false);
    const asked = calls.slice(before);
    expect(asked.filter((call) => call.includes("q=billing"))).toHaveLength(1);
    expect(asked.filter((call) => !call.includes("q=billing"))).toHaveLength(1);
    // Nobody asked for them: they leave the last requests to what is asked for.
    for (const call of asked) expect(call).toContain("background=1");
    queryClient.clear();
  });

  it("a text search with a loading source asks again and shows the late identity's matches", async () => {
    let searches = 0;
    stubMerged((url) => {
      if (url.searchParams.get("q") === null) {
        return merged(
          [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
          [src("u-octo"), src("u-hubot")],
          { total: 9, cursor: "c1", totalExact: false },
        );
      }
      searches += 1;
      return searches === 1
        ? merged(
            [row({ number: 7, title: "billing octo", as: ["u-octo"] })],
            [src("u-octo"), src("u-hubot", { status: "loading", retryAfterMs: 50 })],
          )
        : merged(
            [
              row({ number: 7, title: "billing octo", as: ["u-octo"] }),
              row({ number: 8, title: "billing hubot", as: ["u-hubot"] }),
            ],
            [src("u-octo"), src("u-hubot")],
          );
    });
    renderMerged();
    await screen.findByText("Octo row");
    fireEvent.change(screen.getByRole("textbox", { name: "Filter visible pull requests" }), {
      target: { value: "billing" },
    });
    await waitFor(() => expect(screen.getByText("billing hubot")).toBeDefined(), {
      timeout: 4000,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(searches).toBe(2);
  });

  it("one identity: a degraded text search still asks again at the server's deadline", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    let searches = 0;
    const { calls } = stubMerged((url) => {
      if (url.searchParams.get("q") === null) {
        return { ...okPayload([row({ number: 1, title: "Octo row" })], 9), cursor: "c1" };
      }
      searches += 1;
      return searches === 1
        ? {
            ...okPayload([], 0),
            remote: {
              status: "rate-limited",
              nextAttemptAt: new Date(Date.now() + 200).toISOString(),
            },
          }
        : okPayload([row({ number: 7, title: "billing one" })], 1);
    });
    renderBrowser("octo");
    await screen.findByText("Octo row");
    fireEvent.change(screen.getByRole("textbox", { name: "Filter visible pull requests" }), {
      target: { value: "billing" },
    });
    await waitFor(() => expect(screen.getByText("billing one")).toBeDefined(), { timeout: 6000 });
    expect(calls.filter((call) => call.includes("q=billing")).length).toBeGreaterThanOrEqual(2);
  });

  it("a selection whose only source is loading shows a loading line, not the empty-state copy", async () => {
    stubMerged(() =>
      merged(
        [],
        [
          src("u-octo", { status: "loading", retryAfterMs: 30_000 }),
          src("u-hubot", { status: "not-live" }),
        ],
      ),
    );
    renderMerged();
    await waitFor(() => expect(identityRow()).not.toBeNull());
    expect(screen.getByText("Loading…")).toBeDefined();
    expect(screen.queryByText(/No .*pull requests/)).toBeNull();
  });

  it("an account change drops the Load-more pages", async () => {
    await setAccountRevision("rev.1");
    stubMerged((url) =>
      url.searchParams.get("after") !== null
        ? merged([row({ number: 2, title: "Page two", as: ["u-octo"] })], [src("u-octo")], {
            total: 9,
            cursor: "c2",
          })
        : merged([row({ number: 1, title: "Octo row", as: ["u-octo"] })], [src("u-octo")], {
            total: 9,
            cursor: "c1",
          }),
    );
    renderMerged();
    fireEvent.click(await screen.findByRole("button", { name: "load more" }));
    await waitFor(() => expect(screen.getByText("Page two")).toBeDefined());
    await act(async () => {
      await setAccountRevision("rev.2");
    });
    await waitFor(() => expect(screen.queryByText("Page two")).toBeNull());
  });

  it("a Load answered after the account changed does not write the auth answer", async () => {
    await setAccountRevision("rev.1");
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    stubMerged(
      () =>
        merged(
          [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
          [src("u-octo"), src("u-hubot", { status: "not-live" })],
        ),
      () => makeAuth({ login: "octo", identities: [octo] }),
      gate,
    );
    renderMerged();
    fireEvent.click(await screen.findByRole("button", { name: "Load @hubot" }));
    await act(async () => {
      await setAccountRevision("rev.2");
    });
    const held = heldAuth();
    expect(held?.identities.map(({ identityKey }) => identityKey)).toEqual(["u-octo", "u-hubot"]);
    await act(async () => {
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(heldAuth()).toBe(held);
  });

  it("with hubot under 500 remaining and octocat healthy, only hubot's toggle marks its automatic refresh paused", async () => {
    stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [src("u-octo", { remaining: 4000 }), src("u-hubot", { remaining: 120 })],
        { remote: { status: "ok", remaining: 120 } },
      ),
    );
    renderMerged();
    await waitFor(() => expect(hubotToggle()).not.toBeNull());
    fireEvent.mouseEnter(hubotToggle());
    expect(await screen.findByText(/automatic refresh is paused/)).toBeDefined();
    expect(hubotToggle().hasAttribute("data-paused")).toBe(true);
    fireEvent.mouseLeave(hubotToggle());
    // Octocat's toggle names no pause: its budget is above 500.
    const octoToggle = identityRow()!.querySelector<HTMLElement>('[data-identity-user="u-octo"]')!;
    fireEvent.mouseEnter(octoToggle);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    expect(screen.queryByText(/automatic refresh is paused/)).toBeNull();
    expect(octoToggle.hasAttribute("data-paused")).toBe(false);
  });

  it("an identity refused by SSO while another answers: the notice names it and links to its authorization page", async () => {
    stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [
          src("u-octo", { remaining: 4200 }),
          src("u-hubot", {
            status: "error",
            code: "sso-required",
            org: "acme",
            url: "https://github.com/orgs/acme/sso?authorization_request=1",
            message: "Authorize purr for acme's single sign-on.",
          }),
        ],
      ),
    );
    renderMerged();
    await waitFor(() => expect(screen.getByText("Octo row")).toBeDefined());
    const notice = await screen.findByRole("status");
    expect(notice.hasAttribute("data-stale-sources-notice")).toBe(true);
    const hubotRow = notice.querySelector<HTMLElement>('[data-stale-source="u-hubot"]')!;
    expect(hubotRow.textContent).toContain("@hubot");
    const link = within(hubotRow).getByRole("link", {
      name: "Authorize purr for acme's single sign-on.",
    });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/orgs/acme/sso?authorization_request=1",
    );
  });

  it("renders stale sources notice and per-row As staleness cue when a paused identity serves cached rows", async () => {
    const lastGoodAt = new Date(Date.now() - 14 * 60_000).toISOString();
    const resetAt = new Date(Date.now() + 20 * 60_000).toISOString();
    stubMerged(() =>
      merged(
        [
          row({ number: 1, title: "Octo row", as: ["u-octo"] }),
          row({ number: 2, title: "Work cached row", as: ["u-hubot"] }),
        ],
        [
          src("u-octo", { remaining: 4200 }),
          src("u-hubot", { status: "budget", remaining: 320, lastGoodAt, resetAt }),
        ],
      ),
    );
    renderMerged({
      ...twoAuth(),
      identities: [
        {
          identityKey: "u-octo",
          login: "octo",
          source: "gh",
          status: "active",
          confirmed: true,
          color: "purple",
          label: null,
        },
        {
          identityKey: "u-hubot",
          login: "hubot",
          source: "gh",
          status: "available",
          confirmed: true,
          color: "teal",
          label: "Work",
        },
      ],
    });
    await waitFor(() => expect(screen.getByText("Work cached row")).toBeDefined());
    const notice = await screen.findByRole("status");
    expect(notice.hasAttribute("data-stale-sources-notice")).toBe(true);
    expect(notice.textContent).toContain("Work (@hubot)");
    expect(notice.textContent).toContain("paused: low API budget");
    expect(notice.textContent).toContain("showing results from");
    expect(notice.textContent).toContain("resets in");

    const staleTag = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '[data-identity-tag][data-identity-user="u-hubot"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    expect(staleTag.hasAttribute("data-identity-stale")).toBe(true);
    fireEvent.mouseEnter(staleTag);
    expect(
      await screen.findByText(
        /Work \(@hubot\) — cached results from .* \(paused: low API budget\)/,
      ),
    ).toBeDefined();
  });

  it("a degraded source under 500 does not claim the pause", async () => {
    stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [
          src("u-octo", { remaining: 4000 }),
          src("u-hubot", { status: "rate-limited", remaining: 0 }),
        ],
        { remote: { status: "ok", remaining: 0 } },
      ),
    );
    renderMerged();
    await waitFor(() => expect(hubotToggle()).not.toBeNull());
    fireEvent.mouseEnter(hubotToggle());
    expect(await screen.findByText(/hubot didn't answer/)).toBeDefined();
    expect(screen.queryByText(/automatic refresh is paused/)).toBeNull();
    expect(hubotToggle().hasAttribute("data-paused")).toBe(false);
  });

  it("BrowseIdentityFilter: switching off the last selected identity selects All (onChange null)", async () => {
    const { BrowseIdentityFilter } = await import("./multiIdentityUi.tsx");
    const onChange = vi.fn();
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <BrowseIdentityFilter
          sources={[src("u-octo", { status: "unselected" }), src("u-hubot")]}
          selected={["u-hubot"]}
          onChange={onChange}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(hubotToggle());
    expect(onChange).toHaveBeenLastCalledWith(null);
    fireEvent.click(identityRow()!.querySelector<HTMLElement>('[data-identity-user="u-octo"]')!);
    expect(onChange).toHaveBeenLastCalledWith(["u-hubot", "u-octo"]);
  });

  it("a Load more where hubot failed names @hubot in the control's caption", async () => {
    stubMerged((url) =>
      url.searchParams.has("after")
        ? merged(
            [row({ number: 2, title: "Page two", as: ["u-octo"] })],
            [src("u-octo"), src("u-hubot", { status: "error" })],
            { total: 9, cursor: "c2", totalExact: false },
          )
        : merged(
            [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
            [src("u-octo"), src("u-hubot")],
            { total: 9, cursor: "c1", totalExact: false },
          ),
    );
    renderMerged();
    const more = await screen.findByRole("button", { name: "load more" });
    expect(screen.getByText(/of up to 9/)).toBeDefined();
    fireEvent.click(more);
    await waitFor(() => expect(screen.getByText("Page two")).toBeDefined());
    expect(await screen.findByText(/@hubot didn't answer; Load more tries again/)).toBeDefined();
  });

  it("the footer says 'of N' when the total is exact", async () => {
    stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [src("u-octo"), src("u-hubot")],
        {
          total: 9,
          cursor: "c1",
        },
      ),
    );
    renderMerged();
    await waitFor(() => expect(screen.getByText(/most recently updated of 9/)).toBeDefined());
    expect(screen.queryByText(/of up to/)).toBeNull();
  });

  it("All puts the Identity row in single-identity mode: All identities disabled, live pills switch All, Load loads & selects", async () => {
    let hubotLive = false;
    const { calls, posts } = stubMerged(
      (url) => {
        if (url.searchParams.get("filter") === "all") {
          const picked = url.searchParams.get("identities");
          if (picked === "u-hubot") {
            return merged(
              [row({ number: 2, title: "Hubot all row", as: ["u-hubot"] })],
              [src("u-octo", { status: "unselected" }), src("u-hubot", { status: "ok" })],
            );
          }
          return merged(
            [row({ number: 1, title: "Octo all row", as: ["u-octo"] })],
            [
              src("u-octo", { status: "ok" }),
              src("u-hubot", { status: hubotLive ? "unselected" : "not-live" }),
            ],
          );
        }
        return merged(
          [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
          [src("u-octo"), src("u-hubot")],
        );
      },
      (path) => {
        if (path === "/api/hosts/github.com/auth/identities/load") hubotLive = true;
        return twoAuth();
      },
    );
    renderMerged();
    await waitFor(() => expect(identityRow()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "All" }));

    // All identities is disabled with tooltip; octo is highlighted; hubot shows Load.
    await waitFor(() => expect(screen.getByText("Octo all row")).toBeDefined());
    expect(toggle("All identities").hasAttribute("disabled")).toBe(true);
    expect(identityRow()!.hasAttribute("data-single-identity-mode")).toBe(true);
    const octoToggle = identityRow()!.querySelector<HTMLElement>('[data-identity-user="u-octo"]')!;
    expect(octoToggle.getAttribute("aria-pressed")).toBe("true");
    expect(hubotToggle().hasAttribute("disabled")).toBe(false);
    expect(hubotToggle().getAttribute("data-status")).toBe("not-live");

    // Clicking Load on not-live hubot loads it and immediately switches All to hubot.
    const loadBtn = within(identityRow()!).getByRole("button", { name: "Load @hubot" });
    fireEvent.click(loadBtn);
    await waitFor(() =>
      expect(posts).toEqual([
        { path: "/api/hosts/github.com/auth/identities/load", body: { identityKey: "u-hubot" } },
      ]),
    );
    await waitFor(() => expect(screen.getByText("Hubot all row")).toBeDefined());
    expect(calls.at(-1)).toContain("filter=all");
    expect(calls.at(-1)).toContain("identities=u-hubot");
    expect(hubotToggle().getAttribute("aria-pressed")).toBe("true");
    expect(octoToggle.getAttribute("aria-pressed")).toBe("false");

    // Clicking octo switches All back to octo without overwriting persisted browseIdentities.
    fireEvent.click(octoToggle);
    await waitFor(() => expect(calls.at(-1)).toContain("identities=u-octo"));
    expect(readGlobal().browseIdentities).toEqual([]);
  });

  it("two stored identities and an answer without sources: no identity toggles are invented", async () => {
    persistGlobal({ browseFilter: "all" });
    stubMerged(() => okPayload([row({ number: 1, title: "Octo all row" })]));
    renderMerged();
    await waitFor(() => expect(screen.getByText("Octo all row")).toBeDefined());
    // Only the empty placeholder that keeps the row's height; no toggle says anything.
    expect(document.querySelector("[data-identity-row-slot]")).not.toBeNull();
    await act(() => import("./multiIdentityUi.tsx"));
    expect(identityRow()).toBeNull();
  });

  it("On All, an identity the server reports signed out is asked for but never shown as the selection", async () => {
    persistGlobal({ browseFilter: "all" });
    // Before hubot is asked for, nothing says it cannot act; asked for, its credential is refused
    // and octo serves.
    const { calls } = stubMerged((url) =>
      merged(
        [row({ number: 1, title: "Octo all row", as: ["u-octo"] })],
        [
          src("u-octo"),
          src("u-hubot", {
            status: url.searchParams.get("identities") === "u-hubot" ? "signed-out" : "unselected",
          }),
        ],
      ),
    );
    // Settings' status for hubot says nothing about whether it can act; the server decides.
    renderMerged(twoAuth({ identities: [octo, { ...hubot, status: "needs-sign-in" }] }));
    await waitFor(() => expect(identityRow()).not.toBeNull());
    fireEvent.click(hubotToggle());
    await waitFor(() => expect(calls.at(-1)).toContain("identities=u-hubot"));
    await waitFor(() => expect(hubotToggle().getAttribute("data-status")).toBe("signed-out"));
    expect(hubotToggle().getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("Octo all row")).toBeDefined();
    const octoToggle = identityRow()!.querySelector<HTMLElement>('[data-identity-user="u-octo"]')!;
    await waitFor(() => expect(octoToggle.getAttribute("aria-pressed")).toBe("true"));
  });

  it("a first page that no longer lists an identity drops that identity's Load-more rows", async () => {
    let hubotStored = true;
    stubMerged((url) => {
      if (url.searchParams.get("after") !== null) {
        return merged(
          [row({ number: 2, title: "Hubot private extra row", as: ["u-hubot"] })],
          [src("u-octo"), src("u-hubot")],
        );
      }
      const first = [row({ number: 1, title: "Octo row", as: ["u-octo"] })];
      return hubotStored
        ? merged(first, [src("u-octo"), src("u-hubot")], { total: 9, cursor: "c1" })
        : okPayload(first);
    });
    const { client } = renderMerged();
    fireEvent.click(await screen.findByRole("button", { name: "load more" }));
    await waitFor(() => expect(screen.getByText("Hubot private extra row")).toBeDefined());
    hubotStored = false;
    act(() => {
      seedAuth(makeAuth({ login: "octo", identities: [octo] }));
    });
    await act(() => client.invalidateQueries({ queryKey: browsePrefix() }));
    await waitFor(() => expect(screen.queryByText("Hubot private extra row")).toBeNull());
    expect(screen.getByText("Octo row")).toBeDefined();
  });

  it("Refresh starts the list over: pages loaded before it are gone once it answers", async () => {
    let firstPages = 0;
    stubMerged((url) => {
      if (url.searchParams.get("after") !== null) {
        return merged(
          [row({ number: 2, title: "Page two", as: ["u-octo"] })],
          [src("u-octo"), src("u-hubot")],
        );
      }
      firstPages += 1;
      return merged(
        [row({ number: 1, title: `First page ${firstPages}`, as: ["u-octo"] })],
        [src("u-octo"), src("u-hubot")],
        { total: 9, cursor: "c1" },
      );
    });
    renderMerged();
    fireEvent.click(await screen.findByRole("button", { name: "load more" }));
    await waitFor(() => expect(screen.getByText("Page two")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.getByText("First page 2")).toBeDefined());
    expect(screen.queryByText("Page two")).toBeNull();
    expect(screen.getByRole("button", { name: "load more" })).toBeDefined();
  });

  it("an answer held only by the budget floor leaves Refresh usable, and it asks deliberately", async () => {
    let paused = false;
    const { calls } = stubMerged(() =>
      paused
        ? merged(
            [row({ number: 1, title: "Cached row", as: ["u-octo", "u-hubot"] })],
            [
              src("u-octo", { status: "budget", remaining: 450 }),
              src("u-hubot", { status: "budget", remaining: 450 }),
            ],
            { remote: { status: "budget", remaining: 450 } },
          )
        : merged(
            [row({ number: 1, title: "Cached row", as: ["u-octo", "u-hubot"] })],
            [src("u-octo"), src("u-hubot")],
          ),
    );
    const { client } = renderMerged();
    await screen.findByText("Cached row");
    paused = true;
    await act(() => client.invalidateQueries({ queryKey: browsePrefix() }));
    expect(calls.at(-1)).toContain("background=1");
    await screen.findByText(/GitHub rate-limited/);
    const refresh = screen.getByRole<HTMLButtonElement>("button", { name: "Refresh" });
    await waitFor(() => expect(refresh.disabled).toBe(false));
    const before = calls.length;
    fireEvent.click(refresh);
    await waitFor(() => expect(calls.length).toBe(before + 1));
    expect(calls.at(-1)).not.toContain("background=1");
    expect(screen.getByText("Cached row")).toBeDefined();
  });

  it("switching the identity filter resets Load-more pages, the cursor and the last good page", async () => {
    const answerFor = (url: URL): FoundRows => {
      const only = url.searchParams.get("identities");
      const after = url.searchParams.get("after");
      if (after !== null) {
        return merged(
          [row({ number: 2, title: "Page two", as: ["u-octo"] })],
          [src("u-octo"), src("u-hubot")],
          {
            total: 9,
            cursor: "c2",
          },
        );
      }
      return merged(
        [
          row({
            number: only === null ? 1 : 3,
            title: only === null ? "All first" : "Hubot first",
            as: [only ?? "u-octo"],
          }),
        ],
        [src("u-octo", { status: only === null ? "ok" : "unselected" }), src("u-hubot")],
        { total: 9, cursor: only === null ? "c1" : "h1" },
      );
    };
    const { calls } = stubMerged(answerFor);
    renderMerged();
    fireEvent.click(await screen.findByRole("button", { name: "load more" }));
    await waitFor(() => expect(screen.getByText("Page two")).toBeDefined());
    fireEvent.click(hubotToggle());
    await waitFor(() => expect(screen.getByText("Hubot first")).toBeDefined());
    // The extra page is gone and the cursor is the new first page's.
    expect(screen.queryByText("Page two")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "load more" }));
    await waitFor(() => expect(calls.at(-1)).toContain("after=h1"));
    expect(calls.at(-1)).toContain("identities=u-hubot");
  });

  it("the last good page keeps its sources: a degraded answer without sources shows the last good rows with their Identity row and As column", async () => {
    stubMerged((_url, n) =>
      n === 1
        ? merged(
            [row({ number: 1, title: "Octo row", as: ["u-octo", "u-hubot"] })],
            [src("u-octo"), src("u-hubot")],
          )
        : {
            ...okPayload([]),
            remote: { status: "rate-limited" },
          },
    );
    const { client } = renderMerged();
    await waitFor(() => expect(hubotToggle().getAttribute("data-status")).toBe("ok"));
    await act(async () => {
      await client.refetchQueries({ queryKey: browsePrefix() });
    });
    await waitFor(() => expect(screen.getByText(/rate-limited|rate limit/i)).toBeDefined());
    expect(screen.getByText("Octo row")).toBeDefined();
    expect(hubotToggle().getAttribute("data-status")).toBe("ok");
    expect(screen.getByRole("columnheader", { name: "As" })).toBeDefined();
    expect(
      screen.getByText("Octo row").closest("tr")!.querySelectorAll("[data-identity-tag]"),
    ).toHaveLength(2);
  });

  it("a degraded merged answer marks every degraded toggle and keeps the rows", async () => {
    stubMerged((_url, n) =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        n === 1
          ? [src("u-octo"), src("u-hubot")]
          : [src("u-octo", { status: "rate-limited" }), src("u-hubot", { status: "rate-limited" })],
        n === 1 ? {} : { remote: { status: "rate-limited" } },
      ),
    );
    const { client } = renderMerged();
    await waitFor(() => expect(hubotToggle().getAttribute("data-status")).toBe("ok"));
    await act(async () => {
      await client.refetchQueries({ queryKey: browsePrefix() });
    });
    await waitFor(() => expect(hubotToggle().getAttribute("data-status")).toBe("rate-limited"));
    expect(screen.getByText("Octo row")).toBeDefined();
  });

  it("a remote text hit overlapping a local row keeps the local row's identities (the column shows the lists loaded)", async () => {
    stubMerged((url) =>
      url.searchParams.get("q")
        ? merged(
            [row({ number: 1, title: "Octo row", as: ["u-octo", "u-hubot"] })],
            [src("u-octo"), src("u-hubot")],
          )
        : merged(
            [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
            [src("u-octo"), src("u-hubot")],
            { total: 9, cursor: "c1", totalExact: false },
          ),
    );
    renderMerged();
    await waitFor(() => expect(screen.getByText("Octo row")).toBeDefined());
    fireEvent.change(screen.getByRole("textbox", { name: "Filter visible pull requests" }), {
      target: { value: "octo" },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
    });
    const tags = screen
      .getByText("Octo row")
      .closest("tr")!
      .querySelectorAll("[data-identity-tag]");
    expect([...tags].map((tag) => tag.getAttribute("data-identity-user"))).toEqual(["u-octo"]);
  });

  it("a Load that leaves one identity able to act toasts why, with Try again for a keychain refusal and Settings otherwise", async () => {
    let answer: ReturnType<typeof twoAuth> = twoAuth();
    stubMerged(
      () =>
        merged(
          [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
          [src("u-octo"), src("u-hubot", { status: "not-live" })],
        ),
      () => answer,
    );
    renderMerged();
    // hubot came up signed out (`status: "needs-sign-in"`), while `you` still names both stored logins.
    answer = makeAuth({
      login: "octo",
      identities: [octo, { ...hubot, status: "needs-sign-in" as const }],
      you: ["octo", "hubot"],
      warning: "The keychain refused",
      keychainRetry: true,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Load @hubot" }));
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toBe("Couldn't load @hubot: the keychain refused."),
    );
    expect(useUi.getState().toast?.action?.label).toBe("Try again");
    dismissToast();
    cleanup();

    answer = makeAuth({
      login: "octo",
      identities: [octo, { ...hubot, status: "needs-sign-in" as const }],
      you: ["octo", "hubot"],
    });
    stubMerged(
      () =>
        merged(
          [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
          [src("u-octo"), src("u-hubot", { status: "not-live" })],
        ),
      () => answer,
    );
    renderMerged();
    fireEvent.click(await screen.findByRole("button", { name: "Load @hubot" }));
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toBe(
        "Couldn't load @hubot: it needs to sign in again.",
      ),
    );
    expect(useUi.getState().toast?.action?.label).toBe("Settings");
  });

  describe("Try again from the Load toast, after the row is gone", () => {
    const refusedAuth = (): ReturnType<typeof twoAuth> =>
      makeAuth({
        login: "octo",
        identities: [octo, { ...hubot, status: "needs-sign-in" as const }],
        warning: "The keychain refused",
        keychainRetry: true,
      });
    const loadRefused = async (retryAnswer: (path: string) => unknown): Promise<void> => {
      let answer: ReturnType<typeof twoAuth> = twoAuth();
      stubMerged(
        () =>
          merged(
            [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
            [src("u-octo"), src("u-hubot", { status: "not-live" })],
          ),
        (path) =>
          path === "/api/hosts/github.com/auth/keychain-retry" ? retryAnswer(path) : answer,
      );
      renderMerged();
      answer = refusedAuth();
      fireEvent.click(await screen.findByRole("button", { name: "Load @hubot" }));
      await waitFor(() => expect(useUi.getState().toast?.action?.label).toBe("Try again"));
      // One identity can act now, so the identity row (and its hook) goes away.
      cleanup();
    };

    it("a second refusal toasts again, offering Try again again", async () => {
      await loadRefused(() => refusedAuth());
      const first = useUi.getState().toast!;
      dismissToast();
      await act(async () => first.action!.run());
      await waitFor(() =>
        expect(useUi.getState().toast?.message).toBe("The keychain refused again."),
      );
      expect(useUi.getState().toast?.action?.label).toBe("Try again");
    });

    it("a failed retry toasts the failure", async () => {
      await loadRefused(
        () => new Response(JSON.stringify({ error: "keychain is locked" }), { status: 500 }),
      );
      const first = useUi.getState().toast!;
      dismissToast();
      await act(async () => first.action!.run());
      await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^Couldn't try again/));
    });
  });

  it("a Load that brings the identity up toasts nothing", async () => {
    dismissToast();
    let loaded = false;
    stubMerged(
      () =>
        merged(
          [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
          [src("u-octo"), src("u-hubot", { status: loaded ? "ok" : "not-live" })],
        ),
      () => {
        loaded = true;
        return twoAuth();
      },
    );
    renderMerged();
    fireEvent.click(await screen.findByRole("button", { name: "Load @hubot" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load @hubot" })).toBeNull());
    expect(useUi.getState().toast).toBeNull();
  });

  it("a filter naming only an identity that has since signed out shows All, as the server read it", async () => {
    persistGlobal({ browseIdentities: ["u-carol"] });
    const { calls } = stubMerged(() =>
      // The server dropped the non-candidate id and read every identity.
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [src("u-octo"), src("u-hubot"), src("u-carol", { status: "signed-out" })],
      ),
    );
    renderMerged(twoAuth({ identities: [octo, hubot, carol] }));
    await waitFor(() =>
      expect(calls.some((call) => call.includes("identities=u-carol"))).toBe(true),
    );
    await waitFor(() => expect(carolToggle().getAttribute("data-status")).toBe("signed-out"));
    expect(toggle("All identities").getAttribute("aria-pressed")).toBe("true");
    expect(carolToggle().getAttribute("aria-pressed")).toBe("false");
    expect(hubotToggle().getAttribute("aria-pressed")).toBe("false");
  });

  it("a lapsed identity inside a larger selection is not shown as selected", async () => {
    persistGlobal({ browseIdentities: ["u-hubot", "u-carol"] });
    stubMerged(() =>
      merged(
        [row({ number: 1, title: "Hubot row", as: ["u-hubot"] })],
        [
          src("u-octo", { status: "unselected" }),
          src("u-hubot"),
          src("u-carol", { status: "signed-out" }),
        ],
      ),
    );
    renderMerged(twoAuth({ identities: [octo, hubot, carol] }));
    await waitFor(() => expect(carolToggle().getAttribute("data-status")).toBe("signed-out"));
    expect(hubotToggle().getAttribute("aria-pressed")).toBe("true");
    expect(carolToggle().getAttribute("aria-pressed")).toBe("false");
  });

  it("the shown selection is the server's: selected sources pressed, the rest not", async () => {
    persistGlobal({ browseIdentities: ["u-hubot"] });
    stubMerged(() =>
      merged(
        [row({ number: 1, title: "Hubot row", as: ["u-hubot"] })],
        [src("u-octo", { status: "unselected" }), src("u-hubot")],
      ),
    );
    renderMerged();
    await waitFor(() => expect(hubotToggle().getAttribute("aria-pressed")).toBe("true"));
    expect(toggle("All identities").getAttribute("aria-pressed")).toBe("false");
  });

  it("the selection is sent in stored order whatever order it was clicked in", async () => {
    persistGlobal({ browseIdentities: ["u-hubot", "u-octo"] });
    const { calls } = stubMerged(() =>
      merged(
        [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
        [src("u-octo"), src("u-hubot")],
      ),
    );
    renderMerged();
    await waitFor(() =>
      expect(calls.some((call) => call.includes("identities=u-octo%2Cu-hubot"))).toBe(true),
    );
    expect(calls.every((call) => !call.includes("identities=u-hubot%2C"))).toBe(true);
  });

  it("the Identity row's height is kept from the moment two identities can act, before the first answer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    renderMerged();
    await waitFor(() => expect(document.querySelector("[data-identity-row-slot]")).not.toBeNull());
    cleanup();
    renderBrowser("octo");
    expect(document.querySelector("[data-identity-row-slot]")).toBeNull();
  });

  it("one Load in flight disables every Load button, in the row and in the prompt", async () => {
    persistGlobal({ browseIdentities: ["u-hubot"] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { posts } = stubMerged(
      (url) =>
        merged(
          [],
          [
            src("u-octo", { status: url.searchParams.has("identities") ? "unselected" : "ok" }),
            src("u-hubot", { status: "not-live" }),
          ],
        ),
      () => twoAuth(),
      gate,
    );
    renderMerged();
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Load @hubot" })).toHaveLength(2),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Load @hubot" })[0]!);
    await waitFor(() => expect(posts).toHaveLength(1));
    await waitFor(() => expect(screen.getAllByText("Loading…")).toHaveLength(2));
    for (const busy of screen.getAllByText("Loading…")) {
      expect(busy.closest("button")!.hasAttribute("disabled")).toBe(true);
    }
    release();
  });

  it("a failed Try again shows a toast", async () => {
    dismissToast();
    stubMerged(
      () =>
        merged(
          [row({ number: 1, title: "Octo row", as: ["u-octo"] })],
          [src("u-octo"), src("u-hubot"), src("u-carol", { status: "signed-out" })],
        ),
      () => new Response(JSON.stringify({ error: "keychain is locked" }), { status: 500 }),
    );
    renderMerged(
      twoAuth({
        identities: [octo, hubot, carol],
        warning: "The keychain refused",
        keychainRetry: true,
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^Couldn't try again/));
  });
});
