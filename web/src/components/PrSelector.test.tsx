import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  AnswerStamp,
  ListsRecentPayload,
  ListsSearchPayload,
  PrRefPayload,
  RecentPr,
  ScopePayload,
  ScopeResolveBody,
} from "@purr/api-types";

import { launchKey, prSearchKey, prSearchPrefix, recentPrsKey, sessionKey } from "../queries.ts";

import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { shortcutText } from "../lib/shortcuts.ts";
import { fixtureRef, makeAuth, makeSession, resetUi } from "../test/fixtures.tsx";
import { movePointerOnto, slideUnderPointer } from "../test/pointer.ts";
import { openCommandPalette, openExclusiveModal, toggleExclusiveModal, useUi } from "../store.ts";
import { PrSelector } from "./PrSelector.tsx";
import { persistSession, readSession } from "../lib/uiState.ts";
import {
  authOn,
  launchAnswer,
  OTHER_HOST,
  readyHost,
  seedAuth,
  seedHosts,
  TEST_HOST,
} from "../test/hosts.ts";
import { heldRecents, heldSearch, listsFetch, stampsNow, type FoundPrs } from "../test/lists.ts";
import { queryClient } from "../queryClient.ts";
import { resolveScope, type ScopeHosts } from "../../../src/scopes.ts";
import { repoScope, scoped } from "../test/scopes.ts";
import { setLandingScope } from "../lib/landingScope.ts";

const recents: RecentPr[] = [
  {
    locator: "L42",
    repoPath: "faux-org/demo",
    repoName: "demo",
    repoOwner: "faux-org",
    number: 42,
    title: "Theme switcher",
    branch: "theme-switch",
    updatedAt: new Date().toISOString(),
    source: "open",
  },
  {
    locator: "L5",
    repoPath: "other/tools",
    repoName: "tools",
    repoOwner: "other",
    number: 5,
    title: "Fix flaky tests",
    source: "session",
  },
];

interface RenderOptions {
  variant?: "inline" | "dialog";
  /** Keyed by `"<scope> <query>"` — the pair the query key is built from; each PR gets its scopes. */
  searchPayloads?: Record<string, FoundPrs>;
  currentRepo?: string | null;
  recentPrs?: RecentPr[];
  /**
   * Walk the chip out to global after mounting, using the affordance a user
   * would (Backspace on an empty input). There is no "start global" prop
   * because there is no such state in the product: with any repo to point at,
   * the chip points at it.
   */
  global?: boolean;
  /**
   * A React `onKeyDown` on an ANCESTOR element — exactly how `PrBrowser` wraps
   * the finder (`<div className="pr-browser" onKeyDown={…}>`). Needed to test
   * that the menu's keys do not reach it; a native DOM listener would not model
   * it, since React delegates at its root and synthetic `stopPropagation`
   * legitimately cannot stop listeners above that.
   */
  onOuterKeyDown?: (event: unknown) => void;
  /** The auth answer's web origin; omitted, no auth answer is cached (the origin is unknown). */
  webOrigin?: string;
}

/**
 * The default scope is derived: with `currentRepo` set, the chip starts at that
 * repo (the launch's repo beats the MRU recents repo), so most tests here are
 * implicitly at `repo:github.com/faux-org/demo` — which is the real default.
 *
 * `variant` defaults to `dialog` — the only variant the live app ever mounts
 * (see `PrSelector.tsx`'s own doc) — so the suite's weight sits on the
 * shipped path. `inline` stays available, explicitly, for the handful of
 * cases that are specifically ABOUT the difference between the two (its own
 * separate `landingScope` memory, its Tab handling with no focus trap).
 */
const renderSelector = ({
  variant = "dialog",
  searchPayloads = {},
  currentRepo = "faux-org/demo",
  recentPrs = recents,
  global: startGlobal = false,
  onOuterKeyDown,
  webOrigin,
}: RenderOptions = {}): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  if (webOrigin !== undefined) seedAuth(makeAuth({ webOrigin }));
  client.setQueryData(recentPrsKey(), heldRecents(recentPrs.map((pr) => scoped(pr))));
  client.setQueryData(launchKey, launchAnswer({ currentRepo }));
  for (const [key, payload] of Object.entries(searchPayloads)) {
    const spaceAt = key.indexOf(" ");
    const scope = spaceAt === -1 ? key : key.slice(0, spaceAt);
    const query = spaceAt === -1 ? "" : key.slice(spaceAt + 1);
    const found = { ...payload, prs: payload.prs?.map((pr) => scoped(pr)) };
    client.setQueryData(prSearchKey(scope, query), heldSearch(found));
  }
  render(
    <QueryClientProvider client={client}>
      <div onKeyDown={onOuterKeyDown}>
        <PrSelector variant={variant} />
      </div>
    </QueryClientProvider>,
  );
  if (startGlobal) widenToGlobal();
  return client;
};

const input = (): HTMLInputElement => screen.getByRole("combobox");

const type = (text: string): void => {
  fireEvent.change(input(), { target: { value: text } });
};

const settle = (): void => {
  act(() => {
    vi.advanceTimersByTime(300);
  });
};

const chip = (): HTMLElement | null => screen.queryByRole("button", { name: /^Scope:/ });
/** Backspace on an empty input until the chip is gone — the documented walk. */
const widenToGlobal = (): void => {
  for (let guard = 0; guard < 4 && chip(); guard++) {
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Backspace" });
  }
};
const chipText = (): string | null => chip()?.textContent ?? null;
const scopeMenu = (): HTMLElement | null => screen.queryByRole("list", { name: "Choose a scope" });
/** The PR search requests a fetch stub saw. */
const searchRequests = (fetchMock: ReturnType<typeof vi.fn>): string[] =>
  fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.includes("/api/lists/search"));

/** A fetch stub answering every PR search with nothing. */
const stubFetch = (): ReturnType<typeof vi.fn> => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ prs: [], remote: { status: "skipped" } }),
  });
  vi.stubGlobal("fetch", listsFetch(fetchMock));
  return fetchMock;
};

/**
 * A fetch stub for the server's reading of PR text: `POST /api/pr/open` and
 * `POST /api/prs/resolve` answer with the ref `refs` maps the text to (the
 * server, not the client, decides which PR a text names); every PR search
 * answers with nothing.
 */
const stubPrText = (refs: Record<string, PrRefPayload>): ReturnType<typeof vi.fn> => {
  const answer = (body: unknown): Response => Response.json(body);
  const fetchMock = vi.fn((path: string, init?: RequestInit) => {
    const parsed: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const sent: { ref?: string; text?: string } =
      typeof parsed === "object" && parsed !== null ? parsed : {};
    if (path === "/api/pr/open") return Promise.resolve(answer({ ref: refs[sent.ref ?? ""] }));
    if (path === "/api/prs/resolve") {
      const ref = refs[sent.text ?? ""];
      return Promise.resolve(
        answer(ref ? { ref } : { ref: null, refusal: "unresolved", reason: "not a PR" }),
      );
    }
    return Promise.resolve(answer({ prs: [], remote: { status: "skipped" } }));
  });
  vi.stubGlobal("fetch", listsFetch(fetchMock));
  return fetchMock;
};

/**
 * `POST /api/scopes/resolve` answered by the server's own code with `hosts` configured, once `ready`
 * and unless it `fails`, and every PR search with nothing. The answer is each path asked, in order, a resolve with its body.
 * The recents, which name no scope, are left out: their refresh never answers, so the seeded ones stay.
 */
const stubScopes = ({
  hosts = [TEST_HOST],
  ready = Promise.resolve(),
  fails = () => false,
}: {
  hosts?: readonly string[];
  ready?: Promise<void>;
  fails?: () => boolean;
} = {}): string[] => {
  const asked: string[] = [];
  const slots: ScopeHosts = {
    only: () => (hosts.length === 1 ? hosts[0] : undefined),
    serves: (host) => hosts.includes(host),
    settled: () => ready,
  };
  vi.stubGlobal(
    "fetch",
    listsFetch(
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/lists/recent") return await new Promise<Response>(() => {});
        if (path !== "/api/scopes/resolve") {
          asked.push(path);
          return Response.json({ prs: [], remote: { status: "ok" } });
        }
        const sent = typeof init?.body === "string" ? init.body : "";
        asked.push(`${path} ${sent}`);
        if (fails()) return Response.json({ error: "the disk is full" }, { status: 500 });
        try {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
          const body = JSON.parse(sent) as ScopeResolveBody;
          return Response.json(await resolveScope(body, slots, new AbortController().signal));
        } catch (error) {
          return Response.json({ error: String(error) }, { status: 400 });
        }
      }),
    ),
  );
  return asked;
};

const rowTexts = (): string[] =>
  screen.getAllByRole("option").map((option) => option.textContent ?? "");

/**
 * Mounts the dialog variant only while `activeModal === "selector"` —
 * mirrors `App.tsx`'s own conditional render (`{selectorOpen && <PrSelector
 * variant="dialog" />}`, itself derived from `activeModal`) — so
 * Escape/backdrop closing it inside a test triggers a REAL unmount here
 * too. Focus-restore itself now happens inside `closeActiveModal`
 * (store.ts), synchronously, before this unmount even runs — but the
 * unmount is still what proves the real conditional-render path agrees.
 */
const DialogHarness = (): ReactNode => {
  const open = useUi((state) => state.activeModal === "selector");
  return open ? <PrSelector variant="dialog" /> : null;
};

const renderDialogHarness = (): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(recentPrsKey(), heldRecents(recents.map((pr) => scoped(pr))));
  client.setQueryData(launchKey, launchAnswer({ currentRepo: "faux-org/demo" }));
  render(
    <QueryClientProvider client={client}>
      <DialogHarness />
    </QueryClientProvider>,
  );
};

