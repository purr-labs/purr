// The dashboard's list over two servers, each with one account: what the page makes of
// `POST /api/lists/browse` itself. With one server it is PrBrowser.test.tsx's.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BrowsePrRow,
  BrowseSource,
  ListHost,
  ListsBrowseBody,
  ListsBrowsePayload,
} from "@purr/api-types";

import { browsePrefix, launchKey, recentPrsKey } from "../queries/keys.ts";
import { PrBrowser, withLastKnown } from "./PrBrowser.tsx";
import { PrRevisionProvider } from "./PrRevisionProvider.tsx";
import { heldHosts } from "../lib/hostRevisions.ts";
import { resetLandingScope, setLandingScope } from "../lib/landingScope.ts";
import { persistGlobal } from "../lib/uiState.ts";
import { queryClient } from "../queryClient.ts";
import { dismissToast, useUi } from "../store.ts";
import { resetUi, stubResizeObserver, testRef } from "../test/fixtures.tsx";
import {
  authOn,
  hostsAnswer,
  isHostsUrl,
  launchAnswer,
  OTHER_HOST,
  readyHost,
  seedHosts,
  signedOutOn,
  TEST_HOST,
} from "../test/hosts.ts";
import { listsBody, stampsNow, heldRecents } from "../test/lists.ts";
import { repoScope, scoped } from "../test/scopes.ts";

const src = (identityKey: string, rest: Partial<BrowseSource> = {}): BrowseSource => ({
  identityKey,
  status: "ok",
  readAt: "2026-08-30T00:00:00Z",
  ...rest,
});

const renderBrowser = (): void => {
  render(
    <QueryClientProvider client={queryClient}>
      <PrRevisionProvider>
        <PrBrowser />
      </PrRevisionProvider>
    </QueryClientProvider>,
  );
};

