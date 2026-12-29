// One identity sees no list or court change (PR 5, Task A1; spec §12). Recorded on the base
// (`feat/identity-followups-poller`, `c52c37ca`) before the "you" set and the merged browse
// exist, and run unchanged by every later task. With one identity the client reads only
// server data (`ListsBrowsePayload.sources`, `BrowsePrRow.as`/`via`, `AuthPayload.you`), so none of
// it is present and:
//   - the browse table has today's columns, no identity group and no identity tag;
//   - the browse query key and request are today's;
//   - a text search keeps the remote copy's smallest `searchRank` and the ranked order;
//   - Open sessions rows (band and popover) render no identity tag and never load the
//     multi-identity chunk;
//   - Waiting on you, the row court and the review-requested dot judge by the one viewer
//     login (the account's own);
//   - the author is never among the reviewers, so the court phrasing stays "author".

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { mergeSearchPrs, type BrowsePrRow, type PrRefPayload } from "@purr/api-types";

import { activityKey, launchKey, recentPrsKey } from "./queries.ts";
import { browsePrsQuery } from "./queries/browsePrs.ts";
import { browseKey } from "./queries/keys.ts";
import { accountsFingerprint } from "./lib/hostRevisions.ts";
import { dotKind } from "./lib/activity.ts";
import { browseColumns } from "./lib/browseColumns.ts";
import { deriveCourt } from "./lib/court.ts";
import { PrBrowser } from "./components/PrBrowser.tsx";
import { SessionList } from "./components/SessionList.tsx";
import { SessionsMenu } from "./components/SessionsMenu.tsx";
import { setMultiIdentityImporterForTests } from "./components/multiIdentityLazy.tsx";
import {
  emptyLifecycle,
  makeReviewer,
  makeReviewState,
  resetUi,
  stubResizeObserver,
} from "./test/fixtures.tsx";
import { launchAnswer, makeAuth, seedAuth } from "./test/hosts.ts";
import { listsFetch, heldRecents, heldActivity, type FoundRows } from "./test/lists.ts";

const row = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => ({
  locator: `L${overrides.number ?? 1}`,
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 1,
  source: "search",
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

const okPayload = (rows: BrowsePrRow[], total = rows.length): FoundRows => ({
  rows,
  total,
  remote: { status: "ok" },
});

/** Answers every browse request (recording its URL) with `answer(url)`. */
const stubBrowse = (answer: (url: URL) => FoundRows): { urls: string[] } => {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(
      listsFetch((path: string) => {
        const url = new URL(path, "http://localhost");
        if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
        urls.push(path);
        return Promise.resolve(new Response(JSON.stringify(answer(url))));
      }),
    ),
  );
  return { urls };
};

const renderBrowser = (viewer: string | null = "octo"): { container: HTMLElement } => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  if (viewer !== null) seedAuth(makeAuth({ login: viewer }));
  client.setQueryData(launchKey, launchAnswer());
  client.setQueryData(recentPrsKey(), heldRecents());
  const { container } = render(
    <QueryClientProvider client={client}>
      <PrBrowser />
    </QueryClientProvider>,
  );
  return { container };
};

const noIdentityTag = (container: ParentNode = document): void => {
  expect(container.querySelectorAll("[data-identity-tag]")).toHaveLength(0);
};