describe("PrSelector", () => {
  // The remembered scope lives in the durable UI store, which the vitest setup
  // resets between cases (src/test/setup.ts) — nothing to clear here.
  beforeEach(() => {
    resetUi({ pr: null, booted: false });
    resetDismissStackForTests();
  });

  it("lists the scoped recents on an empty query and opens one on click", () => {
    // Widened to global, so both recents are in scope.
    renderSelector({ global: true });
    expect(chip()).toBeNull();
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]?.textContent).toContain("faux-org/demo");
    expect(options[0]?.textContent).toContain("#42");
    expect(options[0]?.textContent).toContain("theme-switch");
    expect(options[1]?.textContent).toContain("saved session");
    // #3: a saved session's row must show its title too, not just the chip —
    // this was the actual bug (the server never sent one for a session-
    // sourced recent; see `sessions.test.ts`'s `mergeRecentPrs` coverage).
    expect(options[1]?.textContent).toContain("Fix flaky tests");
    fireEvent.mouseDown(options[1]!);
    expect(useUi.getState().pr).toEqual(
      scoped({
        locator: "L5",
        repoPath: "other/tools",
        repoName: "tools",
        repoOwner: "other",
        number: 5,
      }),
    );
    // The hit's own title seeds the new tab's identity snapshot (tab-identity
    // design §5) — the strip's label reads right from the first frame, without
    // waiting for the session it just started building.
    expect(useUi.getState().identities["L5"]).toMatchObject({
      title: "Fix flaky tests",
    });
  });

  it("renders a titleless saved session honestly — repo and number, no fabricated title", () => {
    // Global, so the repo is part of the row: under a repo chip the row would
    // omit it (the chip already says it), and this assertion is about what a
    // session with no title CAN show.
    renderSelector({
      global: true,
      recentPrs: [
        {
          locator: "L9",
          repoPath: "other/tools",
          repoName: "tools",
          repoOwner: "other",
          number: 9,
          source: "session",
        },
      ],
    });
    const [option] = screen.getAllByRole("option");
    expect(option?.textContent).toContain("other/tools");
    expect(option?.textContent).toContain("#9");
    expect(option?.textContent).toContain("saved session");
  });

  it("fuzzy-filters instantly as the user types", () => {
    renderSelector({ currentRepo: null });
    type("theme");
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain("#42");
  });

  it("starts each new search at the top of the list; moving the selection leaves the scroll", () => {
    renderSelector();
    const list = screen.getByRole("listbox", { name: "Pull requests" });
    const scrollDown = (): void => {
      list.scrollTop = 120;
    };

    scrollDown();
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(list.scrollTop).toBe(120);

    type("t");
    expect(list.scrollTop).toBe(0);

    scrollDown();
    fireEvent.keyDown(input(), { key: "Escape" }); // clears the query
    expect(input().value).toBe("");
    expect(list.scrollTop).toBe(0);

    scrollDown();
    fireEvent.keyDown(input(), { key: "Backspace" }); // widens the scope
    expect(list.scrollTop).toBe(0);

    scrollDown();
    type(">"); // the command list
    expect(list.scrollTop).toBe(0);
  });

  it("navigates with arrows and opens the active option on Enter", () => {
    renderSelector({ global: true });
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");
    expect(input().getAttribute("aria-activedescendant")).toContain("-1");
    fireEvent.keyDown(input(), { key: "ArrowDown" }); // wraps back to the first
    expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input(), { key: "ArrowUp" }); // wraps to the last
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().pr).toEqual(
      scoped({
        locator: "L5",
        repoPath: "other/tools",
        repoName: "tools",
        repoOwner: "other",
        number: 5,
      }),
    );
  });

  it("a resting pointer never takes the selection; moving it does", () => {
    renderSelector({ global: true });
    const rows = screen.getAllByRole("option");
    const last = rows.length - 1;
    const selected = (): number =>
      rows.findIndex((row) => row.getAttribute("aria-selected") === "true");

    // The dialog opens with a row already under the pointer.
    slideUnderPointer(rows[last]!);
    expect(selected()).toBe(0);

    // Wrapping scrolls the list, which slides another row under the pointer.
    fireEvent.keyDown(input(), { key: "ArrowUp" });
    expect(selected()).toBe(last);
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    slideUnderPointer(rows[last]!);
    expect(selected()).toBe(0);

    movePointerOnto(rows[last]!);
    expect(selected()).toBe(last);
  });

  /* ------------------------------------------------------------ the chip */

  describe("the scope chip", () => {
    it("starts at gh's resolved base repo and hides that repo from every row", () => {
      renderSelector();
      expect(chipText()).toBe("faux-org/demo");
      // Hard filter: other/tools#5 is out of scope and simply not listed.
      expect(rowTexts()).toHaveLength(1);
      expect(rowTexts()[0]).toContain("#42");
      // The chip already says the repo, so the row does not repeat it.
      expect(rowTexts()[0]).not.toContain("faux-org/demo");
    });

    it("falls back to the most recently used recents repo when purr was started in no repo", () => {
      renderSelector({ currentRepo: null, recentPrs: [recents[1]!, recents[0]!] });
      expect(chipText()).toBe("other/tools");
    });

    it("Backspace on an empty input widens repo → owner → global", () => {
      renderSelector();
      expect(chipText()).toBe("faux-org/demo");

      fireEvent.keyDown(input(), { key: "Backspace" });
      expect(chipText()).toBe("faux-org");
      // The owner scope admits faux-org/demo but still not other/tools.
      expect(rowTexts()).toHaveLength(1);

      fireEvent.keyDown(input(), { key: "Backspace" });
      expect(chip()).toBeNull(); // global shows no chip
      expect(rowTexts()).toHaveLength(2);
      expect(input().getAttribute("placeholder")).toContain("all of GitHub");

      // Global is the end of the walk.
      fireEvent.keyDown(input(), { key: "Backspace" });
      expect(chip()).toBeNull();
    });

    it("Backspace with text in the input edits the text and leaves the scope alone", () => {
      renderSelector();
      type("th");
      fireEvent.keyDown(input(), { key: "Backspace" });
      expect(chipText()).toBe("faux-org/demo");
      // preventDefault was NOT called, so the browser's own deletion stands.
      expect(input().value).toBe("th");
    });

    it("Tab on a HIGHLIGHTED row narrows to that row's repo and clears the query", () => {
      renderSelector({ global: true });
      type("tools");
      expect(rowTexts()).toHaveLength(1);
      fireEvent.keyDown(input(), { key: "ArrowDown" }); // highlight it explicitly
      fireEvent.keyDown(input(), { key: "Tab" });
      expect(chipText()).toBe("other/tools");
      expect(input().value).toBe("");
    });

    it("Tab narrows to the scope the server sent, whatever the display path's shape", () => {
      const repo: ScopePayload = { scope: "opaque", kind: "repo", label: "group/sub/tools" };
      const nested: RecentPr = {
        locator: "L9",
        repoPath: "group/sub/tools",
        repoName: "tools",
        repoOwner: "group/sub",
        number: 9,
        title: "Nested repo change",
        source: "session",
        scopes: { repo, owner: { scope: "opaque too", kind: "owner", label: "group/sub" } },
      };
      renderSelector({ global: true, recentPrs: [nested] });
      type("nested");
      expect(rowTexts()).toHaveLength(1);
      fireEvent.keyDown(input(), { key: "ArrowDown" });
      expect(fireEvent.keyDown(input(), { key: "Tab" })).toBe(false);
      expect(chipText()).toBe("group/sub/tools");
      expect(rowTexts()).toHaveLength(1);
    });

    it("Tab with nothing highlighted moves focus — inline is not a keyboard trap", () => {
      // `activeIndex` falls back to 0, and the landing almost always has a row,
      // so acting on that would swallow EVERY forward-Tab (nothing after the
      // input reachable) and rewrite the scope from a selection never made.
      // `inline`, EXPLICITLY: `dialog` legitimately IS a keyboard trap now (a
      // real modal, see the focus-trap tests below) — this case is about the
      // OTHER variant, which is a plain page section Tab must move through
      // normally.
      renderSelector({ variant: "inline" });
      const chipBefore = chipText();
      const tab = fireEvent.keyDown(input(), { key: "Tab" });
      // fireEvent returns false when a handler called preventDefault.
      expect(tab).toBe(true);
      expect(chipText()).toBe(chipBefore);
      // Hovering counts as an explicit highlight, and then Tab does narrow.
      movePointerOnto(screen.getAllByRole("option")[0]!);
      expect(fireEvent.keyDown(input(), { key: "Tab" })).toBe(false);
      expect(chipText()).toBe("faux-org/demo");
    });

    it("remembers an explicit choice for the next open of the same variant", () => {
      // `inline`, EXPLICITLY: this is specifically about `inline`'s SHARED
      // `landingScope` memory, contrasted with `dialog`'s own separate one
      // below — the point is lost if the default variant flips under it.
      renderSelector({ variant: "inline" });
      fireEvent.keyDown(input(), { key: "Backspace" }); // → owner
      expect(chipText()).toBe("faux-org");
      // A remembered owner scope beats the launch's repo next time…
      cleanup();
      renderSelector({ variant: "inline" });
      expect(chipText()).toBe("faux-org");
      // …but not the dialog variant, which has its own memory and its own PR.
      cleanup();
      resetUi({
        pr: scoped({
          locator: "L9b",
          repoPath: "cli/cli",
          repoName: "cli",
          repoOwner: "cli",
          number: 9,
        }),
        booted: true,
      });
      renderSelector({ variant: "dialog" });
      expect(chipText()).toBe("cli/cli");
    });

    it("offers 'Search in owner/name' when a typed repo matches a candidate", () => {
      renderSelector({ global: true });
      type("other/tools");
      const rows = rowTexts();
      expect(rows[0]).toContain("Search in other/tools");
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(chipText()).toBe("other/tools");
      expect(input().value).toBe("");
      // Nothing was opened — this row sets the scope, it is not a result.
      expect(useUi.getState().pr).toBeNull();
    });

    const searches = (asked: readonly string[]): string[] =>
      asked.filter((path) => path.startsWith("/api/lists/search"));

    it("Search in owner/repo asks only for the search", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const asked = stubScopes();
      renderSelector({ global: true });
      await waitFor(() => expect(asked).toHaveLength(3));
      type("Other/Tools");
      expect(rowTexts()[0]).toBe("Search in other/tools");
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(chipText()).toBe("other/tools");
      settle();
      await waitFor(() => expect(asked).toHaveLength(4));
      expect(asked[3]).toBe("/api/lists/search?q=&scope=repo%3Agithub.com%2Fother%2Ftools");
      expect(readSession().finderScope).toEqual({ dialog: "repo:github.com/other/tools" });
    });

    it("two servers' repositories of one name are two rows, each its own scope", async () => {
      const smoke = (locator: string, number: number, host: string) => ({
        ...scoped(
          { locator, repoPath: "octo/smoke", repoName: "smoke", repoOwner: "octo", number, host },
          { host, several: true },
        ),
        source: "session" as const,
      });
      const asked = stubScopes({ hosts: [TEST_HOST, OTHER_HOST] });
      renderSelector({
        recentPrs: [
          smoke("R1", 1, TEST_HOST),
          smoke("R2", 2, OTHER_HOST),
          smoke("R3", 3, TEST_HOST),
        ],
        currentRepo: null,
        global: true,
      });
      type("octo/smoke");
      expect(rowTexts().filter((text) => text.startsWith("Search in"))).toEqual([
        "Search in octo/smoke · github.com",
        `Search in octo/smoke · ${OTHER_HOST}`,
      ]);
      fireEvent.keyDown(input(), { key: "ArrowDown" });
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(chipText()).toBe(`octo/smoke · ${OTHER_HOST}`);
      // Under one of them, only the other is still worth offering.
      type("octo/smoke");
      expect(rowTexts().filter((text) => text.startsWith("Search in"))).toEqual([
        "Search in octo/smoke · github.com",
      ]);
      const scope = encodeURIComponent(`repo:${OTHER_HOST}/octo/smoke`);
      await waitFor(() => expect(searches(asked).at(-1)).toContain(`scope=${scope}`));
      expect(asked).toEqual(searches(asked));
    });

    it("an error is gone once another chip is chosen", async () => {
      vi.stubGlobal(
        "fetch",
        listsFetch(
          vi.fn(async (path: string) =>
            path === "/api/pr/open"
              ? Response.json({ error: "no such PR" }, { status: 404 })
              : Response.json({ prs: [], remote: { status: "ok" } }),
          ),
        ),
      );
      renderSelector();
      type("cli/cli#9");
      fireEvent.keyDown(input(), { key: "Enter" });
      expect((await screen.findByRole("alert")).textContent).toBe("Could not open: no such PR");
      fireEvent.click(screen.getByRole("button", { name: /Widen scope from/ }));
      expect(chipText()).toBe("faux-org");
      expect(screen.queryByRole("alert")).toBeNull();
    });

    describe("a chip of a server purr doesn't have", () => {
      const GONE = "Search failed (purr serves no server work.example)";
      /** What is asked beside the scope and the lists, whose search is refused. */
      const stubGone = (): string[] => {
        const asked = stubScopes();
        const others = globalThis.fetch;
        vi.stubGlobal(
          "fetch",
          vi.fn(async (path: string, init?: RequestInit) =>
            path === "/api/lists/search"
              ? Response.json(
                  { error: "purr serves no server work.example", code: "unserved-host" },
                  { status: 404 },
                )
              : await others(path, init),
          ),
        );
        return asked;
      };

      it.each([
        ["repo", "dialog", "repo:work.example/private/project", "private/project · work.example"],
        ["repo", "inline", "repo:work.example/private/project", "private/project · work.example"],
        ["owner", "dialog", "owner:work.example/private", "private · work.example"],
        ["owner", "inline", "owner:work.example/private", "private · work.example"],
      ] as const)(
        "%s, %s: opens nothing by a number or by words, and says why",
        async (_kind, variant, saved, label) => {
          persistSession({ finderScope: { [variant]: saved } });
          const asked = stubGone();
          renderSelector({ variant, webOrigin: "https://github.com" });
          await waitFor(() => expect(chipText()).toBe(label));
          await waitFor(() => expect(screen.getByRole("alert").textContent).toContain(GONE));
          asked.length = 0;
          let offered = 0;
          for (const text of ["#42", "42", "theme switch"]) {
            type(text);
            for (const row of screen.queryAllByRole("option")) {
              offered += 1;
              fireEvent.mouseDown(row);
            }
            // Past what the row's own opening would hold back.
            // oxlint-disable-next-line no-await-in-loop -- one text after the other
            await act(async () => await Promise.resolve());
            fireEvent.keyDown(input(), { key: "Enter" });
          }
          // oxlint-disable-next-line no-promise-executor-return -- past the debounce
          await act(async () => await new Promise((resolve) => setTimeout(resolve, 400)));
          expect(asked).toEqual([]);
          await waitFor(() => expect(screen.getByRole("alert").textContent).toContain(GONE));
          expect(offered).toBe(0);
          expect(input().getAttribute("placeholder")).toBeNull();
          expect(useUi.getState().pr).toBeNull();

          // What names its pull request in full doesn't depend on the chip.
          for (const text of ["cli/cli#9", "https://github.com/cli/cli/pull/9"]) {
            type(text);
            expect(rowTexts()[0]).toContain("Open cli/cli#9");
          }
          fireEvent.mouseDown(screen.getAllByRole("option")[0]!);
          await waitFor(() => expect(asked).toEqual(["/api/prs/resolve", "/api/pr/open"]));
          await act(async () => await Promise.resolve());
        },
      );

      it("is told apart by the server when the chip is older than the server's restart", async () => {
        const sent: unknown[] = [];
        vi.stubGlobal(
          "fetch",
          listsFetch(
            vi.fn(async (path: string, init?: RequestInit) => {
              if (path === "/api/pr/open") {
                sent.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
                return Response.json(
                  { error: "purr serves no server work.example", code: "unserved-host" },
                  { status: 404 },
                );
              }
              return Response.json({ prs: [], remote: { status: "ok" } });
            }),
          ),
        );
        setLandingScope(repoScope("private/project", { host: "work.example" }));
        renderSelector({ variant: "inline", recentPrs: [] });
        const scope = "repo:work.example/private/project";
        for (const [text, ref] of [
          ["#42", "private/project#42"],
          ["fix login", "fix login"],
        ] as const) {
          sent.length = 0;
          type(text);
          fireEvent.keyDown(input(), { key: "Enter" });
          // oxlint-disable-next-line no-await-in-loop -- one after the other
          expect((await screen.findByRole("alert")).textContent).toBe(
            "Could not open: purr serves no server work.example",
          );
          expect(sent).toEqual([{ ref, scope }]);
        }
      });
    });

    describe("a scope the server has yet to read", () => {
      it("nothing is searched while a saved scope is being resolved", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        for (const saved of ["repo:other/tools", "repo:github.com/other/tools"]) {
          persistSession({ finderScope: { dialog: saved } });
          const read = Promise.withResolvers<void>();
          const asked = stubScopes({ ready: read.promise });
          renderSelector();
          // Neither the blank search a chip opens with, nor what is typed meanwhile.
          type("flaky");
          settle();
          expect(chip()).toBeNull();
          expect(screen.queryAllByRole("option")).toHaveLength(0);
          expect(asked).toEqual([`/api/scopes/resolve {"saved":"${saved}"}`]);
          // Nor is a bare number opened, which would be read on some other repository.
          type("42");
          fireEvent.keyDown(input(), { key: "Enter" });
          type("flaky");
          expect(asked).toHaveLength(1);
          read.resolve();
          // oxlint-disable-next-line no-await-in-loop -- one finder after the other
          await waitFor(() => expect(chipText()).toBe("other/tools"));
          expect(rowTexts()).toHaveLength(1);
          // oxlint-disable-next-line no-await-in-loop -- as above
          await waitFor(() => expect(searches(asked)).toHaveLength(1));
          expect(searches(asked)[0]).toBe(
            "/api/lists/search?q=flaky&scope=repo%3Agithub.com%2Fother%2Ftools",
          );
          cleanup();
        }
      });

      it("a saved chip is read once a window, and one just chosen not at all", async () => {
        persistSession({ finderScope: { dialog: "user:other" } });
        const asked = stubScopes();
        const client = renderSelector();
        await waitFor(() => expect(chipText()).toBe("other"));
        const reopen = (): void => {
          cleanup();
          render(
            <QueryClientProvider client={client}>
              <PrSelector variant="dialog" />
            </QueryClientProvider>,
          );
        };
        reopen();
        expect(chipText()).toBe("other");
        movePointerOnto(screen.getAllByRole("option")[0]!);
        fireEvent.keyDown(input(), { key: "Tab" });
        reopen();
        expect(chipText()).toBe("other/tools");
        // Beside those of the finder's opening, each a moment after its countdown.
        expect(asked.filter((path) => path.startsWith("/api/scopes"))).toEqual([
          '/api/scopes/resolve {"saved":"user:other"}',
        ]);
      });

      it("one that no longer says which server it is on is not applied", async () => {
        persistSession({ finderScope: { dialog: "repo:other/tools" } });
        const asked = stubScopes({ hosts: [TEST_HOST, OTHER_HOST] });
        renderSelector();
        await waitFor(() => expect(chipText()).toBe("faux-org/demo"));
        await waitFor(() => expect(searches(asked)).toHaveLength(1));
      });

      it("one whose read failed is said, and is read again or left for another", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        persistSession({ finderScope: { dialog: "repo:other/tools" } });
        let failing = true;
        const asked = stubScopes({ fails: () => failing });
        renderSelector();
        const failed = async (): Promise<void> => {
          // Past the retries a failed read gets by itself.
          await act(async () => await vi.advanceTimersByTimeAsync(10_000));
          expect(screen.getByRole("alert").textContent).toContain(
            "Could not read the saved scope: the disk is full",
          );
        };
        await failed();
        expect(chip()).toBeNull();
        expect(screen.queryAllByRole("option")).toHaveLength(0);
        expect(searches(asked)).toEqual([]);

        // A PR named in full needs no scope.
        type("cli/cli#9");
        fireEvent.keyDown(input(), { key: "Enter" });
        expect(asked.at(-1)).toBe("/api/pr/open");
        await act(async () => await vi.advanceTimersByTimeAsync(0));
        type("");

        failing = false;
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(chipText()).toBe("other/tools"));
        expect(screen.queryByRole("alert")).toBeNull();
        await waitFor(() => expect(searches(asked)).toHaveLength(1));
        cleanup();

        failing = true;
        persistSession({ finderScope: { dialog: "repo:other/tools" } });
        renderSelector();
        await failed();
        fireEvent.click(screen.getByRole("button", { name: "Search in owner/repo…" }));
        fireEvent.click(screen.getByRole("button", { name: "faux-org/demo" }));
        expect(chipText()).toBe("faux-org/demo");
        expect(screen.queryByRole("alert")).toBeNull();
      });

      it("what is typed after Try again goes to the finder", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        persistSession({ finderScope: { dialog: "repo:other/tools" } });
        let failing = true;
        stubScopes({ fails: () => failing });
        renderSelector();
        await act(async () => await vi.advanceTimersByTimeAsync(10_000));
        failing = false;
        const again = screen.getByRole("button", { name: "Try again" });
        again.focus();
        fireEvent.click(again);
        await waitFor(() => expect(chipText()).toBe("other/tools"));
        expect(document.activeElement).toBe(input());
      });
    });

    it("under a chip, the other server's tab and recent of the same name are hidden", () => {
      const smoke = (locator: string, number: number, host: string) =>
        scoped(
          {
            locator,
            repoPath: "octo/smoke",
            repoName: "smoke",
            repoOwner: "octo",
            number,
            host,
          },
          { host, several: true },
        );
      const [tab, otherTab] = [smoke("T1", 1, TEST_HOST), smoke("T2", 2, OTHER_HOST)];
      const recent = { ...smoke("R3", 3, TEST_HOST), source: "session" } as const;
      const otherRecent = { ...smoke("R4", 4, OTHER_HOST), source: "session" } as const;
      resetUi({ pr: tab, tabs: [tab, otherTab], booted: true });
      renderSelector({ recentPrs: [otherRecent, recent], currentRepo: null });
      const numbers = (): string[] => rowTexts().map((text) => /#\d+/.exec(text)?.[0] ?? text);
      expect(chipText()).toBe("octo/smoke · github.com");
      expect(numbers()).toEqual(["#1", "#3"]);
      fireEvent.keyDown(input(), { key: "Backspace" });
      expect(chipText()).toBe("octo · github.com");
      expect(numbers()).toEqual(["#1", "#3"]);
      fireEvent.keyDown(input(), { key: "Backspace" });
      expect(numbers().toSorted()).toEqual(["#1", "#2", "#3", "#4"]);
    });

    it("offers no such row for a repo none of the candidates live in", () => {
      // The old design fired a SPECULATIVE `repo:` search for exactly this
      // input and ate a 422 for it. The chip needs no guess.
      renderSelector({ global: true });
      type("demo/whitespa");
      expect(screen.queryByText(/Search in/)).toBeNull();
    });

    it("widens through the chip's × button", () => {
      renderSelector();
      fireEvent.click(screen.getByRole("button", { name: /Widen scope from faux-org\/demo/ }));
      expect(chipText()).toBe("faux-org");
    });

    it("is operable from the keyboard: focus lands in it, arrows walk it, Enter acts", () => {
      // The items were `<button>`s wired to onMouseDown only — and keyboard
      // activation synthesizes a CLICK, never a mousedown, so every choice was
      // mouse-only.
      renderSelector();
      fireEvent.click(chip()!);
      const items = (): HTMLElement[] =>
        [...(scopeMenu()?.querySelectorAll("button") ?? [])] as HTMLElement[];

      // Opening focuses the first choice, so the list is discoverable at all.
      expect(document.activeElement).toBe(items()[0]);

      // The arrows walk the items, and wrap.
      fireEvent.keyDown(scopeMenu()!, { key: "ArrowDown" });
      expect(document.activeElement).toBe(items()[1]);
      fireEvent.keyDown(scopeMenu()!, { key: "ArrowUp" });
      expect(document.activeElement).toBe(items()[0]);
      fireEvent.keyDown(scopeMenu()!, { key: "ArrowUp" });
      expect(document.activeElement).toBe(items().at(-1));

      // "Everywhere" is last; activating it from the keyboard changes the scope.
      expect(document.activeElement?.textContent).toBe("Everywhere");
      fireEvent.click(document.activeElement!); // what Enter/Space synthesize
      expect(chip()).toBeNull();
      // …and focus comes back to the input rather than being left nowhere.
      expect(document.activeElement).toBe(input());
    });

    it("does not let an Enter inside the menu reach a global handler", () => {
      // CONFIRMED live on the dashboard: an Enter on the focused "Everywhere"
      // item bubbled to the row handler and OPENED a pull request instead of
      // changing the scope.
      const outer = vi.fn();
      renderSelector({ onOuterKeyDown: outer });
      fireEvent.click(chip()!);
      fireEvent.keyDown(scopeMenu()!, { key: "Enter" });
      expect(outer).not.toHaveBeenCalled();
      // The arrows are stopped for the same reason — inside the menu they drive
      // the menu, not whatever list is behind it.
      fireEvent.keyDown(scopeMenu()!, { key: "ArrowDown" });
      expect(outer).not.toHaveBeenCalled();
      // A key the menu does NOT claim still reaches the ancestor, so this is a
      // targeted stop and not a swallow-everything.
      fireEvent.keyDown(scopeMenu()!, { key: "g" });
      expect(outer).toHaveBeenCalledTimes(1);
    });

    it("dismisses the chip menu on Escape and on an outside click", () => {
      // Every other popover in purr is Escape-dismissible through the shared
      // stack (WCAG 1.4.13) and closes on an outside click; this one was
      // neither, so it could be left stranded over the list.
      renderSelector();
      fireEvent.click(chip()!);
      expect(scopeMenu()).not.toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(scopeMenu()).toBeNull();

      fireEvent.click(chip()!);
      expect(scopeMenu()).not.toBeNull();
      fireEvent.mouseDown(document.body);
      expect(scopeMenu()).toBeNull();

      // A click on the menu itself does NOT dismiss it.
      fireEvent.click(chip()!);
      fireEvent.mouseDown(scopeMenu()!);
      expect(scopeMenu()).not.toBeNull();
    });

    it("offers open tabs, recents, the owner and Everywhere in the chip menu", () => {
      renderSelector();
      fireEvent.click(chip()!);
      const menu = screen.getByRole("list", { name: "Choose a scope" });
      const labels = [...menu.querySelectorAll("button")].map((button) => button.textContent);
      expect(labels).toContain("faux-org/demo");
      expect(labels).toContain("other/tools");
      expect(labels).toContain("faux-org (all repos)");
      expect(labels).toContain("Everywhere");
      fireEvent.click(screen.getByRole("button", { name: "Everywhere" }));
      expect(chip()).toBeNull();
    });
  });

  /* ------------------------------------------------- the pasted-ref row */

  it("renders an immediate Open row for a pasted PR URL — no search round-trip", async () => {
    const ref = {
      locator: "L48",
      repoPath: "faux-org/demo",
      repoName: "demo",
      repoOwner: "faux-org",
      number: 48,
    };
    const fetchMock = stubPrText({ "faux-org/demo#48": ref });
    try {
      renderSelector({ webOrigin: "https://github.com" });
      type("https://github.com/faux-org/demo/pull/48");
      const options = screen.getAllByRole("option");
      expect(options[0]?.textContent).toContain("Open faux-org/demo#48");
      expect(options[0]?.getAttribute("aria-selected")).toBe("true");
      // The list never says "no matches" for a parseable ref.
      expect(screen.queryByText(/No matches/)).toBeNull();
      fireEvent.keyDown(input(), { key: "Enter" });
      // The server reads the text; the PR it names is opened.
      await waitFor(() => expect(useUi.getState().pr).toEqual(ref));
      expect(useUi.getState().activeModal).toBeNull();
      expect(searchRequests(fetchMock).some((url) => url.includes("pull"))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders the immediate Open row for a PR URL on an Enterprise origin, and none for another host's", () => {
    renderSelector({ webOrigin: "https://ghe.example:8443" });
    type("https://ghe.example:8443/o/r/pull/5");
    expect(screen.getAllByRole("option")[0]?.textContent).toContain("Open o/r#5");
    for (const foreign of [
      "https://github.com/o/r/pull/5",
      "https://ghe.example/o/r/pull/5",
      "https://u:p@ghe.example:8443/o/r/pull/5",
    ]) {
      type(foreign);
      expect(screen.queryByText(/Open o\/r#5/), foreign).toBeNull();
    }
  });

  it("renders no immediate Open row for a pasted URL while the origin is unknown", () => {
    renderSelector();
    type("https://github.com/faux-org/demo/pull/48");
    expect(screen.queryByText(/Open octocat\/purr#48/)).toBeNull();
  });

  it("renders the immediate row for owner/repo#N and dedupes a matching result", async () => {
    // The server names the pasted PR by the same locator as the recents entry.
    stubPrText({
      "faux-org/demo#42": {
        locator: "L42",
        repoPath: "faux-org/demo",
        repoName: "demo",
        repoOwner: "faux-org",
        number: 42,
      },
    });
    try {
      renderSelector();
      type("faux-org/demo#42"); // #42 is also in recents
      expect(rowTexts()[0]).toContain("Open faux-org/demo#42");
      // The recents duplicate of the same PR is dropped, not listed twice.
      await waitFor(() => expect(rowTexts().filter((text) => text.includes("42"))).toHaveLength(1));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a full owner/repo#N ignores the chip — it is explicit", async () => {
    const ref = {
      locator: "L9b",
      repoPath: "cli/cli",
      repoName: "cli",
      repoOwner: "cli",
      number: 9,
    };
    const fetchMock = stubPrText({ "cli/cli#9": ref });
    try {
      renderSelector();
      expect(chipText()).toBe("faux-org/demo");
      type("cli/cli#9");
      expect(rowTexts()[0]).toContain("Open cli/cli#9");
      fireEvent.keyDown(input(), { key: "Enter" });
      await waitFor(() => expect(useUi.getState().pr).toEqual(ref));
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/pr/open",
        expect.objectContaining({ body: JSON.stringify({ ref: "cli/cli#9" }) }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("scopes a bare number to the CHIP's repo, not only to the repo purr was started in", async () => {
    const ref = {
      locator: "L5",
      repoPath: "other/tools",
      repoName: "tools",
      repoOwner: "other",
      number: 5,
    };
    const fetchMock = stubPrText({ "other/tools#5": ref });
    // The chip is the more specific statement of intent: after narrowing to
    // other/tools, `#5` must mean other/tools#5 even though the launch says
    // faux-org/demo.
    renderSelector();
    fireEvent.keyDown(input(), { key: "Backspace" }); // → owner
    fireEvent.keyDown(input(), { key: "Backspace" }); // → global
    type("tools");
    fireEvent.keyDown(input(), { key: "ArrowDown" }); // highlight the row
    fireEvent.keyDown(input(), { key: "Tab" }); // narrow to other/tools
    expect(chipText()).toBe("other/tools");

    type("#5");
    expect(rowTexts()[0]).toContain("Open other/tools#5");
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(useUi.getState().pr).toEqual(ref));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/pr/open",
      expect.objectContaining({
        body: JSON.stringify({ ref: "other/tools#5", scope: "repo:github.com/other/tools" }),
      }),
    );
    // The row is read as the same: one question for both.
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/prs/resolve",
      expect.objectContaining({
        body: JSON.stringify({ text: "other/tools#5", scope: "repo:github.com/other/tools" }),
      }),
    );
    vi.unstubAllGlobals();
  });

  it("falls back to the repo purr was started in for a bare number when the chip names no repo", () => {
    renderSelector();
    fireEvent.keyDown(input(), { key: "Backspace" }); // → owner scope
    type("#42");
    expect(rowTexts()[0]).toContain("Open faux-org/demo#42");
  });

  it("stays silent for a successful or locally-answered search, and still says when it is empty", () => {
    // A JSX element is always truthy, so "render the remote status, and if it
    // produced nothing fall through" silently swallowed every message below it.
    renderSelector({
      recentPrs: [],
      searchPayloads: {
        "repo:github.com/faux-org/demo": {
          prs: [],
          remote: { status: "local-complete", complete: true },
        },
      },
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/No open pull requests in faux-org\/demo/)).toBeDefined();
  });

  it("renders no bare-number row when neither the chip nor the server names a repo", () => {
    renderSelector({ currentRepo: null, recentPrs: [] });
    type("#77");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("answers a digits-only query locally; the request it still sends costs no gh call", async () => {
    // HONESTY NOTE. This test used to assert "never fetches for a digits-only
    // query" while never advancing the 300ms debounce — so no fetch had happened
    // yet for ANY query and it passed vacuously. The client deliberately does
    // ask: gating here would also suppress the scope prefetch and the `yours`
    // tier, which are what a short query should still show. The rule that
    // matters — a digits-only query never reaching gh — is enforced server-side,
    // where the spawning happens, and proved there ("digits-only and
    // one-character queries never reach gh" in test/search.test.ts).
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ prs: [], remote: { status: "skipped" } }),
    });
    vi.stubGlobal("fetch", listsFetch(fetchMock));
    try {
      renderSelector();
      type("42");
      // Answered from the local tiers instantly, with no round trip at all.
      expect(rowTexts()[0]).toContain("Open faux-org/demo#42");
      // No request FOR "42" yet. (The mount already fetched the EMPTY query —
      // that is the scope prefetch, and it is the point of asking on every
      // query rather than gating short ones away.)
      const asked = (): string[] =>
        fetchMock.mock.calls
          .map(([url]) => String(url))
          .filter((url) => url.includes("/api/lists/search"));
      expect(asked().some((url) => url.includes("q=42"))).toBe(false);
      expect(asked().some((url) => url.includes("q=&"))).toBe(true);

      settle(); // past the debounce: the request the client does send
      await act(() => Promise.resolve());
      const searched = asked();
      expect(searched.some((url) => url.includes("q=42"))).toBe(true);
      // …and it carries the chip, so the server can answer it from the scope
      // prefetch rather than searching.
      expect(
        searched.every((url) => url.includes("scope=repo%3Agithub.com%2Ffaux-org%2Fdemo")),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  describe("pasted links", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it("offers a link to another host in the browser, and never sends it as search text", async () => {
      const fetchMock = stubFetch();
      const openSpy = vi.fn();
      vi.stubGlobal("open", openSpy);
      renderSelector({ webOrigin: "https://ghe.example:8443" });
      type("https://evil.example/o/r/pull/1");
      expect(rowTexts()[0]).toContain("Open in browser");
      settle();
      await act(() => Promise.resolve());
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(openSpy).toHaveBeenCalledWith(
        "https://evil.example/o/r/pull/1",
        "_blank",
        "noopener,noreferrer",
      );
      expect(useUi.getState().pr).toBeNull();
      // The blank-scope prefetch continues; nothing carries the pasted text.
      expect(searchRequests(fetchMock).some((url) => url.includes("q=&"))).toBe(true);
      expect(searchRequests(fetchMock).some((url) => url.includes("evil"))).toBe(false);
    });

    it("does nothing on Enter for held input, and sends none of it", async () => {
      const fetchMock = stubFetch();
      const openSpy = vi.fn();
      vi.stubGlobal("open", openSpy);
      renderSelector({ webOrigin: "https://github.com" });
      type("https://user:secret@github.com/faux-org/demo/pull/48");
      settle();
      await act(() => Promise.resolve());
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(openSpy).not.toHaveBeenCalled();
      expect(useUi.getState().pr).toBeNull();
      const sent = fetchMock.mock.calls.map(([url]) => String(url));
      expect(sent.some((url) => url.includes("secret") || url.includes("/api/pr/open"))).toBe(
        false,
      );
    });

    it("an origin PR URL shows its immediate row and is never sent as search text", async () => {
      const fetchMock = stubFetch();
      renderSelector({ webOrigin: "https://github.com" });
      type("https://github.com/faux-org/demo/pull/48");
      expect(rowTexts()[0]).toContain("Open faux-org/demo#48");
      settle();
      await act(() => Promise.resolve());
      expect(searchRequests(fetchMock).some((url) => url.includes("pull"))).toBe(false);
    });

    it("typed PR references keep their immediate row AND still search, as before", async () => {
      for (const [text, row, q] of [
        ["#42", "Open faux-org/demo#42", "q=%2342"],
        ["cli/cli#9", "Open cli/cli#9", "q=cli%2Fcli%239"],
      ] as const) {
        const fetchMock = stubFetch();
        renderSelector({ webOrigin: "https://github.com" });
        type(text);
        expect(rowTexts()[0]).toContain(row);
        settle();
        await act(() => Promise.resolve());
        expect(
          searchRequests(fetchMock).some((url) => url.includes(q)),
          text,
        ).toBe(true);
        cleanup();
      }
    });

    it("never sends input carrying a link among other words, and does nothing on Enter", async () => {
      for (const text of [
        "https://u:secret@host.test/private report",
        "see https://u:secret@host.test/private report",
        "<https://files.example/report?signature=secret>",
        "[Report](https://files.example/report?signature=secret)",
        "**https://files.example/report?signature=secret**",
        "“https://files.example/report?signature=secret”",
        "//cdn.example.test/report?signature=secret",
        "+https://files.example/report?signature=secret",
      ]) {
        const fetchMock = stubFetch();
        const openSpy = vi.fn();
        vi.stubGlobal("open", openSpy);
        const before = useUi.getState().pr;
        renderSelector({ webOrigin: "https://github.com" });
        type(text);
        settle();
        await act(() => Promise.resolve());
        fireEvent.keyDown(input(), { key: "Enter" });
        expect(openSpy, text).not.toHaveBeenCalled();
        expect(useUi.getState().pr, text).toEqual(before);
        const sent = fetchMock.mock.calls.map(([url]) => String(url));
        expect(
          sent.some((url) => url.includes("secret") || url.includes("/api/pr/open")),
          text,
        ).toBe(false);
        cleanup();
      }
    });

    it("offers a non-PR page with parentheses in its path in the browser", () => {
      stubFetch();
      const openSpy = vi.fn();
      vi.stubGlobal("open", openSpy);
      renderSelector({ webOrigin: "https://github.com" });
      const url = "https://github.com/o/r/blob/main/app/(auth)/login/page.tsx";
      type(url);
      expect(rowTexts()[0]).toContain("Open in browser");
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(openSpy).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
    });

    it("searches text with colons that is not a link", async () => {
      const fetchMock = stubFetch();
      renderSelector({ webOrigin: "https://github.com" });
      type("std::vector");
      settle();
      await act(() => Promise.resolve());
      expect(searchRequests(fetchMock).some((url) => url.includes("q=std%3A%3Avector"))).toBe(true);
    });

    it("sends no URL while the origin is unknown", async () => {
      const fetchMock = stubFetch();
      renderSelector();
      type("https://github.com/faux-org/demo/pull/48");
      settle();
      await act(() => Promise.resolve());
      expect(searchRequests(fetchMock).some((url) => url.includes("pull"))).toBe(false);
    });

    it("sends only the text that replaced a pasted URL", async () => {
      const fetchMock = stubFetch();
      renderSelector({ webOrigin: "https://github.com" });
      type("https://evil.example/o/r/pull/1");
      act(() => {
        vi.advanceTimersByTime(100);
      });
      type("cache layer");
      settle();
      await act(() => Promise.resolve());
      const typed = searchRequests(fetchMock).filter((url) => !url.includes("q=&"));
      expect(typed.length).toBeGreaterThan(0);
      expect(typed).toEqual([
        "/api/lists/search?q=cache+layer&scope=repo%3Agithub.com%2Ffaux-org%2Fdemo",
      ]);
    });
  });

  /* ------------------------------------------------------- degraded modes */

  describe("with fake timers past the debounce", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("merges debounced server results after the local recents", () => {
      renderSelector({
        global: true,
        searchPayloads: {
          "all demo": {
            prs: [
              {
                locator: "L42",
                repoPath: "faux-org/demo",
                repoName: "demo",
                repoOwner: "faux-org",
                number: 42,
                title: "Theme switcher",
                source: "open",
              },
              {
                locator: "L9c",
                repoPath: "cli/demokit",
                repoName: "demokit",
                repoOwner: "cli",
                number: 9,
                title: "New demo thing",
                source: "search",
              },
            ],
          },
        },
      });
      type("demo");
      settle();
      const options = screen.getAllByRole("option");
      expect(options.length).toBe(2); // #42 deduped between recents and search
      expect(options.map((option) => option.textContent).join(" ")).toContain("demokit");
    });

    it("shows a rate-limit countdown that ticks, with local rows still openable", () => {
      vi.setSystemTime(new Date("2026-09-02T00:00:00Z"));
      renderSelector({
        searchPayloads: {
          "repo:github.com/faux-org/demo theme": {
            prs: [],
            remote: { status: "rate-limited", resetAt: "2026-09-02T00:00:42Z" },
          },
        },
      });
      type("theme");
      settle();
      const status = screen.getByRole("status");
      expect(status.textContent).toContain("rate-limited");
      expect(status.textContent).toContain("retry in 42s");
      expect(status.textContent).toContain("Searching locally");

      // The countdown is LIVE — a static number would be a lie within a second.
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.getByRole("status").textContent).toContain("retry in 32s");

      // And the local tiers are still fully usable — that is the whole point.
      const options = screen.getAllByRole("option");
      expect(options).toHaveLength(1);
      fireEvent.mouseDown(options[0]!);
      expect(useUi.getState().pr).toEqual(
        scoped({
          locator: "L42",
          repoPath: "faux-org/demo",
          repoName: "demo",
          repoOwner: "faux-org",
          number: 42,
        }),
      );
    });

    it("names the budget when purr, not GitHub, is the one refusing", () => {
      vi.setSystemTime(new Date("2026-09-02T00:00:00Z"));
      renderSelector({
        searchPayloads: {
          "repo:github.com/faux-org/demo theme": {
            prs: [],
            remote: { status: "budget", resetAt: "2026-09-02T00:01:00Z" },
          },
        },
      });
      type("theme");
      settle();
      expect(screen.getByRole("status").textContent).toContain("save rate budget");
      expect(screen.getByRole("status").textContent).toContain("retry in 60s");
    });

    it("says offline rather than 'search failed' when gh cannot reach GitHub", () => {
      renderSelector({
        searchPayloads: {
          "repo:github.com/faux-org/demo theme": { prs: [], remote: { status: "offline" } },
        },
      });
      type("theme");
      settle();
      expect(screen.getByRole("status").textContent).toContain("Offline");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getAllByRole("option")).toHaveLength(1);
    });

    it("shows a degraded-search warning without dropping local results", () => {
      renderSelector({
        searchPayloads: {
          "repo:github.com/faux-org/demo theme": {
            prs: [],
            remote: { status: "error", message: "gh exploded" },
          },
        },
      });
      type("theme");
      settle();
      expect(screen.getByRole("alert").textContent).toContain("gh exploded");
      expect(screen.getAllByRole("option")).toHaveLength(1); // local fuzzy match survives
    });

    it("drops stale remote results and warnings the moment the query clears", () => {
      renderSelector({
        global: true,
        searchPayloads: {
          "all zebra": {
            prs: [
              {
                locator: "L3",
                repoPath: "zoo/zebra",
                repoName: "zebra",
                repoOwner: "zoo",
                number: 3,
                title: "Zebra",
                source: "search",
              },
            ],
            remote: { status: "error", message: "gh exploded" },
          },
        },
      });
      type("zebra");
      settle();
      expect(screen.getByRole("alert")).toBeDefined();
      type(""); // asserted before the debounce settles — recents-only instantly
      expect(screen.queryByRole("alert")).toBeNull();
      const options = screen.getAllByRole("option");
      expect(options).toHaveLength(2); // just the recents, no zoo/zebra
      expect(options.map((option) => option.textContent).join(" ")).not.toContain("zebra");
    });

    it("retries once by itself when the countdown reaches zero", async () => {
      // The countdown PROMISED a retry. Without one the line reaches "retry in
      // 0s" and nothing happens (`staleTime` is 60s, there is no interval), so
      // the only way out of degraded mode was to type something.
      vi.setSystemTime(new Date("2026-09-02T00:00:00Z"));
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ prs: [], remote: { status: "ok" } }),
      });
      vi.stubGlobal("fetch", listsFetch(fetchMock));
      try {
        renderSelector({
          searchPayloads: {
            "repo:github.com/faux-org/demo theme": {
              prs: [],
              remote: { status: "rate-limited", resetAt: "2026-09-02T00:00:10Z" },
            },
          },
        });
        type("theme");
        settle();
        expect(screen.getByRole("status").textContent).toContain("retry in 10s");
        const searchesFor = (): number =>
          fetchMock.mock.calls.filter(([url]) => String(url).includes("q=theme")).length;
        expect(searchesFor()).toBe(0); // the seeded payload answered it

        // Just short of the window: still nothing.
        await act(async () => {
          vi.advanceTimersByTime(9_000);
          await Promise.resolve();
        });
        expect(searchesFor()).toBe(0);

        // Past `resetAt` (plus the grace): exactly one refetch, unprompted.
        await act(async () => {
          vi.advanceTimersByTime(2_000);
          await Promise.resolve();
        });
        expect(searchesFor()).toBe(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("keeps the chip in degraded mode — narrowing is what helps most", () => {
      renderSelector({
        searchPayloads: {
          "repo:github.com/faux-org/demo theme": {
            prs: [],
            remote: { status: "rate-limited", resetAt: "2099-01-01T00:00:00Z" },
          },
        },
      });
      type("theme");
      settle();
      expect(chipText()).toBe("faux-org/demo");
      type(""); // Backspace only widens on an EMPTY input
      fireEvent.keyDown(input(), { key: "Backspace" }); // still walkable
      expect(chipText()).toBe("faux-org");
    });
  });

  it("opens free text through POST /api/pr/open and surfaces its failure", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ error: "cannot parse PR reference: nonsense" }),
    });
    vi.stubGlobal("fetch", listsFetch(fetchMock));
    try {
      renderSelector();
      type("nonsense-query-zzz");
      expect(screen.queryAllByRole("option")).toHaveLength(0);
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(fetchMock).toHaveBeenCalledWith("/api/pr/open", expect.anything());
      expect((await screen.findByRole("alert")).textContent).toContain("cannot parse");
      expect(useUi.getState().pr).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("Escape clears a query, then closes the dialog", () => {
    resetUi({ pr: null, booted: false, activeModal: "selector" });
    renderSelector({ variant: "dialog" });
    type("theme");
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(input().value).toBe("");
    expect(useUi.getState().activeModal).toBe("selector");
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(useUi.getState().activeModal).toBeNull();
  });

  describe("bands and recency tiers", () => {
    const tab = {
      locator: "L99",
      repoPath: "faux-org/demo",
      repoName: "demo",
      repoOwner: "faux-org",
      number: 99,
    };

    it("breaks score ties in band 0 by tier: open tabs → recents → yours → scope → search", () => {
      resetUi({ pr: null, booted: false, tabs: [tab] });
      renderSelector({
        global: true,
        searchPayloads: {
          "all demo": {
            prs: [
              // Equal match score on "demo" (the repo path's name word), in each remote tier.
              {
                locator: "L8",
                repoPath: "me/demo",
                repoName: "demo",
                repoOwner: "me",
                number: 8,
                title: "demo",
                source: "yours",
              },
              {
                locator: "L6",
                repoPath: "org/demo",
                repoName: "demo",
                repoOwner: "org",
                number: 6,
                title: "demo",
                source: "scope",
              },
              {
                locator: "L7",
                repoPath: "cli/demo",
                repoName: "demo",
                repoOwner: "cli",
                number: 7,
                title: "demo",
                source: "search",
              },
            ],
          },
        },
      });
      vi.useFakeTimers();
      try {
        type("demo");
        settle();
        const texts = rowTexts();
        expect(texts[0]).toContain("#99"); // tier 0: the open tab
        expect(texts[1]).toContain("#42"); // tier 1: the recents hit
        expect(texts[2]).toContain("#8"); // tier 2: yours
        expect(texts[3]).toContain("#6"); // tier 3: scope prefetch
        expect(texts.at(-1)).toContain("#7"); // tier 4: the search hit, below
      } finally {
        vi.useRealTimers();
      }
    });

    it("streamed-in remote results keep a non-zero selection on its PR", () => {
      vi.useFakeTimers();
      try {
        renderSelector({
          global: true,
          searchPayloads: {
            "all t": {
              prs: [
                // GitHub text-search hit (band 1) — lands below the strong local matches.
                {
                  locator: "L9b",
                  repoPath: "cli/cli",
                  repoName: "cli",
                  repoOwner: "cli",
                  number: 9,
                  title: "Body match",
                  source: "search",
                  searchRank: 0,
                },
              ],
            },
          },
        });
        type("t"); // matches BOTH local recents: tools#5 (repo) and purr#42 (title)
        const local = screen.getAllByRole("option");
        expect(local).toHaveLength(2);
        // Arrow onto the SECOND local row — a non-zero index, so an
        // index-clamping regression can't hide at 0.
        fireEvent.keyDown(input(), { key: "ArrowDown" });
        const selectedText = local.find(
          (option) => option.getAttribute("aria-selected") === "true",
        )?.textContent;
        expect(selectedText).toContain("#42");
        settle(); // the remote tier streams in
        const options = screen.getAllByRole("option");
        expect(options).toHaveLength(3);
        const after = options.find((option) => option.getAttribute("aria-selected") === "true");
        expect(after?.textContent).toBe(selectedText);
        expect(options.at(-1)?.textContent).toContain("#9"); // remote appended below
      } finally {
        vi.useRealTimers();
      }
    });

    it("preserves searchRank when a tab or recent duplicates a text hit so body-only matches survive", () => {
      resetUi({
        pr: null,
        booted: false,
        tabs: [
          {
            locator: "L77",
            repoPath: "faux-org/demo",
            repoName: "demo",
            repoOwner: "faux-org",
            number: 77,
          },
        ],
      });
      vi.useFakeTimers();
      try {
        renderSelector({
          global: true,
          searchPayloads: {
            "all cache": {
              prs: [
                // #5 is in recents (title "Fix flaky tests") and #77 is an open tab;
                // neither matches "cache" locally, but GitHub text search matched both.
                {
                  locator: "L77",
                  repoPath: "faux-org/demo",
                  repoName: "demo",
                  repoOwner: "faux-org",
                  number: 77,
                  title: "Worker pool",
                  source: "scope",
                  searchRank: 1,
                },
                {
                  locator: "L5",
                  repoPath: "other/tools",
                  repoName: "tools",
                  repoOwner: "other",
                  number: 5,
                  title: "Fix flaky tests",
                  source: "scope",
                  searchRank: 0,
                },
              ],
            },
          },
        });
        type("cache");
        settle();
        const texts = rowTexts();
        expect(texts).toHaveLength(2);
        // Ordered by searchRank ascending (0 then 1) in band 1:
        expect(texts[0]).toContain("#5");
        expect(texts[1]).toContain("#77");
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the selection on its PR when a search-data backfill reorders its own tier", () => {
      // The mutation-killer for index-based selection: the selected row's
      // score CHANGES when the debounced search backfills the title its
      // recents entry lacked, so it moves WITHIN the recents tier. A keyed
      // selection follows the PR; a preserved index would land on another.
      const locals: RecentPr[] = [
        {
          locator: "L1",
          repoPath: "o/alpha",
          repoName: "alpha",
          repoOwner: "o",
          number: 1,
          title: "Theme alpha",
          source: "open",
        },
        {
          locator: "L2",
          repoPath: "o/beta",
          repoName: "beta",
          repoOwner: "o",
          number: 2,
          branch: "theme-b",
          source: "session",
        },
      ];
      vi.useFakeTimers();
      try {
        renderSelector({
          // An OWNER chip: both locals are in scope, and the repo name still
          // discriminates, so the reorder this test needs is reachable.
          currentRepo: null,
          searchPayloads: {
            "owner:github.com/o theme": {
              prs: [
                // Backfills beta#2's missing title with an EXACT match…
                {
                  locator: "L2",
                  repoPath: "o/beta",
                  repoName: "beta",
                  repoOwner: "o",
                  number: 2,
                  title: "theme",
                  source: "search",
                },
                // …and streams a remote hit in below both tiers.
                {
                  locator: "L9d",
                  repoPath: "o/gamma",
                  repoName: "gamma",
                  repoOwner: "o",
                  number: 9,
                  title: "theme stuff",
                  source: "search",
                },
              ],
            },
          },
          recentPrs: locals,
        });
        // Walk the chip to the owner scope the payload above is keyed by.
        fireEvent.keyDown(input(), { key: "Backspace" });
        expect(chipText()).toBe("o");
        type("theme");
        // Pre-debounce order: alpha#1 (title prefix) above beta#2 (branch).
        const before = rowTexts();
        expect(before[0]).toContain("#1");
        expect(before[1]).toContain("#2");
        fireEvent.keyDown(input(), { key: "ArrowDown" }); // select beta#2 at index 1
        settle();
        const options = screen.getAllByRole("option");
        const texts = options.map((option) => option.textContent ?? "");
        // The backfilled exact title lifts beta#2 above alpha#1 within the tier.
        expect(texts[0]).toContain("#2");
        expect(texts[1]).toContain("#1");
        expect(texts.at(-1)).toContain("#9");
        // The selection FOLLOWED beta#2 to its new position.
        const selected = options.find((option) => option.getAttribute("aria-selected") === "true");
        expect(selected?.textContent).toContain("#2");
      } finally {
        vi.useRealTimers();
      }
    });

    it("refetches recents whenever the selector (re)appears — a just-closed PR joins the tier", async () => {
      // The server recomputes MRU per request, but ["recent-prs"] has
      // staleTime Infinity: without an explicit invalidation, a PR opened
      // and closed after page load would appear in NO tier until a reload.
      // The cache holds the stale list; the "server" now also knows #7.
      vi.useRealTimers();
      const fresh = [
        recents[1]!,
        {
          locator: "L7b",
          repoPath: "other/tools",
          repoName: "tools",
          repoOwner: "other",
          number: 7,
          title: "Just closed",
          source: "session",
        },
      ];
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ prs: fresh }),
      });
      vi.stubGlobal("fetch", listsFetch(fetchMock));
      try {
        // The derived scope follows the MRU recents repo, so seeding
        // other/tools#5 puts the newly-closed other/tools#7 in scope.
        renderSelector({ currentRepo: null, recentPrs: [recents[1]!] });
        expect(await screen.findByText(/Just closed/)).toBeDefined();
        expect(
          fetchMock.mock.calls.some(([url]) => String(url).includes("/api/lists/recent")),
        ).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it("sends the chip's scope to the server as a scope= parameter", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ prs: [], remote: { status: "ok" } }),
    });
    vi.stubGlobal("fetch", listsFetch(fetchMock));
    try {
      renderSelector({ recentPrs: [] });
      await act(() => Promise.resolve());
      const searched = fetchMock.mock.calls
        .map(([url]) => String(url))
        .filter((url) => url.includes("/api/lists/search"));
      expect(
        searched.some((url) => url.includes("scope=repo%3Agithub.com%2Ffaux-org%2Fdemo")),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders the dialog variant with a backdrop that closes it", () => {
    resetUi({ pr: null, booted: false, activeModal: "selector" });
    renderSelector({ variant: "dialog" });
    fireEvent.click(screen.getByLabelText("Close the PR selector"));
    expect(useUi.getState().activeModal).toBeNull();
  });

  it("the dialog variant carries real dialog semantics — inline does not", () => {
    // Live review (F2): the dialog had no `role="dialog"`/`aria-modal` at
    // all — a screen reader had no way to tell it apart from page content.
    renderSelector({ variant: "dialog" });
    expect(screen.getByRole("dialog", { name: "Open a pull request" })).toBeDefined();
    cleanup();
    renderSelector({ variant: "inline" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the dialog variant traps Tab inside the box instead of letting it escape", () => {
    // Live review (F2): Tab/Shift+Tab had no trap at all, so either could
    // walk focus out of the dialog onto whatever the backdrop covers.
    renderSelector({ variant: "dialog" });
    expect(document.activeElement).toBe(input()); // autoFocus moved it in
    // Nothing is highlighted, so the chip's OWN Tab-narrows-a-row feature
    // (tested above, under `inline`) does not claim this keypress — it
    // reaches the trap instead, which wraps forward from the LAST focusable
    // (the input) to the FIRST (the chip's name button), not out of the box.
    fireEvent.keyDown(input(), { key: "Tab" });
    expect(document.activeElement).toBe(chip());
    // …and Shift+Tab wraps the other way, from the first back to the last.
    fireEvent.keyDown(chip()!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(input());
  });

  /**
   * Thin coverage flagged on review, second pass (F4): the ONLY prior
   * coverage of restore-on-close lived in `App.part*.test.tsx`, one integration
   * test for one trigger (the toolbar button) and one close path (Escape).
   * These two cover BOTH close paths at the unit level, directly against
   * the component that owns the effect.
   */
  it("Escape restores focus to whatever opened the dialog", () => {
    document.body.innerHTML = '<button id="opener">Open</button>';
    const opener = document.querySelector<HTMLButtonElement>("#opener")!;
    opener.focus();
    // `openExclusiveModal`, not a raw `activeModal: "selector"` override:
    // it is what CAPTURES `document.activeElement` (the opener) into
    // `modalOpener` — the field `closeActiveModal` restores focus from.
    openExclusiveModal("selector");
    renderDialogHarness();
    expect(document.activeElement).toBe(input()); // autoFocus moved it in
    fireEvent.keyDown(input(), { key: "Escape" }); // empty query -> closes
    expect(useUi.getState().activeModal).toBeNull();
    expect(document.activeElement).toBe(opener);
    // Manually inserted (not RTL's own `render()`), so RTL's automatic
    // `cleanup()` never removes it — left behind, it would leak into
    // whichever test runs next (the fallback chain in `closeActiveModal`
    // will happily grab ANY stale focusable node still in the document).
    opener.remove();
  });

  it("a backdrop click restores focus to whatever opened the dialog", () => {
    document.body.innerHTML = '<button id="opener">Open</button>';
    const opener = document.querySelector<HTMLButtonElement>("#opener")!;
    opener.focus();
    openExclusiveModal("selector");
    renderDialogHarness();
    expect(document.activeElement).toBe(input());
    fireEvent.click(screen.getByLabelText("Close the PR selector"));
    expect(useUi.getState().activeModal).toBeNull();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("consumes a selector-open request as focus when inline", () => {
    renderSelector({ variant: "inline" });
    input().blur();
    // `toggleExclusiveModal`, not a raw `activeModal: "selector"` override:
    // that raw form skips the opener CAPTURE `openExclusiveModal` does,
    // leaving `modalOpener`/`modalOpenerFallback` stale — `closeActiveModal`
    // then falls all the way to its last-resort "first focusable in the
    // document" fallback, which (with nothing better recorded) grabbed the
    // chip's OWN button rather than leaving the just-focused input alone.
    // The real ⌘K path always goes through `toggleExclusiveModal`, so this
    // matches it instead of a shape nothing in the app actually produces.
    act(() => toggleExclusiveModal("selector"));
    expect(document.activeElement).toBe(input());
    expect(useUi.getState().activeModal).toBeNull();
  });
});

const remoteStatus = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>("[data-pr-selector-remote-status]");
  if (!el) throw new Error("remote-tier status slot not rendered");
  return el;
};

/** The listbox's index among every element in the document — used to prove
 * it never moves relative to the DOM around it, not its (meaningless in
 * jsdom) pixel position. */
const listboxIndexOf = (): number =>
  [...document.querySelectorAll("body *")].indexOf(screen.getByRole("listbox"));

describe("PrSelector remote-tier status slot (reserved height)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // Both the mount's own empty-query prefetch (incomplete, so typing a
  // remote-searchable query really does need GitHub) and the "theme" query
  // (matching recents' #42 so `rowCount` stays > 0 the whole time — the
  // exact case rows shifted under the pointer) are pre-seeded in the cache
  // (`staleTime: Infinity`, so a seeded key never fetches) — `searching`
  // goes true for a beat on typing while `query !== debouncedQuery`, then
  // `settle()` closes the debounce gap.
  const seeded: RenderOptions = {
    searchPayloads: {
      "repo:github.com/faux-org/demo": { prs: [], remote: { status: "ok" } },
      "repo:github.com/faux-org/demo theme": { prs: [], remote: { status: "ok" } },
    },
  };

  it("stays mounted (same node) whether or not the remote tier is searching — nothing to shift rows under the pointer", () => {
    renderSelector(seeded);
    // Recents alone already give rows — the local tiers render instantly,
    // exactly the case where a toggling status line above them used to
    // move every row under the pointer.
    expect(rowTexts().length).toBeGreaterThan(0);

    const idleNode = remoteStatus();
    expect(idleNode.getAttribute("aria-hidden")).toBe("true");
    expect(idleNode.hasAttribute("data-idle")).toBe(true);

    // Typing makes `query !== debouncedQuery` true immediately — searching,
    // before the debounce even fires.
    type("theme");
    const searchingNode = remoteStatus();
    expect(searchingNode).toBe(idleNode); // same element — no mount/unmount
    expect(searchingNode.getAttribute("aria-hidden")).toBe("false");
    expect(searchingNode.hasAttribute("data-idle")).toBe(false);
    expect(searchingNode.textContent).toBe("Searching…");

    // Past the debounce: back to idle, still the same node.
    settle();
    const settledNode = remoteStatus();
    expect(settledNode).toBe(idleNode);
    expect(settledNode.getAttribute("aria-hidden")).toBe("true");
    expect(settledNode.hasAttribute("data-idle")).toBe(true);
  });

  it("reserves the same layout box idle and searching — the listbox's own position in the DOM never moves relative to it", () => {
    renderSelector(seeded);
    const before = listboxIndexOf();

    type("theme");
    expect(remoteStatus().getAttribute("aria-hidden")).toBe("false");
    // The listbox sits at the exact same position in the DOM tree whether
    // the slot above it is idle or searching — nothing was inserted or
    // removed, only attributes on the ALREADY-mounted slot changed.
    expect(listboxIndexOf()).toBe(before);
  });

  it("never shows 'Searching…' while typing in a complete scope, nor for digits-only or 1-char queries", () => {
    renderSelector({
      searchPayloads: {
        "repo:github.com/faux-org/demo": {
          prs: [],
          remote: { status: "local-complete", complete: true, scopeTotal: 12 },
        },
        "repo:github.com/faux-org/demo theme": {
          prs: [],
          remote: { status: "local-complete", complete: true, scopeTotal: 12 },
        },
      },
    });
    expect(remoteStatus().getAttribute("aria-hidden")).toBe("true");

    // Typing in a complete scope never flashes the spinner during debounce or after settle:
    for (const q of ["t", "th", "the", "them", "theme"]) {
      type(q);
      expect(remoteStatus().getAttribute("aria-hidden")).toBe("true");
    }
    settle();
    expect(remoteStatus().getAttribute("aria-hidden")).toBe("true");

    // Widen to global (never complete): non-searchable queries (1-char, digits-only) still stay idle,
    // while a remote-searchable query shows Searching… while pending.
    type("");
    settle();
    widenToGlobal();
    type("t");
    expect(remoteStatus().getAttribute("aria-hidden")).toBe("true");
    type("42");
    expect(remoteStatus().getAttribute("aria-hidden")).toBe("true");
    type("theme");
    expect(remoteStatus().getAttribute("aria-hidden")).toBe("false");
  });

  it("keeps the spinner off while a typed query is still loading in a scope the blank query found complete", () => {
    vi.stubGlobal("fetch", listsFetch(vi.fn(() => new Promise<Response>(() => {}))));
    try {
      renderSelector({
        searchPayloads: {
          "repo:github.com/faux-org/demo": {
            prs: [],
            remote: { status: "skipped", complete: true, scopeTotal: 12 },
          },
        },
      });
      type("theme");
      settle();
      // "theme" has no answer yet (its fetch never resolves), so only the
      // scope's blank-query answer can say the scope is complete.
      expect(remoteStatus().getAttribute("aria-hidden")).toBe("true");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the scope-completeness subscription never fetches the blank query on its own", () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      listsFetch(
        vi.fn((url: string) => {
          urls.push(url);
          return new Promise<Response>(() => {});
        }),
      ),
    );
    try {
      const client = renderSelector({
        searchPayloads: {
          "repo:github.com/faux-org/demo": {
            prs: [],
            remote: { status: "skipped", complete: true, scopeTotal: 12 },
          },
        },
      });
      type("theme");
      settle();
      // A focus, reconnect or rate-limit retry refetches every ENABLED
      // observer; the completeness subscription must not be one of them,
      // or its request would run next to the typed query's.
      act(() => {
        void client.invalidateQueries({ queryKey: prSearchPrefix() });
      });
      expect(urls.filter((url) => url.includes("q=&"))).toEqual([]);
      expect(urls.some((url) => url.includes("q=theme"))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows 'Searching…' on a cold first open with a blank query and no local rows while the prefetch is pending", () => {
    vi.stubGlobal("fetch", listsFetch(vi.fn(() => new Promise<Response>(() => {}))));
    try {
      renderSelector({ recentPrs: [] });
      expect(screen.queryAllByRole("option")).toHaveLength(0);
      expect(screen.getByText("Searching…")).toBeDefined();
      expect(screen.queryByText(/No open pull requests/)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("strips searchRank from previous-query placeholder data while typing so stale GitHub body hits do not linger", async () => {
    // Its rows are shown on while typing as long as their account is the one they were read as.
    seedAuth(makeAuth());
    let resolveNext!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      listsFetch(
        vi.fn((url: string) => {
          if (url.includes("q=cachez")) {
            return new Promise<Response>((resolve) => {
              resolveNext = resolve;
            });
          }
          return Promise.resolve(Response.json({ prs: [], remote: { status: "ok" } }));
        }),
      ),
    );
    try {
      renderSelector({
        global: true,
        recentPrs: [],
        searchPayloads: {
          "all cache": {
            prs: [
              // Body-only hit for "cache" (no local match on "cache" or "cachez")
              {
                locator: "L88",
                repoPath: "octo/purr",
                repoName: "purr",
                repoOwner: "octo",
                number: 88,
                title: "Worker pool",
                source: "search",
                searchRank: 0,
              },
              // Title match for both "cache" and "cachez"
              {
                locator: "L89",
                repoPath: "octo/purr",
                repoName: "purr",
                repoOwner: "octo",
                number: 89,
                title: "Fix cachez invalidation",
                source: "search",
                searchRank: 1,
              },
            ],
          },
        },
      });
      type("cache");
      settle();
      // Settled on "cache": both #89 (band 0) and #88 (band 1 via searchRank) appear:
      expect(rowTexts()).toHaveLength(2);

      // Type "cachez": during debounce AND after debounce while "cachez" is fetching
      // (`search.isPlaceholderData` is true), #88's stale searchRank is stripped so #88
      // is dropped while #89 (which matches "cachez" locally) remains:
      type("cachez");
      expect(rowTexts()).toHaveLength(1);
      expect(rowTexts()[0]).toContain("#89");

      settle();
      await act(async () => {
        await Promise.resolve();
      });
      expect(rowTexts()).toHaveLength(1);
      expect(rowTexts()[0]).toContain("#89");

      // Once "cachez" settles with its own GitHub body hit (#90), band 1 shows #90:
      await act(async () => {
        resolveNext(
          Response.json({
            prs: [
              {
                locator: "L90",
                repoPath: "octo/purr",
                repoName: "purr",
                repoOwner: "octo",
                number: 90,
                title: "Unrelated title",
                source: "search",
                searchRank: 0,
              },
            ],
            remote: { status: "ok" },
          }),
        );
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(rowTexts()).toHaveLength(1);
      expect(rowTexts()[0]).toContain("#90");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("allows adding a PR to a group from the ⋯ menu without closing the selector", () => {
    resetUi({
      activeModal: "selector",
      tabs: [],
      tabGroups: [
        {
          id: "group-1",
          name: "My Team Group",
          color: "purple",
          keys: [],
        },
      ],
    });
    renderSelector({
      variant: "dialog",
      recentPrs: [
        {
          locator: "L42b",
          repoPath: "octo/purr",
          repoName: "purr",
          repoOwner: "octo",
          number: 42,
          title: "Palette PR",
          source: "open",
        },
      ],
    });

    const menuBtn = screen.getByRole("button", { name: "Actions for #42" });
    fireEvent.click(menuBtn);

    const groupItem = screen.getByRole("menuitem", { name: "My Team Group" });
    expect(groupItem.querySelector('[data-group-color="purple"]')).not.toBeNull();

    fireEvent.click(groupItem);

    const state = useUi.getState();
    // Selector remains open!
    expect(state.activeModal).toBe("selector");
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]?.number).toBe(42);
    expect(state.tabGroups[0]?.keys).toContain("L42b");
  });
});

describe("PrSelector Command Mode", () => {
  beforeEach(() => {
    resetUi({ pr: null, booted: false });
    resetDismissStackForTests();
  });

  it("opens normally in PR mode and only enters Command Mode on '>' or openCommandPalette()", () => {
    openExclusiveModal("selector");
    renderDialogHarness();

    expect(document.querySelector("[data-command-mode-chip]")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Open a pull request" })).toBeDefined();
    expect(screen.getByRole("listbox", { name: "Pull requests" })).toBeDefined();
    expect(screen.getByRole("button", { name: /Type > for commands/ })).toBeDefined();
  });

  it("typing '>' on empty input enters Command Mode, filters commands without remote PR search, and runs on Enter", () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ prs: [], remote: { status: "ok" } }),
    });
    vi.stubGlobal("fetch", listsFetch(fetchMock));
    try {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(recentPrsKey(), heldRecents(recents.map((pr) => scoped(pr))));
      client.setQueryData(launchKey, launchAnswer({ currentRepo: "faux-org/demo" }));
      client.setQueryData(sessionKey(fixtureRef), makeSession());
      resetUi({ pr: fixtureRef, tabs: [fixtureRef], activeModal: "selector" });

      render(
        <QueryClientProvider client={client}>
          <DialogHarness />
        </QueryClientProvider>,
      );

      type(">");
      expect(document.querySelector("[data-command-mode-chip]")?.textContent).toContain(
        "> Commands",
      );
      expect(screen.getByRole("combobox", { name: "Run a command" })).toBeDefined();
      expect(input().value).toBe("");

      type("inbox");
      settle();
      // Typing in Command Mode must not trigger GitHub PR search queries.
      const searchCalls = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes("/api/lists/search?q=inbox"),
      );
      expect(searchCalls).toHaveLength(0);

      const options = screen.getAllByRole("option");
      expect(options[0]?.textContent).toContain("Toggle Review Inbox");
      expect(options[0]?.textContent).toContain(shortcutText("pr.toggleInbox"));

      fireEvent.keyDown(input(), { key: "Enter" });
      expect(useUi.getState().activeModal).toBeNull();
      expect(useUi.getState().inboxOpen).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("opens directly in Command Mode via openCommandPalette(), supports Home/End/Arrow nav, and runs on click", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(recentPrsKey(), heldRecents(recents.map((pr) => scoped(pr))));
    client.setQueryData(launchKey, launchAnswer({ currentRepo: "faux-org/demo" }));
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    resetUi({ pr: fixtureRef, tabs: [fixtureRef] });
    openCommandPalette();

    render(
      <QueryClientProvider client={client}>
        <DialogHarness />
      </QueryClientProvider>,
    );

    expect(document.querySelector("[data-command-mode-chip]")).not.toBeNull();
    expect(screen.getByRole("listbox", { name: "Commands" })).toBeDefined();
    expect(input().value).toBe("");

    // End jumps to the last command; Home jumps back to the first.
    const allOptions = screen.getAllByRole("option");
    expect(allOptions.length).toBeGreaterThan(5);
    fireEvent.keyDown(input(), { key: "End" });
    expect(allOptions.at(-1)?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input(), { key: "Home" });
    expect(allOptions[0]?.getAttribute("aria-selected")).toBe("true");

    // Filter to heatmap and run by mouseDown.
    type("heatmap");
    const heatmapOption = screen.getByRole("option", { name: /Toggle commit heatmap gutter/ });
    expect(heatmapOption.textContent).toContain(shortcutText("pr.toggleBlameGutter"));
    fireEvent.mouseDown(heatmapOption);
    expect(useUi.getState().blameGutterOpen).toBe(true);
    expect(useUi.getState().activeModal).toBeNull();
  });

  it("a resting pointer never takes the selection from the keyboard; moving it does", () => {
    renderSelector();
    act(() => openCommandPalette());
    const rows = screen.getAllByRole("option");
    slideUnderPointer(rows[3]!);
    expect(rows[0]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    slideUnderPointer(rows[3]!);
    expect(rows[1]!.getAttribute("aria-selected")).toBe("true");
    movePointerOnto(rows[3]!);
    expect(rows[3]!.getAttribute("aria-selected")).toBe("true");
  });

  it("reacts when openCommandPalette() is invoked while the PR selector is already open", () => {
    openExclusiveModal("selector");
    renderDialogHarness();
    expect(document.querySelector("[data-command-mode-chip]")).toBeNull();

    act(() => openCommandPalette());
    expect(document.querySelector("[data-command-mode-chip]")).not.toBeNull();
    expect(input().value).toBe("");
  });

  it("clicking 'Type > for commands' enters Command Mode and keeps input focused", () => {
    openExclusiveModal("selector");
    renderDialogHarness();

    fireEvent.click(screen.getByRole("button", { name: /Type > for commands/ }));
    expect(document.querySelector("[data-command-mode-chip]")).not.toBeNull();
    expect(document.activeElement).toBe(input());
  });

  it("pasting '> heatmap' enters Command Mode with 'heatmap' in the input", () => {
    openExclusiveModal("selector");
    renderDialogHarness();

    type("> heatmap");
    expect(document.querySelector("[data-command-mode-chip]")).not.toBeNull();
    expect(input().value).toBe("heatmap");
    expect(screen.getAllByRole("option")[0]?.textContent).toContain("Toggle commit heatmap gutter");
  });

  it("Backspace on empty command input or clicking chip × exits Command Mode without widening the PR scope chip", () => {
    openCommandPalette();
    renderDialogHarness();

    expect(document.querySelector("[data-command-mode-chip]")).not.toBeNull();
    expect(chip()).toBeNull();

    // Backspace on empty exits Command Mode and restores the original PR scope chip intact.
    fireEvent.keyDown(input(), { key: "Backspace" });
    expect(document.querySelector("[data-command-mode-chip]")).toBeNull();
    expect(chipText()).toBe("faux-org/demo");

    // Re-enter via '>' and exit via the chip's × button.
    type(">");
    expect(document.querySelector("[data-command-mode-chip]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Exit command mode" }));
    expect(document.querySelector("[data-command-mode-chip]")).toBeNull();
    expect(chipText()).toBe("faux-org/demo");
    expect(document.activeElement).toBe(input());
  });

  it("marks PR/diff commands unavailable on Browse with aria-disabled='true' and ignores activation", () => {
    openCommandPalette();
    renderDialogHarness();

    const inboxOption = screen.getByRole("option", { name: /Toggle Review Inbox/ });
    expect(inboxOption.getAttribute("aria-disabled")).toBe("true");
    expect(inboxOption.textContent).toContain("Open a pull request first");

    // Clicking an unavailable command does nothing and keeps the palette open.
    fireEvent.mouseDown(inboxOption);
    expect(useUi.getState().inboxOpen).toBe(false);
    expect(useUi.getState().activeModal).toBe("selector");

    // Pressing Enter on an unavailable command also does nothing.
    type("inbox");
    const filteredInbox = screen.getByRole("option", { name: /Toggle Review Inbox/ });
    expect(filteredInbox.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().inboxOpen).toBe(false);
    expect(useUi.getState().activeModal).toBe("selector");
  });

  it("switches modals cleanly when running a modal command such as Open Settings", () => {
    openCommandPalette();
    renderDialogHarness();

    type("settings");
    const settingsOption = screen.getByRole("option", { name: /Open Settings/ });
    expect(settingsOption.getAttribute("aria-disabled")).toBeNull();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().activeModal).toBe("settings");
  });

  it("Escape clears command query first, then closes the dialog", () => {
    openCommandPalette();
    renderDialogHarness();

    type("help");
    expect(input().value).toBe("help");
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(input().value).toBe("");
    expect(useUi.getState().activeModal).toBe("selector");
    expect(document.querySelector("[data-command-mode-chip]")).not.toBeNull();

    fireEvent.keyDown(input(), { key: "Escape" });
    expect(useUi.getState().activeModal).toBeNull();
  });

  it("syncs selectorCommandMode across typed '>' and Backspace exits so openExclusiveModal/openCommandPalette switch cleanly", () => {
    openExclusiveModal("selector");
    renderDialogHarness();
    expect(useUi.getState().selectorCommandMode).toBe(false);

    // Typing '>' updates selectorCommandMode; openExclusiveModal("selector") switches back to PR mode
    type("> help");
    expect(useUi.getState().selectorCommandMode).toBe(true);
    expect(document.querySelector("[data-command-mode-chip]")).not.toBeNull();

    act(() => openExclusiveModal("selector"));
    expect(useUi.getState().selectorCommandMode).toBe(false);
    expect(document.querySelector("[data-command-mode-chip]")).toBeNull();
    expect(input().value).toBe("");

    // Switching to Command Mode, exiting via Backspace, then re-opening via openCommandPalette()
    act(() => openCommandPalette());
    expect(useUi.getState().selectorCommandMode).toBe(true);
    fireEvent.keyDown(input(), { key: "Backspace" });
    expect(useUi.getState().selectorCommandMode).toBe(false);
    expect(document.querySelector("[data-command-mode-chip]")).toBeNull();

    act(() => openCommandPalette());
    expect(useUi.getState().selectorCommandMode).toBe(true);
    expect(document.querySelector("[data-command-mode-chip]")).not.toBeNull();
  });

  it("finds standalone commands like 'Go to PR dashboard', disables on Browse, and navigates back when a PR is open", () => {
    // On Browse (`pr === null`): disabled with "Already on PR dashboard" and no <kbd> chord boxes
    openCommandPalette();
    renderDialogHarness();

    type("dashboard");
    const browseOption = screen.getByRole("option", { name: /Go to PR dashboard/ });
    expect(browseOption.getAttribute("aria-disabled")).toBe("true");
    expect(browseOption.textContent).toContain("Already on PR dashboard");
    expect(browseOption.querySelectorAll("kbd")).toHaveLength(0);

    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().activeModal).toBe("selector");

    // With a PR open: available, and Enter returns to Browse (`pr === null`, modal closed)
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(recentPrsKey(), heldRecents(recents.map((pr) => scoped(pr))));
    client.setQueryData(launchKey, launchAnswer({ currentRepo: "faux-org/demo" }));
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    resetUi({ pr: fixtureRef, tabs: [fixtureRef] });
    openCommandPalette();

    render(
      <QueryClientProvider client={client}>
        <DialogHarness />
      </QueryClientProvider>,
    );

    const inputs = screen.getAllByRole("combobox", { name: "Run a command" });
    const activeInput = inputs.at(-1)!;
    fireEvent.change(activeInput, { target: { value: "dashboard" } });
    const prOption = screen.getAllByRole("option", { name: /Go to PR dashboard/ }).at(-1)!;
    expect(prOption.getAttribute("aria-disabled")).toBeNull();
    expect(prOption.querySelectorAll("kbd")).toHaveLength(0);

    fireEvent.keyDown(activeInput, { key: "Enter" });
    expect(useUi.getState().activeModal).toBeNull();
    expect(useUi.getState().pr).toBeNull();
    expect(useUi.getState().lastReviewRef).toEqual(fixtureRef);
  });
});

describe("the finder over two servers", () => {
  const HOSTS = [TEST_HOST, OTHER_HOST];
  const seedBoth = (): void =>
    seedHosts(readyHost(authOn(TEST_HOST, "octo")), readyHost(authOn(OTHER_HOST, "mona")));
  /** The PR `number` of a repository on `host`. */
  const prOn = (host: string, number: number, title: string): PrRefPayload & { title: string } => ({
    ...scoped(
      {
        locator: `${host}#${number}`,
        repoPath: "octo/smoke",
        repoName: "smoke",
        repoOwner: "octo",
        number,
        host,
      },
      { host, several: true },
    ),
    title,
  });
  const stamps = (): AnswerStamp[] => stampsNow();
  const both = HOSTS.map((host) => ({ host, status: "ok" as const }));
  const okRemotes: ListsSearchPayload["remotes"] = HOSTS.map((host) => ({
    host,
    remote: { status: "ok" },
  }));
  /** Answers the finder's lists; a list that isn't given never answers. */
  const stubLists = (answers: {
    search?: () => ListsSearchPayload;
    recent?: () => ListsRecentPayload;
  }): void => {
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string) => {
        const answer = path === "/api/lists/search" ? answers.search : answers.recent;
        if (!path.startsWith("/api/lists/") || answer === undefined) return new Promise(() => {});
        return Promise.resolve(Response.json(answer()));
      }),
    );
  };
  const nothingRecent = (): ListsRecentPayload => ({ prs: [], hosts: both, stamps: stamps() });
  const open = (): void => {
    queryClient.setQueryData(launchKey, launchAnswer());
    render(
      <QueryClientProvider client={queryClient}>
        <PrSelector variant="dialog" />
      </QueryClientProvider>,
    );
  };

  beforeEach(() => {
    queryClient.clear();
    seedBoth();
    resetUi({ pr: null, tabs: [], booted: true });
  });
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it.each([
    ["each as its own countdown ends", [10, 20], [10, 20]],
    ["at the end still ahead, when one is over already", [0, 20], [20]],
    ["once, when both are over already", [0, 0], [0]],
  ])("two rate-limited servers are asked again %s", async (_when, resets, ends) => {
    const start = Date.parse("2026-09-02T00:00:00Z");
    vi.useFakeTimers({ now: start });
    try {
      const asked: number[] = [];
      stubLists({
        recent: nothingRecent,
        search: () => {
          asked.push((Date.now() - start) / 1_000);
          return {
            prs: [],
            // One past its reset still says so: its own clock is behind.
            remotes: HOSTS.map((host, i) => ({
              host,
              remote: {
                status: "rate-limited",
                resetAt: new Date(start + resets[i]! * 1_000).toISOString(),
              },
            })),
            stamps: stamps(),
          };
        },
      });
      open();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      // Beside those of the finder's opening, each a moment after its countdown.
      expect(asked.filter((at) => at > 0.4).map(Math.floor)).toEqual(ends);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tabs, recents and the results of two servers are ranked together, by today's rules", async () => {
    // One score each, so the tier decides; the rest match by GitHub's own search alone.
    const tab = prOn(OTHER_HOST, 1, "Cache layer");
    const recent = prOn(TEST_HOST, 2, "Cache layer");
    const found = (host: string, number: number, searchRank: number, title = "Unrelated") => ({
      ...prOn(host, number, title),
      source: "search" as const,
      searchRank,
    });
    resetUi({ pr: null, tabs: [tab], booted: true });
    stubLists({
      recent: () => ({
        prs: [{ ...recent, source: "session" }],
        hosts: both,
        stamps: stamps(),
      }),
      search: () => ({
        prs: [
          found(TEST_HOST, 10, 0),
          found(TEST_HOST, 11, 1),
          found(TEST_HOST, 12, 2),
          found(OTHER_HOST, 20, 0),
          found(OTHER_HOST, 21, 1, "Cache layer"),
          found(OTHER_HOST, 22, 2),
        ],
        remotes: okRemotes,
        stamps: stamps(),
      }),
    });
    open();
    await waitFor(() => expect(chip()).not.toBeNull());
    widenToGlobal();
    type("cache layer");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(8));
    const numbers = rowTexts().map((text) => Number(/#(\d+)/.exec(text)?.[1]));
    expect(numbers).toEqual([1, 2, 21, 10, 20, 11, 12, 22]);
  });

  it.each([
    [
      "is signed out",
      { status: "error", code: "signed-out", message: "signed out" },
      `${OTHER_HOST} is signed out — showing the other servers' pull requests.`,
    ],
    [
      "failed",
      { status: "error", message: "could not search its pull requests" },
      `${OTHER_HOST}: could not search its pull requests — showing the other servers' pull requests.`,
    ],
    [
      "is offline",
      { status: "offline" },
      `${OTHER_HOST} could not be reached — showing the other servers' pull requests.`,
    ],
    [
      "is rate-limited",
      { status: "rate-limited" },
      `${OTHER_HOST}: search rate-limited — showing the other servers' pull requests.`,
    ],
  ] as const)(
    "a server that %s says so beside the other's results",
    async (_name, remote, text) => {
      stubLists({
        recent: nothingRecent,
        search: () => ({
          prs: [{ ...prOn(TEST_HOST, 1, "Smoke"), source: "scope" }],
          remotes: [
            { host: TEST_HOST, remote: { status: "ok" } },
            { host: OTHER_HOST, remote },
          ],
          stamps: stamps().filter(({ host }) => host === TEST_HOST),
        }),
      });
      open();
      expect((await screen.findByText(text)).textContent).toBe(text);
      expect(rowTexts()).toHaveLength(1);
    },
  );

  it("a server that is late is searched, not without matches", async () => {
    stubLists({
      recent: nothingRecent,
      search: () => ({
        prs: [],
        remotes: [
          { host: TEST_HOST, remote: { status: "ok" } },
          { host: OTHER_HOST, remote: { status: "loading", retryAfterMs: 60_000 } },
        ],
        stamps: stamps().filter(({ host }) => host === TEST_HOST),
      }),
    });
    open();
    type("smoke");
    await waitFor(() =>
      expect(queryClient.getQueryState(prSearchKey("all", "smoke"))?.status).toBe("success"),
    );
    expect(screen.queryByText(/No matches/)).toBeNull();
    expect(screen.getByText("Searching…")).toBeDefined();
  });

  it("a server whose recents failed says so, and its search's state only once", async () => {
    const why = { status: "error" as const, message: "could not list its recent pull requests" };
    stubLists({
      recent: () => ({
        prs: [],
        hosts: [both[0]!, { host: OTHER_HOST, status: "failed", remote: why }],
        stamps: stamps().filter(({ host }) => host === TEST_HOST),
      }),
      search: () => ({ prs: [], remotes: okRemotes, stamps: stamps() }),
    });
    open();
    expect(
      await screen.findByText(
        `${OTHER_HOST}: could not list its recent pull requests — showing the other servers' pull requests.`,
      ),
    ).toBeDefined();
  });
});