describe("the dashboard over two servers", () => {
  const OCTO = `github:${TEST_HOST}:octo`;
  const MONA = `github:${OTHER_HOST}:mona`;
  const HOSTS = [TEST_HOST, OTHER_HOST];
  const revisions = { [TEST_HOST]: "octo.1", [OTHER_HOST]: "mona.1" };
  const seedBoth = (now: Record<string, string> = revisions): void =>
    seedHosts(
      readyHost(authOn(TEST_HOST, "octo", { revision: now[TEST_HOST]! })),
      readyHost(authOn(OTHER_HOST, "mona", { revision: now[OTHER_HOST]! })),
    );
  /** The PR `number` of `octo/purr` on `host`, as its account reads it. */
  const rowOn = (host: string, number: number): BrowsePrRow =>
    scoped(
      {
        ...testRef(number, { locator: `${host}#${number}` }),
        scopes: undefined,
        host,
        as: [host === TEST_HOST ? OCTO : MONA],
        source: "scope",
        title: `${host} ${number}`,
        createdAt: "2026-08-01T00:00:00Z",
        updatedAt: new Date(Date.UTC(2026, 7, 30, 0, 0, -number)).toISOString(),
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
      },
      { host, several: true },
    );
  const listOf = (
    rows: BrowsePrRow[],
    {
      hosts = HOSTS.map((host) => ({ host, status: "ok", remote: { status: "ok" } })),
      ...rest
    }: Partial<ListsBrowsePayload> = {},
  ): ListsBrowsePayload => ({
    rows,
    total: 99,
    totalExact: false,
    // A server that gave nothing was read as nobody.
    stamps: stampsNow().filter(({ host }) =>
      hosts.some((said) => said.host === host && said.status === "ok"),
    ),
    sources: [src(OCTO), src(MONA)],
    hosts,
    ...rest,
  });
  const more = { [TEST_HOST]: "o1", [OTHER_HOST]: "m1" };

  /** Answers the list with `answer(body, n)`, and `/api/hosts` with what the page holds. */
  const stubLists = (
    answer: (body: ListsBrowseBody, n: number) => ListsBrowsePayload | Promise<Response> | Response,
  ): { bodies: ListsBrowseBody[] } => {
    const bodies: ListsBrowseBody[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (isHostsUrl(path)) {
          return Response.json(hostsAnswer(...heldHosts()!.hosts.map(({ entry }) => entry)));
        }
        if (path !== "/api/lists/browse") return Response.json({});
        const body = listsBody(init);
        bodies.push(body);
        const said = await answer(body, bodies.length);
        return said instanceof Response ? said : Response.json(said);
      }),
    );
    return { bodies };
  };
  const loadMore = async (): Promise<void> => {
    fireEvent.click(await screen.findByRole("button", { name: "load more" }));
  };
  /** The list is read again, as a poll does, and the page has taken the answer in. */
  const reread = (): Promise<void> =>
    act(async () => {
      await queryClient.refetchQueries({ queryKey: browsePrefix() });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  const titles = (): (string | null)[] =>
    [...document.querySelectorAll('[data-browse-part="title-text"]')].map((el) => el.textContent);

  beforeEach(() => {
    persistGlobal({
      browseFilter: "involves",
      browseGroupByRepo: false,
      browseRefinements: [],
      browseReview: "any",
      browseIdentities: [],
    });
    stubResizeObserver();
    resetUi({ pr: null, tabs: [], tabGroups: [] });
    resetLandingScope();
    seedBoth();
    queryClient.setQueryData(launchKey, launchAnswer());
    queryClient.setQueryData(recentPrsKey(), heldRecents());
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });
  afterEach(() => {
    cleanup();
    queryClient.clear();
    dismissToast();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("the list starts over when an account that was late on the first page has answered", async () => {
    let late = true;
    const { bodies } = stubLists(({ next }) => {
      if (next !== undefined) return listOf([rowOn(TEST_HOST, 5)], { next: { [TEST_HOST]: "o2" } });
      return late
        ? listOf([rowOn(TEST_HOST, 1)], {
            sources: [src(OCTO), src(MONA, { status: "loading", retryAfterMs: 1_000 })],
            next: { [TEST_HOST]: "o1" },
          })
        : listOf([rowOn(TEST_HOST, 1), rowOn(OTHER_HOST, 2)], { next: more });
    });
    renderBrowser();
    await loadMore();
    await screen.findByText(`${TEST_HOST} 5`);
    late = false;
    // The answer said when to ask again.
    await screen.findByText(`${OTHER_HOST} 2`, undefined, { timeout: 4_000 });
    expect(titles()).toEqual([`${TEST_HOST} 1`, `${OTHER_HOST} 2`]);
    // From here on both go on, each from its own place.
    await loadMore();
    await waitFor(() => expect(bodies.at(-1)?.next).toEqual(more));
  });

  it("a server that is late, then fails, then answers again leaves every loaded page as it is", async () => {
    let poll: "ok" | "loading" | "failed" | "back" = "ok";
    const { bodies } = stubLists(({ next }) => {
      if (next !== undefined) {
        const [one, two] = bodies.filter((body) => body.next !== undefined);
        return two === undefined || one === undefined
          ? listOf([rowOn(TEST_HOST, 3), rowOn(OTHER_HOST, 4)], { next: further })
          : listOf([rowOn(TEST_HOST, 5), rowOn(OTHER_HOST, 6)]);
      }
      if (poll === "ok") return listOf([rowOn(TEST_HOST, 1), rowOn(OTHER_HOST, 2)], { next: more });
      // Something new on it has taken the place of what its first page had.
      if (poll === "back") {
        return listOf([rowOn(OTHER_HOST, 0), rowOn(TEST_HOST, 1)], { next: more });
      }
      return listOf([rowOn(TEST_HOST, 1)], {
        next: { [TEST_HOST]: "o1" },
        sources: [src(OCTO)],
        hosts: [
          { host: TEST_HOST, status: "ok", remote: { status: "ok" } },
          {
            host: OTHER_HOST,
            status: poll,
            ...(poll === "failed"
              ? { remote: { status: "error", message: "could not list its pull requests" } }
              : {}),
          },
        ],
      });
    });
    const further = { [TEST_HOST]: "o2", [OTHER_HOST]: "m2" };
    const polled = async (now: typeof poll): Promise<void> => {
      poll = now;
      await reread();
    };
    renderBrowser();
    await loadMore();
    await screen.findByText(`${OTHER_HOST} 4`);
    const loaded = [`${TEST_HOST} 1`, `${OTHER_HOST} 2`, `${TEST_HOST} 3`, `${OTHER_HOST} 4`];
    expect(titles()).toEqual(loaded);
    await polled("loading");
    expect(titles()).toEqual(loaded);
    await polled("failed");
    expect(titles()).toEqual(loaded);
    expect(document.querySelector("[data-stale-sources-notice]")?.textContent).toContain(
      "could not list its pull requests; showing results from",
    );
    expect(screen.queryByText(/showing the other servers/), "its own still show").toBeNull();
    await loadMore();
    await screen.findByText(`${OTHER_HOST} 6`);
    expect(bodies.at(-1)?.next, "every place is kept").toEqual(further);
    await polled("back");
    // The first page is what the servers say now, and the loaded ones stay.
    expect(titles()).toEqual([
      `${OTHER_HOST} 0`,
      `${TEST_HOST} 1`,
      `${TEST_HOST} 3`,
      `${OTHER_HOST} 4`,
      `${TEST_HOST} 5`,
      `${OTHER_HOST} 6`,
    ]);
  });

  it("a server that is late keeps the rows it had, unless its account has moved", async () => {
    let late = false;
    stubLists(() =>
      late
        ? listOf([rowOn(TEST_HOST, 1)], {
            sources: [src(OCTO)],
            hosts: [
              { host: TEST_HOST, status: "ok", remote: { status: "ok" } },
              { host: OTHER_HOST, status: "loading", retryAfterMs: 60_000 },
            ],
          })
        : listOf([rowOn(TEST_HOST, 1), { ...rowOn(OTHER_HOST, 2), via: [MONA] }]),
    );
    renderBrowser();
    await screen.findByText(`${OTHER_HOST} 2`);
    late = true;
    await reread();
    expect(titles()).toEqual([`${TEST_HOST} 1`, `${OTHER_HOST} 2`]);
    fireEvent.click(screen.getByText(`${OTHER_HOST} 2`).closest("tr")!, { metaKey: true });
    expect(useUi.getState().tabRouteVia, "a row not read now names no account").toEqual({});
    await act(async () => {
      seedBoth({ ...revisions, [OTHER_HOST]: "mona.2" });
      await Promise.resolve();
    });
    await waitFor(() => expect(titles()).toEqual([`${TEST_HOST} 1`]));
  });

  /** What a poll finds while the other server gives nothing. */
  const withoutOther = (
    rest: Partial<ListsBrowsePayload> = {},
    said: Partial<ListHost> = { status: "loading", retryAfterMs: 60_000 },
  ): ListsBrowsePayload =>
    listOf([rowOn(TEST_HOST, 1)], {
      next: { [TEST_HOST]: "o1" },
      sources: [src(OCTO)],
      hosts: [
        { host: TEST_HOST, status: "ok", remote: { status: "ok" } },
        { host: OTHER_HOST, status: "ok", ...said },
      ],
      ...rest,
    });
  const refused = (): Response => Response.json({ error: "broke" }, { status: 500 });

  it("after a Load more that failed, the pages go on from the list as it is at the next one", async () => {
    let late = false;
    const { bodies } = stubLists(({ next }) => {
      if (next !== undefined) {
        return late ? listOf([rowOn(TEST_HOST, 3)], { sources: [src(OCTO)] }) : refused();
      }
      return late
        ? withoutOther()
        : listOf([rowOn(TEST_HOST, 1), rowOn(OTHER_HOST, 2)], { next: more });
    });
    renderBrowser();
    await loadMore();
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Could not load more"));
    late = true;
    await reread();
    await loadMore();
    await screen.findByText(`${TEST_HOST} 3`);
    expect(bodies.at(-1)?.next, "the late server has no place in it").toEqual({
      [TEST_HOST]: "o1",
    });
    late = false;
    await reread();
    // The loaded page has none of its rows, so the list starts over with it.
    expect(titles()).toEqual([`${TEST_HOST} 1`, `${OTHER_HOST} 2`]);
    await loadMore();
    await waitFor(() => expect(bodies.at(-1)?.next).toEqual(more));
  });

  it("an account that answers, or moves, between a Load more that failed and the next one joins nothing later", async () => {
    let late = true;
    let fails = true;
    stubLists(({ next }) => {
      if (next !== undefined) {
        return fails ? refused() : listOf([rowOn(TEST_HOST, 3), rowOn(OTHER_HOST, 4)]);
      }
      return late
        ? withoutOther()
        : listOf([rowOn(TEST_HOST, 1), rowOn(OTHER_HOST, 2)], { next: more });
    });
    const loaded = [`${TEST_HOST} 1`, `${OTHER_HOST} 2`, `${TEST_HOST} 3`, `${OTHER_HOST} 4`];
    renderBrowser();
    await loadMore();
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Could not load more"));
    late = false;
    await reread();
    act(() => seedBoth({ ...revisions, [OTHER_HOST]: "mona.2" }));
    await waitFor(() => expect(titles()).toEqual([`${TEST_HOST} 1`, `${OTHER_HOST} 2`]));
    fails = false;
    await loadMore();
    await screen.findByText(`${OTHER_HOST} 4`);
    await reread();
    expect(titles()).toEqual(loaded);
  });

  it.each<[string, () => Promise<void>]>([
    [
      "the dashboard is opened again",
      async () => {
        cleanup();
        renderBrowser();
        await screen.findByText(`${TEST_HOST} 1`);
      },
    ],
    [
      "a filter is taken back",
      async () => {
        fireEvent.click(screen.getByRole("button", { name: "Created" }));
        await screen.findByText(`${TEST_HOST} 5`);
        fireEvent.click(screen.getByRole("button", { name: "Involved" }));
        await screen.findByText(`${TEST_HOST} 1`);
      },
    ],
  ])("a list held since before %s keeps every row when a server is late", async (_when, back) => {
    let late = false;
    stubLists(({ filter, next }) => {
      if (next !== undefined) return listOf([rowOn(TEST_HOST, 3), rowOn(OTHER_HOST, 4)]);
      if (late) return withoutOther();
      const first = rowOn(TEST_HOST, filter === "author" ? 5 : 1);
      return listOf([first, rowOn(OTHER_HOST, 2)], { next: more });
    });
    renderBrowser();
    await screen.findByText(`${TEST_HOST} 1`);
    await back();
    await loadMore();
    await screen.findByText(`${OTHER_HOST} 4`);
    late = true;
    await reread();
    expect(titles()).toEqual([
      `${TEST_HOST} 1`,
      `${OTHER_HOST} 2`,
      `${TEST_HOST} 3`,
      `${OTHER_HOST} 4`,
    ]);
  });

  it("another list's rows never come back for a server that is late", async () => {
    let release: (() => void) | undefined;
    const answered = new Promise<void>((resolve) => (release = resolve));
    stubLists(async ({ filter }) => {
      if (filter !== "author") {
        return Response.json(listOf([rowOn(TEST_HOST, 1), rowOn(OTHER_HOST, 2)]));
      }
      await answered;
      return Response.json(withoutOther({ rows: [rowOn(TEST_HOST, 5)] }));
    });
    renderBrowser();
    await screen.findByText(`${OTHER_HOST} 2`);
    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    // Until it answers, the list shown stays, without the account that moves meanwhile.
    act(() => seedBoth({ ...revisions, [TEST_HOST]: "octo.2" }));
    await waitFor(() => expect(titles()).toEqual([`${OTHER_HOST} 2`]));
    release?.();
    await screen.findByText(`${TEST_HOST} 5`);
    expect(titles()).toEqual([`${TEST_HOST} 5`]);
  });

  it.each<[string, Partial<ListHost>]>([
    ["is late", { status: "loading", retryAfterMs: 60_000 }],
    ["is offline", { remote: { status: "offline" } }],
  ])("an account nothing names whose server %s has not answered yet", async (_how, said) => {
    seedHosts(
      readyHost(authOn(TEST_HOST, "octo", { revision: "octo.1" })),
      // GitHub hasn't said who it is, so it has no key.
      readyHost(authOn(OTHER_HOST, "", { revision: "someone.1", identities: [] })),
    );
    let answers = false;
    const { bodies } = stubLists(({ next }) => {
      if (next !== undefined) return listOf([rowOn(TEST_HOST, 3)], { sources: [src(OCTO)] });
      if (!answers) return withoutOther({ stamps: stampsNow() }, said);
      const theirs = { ...rowOn(OTHER_HOST, 2), as: undefined };
      return listOf([rowOn(TEST_HOST, 1), theirs], { next: more, sources: [src(OCTO)] });
    });
    renderBrowser();
    await loadMore();
    await screen.findByText(`${TEST_HOST} 3`);
    answers = true;
    await reread();
    expect(titles()).toEqual([`${TEST_HOST} 1`, `${OTHER_HOST} 2`]);
    await loadMore();
    await waitFor(() => expect(bodies.at(-1)?.next, "its further rows").toEqual(more));
  });

  it("a late server's account is stamped once, and its last rows go once it is another's", () => {
    const stamp = { host: OTHER_HOST, identityKey: null, revision: "someone.1" };
    const last = { rows: [{ ...rowOn(OTHER_HOST, 2), as: undefined }], stamps: [stamp] };
    const late = {
      rows: [],
      hosts: [{ host: OTHER_HOST, status: "loading" as const }],
      stamps: [stamp],
    };
    const shown = withLastKnown(late, withLastKnown(late, last));
    expect(shown.rows).toHaveLength(1);
    expect(shown.stamps).toEqual([stamp]);
    const moved = { ...late, stamps: [{ ...stamp, revision: "someone.2" }] };
    expect(withLastKnown(moved, last)).toEqual(moved);
  });

  it("the list goes on when a server drops out that never named an account", async () => {
    // One account over both servers: nothing names it until the other server can't say so.
    seedHosts(
      readyHost(authOn(TEST_HOST, "octo", { revision: "octo.1" })),
      readyHost(signedOutOn(OTHER_HOST)),
    );
    let failed = false;
    stubLists(({ next }) => {
      if (next !== undefined) return listOf([rowOn(TEST_HOST, 3)], { sources: [] });
      return listOf([rowOn(TEST_HOST, 1)], {
        next: { [TEST_HOST]: "o1" },
        sources: failed ? [src(OCTO)] : [],
        hosts: [
          { host: TEST_HOST, status: "ok", remote: { status: "ok" } },
          failed
            ? { host: OTHER_HOST, status: "failed", remote: { status: "error", message: "broke" } }
            : { host: OTHER_HOST, status: "ok", remote: { status: "error", code: "signed-out" } },
        ],
      });
    });
    renderBrowser();
    await loadMore();
    await screen.findByText(`${TEST_HOST} 3`);
    failed = true;
    await reread();
    await screen.findByText(`${OTHER_HOST} broke — showing the other servers' pull requests.`);
    expect(titles()).toEqual([`${TEST_HOST} 1`, `${TEST_HOST} 3`]);
  });

  it("the only account's rows stay when its server fails, and the failure is named", async () => {
    seedHosts(
      readyHost(authOn(TEST_HOST, "octo", { revision: "octo.1" })),
      readyHost(signedOutOn(OTHER_HOST)),
    );
    let failed = false;
    stubLists(() =>
      listOf(failed ? [] : [rowOn(TEST_HOST, 1)], {
        sources: [],
        hosts: [
          failed
            ? { host: TEST_HOST, status: "failed", remote: { status: "error", message: "broke" } }
            : { host: TEST_HOST, status: "ok", remote: { status: "ok" } },
          { host: OTHER_HOST, status: "ok", remote: { status: "error", code: "signed-out" } },
        ],
      }),
    );
    renderBrowser();
    await screen.findByText(`${TEST_HOST} 1`);
    failed = true;
    await reread();
    expect(titles()).toEqual([`${TEST_HOST} 1`]);
    expect(screen.getByText(`${TEST_HOST} broke — showing what it last listed.`)).toBeDefined();
  });

  it("an account that moves takes its rows from every page at once, and the others' stay until the list is read again", async () => {
    let release: (() => void) | undefined;
    const { bodies } = stubLists(({ next }, n) => {
      if (next !== undefined) return listOf([rowOn(TEST_HOST, 3), rowOn(OTHER_HOST, 4)]);
      const first = [rowOn(TEST_HOST, 1), rowOn(OTHER_HOST, 2)];
      if (n === 1) return listOf(first, { next: more });
      return new Promise((resolve) => {
        release = () =>
          resolve(
            Response.json(listOf([rowOn(TEST_HOST, 1), rowOn(OTHER_HOST, 9)], { next: more })),
          );
      });
    });
    renderBrowser();
    await loadMore();
    await waitFor(() => expect(titles()).toHaveLength(4));
    act(() => seedBoth({ ...revisions, [OTHER_HOST]: "mona.2" }));
    // The list is still being read: `release` answers it.
    await waitFor(() => expect(titles()).toEqual([`${TEST_HOST} 1`, `${TEST_HOST} 3`]));
    await waitFor(() => expect(bodies).toHaveLength(3));
    await act(async () => release?.());
    // The account's loaded rows can't be put back, so the list starts over.
    await waitFor(() => expect(titles()).toEqual([`${TEST_HOST} 1`, `${OTHER_HOST} 9`]));
  });

  it("a list gone back to after an account moved shows its own rows until it answers", async () => {
    let answers = true;
    stubLists(({ filter }) =>
      answers
        ? listOf([rowOn(TEST_HOST, filter === "author" ? 5 : 1), rowOn(OTHER_HOST, 2)])
        : new Promise(() => {}),
    );
    renderBrowser();
    await screen.findByText(`${TEST_HOST} 1`);
    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    await screen.findByText(`${TEST_HOST} 5`);
    answers = false;
    act(() => seedBoth({ ...revisions, [OTHER_HOST]: "mona.2" }));
    await waitFor(() => expect(titles()).toEqual([`${TEST_HOST} 5`]));
    fireEvent.click(screen.getByRole("button", { name: "Involved" }));
    await waitFor(() => expect(titles()).toEqual([`${TEST_HOST} 1`]));
  });

  it("the last good rows shown while the only account's reads fail go with it", async () => {
    let offline = false;
    const signedOut = readyHost(signedOutOn(OTHER_HOST));
    const seed = (revision: string): void =>
      seedHosts(readyHost(authOn(TEST_HOST, "octo", { revision })), signedOut);
    seed("octo.1");
    const { bodies } = stubLists(() =>
      listOf(offline ? [] : [rowOn(TEST_HOST, 1)], {
        sources: [],
        hosts: [
          { host: TEST_HOST, status: "ok", remote: { status: offline ? "offline" : "ok" } },
          { host: OTHER_HOST, status: "ok", remote: { status: "error", code: "signed-out" } },
        ],
      }),
    );
    renderBrowser();
    await screen.findByText(`${TEST_HOST} 1`);
    expect(screen.queryByRole("alert"), "nobody signed in there is no failure").toBeNull();
    offline = true;
    await act(() => queryClient.refetchQueries({ queryKey: browsePrefix() }));
    await screen.findByText(/^Offline/);
    expect(titles()).toEqual([`${TEST_HOST} 1`]);
    act(() => seed("octo.2"));
    await waitFor(() => expect(bodies).toHaveLength(3));
    expect(titles()).toEqual([]);
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    await screen.findByText(/^Offline/);
    expect(titles()).toEqual([]);
  });

  it("a place nobody can go on from starts the list over, and is no failure", async () => {
    let gone = false;
    const { bodies } = stubLists(({ next }, n) => {
      if (next === undefined) return listOf([rowOn(TEST_HOST, gone ? 7 : 1)], { next: more });
      if (n === 2) return listOf([rowOn(TEST_HOST, 3)], { next: { [TEST_HOST]: "o2" } });
      gone = true;
      return Response.json(
        { error: "the list has changed", code: "list-changed" },
        { status: 409 },
      );
    });
    renderBrowser();
    await loadMore();
    await screen.findByText(`${TEST_HOST} 3`);
    await loadMore();
    await screen.findByText(`${TEST_HOST} 7`);
    expect(titles()).toEqual([`${TEST_HOST} 7`]);
    expect(bodies.map(({ next }) => next)).toEqual([
      undefined,
      more,
      { [TEST_HOST]: "o2" },
      undefined,
    ]);
    expect(bodies.at(-1)?.background).toBe(false);
    expect(useUi.getState().toast).toBeNull();
    expect(screen.getByRole("button", { name: "load more" })).toHaveProperty("disabled", false);
  });

  it("a server that failed is named beside the others' rows, and asked again when it says", async () => {
    let failed = true;
    stubLists(() =>
      failed
        ? listOf([rowOn(TEST_HOST, 1)], {
            sources: [src(OCTO)],
            hosts: [
              { host: TEST_HOST, status: "ok", remote: { status: "ok" } },
              {
                host: OTHER_HOST,
                status: "failed",
                retryAfterMs: 1_000,
                remote: { status: "error", message: "could not list its pull requests" },
              },
            ],
          })
        : listOf([rowOn(TEST_HOST, 1), rowOn(OTHER_HOST, 2)]),
    );
    renderBrowser();
    await screen.findByText(`${TEST_HOST} 1`);
    const said = `${OTHER_HOST} could not list its pull requests — showing the other servers' pull requests.`;
    expect(screen.getByText(said)).toBeDefined();
    failed = false;
    await screen.findByText(`${OTHER_HOST} 2`, undefined, { timeout: 4_000 });
    expect(screen.queryByText(said)).toBeNull();
  });

  it("a server that fails during Load more is named, and asked from the same place next time", async () => {
    const { bodies } = stubLists(({ next }, n) => {
      if (next === undefined) return listOf([rowOn(TEST_HOST, 1)], { next: more });
      if (n > 2) return listOf([rowOn(OTHER_HOST, 4)]);
      return listOf([rowOn(TEST_HOST, 3)], {
        sources: [src(OCTO)],
        next: { [OTHER_HOST]: "m1" },
        hosts: [
          { host: TEST_HOST, status: "ok", remote: { status: "ok" } },
          { host: OTHER_HOST, status: "failed", remote: { status: "error", message: "broke" } },
        ],
      });
    });
    renderBrowser();
    await loadMore();
    await screen.findByText(`${TEST_HOST} 3`);
    expect(useUi.getState().toast?.message).toBe(`Could not load more from ${OTHER_HOST}`);
    await loadMore();
    await screen.findByText(`${OTHER_HOST} 4`);
    expect(bodies.at(-1)?.next).toEqual({ [OTHER_HOST]: "m1" });
  });

  it("a server that is loading at Load more is named, and keeps its place", async () => {
    stubLists(({ next }) =>
      next === undefined
        ? listOf([rowOn(TEST_HOST, 1)], { next: more })
        : listOf([rowOn(TEST_HOST, 3)], {
            sources: [src(OCTO)],
            next: { [OTHER_HOST]: "m1" },
            hosts: [
              { host: TEST_HOST, status: "ok", remote: { status: "ok" } },
              { host: OTHER_HOST, status: "loading", retryAfterMs: 2_000 },
            ],
          }),
    );
    renderBrowser();
    await loadMore();
    await screen.findByText(`${TEST_HOST} 3`);
    expect(useUi.getState().toast?.message).toBe(`Could not load more from ${OTHER_HOST} yet`);
    expect(screen.getByRole("button", { name: "load more" })).toBeDefined();
  });

  it("while every server loads the list says so, not that it is empty", async () => {
    let loading = true;
    stubLists(() =>
      loading
        ? listOf([], {
            sources: [],
            total: 0,
            hosts: HOSTS.map((host) => ({ host, status: "loading", retryAfterMs: 1_000 })),
          })
        : listOf([rowOn(TEST_HOST, 1)]),
    );
    renderBrowser();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByText("Loading…")).toBeDefined();
    expect(screen.queryByText(/No .*pull requests/)).toBeNull();
    loading = false;
    await screen.findByText(`${TEST_HOST} 1`, undefined, { timeout: 4_000 });
  });

  it("while one server loads, nobody being signed in to the other is not the whole answer", async () => {
    stubLists(() =>
      listOf([], {
        total: 0,
        sources: [src(OCTO, { status: "signed-out" })],
        hosts: [
          { host: TEST_HOST, status: "ok", remote: { status: "error", code: "signed-out" } },
          { host: OTHER_HOST, status: "loading", retryAfterMs: 60_000 },
        ],
      }),
    );
    renderBrowser();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByText("Loading…")).toBeDefined();
  });

  it("accounts that all fail are each named, not one of them for all", async () => {
    stubLists(() =>
      listOf([], {
        total: 0,
        sources: [
          src(OCTO, { status: "error", message: "octo's trouble" }),
          src(MONA, { status: "error", message: "mona's trouble" }),
        ],
        hosts: HOSTS.map((host) => ({
          host,
          status: "ok",
          remote: { status: "error", message: `trouble on ${host}` },
        })),
      }),
    );
    renderBrowser();
    const notice = await waitFor(() => {
      const found = document.querySelector("[data-stale-sources-notice]");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(notice.textContent).toContain("octo's trouble");
    expect(notice.textContent).toContain("mona's trouble");
    expect(screen.queryByText(/trouble on/)).toBeNull();
  });

  it("a filter that names only another server's accounts offers the way back to all", async () => {
    persistGlobal({ browseIdentities: [OCTO] });
    setLandingScope(repoScope("octo/purr", { host: OTHER_HOST, several: true }));
    const { bodies } = stubLists(({ identities = [] }) =>
      identities.length > 0
        ? listOf([], {
            total: 0,
            sources: [src(MONA, { status: "unselected" })],
            hosts: [{ host: OTHER_HOST, status: "ok" }],
          })
        : listOf([rowOn(OTHER_HOST, 2)], { sources: [src(MONA)] }),
    );
    renderBrowser();
    const showAll = await screen.findByRole("button", { name: "Show all identities" });
    const all = await screen.findByRole("button", { name: "All identities" });
    expect(all.getAttribute("aria-pressed"), "it is not everyone's list").toBe("false");
    fireEvent.click(showAll);
    await screen.findByText(`${OTHER_HOST} 2`);
    expect(bodies.map(({ identities = [] }) => identities)).toEqual([[OCTO], []]);
  });

  it("an answer read as an account that has moved since shows none of its rows", async () => {
    const { bodies } = stubLists((_body, n) =>
      n === 1
        ? listOf([rowOn(TEST_HOST, 1), rowOn(OTHER_HOST, 2)], {
            stamps: stampsNow().map((stamp) =>
              stamp.host === OTHER_HOST ? { ...stamp, revision: "mona.0" } : stamp,
            ),
          })
        : listOf([rowOn(TEST_HOST, 1), rowOn(OTHER_HOST, 3)]),
    );
    renderBrowser();
    await screen.findByText(`${OTHER_HOST} 3`);
    expect(screen.queryByText(`${OTHER_HOST} 2`)).toBeNull();
    expect(bodies).toHaveLength(2);
  });
});