describe("one identity: the browse list", () => {
  beforeEach(() => {
    stubResizeObserver();
    resetUi({ pr: null, tabs: [] });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("one identity: the browse table's column ids are court…actions as today; no Identity group; no [data-identity-tag]", async () => {
    expect(browseColumns({ repo: true, compact: false }).map((column) => column.id)).toEqual([
      "court",
      "repo",
      "number",
      "title",
      "author",
      "size",
      "role",
      "rev",
      "checks",
      "comments",
      "created",
      "updated",
      "actions",
    ]);
    const { urls } = stubBrowse(() => okPayload([row(), row({ number: 2, title: "Another" })]));
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const table = container.querySelector("[data-browse-table]");
    const expected = browseColumns({ repo: true, compact: false }).length;
    expect(table?.querySelectorAll("colgroup col")).toHaveLength(expected);
    expect(
      [...(table?.querySelectorAll("thead th") ?? [])].map(
        (th) => th.getAttribute("aria-label") ?? th.textContent ?? "",
      ),
    ).toEqual([
      "Court",
      "Repo",
      "#",
      "Title",
      "Author",
      "Size",
      "Your role",
      "Review",
      "Checks",
      "Comments",
      "Created",
      "Updated",
      "Actions",
    ]);
    for (const tr of table?.querySelectorAll("tbody tr[data-browse-row]") ?? []) {
      expect(tr.children).toHaveLength(expected);
    }
    noIdentityTag(container);
    expect(screen.queryByRole("group", { name: /identit/i })).toBeNull();
    expect(screen.queryByText(/identit/i)).toBeNull();
    expect(urls).toHaveLength(1);
    expect(urls[0]).not.toContain("identities");
  });

  it("one identity: the browse query key equals today's browseKey output for the same params", () => {
    const params = {
      scope: "global",
      filter: "involves",
      state: "open",
      sort: "updated-desc",
      recentlyClosed: false,
      unresolvedThreads: false,
    } as const;
    const key = browseKey(params);
    expect(key.slice(0, 8)).toEqual([
      "hosts",
      accountsFingerprint(),
      "browse",
      "global",
      "involves",
      "open",
      "updated-desc",
      false,
    ]);
    // No identities segment.
    expect(key.slice(8)).toEqual([false]);
    expect(browsePrsQuery(params).queryKey).toEqual(key);
    expect(browseKey({ ...params, authors: ["alice", "bob"], q: "pricing" }).slice(8)).toEqual([
      false,
      "alice,bob",
      "q:pricing",
    ]);
  });

  it("one identity: a text search that GitHub also matches keeps the remote copy's smallest searchRank and the ranked order", async () => {
    // The query matches no title, so only GitHub's ranking (`searchRank`) keeps a row: #10 is a
    // loaded row GitHub also found (twice, ranks 1 and 5), #20 and #30 are remote-only. The
    // table then sorts as before (Updated, newest first; equal times by number).
    // The shared merge itself: the smallest rank of a duplicate wins, in first-seen order.
    const merged = mergeSearchPrs(
      (pr) => pr.locator,
      [row({ number: 10 })],
      [row({ number: 30, searchRank: 2 }), row({ number: 10, searchRank: 5 })],
      [row({ number: 10, searchRank: 1 }), row({ number: 20, searchRank: 0 })],
    );
    expect(merged.map((pr) => [pr.number, pr.searchRank])).toEqual([
      [10, 1],
      [30, 2],
      [20, 0],
    ]);
    stubBrowse((url) => {
      if (url.searchParams.get("q") === null) {
        return okPayload([row({ number: 10, title: "Loaded and also matched" })], 250);
      }
      return okPayload(
        [
          row({ number: 30, title: "Remote third", searchRank: 2 }),
          row({ number: 10, title: "Loaded and also matched", searchRank: 1 }),
          row({ number: 20, title: "Remote first", searchRank: 0 }),
          row({ number: 10, title: "Loaded and also matched", searchRank: 5 }),
        ],
        4,
      );
    });
    renderBrowser();
    await waitFor(() => expect(screen.getByText("Loaded and also matched")).toBeDefined());
    fireEvent.change(screen.getByLabelText("Filter visible pull requests"), {
      target: { value: "zzqq" },
    });
    await waitFor(() => expect(screen.getByText("Remote first")).toBeDefined());
    const titles = [...document.querySelectorAll('[data-browse-part="title-text"]')].map(
      (el) => el.textContent,
    );
    expect(titles).toEqual(["Remote third", "Remote first", "Loaded and also matched"]);
  });
});

describe("one identity: Open sessions", () => {
  const prA: PrRefPayload = {
    locator: "L1",
    repoPath: "octo/purr",
    repoName: "purr",
    repoOwner: "octo",
    number: 7,
  };
  const prB: PrRefPayload = {
    locator: "L3",
    repoPath: "octo/widgets",
    repoName: "widgets",
    repoOwner: "octo",
    number: 3,
  };
  const importer = vi.fn(() => new Promise<never>(() => {}));

  beforeEach(() => {
    importer.mockClear();
    setMultiIdentityImporterForTests(importer);
    localStorage.clear();
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      sessionsMenuOpen: true,
      identities: {
        L1: { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
        L3: { title: "Teach widget to purr", asOf: "2026-09-01T00:00:00Z" },
      },
    });
  });
  afterEach(() => {
    setMultiIdentityImporterForTests();
    vi.unstubAllGlobals();
  });

  it("one identity: Open sessions band and popover rows render no [data-identity-tag]; the multi-identity importer is called 0 times", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(activityKey([prA, prB]), heldActivity());
    const { container } = render(
      <QueryClientProvider client={client}>
        <SessionList />
        <SessionsMenu variant="capsule" />
      </QueryClientProvider>,
    );
    const band = container.querySelector("[data-session-list]");
    expect(band).not.toBeNull();
    expect(band?.querySelectorAll("[data-session-row]").length).toBeGreaterThan(0);
    expect(document.querySelectorAll("[data-session-row]").length).toBeGreaterThan(
      band?.querySelectorAll("[data-session-row]").length ?? 0,
    );
    noIdentityTag();
    expect(importer).toHaveBeenCalledTimes(0);
  });
});

const dotOf = (title: string): Element | null | undefined =>
  screen.getByText(title).closest("tr")?.querySelector('[data-browse-part="court-dot"]');

const input = (viewerLogin: string | null, reviewers = [makeReviewer({ login: "carol" })]) => ({
  review: makeReviewState({ reviewers }),
  prState: "OPEN" as const,
  isDraft: true,
  lifecycle: emptyLifecycle,
  threads: [],
  author: "octocat",
  viewerLogin,
});

describe("one identity: the court", () => {
  beforeEach(() => {
    stubResizeObserver();
    resetUi({ pr: null, tabs: [] });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("one identity: Waiting on you and the row court use the account's login; the review-requested dot fires for the viewer", async () => {
    stubBrowse(() =>
      okPayload([
        row({ number: 1, title: "Mine, a draft", author: "octo", isDraft: true }),
        row({
          number: 2,
          title: "Asks octo",
          author: "carol",
          reviewRequests: [{ login: "octo", asCodeOwner: false }],
        }),
        row({
          number: 3,
          title: "Asks dave",
          author: "carol",
          reviewRequests: [{ login: "dave", asCodeOwner: false }],
        }),
      ]),
    );
    renderBrowser("octo");
    await waitFor(() => expect(screen.getByText("Asks dave")).toBeDefined());
    expect(dotOf("Mine, a draft")?.hasAttribute("data-yours")).toBe(true);
    expect(dotOf("Asks octo")?.hasAttribute("data-yours")).toBe(true);
    expect(dotOf("Asks dave")?.hasAttribute("data-yours")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Waiting on you" }));
    await waitFor(() => expect(screen.queryByText("Asks dave")).toBeNull());
    expect(screen.getByText("Mine, a draft")).toBeDefined();
    expect(screen.getByText("Asks octo")).toBeDefined();

    // The tab dot: a review request names the viewer.
    const requested = { type: "review_requested", at: "2026-09-01T00:00:00Z" } as const;
    expect(dotKind([{ ...requested, login: "octo" }], "octo")).toBe("review-requested");
    expect(dotKind([{ ...requested, login: "dave" }], "octo")).toBe("activity");
    expect(dotKind([{ ...requested, login: "octo" }], null)).toBe("activity");
  });

  it("one identity: the author is never among review.reviewers, so the phrasing stays author", () => {
    // The viewer is the author: the court is "your court", never a reviewer's.
    expect(deriveCourt(input("octocat"))).toMatchObject({
      side: "author",
      headline: "your court",
      yours: true,
    });
    // Someone else's draft reads as the author's court, not yours.
    expect(deriveCourt(input("carol"))).toMatchObject({
      side: "author",
      headline: "octocat's court",
      yours: false,
    });
    // Even with the author's own login in the reviewers, the viewer who authored it is the author.
    expect(deriveCourt(input("octocat", [makeReviewer({ login: "octocat" })]))).toMatchObject({
      side: "author",
      headline: "your court",
      yours: true,
    });
  });
});
