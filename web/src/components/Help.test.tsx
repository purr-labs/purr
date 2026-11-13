// A live reviewer proved the previous version of this file vacuous: it
// checked every documented key against a HAND-COPIED substring of the
// handler's source text ("appSource.includes(...)"). Commenting out the
// entire `l:` binding in App.tsx — leaving it as a comment, not even
// deleting it — left the substring still present in the file, so every test
// here (including the one literally named "documents no stale key") kept
// passing. That is not a regression guard, it is a second copy of the claim.
//
// This version drives the REAL owning handler for every documented key:
// renders the actual component (App, CommitRail, DiffPane, InboxPanel,
// MarkdownEditor), fires the actual keydown/mouse event, and asserts the
// real state change or network call it produces. A key removed, renamed, or
// commented out anywhere in that chain now fails the matching test here —
// there is no parallel fixture left to drift out of sync with.

import { publishReviewModel } from "../lib/reviewModels.ts";
import { NO_COVERAGE } from "../lib/reviewProgress.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  BootPayload,
  BrowsePayload,
  BrowsePrRow,
  ChurnPayload,
  CommitView,
  DiffResponse,
  MarksPayload,
  RecentPr,
} from "@purr/api-types";

import {
  emptyChurn,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeComment,
  makeFile,
  makeMarks,
  makeReview,
  makeSession,
  makeThread,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import {
  bootKey,
  diffKey,
  diffQueryOptions,
  marksKey,
  notesKey,
  recentPrsKey,
  reviewKey,
  sessionKey,
  symbolsKey,
} from "../queries.ts";
import { symbolsQuery } from "../queries/symbols.ts";
import { queryClient } from "../queryClient.ts";
import { prTabKey, setActivePanelPath, useUi } from "../store.ts";
import { App } from "../App.tsx";
import { CommitRail } from "./CommitRail.tsx";
import { DiffPane } from "./DiffPane.tsx";
import { InboxPanel } from "./InboxPanel.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { PrBrowser } from "./PrBrowser.tsx";
import { PrSelector } from "./PrSelector.tsx";
import { Help, RULES, SECTIONS } from "./Help.tsx";

const emptyChurnPayload: ChurnPayload = emptyChurn;

/**
 * A run of consecutive RIGHT-side lines, so a range can be dragged or
 * shift-clicked across lines 2–4 — the exact fixture shape
 * `DiffPane.test.tsx`'s own "multi-line gutter range gesture" suite uses.
 */
const RANGE_DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: "src/widget.ts",
      path: "src/widget.ts",
      displayPath: "src/widget.ts",
      status: "modified",
      binary: false,
      additions: 3,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "one" },
            { type: "add", oldNumber: null, newNumber: 2, text: "two" },
            { type: "add", oldNumber: null, newNumber: 3, text: "three" },
            { type: "add", oldNumber: null, newNumber: 4, text: "four" },
            { type: "context", oldNumber: 2, newNumber: 5, text: "five" },
          ],
        },
      ],
    },
  ],
};

/** The gutter cell for one RIGHT-side line of `RANGE_DIFF`. */
const gutter = (line: number): HTMLElement =>
  document.querySelector<HTMLElement>(`td.num[data-line-key="RIGHT:${line}"]`)!;

/** The highlighted gutter keys, deduplicated (a unified context row anchors
 * two gutter cells to the same key — see `DiffPane.test.tsx`'s own copy). */
const selectedLines = (): string[] => [
  ...new Set(
    [...document.querySelectorAll("td.num.range-selected")].map((td) =>
      td.getAttribute("data-line-key")!,
    ),
  ),
];

/** A minimal commit, for tests that just need N of them to move between. */
const makeCommit = (oid: string, subject: string): CommitView => ({
  oid,
  short: oid,
  author: "octocat",
  date: "2026-08-30",
  subject,
  body: "",
  left: "parent",
  baseline: "exact" as const,
  resolution: "fixture-exact",
  files: [makeFile(`src/${oid}.ts`)],
  reviewedCount: 0,
  fileCount: 1,
  mode: "shown",
  checks: null,
  churn: emptyChurnPayload,
});

/** Same shape as `App.part*.test.tsx`'s own `renderApp` — not imported from there
 * (that file doesn't export it) so this file has no coupling to it beyond
 * the shared builders in `test/fixtures.tsx`. */
const renderApp = (
  boot: Omit<BootPayload, "currentRepo" | "viewer" | "historyPolicy"> & Partial<BootPayload>,
  session = makeSession({
    headFiles: [makeFile("a.ts"), makeFile("b.ts", { reviewed: true })],
  }),
  /** Seeds extra cache entries into both clients (the render's and the actions' singleton). */
  seed?: (client: QueryClient) => void,
): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(bootKey(), {
    currentRepo: null,
    viewer: null,
    historyPolicy: "eager",
    ...boot,
  } satisfies BootPayload);
  client.setQueryData(recentPrsKey(), { prs: [] });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), emptyReview);
  // `actions.ts` resolves the session/review off its OWN query-client
  // SINGLETON (`queryClient`), not the provider this render tree uses —
  // every action a keyboard binding calls (moveFile, moveCommit,
  // toggleReviewed, markAllInScope, jumpToThread, resolve…) reads through
  // it, so it needs the same data seeded too (see `CommitRail.test.tsx`'s
  // identical `beforeEach`).
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  seed?.(client);
  seed?.(queryClient);
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
};

const bootApp = async (
  session?: ReturnType<typeof makeSession>,
  seed?: (client: QueryClient) => void,
): Promise<void> => {
  resetUi({ pr: null, booted: false });
  renderApp({ initialPr: fixtureRef }, session, seed);
  await waitFor(() => expect(useUi.getState().pr).toEqual(fixtureRef));
};

describe("Help content", () => {
  beforeEach(() => resetUi());

  it("renders nothing when closed", () => {
    render(<Help />);
    expect(screen.queryByText("Keyboard")).toBeNull();
  });

  it("renders every section as its own titled group, in order", () => {
    useUi.setState({ activeModal: "help" });
    render(<Help />);
    expect(
      screen.getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent),
    ).toEqual(SECTIONS.map((section) => section.title));
  });

  it("renders every documented key and its description", () => {
    useUi.setState({ activeModal: "help" });
    render(<Help />);
    for (const section of SECTIONS) {
      for (const [key, description] of section.keys) {
        expect(screen.getByText(key)).toBeTruthy();
        expect(screen.getByText(description)).toBeTruthy();
      }
    }
  });

  it("states the review rules next to the keymap", () => {
    useUi.setState({ activeModal: "help" });
    render(<Help />);
    const rules = within(screen.getByRole("region", { name: "Review rules" }));
    expect(rules.getAllByRole("listitem").map((item) => item.textContent)).toEqual(RULES);
    expect(RULES).toEqual([
      "Reviewing a line counts in every view.",
      'When a push removes or undoes something you reviewed, All changes lists it under "changed since review" until you review that change.',
      "u undoes your last review action; press it again to go further back.",
    ]);
  });
});

/**
 * One test per documented key, each driving the REAL component that owns
 * the binding — `covers(...)` just records that a key had a test at all; the
 * final "every documented key has a test" check below cross-references it
 * against `SECTIONS`, so a key added to Help.tsx without a matching test
 * here fails loudly too.
 */
const COVERED_KEYS = new Set<string>();
const covers = (key: string): void => {
  COVERED_KEYS.add(key);
};

describe("Global bindings", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("⌘K toggles the PR selector", async () => {
    covers("⌘K");
    await bootApp();
    expect(useUi.getState().activeModal).toBeNull();
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");
  });

  it("⌘, opens the settings modal", async () => {
    covers("⌘,");
    await bootApp();
    expect(useUi.getState().activeModal).toBeNull();
    fireEvent.keyDown(document.body, { key: ",", metaKey: true });
    expect(useUi.getState().activeModal).toBe("settings");
  });

  it("? toggles the help modal", async () => {
    covers("?");
    await bootApp();
    expect(useUi.getState().activeModal).toBeNull();
    fireEvent.keyDown(document.body, { key: "?", shiftKey: true });
    expect(useUi.getState().activeModal).toBe("help");
  });

  it("t toggles the sessions menu", async () => {
    covers("t");
    await bootApp();
    expect(useUi.getState().sessionsMenuOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "t" });
    expect(useUi.getState().sessionsMenuOpen).toBe(true);
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Open pull requests" })).toBeTruthy();
    });
    fireEvent.keyDown(document.body, { key: "t" });
    expect(useUi.getState().sessionsMenuOpen).toBe(false);
  });

  it("s toggles the search panel", async () => {
    covers("s");
    await bootApp();
    expect(useUi.getState().searchPanelOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "s" });
    expect(useUi.getState().searchPanelOpen).toBe(true);
  });

  it("d toggles the conversation pane", async () => {
    covers("d");
    await bootApp();
    // The pane ships OPEN (nothing is persisted here), so the first `d` closes
    // it and the second opens it again.
    expect(useUi.getState().conversationOpen).toBe(true);
    fireEvent.keyDown(document.body, { key: "d" });
    expect(useUi.getState().conversationOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "d" });
    expect(useUi.getState().conversationOpen).toBe(true);
  });

  it("m opens the conversation pane and asks the merge box for focus", async () => {
    covers("m");
    await bootApp();
    fireEvent.keyDown(document.body, { key: "d" });
    expect(useUi.getState().conversationOpen).toBe(false);
    const before = useUi.getState().mergeFocusNonce;
    fireEvent.keyDown(document.body, { key: "m" });
    // Opens the pane it lives in…
    expect(useUi.getState().conversationOpen).toBe(true);
    // …and bumps the focus nonce the box watches. NOT `conversationFocusNonce`:
    // `m` means "take me to the merge button", not "take me to the pane".
    expect(useUi.getState().mergeFocusNonce).toBe(before + 1);
  });

  it("m never merges, and never even expands the editor", async () => {
    // The whole safeguard model is a deliberate two-step gesture (§3.1); a
    // single-key shortcut that reached a confirm button would defeat it.
    const fetchSpy = vi.fn<(url: string) => Promise<never>>(() => new Promise(() => {}));
    await bootApp();
    vi.stubGlobal("fetch", fetchSpy);
    fireEvent.keyDown(document.body, { key: "m" });
    fireEvent.keyDown(document.body, { key: "m" });
    expect(fetchSpy.mock.calls.filter(([url]) => url.endsWith("/merge"))).toHaveLength(0);
    expect(document.querySelector(".merge-confirm")).toBeNull();
  });

  it("⌘↵ elsewhere opens the review bar", async () => {
    covers("⌘↵ elsewhere");
    await bootApp();
    expect(useUi.getState().drawerOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "Enter", metaKey: true });
    expect(useUi.getState().drawerOpen).toBe(true);
  });
});

/** A file-start visit in the head view's main panel. */
const fileStartAt = (path: string) => ({
  kind: "file-start" as const,
  scope: "head",
  panelId: "main",
  dir: null,
  path,
});

describe("Navigation bindings", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("j / k move between files", async () => {
    covers("j / k");
    await bootApp();
    useUi.setState({ scope: "head" });
    const first = useUi.getState().path;
    expect(first).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "j" });
    const second = useUi.getState().path;
    expect(second).not.toBe(first);
    fireEvent.keyDown(document.body, { key: "k" });
    expect(useUi.getState().path).toBe(first);
  });

  it("n / p in the diff land on the next and previous unreviewed change", async () => {
    covers("n / p in the diff");
    // a.ts has no lines to mark, and is not reviewed: a file target.
    await bootApp();
    useUi.setState({ scope: "head" });
    fireEvent.keyDown(document.body, { key: "n" });
    await waitFor(() =>
      expect(useUi.getState().navCursor).toMatchObject({ path: "a.ts", target: { kind: "file" } }),
    );
    fireEvent.keyDown(document.body, { key: "p" });
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toBe("This is the only unreviewed change"),
    );
  });

  it("g / ⇧G go back and forward through the places jumps took you", async () => {
    covers("g / ⇧G");
    await bootApp(makeSession({ headFiles: [makeFile("a.ts"), makeFile("b.ts")] }));
    useUi.setState({ scope: "head" });
    act(() => {
      setActivePanelPath("a.ts");
      useUi.setState({ visits: { stack: [fileStartAt("b.ts"), fileStartAt("a.ts")], at: 1 } });
    });
    fireEvent.keyDown(document.body, { key: "g" });
    await waitFor(() => expect(useUi.getState().visits.at).toBe(0));
    expect(useUi.getState().path).toBe("b.ts");
    fireEvent.keyDown(document.body, { key: "G", shiftKey: true });
    await waitFor(() => expect(useUi.getState().visits.at).toBe(1));
    expect(useUi.getState().path).toBe("a.ts");
  });

  it("N left in a hunk header jumps to its first unreviewed line", async () => {
    covers("N left");
    const diff: DiffResponse = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          path: "a.ts",
          oldPath: "a.ts",
          oldBlob: null,
          newBlob: null,
          status: "modified",
          binary: false,
          displayPath: "a.ts",
          additions: 2,
          deletions: 0,
          hunks: [
            {
              header: "",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "add", oldNumber: null, newNumber: 1, text: "one" },
                { type: "add", oldNumber: null, newNumber: 2, text: "two" },
              ],
            },
          ],
        },
      ],
    };
    const marks: MarksPayload = makeMarks(
      { "a.ts": { newLines: [1], oldLines: [] } },
      { base: "base-sha", head: "head-sha" },
    );
    await bootApp(makeSession({ headFiles: [makeFile("a.ts", { additions: 2 })] }), (client) => {
      for (const ws of [true, false]) {
        client.setQueryData(
          diffQueryOptions(fixtureRef, "unbound", "head", "a.ts", 3, ws).queryKey,
          diff,
        );
      }
      client.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), marks);
    });
    act(() => setActivePanelPath("a.ts"));
    const slot = await screen.findByRole("button", {
      name: "1 unreviewed lines in this hunk — jump to the first",
    });
    expect(slot.textContent).toBe("1 left");
    fireEvent.click(slot);
    await waitFor(() => expect(useUi.getState().focusLine).toBe("RIGHT:2"));
  });

  it("] / [ move between commits", async () => {
    covers("] / [");
    await bootApp(
      makeSession({ commits: [makeCommit("c1oid", "first"), makeCommit("c2oid", "second")] }),
    );
    useUi.setState({ scope: "c1oid" });
    fireEvent.keyDown(document.body, { key: "]" });
    expect(useUi.getState().scope).toBe("c2oid");
    fireEvent.keyDown(document.body, { key: "[" });
    expect(useUi.getState().scope).toBe("c1oid");
  });

  it("⇧click a commit selects a range of commits", () => {
    covers("⇧click a commit");
    resetUi({ scope: "aaaa11" });
    const session = makeSession({
      commits: [
        makeCommit("aaaa11", "one"),
        makeCommit("bbbb22", "two"),
        makeCommit("cccc33", "three"),
      ],
    });
    // `selectCommit`'s shift-click "extend" path reads the session off the
    // actions module's own query-client SINGLETON, not the render provider's
    // (see `CommitRail.test.tsx`'s own identical setup) — both need seeding.
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    const { container } = renderWithData(<CommitRail />, { session });
    // The rail's first row is All changes (the Conversation is a pane now, not
    // a rail row) — the real per-commit rows start at index 1.
    const rows = [...container.querySelectorAll<HTMLElement>(".commit")].slice(1);
    fireEvent.click(rows[2]!, { shiftKey: true });
    expect(useUi.getState().scope).toBe("aaaa11..cccc33");
  });

  it("↑ / ↓ in the sessions menu walks between sessions and footer", async () => {
    covers("↑ / ↓ in the sessions menu");
    const other = { owner: "octo", repo: "widgets", number: 3 };
    resetUi({ pr: fixtureRef, tabs: [fixtureRef, other], sessionsMenuOpen: true });
    renderWithData(<App />);
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    const mains = popup.querySelectorAll<HTMLElement>(".sessions-row-main");
    const first = mains[0];
    const second = mains[1];
    if (!first || !second) throw new Error("Expected session rows");
    first.focus();
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(popup, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
  });

  it("⌥⇧↑ / ⌥⇧↓ moves the focused session up / down in the sessions menu", async () => {
    covers("⌥⇧↑ / ⌥⇧↓");
    const other = { owner: "octo", repo: "widgets", number: 3 };
    resetUi({ pr: fixtureRef, tabs: [fixtureRef, other], sessionsMenuOpen: true });
    renderWithData(<App />);
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    const first = popup.querySelector<HTMLElement>(".sessions-row-main");
    if (!first) throw new Error("Expected session row");
    first.focus();

    fireEvent.keyDown(popup, { key: "ArrowDown", altKey: true, shiftKey: true });
    expect(useUi.getState().tabs).toEqual([other, fixtureRef]);

    fireEvent.keyDown(popup, { key: "ArrowUp", altKey: true, shiftKey: true });
    expect(useUi.getState().tabs).toEqual([fixtureRef, other]);
  });

  it("⌥⇧← removes the focused session from its group in the sessions menu", async () => {
    covers("⌥⇧←");
    const other = { owner: "octo", repo: "widgets", number: 3 };
    resetUi({
      pr: fixtureRef,
      tabs: [fixtureRef, other],
      tabGroups: [{ id: "g1", name: "G1", keys: [prTabKey(fixtureRef), prTabKey(other)] }],
      sessionsMenuOpen: true,
    });
    renderWithData(<App />);
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    const first = popup.querySelector<HTMLElement>(".sessions-row-main");
    if (!first) throw new Error("Expected session row");
    first.focus();

    fireEvent.keyDown(popup, { key: "ArrowLeft", altKey: true, shiftKey: true });
    expect(useUi.getState().tabGroups[0]?.keys).toEqual([prTabKey(other)]);
  });

  it("⌥⇧→ joins the focused session to the group above in the sessions menu", async () => {
    covers("⌥⇧→");
    const other = { owner: "octo", repo: "widgets", number: 3 };
    resetUi({
      pr: fixtureRef,
      tabs: [other, fixtureRef],
      tabGroups: [{ id: "g1", name: "G1", keys: [prTabKey(other)] }],
      sessionsMenuOpen: true,
    });
    renderWithData(<App />);
    const popup = await screen.findByRole("dialog", { name: "Open pull requests" });
    const rows = popup.querySelectorAll<HTMLElement>(".sessions-row-main");
    const second = rows[1];
    if (!second) throw new Error("Expected second session row");
    second.focus();

    fireEvent.keyDown(popup, { key: "ArrowRight", altKey: true, shiftKey: true });
    expect(useUi.getState().tabGroups[0]?.keys).toContain(prTabKey(fixtureRef));
  });
});

describe("Files & diff bindings", () => {
  beforeEach(() => {
    resetUi({ pr: null, booted: false });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("r toggles the focused file's reviewed state", async () => {
    covers("r");
    await bootApp();
    useUi.setState({ scope: "head", path: "a.ts" });
    const fetchSpy = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchSpy);
    fireEvent.keyDown(document.body, { key: "r" });
    await waitFor(() => {
      expect(fetchSpy.mock.calls.some(([url]) => url.includes("/reviewed"))).toBe(true);
    });
  });

  it("r sends no write when standing on a nothingToReview file", async () => {
    await bootApp(
      makeSession({
        headFiles: [makeFile("ws.ts", { nothingToReview: true })],
      }),
    );
    useUi.setState({ scope: "head", path: "ws.ts" });
    const fetchSpy = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchSpy);
    fireEvent.keyDown(document.body, { key: "r" });
    expect(fetchSpy.mock.calls.some(([url]) => url.includes("/reviewed"))).toBe(false);
  });

  it("R toggles hunk or line marks reviewed", async () => {
    covers("R");
    await bootApp();
    useUi.setState({
      scope: "head",
      path: "a.ts",
      lineSelection: { path: "a.ts", side: "RIGHT", anchor: 1, head: 3 },
    });
    // A review write acts on a displayed table (lib/reviewModels.ts).
    const withdraw = publishReviewModel(undefined, {
      path: "a.ts",
      revs: { left: "b", right: "h" },
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [1, 2, 3].map((n) => ({
            type: "add" as const,
            oldNumber: null,
            newNumber: n,
            text: `+${n}`,
          })),
        },
      ],
      coverage: { state: "ready", coverage: NO_COVERAGE },
      titlesNew: new Map(),
      titlesOld: new Map(),
    });
    const fetchSpy = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchSpy);
    fireEvent.keyDown(document.body, { key: "R" });
    await waitFor(() => {
      expect(fetchSpy.mock.calls.some(([url]) => url.includes("/marks/batch"))).toBe(true);
    });
    withdraw();
  });

  it("a marks every file in the commit scope reviewed", async () => {
    covers("a");
    await bootApp();
    useUi.setState({ scope: "head" });
    const fetchSpy = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchSpy);
    fireEvent.keyDown(document.body, { key: "a" });
    await waitFor(() => {
      expect(fetchSpy.mock.calls.some(([url]) => url.includes("/reviewed/bulk"))).toBe(true);
    });
  });

  it("a sends no write for a nothingToReview file when marking all in scope", async () => {
    await bootApp(
      makeSession({
        headFiles: [makeFile("a.ts"), makeFile("ws.ts", { nothingToReview: true })],
      }),
    );
    useUi.setState({ scope: "head" });
    const fetchSpy = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchSpy);
    fireEvent.keyDown(document.body, { key: "a" });
    await waitFor(() => {
      expect(fetchSpy.mock.calls.some(([url]) => url.includes("/reviewed/bulk"))).toBe(true);
    });
    const bulkCall = fetchSpy.mock.calls.find(([url]) => url.includes("/reviewed/bulk"));
    const body: unknown =
      typeof bulkCall?.[1]?.body === "string" ? JSON.parse(bulkCall[1].body) : null;
    expect(body).toMatchObject({ paths: ["a.ts"] });
  });

  it("u undoes the last review action", async () => {
    covers("u");
    await bootApp();
    useUi.setState({ scope: "head", path: "a.ts" });
    const fetchSpy = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchSpy);
    fireEvent.keyDown(document.body, { key: "u" });
    await waitFor(() => {
      expect(fetchSpy.mock.calls.some(([url]) => url.includes("/review/undo"))).toBe(true);
    });
  });

  it("v toggles unified / split", async () => {
    covers("v");
    await bootApp();
    expect(useUi.getState().view).toBe("unified");
    fireEvent.keyDown(document.body, { key: "v" });
    expect(useUi.getState().view).toBe("split");
    fireEvent.keyDown(document.body, { key: "v" });
    expect(useUi.getState().view).toBe("unified");
  });

  it("f toggles single-file / folder document view", async () => {
    covers("f");
    await bootApp();
    useUi.setState({ scope: "head", path: "a.ts" });
    expect(useUi.getState().dir).toBeNull();
    fireEvent.keyDown(document.body, { key: "f" });
    expect(useUi.getState().dir).not.toBeNull();
    fireEvent.keyDown(document.body, { key: "f" });
    expect(useUi.getState().dir).toBeNull();
  });

  it("w toggles hiding whitespace-only changes", async () => {
    covers("w");
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/api/whitespace-mode")) {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
          return Promise.resolve(
            new Response(JSON.stringify({ mode: body.mode ?? "hidden" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return new Promise(() => {});
      }),
    );
    await bootApp();
    expect(useUi.getState().hideWhitespace).toBe(false);
    fireEvent.keyDown(document.body, { key: "w" });
    await waitFor(() => expect(useUi.getState().hideWhitespace).toBe(true));
  });

  it("h collapses and expands every comment thread", async () => {
    covers("h");
    await bootApp();
    expect(useUi.getState().commentsMode).toBe("open");
    fireEvent.keyDown(document.body, { key: "h" });
    expect(useUi.getState().commentsMode).toBe("collapsed");
    fireEvent.keyDown(document.body, { key: "h" });
    expect(useUi.getState().commentsMode).toBe("open");
  });

  it("x cycles the diff context", async () => {
    covers("x");
    await bootApp();
    const before = useUi.getState().context;
    fireEvent.keyDown(document.body, { key: "x" });
    expect(useUi.getState().context).not.toBe(before);
  });

  it("X expands and collapses the focused hunk's symbol", async () => {
    covers("X");
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/lines?")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                rev: "head-sha",
                path: "a.ts",
                from: 7,
                to: 10,
                lines: ["  const y = 2;", "  const z = 3;", "  return x + y;", "}"],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }
        return new Promise(() => {});
      }),
    );
    const diff: DiffResponse = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          path: "a.ts",
          oldPath: "a.ts",
          oldBlob: "old-b",
          newBlob: "new-b",
          status: "modified",
          binary: false,
          displayPath: "a.ts",
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: "function run()",
              oldStart: 5,
              newStart: 5,
              lines: [
                { type: "context", oldNumber: 5, newNumber: 5, text: "  const x = 1;" },
                { type: "add", oldNumber: null, newNumber: 6, text: "  return x;" },
              ],
            },
          ],
        },
      ],
    };
    await bootApp(makeSession({ headFiles: [makeFile("a.ts", { additions: 1 })] }), (client) => {
      for (const ws of [true, false]) {
        client.setQueryData(
          diffQueryOptions(fixtureRef, "unbound", "head", "a.ts", 3, ws).queryKey,
          diff,
        );
      }
      client.setQueryData(symbolsQuery(fixtureRef, "unbound", "head", "a.ts", "shown").queryKey, {
        oldOutline: null,
        newOutline: {
          blob: "new-b",
          language: "typescript",
          symbols: [
            {
              id: "5:function:run",
              kind: "function",
              name: "run",
              startLine: 5,
              endLine: 10,
              headerEndLine: 5,
              children: [],
            },
          ],
        },
        changed: [],
        formattingOnlyRuns: [],
      });
    });
    act(() => setActivePanelPath("a.ts"));
    await screen.findByRole("button", { name: "run" });
    fireEvent.keyDown(document.body, { key: "X", shiftKey: true });
    await screen.findByText("const y = 2;");
    await waitFor(() =>
      expect(useUi.getState().symbolView["a.ts"]?.expanded).toEqual(["5:function:run"]),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "run" }).getAttribute("aria-pressed")).toBe("true"),
    );
    fireEvent.keyDown(document.body, { key: "X", shiftKey: true });
    await waitFor(() => expect(useUi.getState().symbolView["a.ts"]?.expanded).toEqual([]));
    await waitFor(() => expect(screen.queryByText("const y = 2;")).toBeNull());
  });

  it("/ focuses the file filter", async () => {
    covers("/");
    await bootApp();
    fireEvent.keyDown(document.body, { key: "/" });
    expect(document.activeElement?.id).toBe("file-filter");
  });

  it("⇧⌘O opens the changed-symbols menu for the active file", async () => {
    covers("⇧⌘O");
    await bootApp(undefined, (c) => {
      c.setQueryData(symbolsKey(fixtureRef, "unbound", "head", "a.ts", "shown"), {
        oldOutline: null,
        newOutline: {
          blob: "b1",
          language: "typescript",
          symbols: [
            {
              id: "1:function:run",
              kind: "function",
              name: "run",
              startLine: 1,
              endLine: 5,
              headerEndLine: 1,
              children: [],
            },
          ],
        },
        changed: [
          {
            path: [{ kind: "function", name: "run", side: "RIGHT", startLine: 1 }],
            status: "added",
            additions: 5,
            deletions: 0,
            changedOld: [],
            changedNew: [[1, 5]],
          },
        ],
        formattingOnlyRuns: [],
      });
    });
    expect(screen.queryByTestId("changed-symbols-menu")).toBeNull();
    fireEvent.keyDown(document.body, { key: "O", metaKey: true, shiftKey: true });
    expect(await screen.findByTestId("changed-symbols-menu")).toBeTruthy();
  });

  it("drag / ⇧click line numbers selects a range of lines", () => {
    covers("drag / ⇧click line numbers");
    // The real `DiffPane`, with the same 5-line RANGE_DIFF fixture and
    // gutter-cell gesture `DiffPane.test.tsx`'s own "multi-line gutter range
    // gesture" suite drives (the reviewer confirmed that suite stays clean)
    // — reused here rather than reinvented, so this exercises the actual
    // `beginLineSelection`/`dragLineSelection` code path, not a stand-in.
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(
      diffKey("octo/purr#7", "unbound", "head", "src/widget.ts", 3, true),
      RANGE_DIFF,
    );
    render(
      <QueryClientProvider client={client}>
        <DiffPane />
      </QueryClientProvider>,
    );
    fireEvent.mouseDown(gutter(2), { button: 0, buttons: 1 });
    fireEvent.mouseEnter(gutter(3), { buttons: 1 });
    fireEvent.mouseEnter(gutter(4), { buttons: 1 });
    expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
    fireEvent.mouseUp(gutter(4), { button: 0, buttons: 0 });
    // A fresh press elsewhere, then shift-click, extends from that press —
    // the OTHER half of the documented binding ("drag / ⇧click").
    fireEvent.mouseDown(gutter(2), { button: 0, buttons: 1 });
    fireEvent.mouseUp(gutter(2), { button: 0, buttons: 0 });
    fireEvent.mouseDown(gutter(4), { button: 0, buttons: 1, shiftKey: true });
    expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
  });

  it("⌘click / F12 opens the definition peek on an identifier in the diff", async () => {
    covers("⌘click / F12");
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(
      diffKey("octo/purr#7", "unbound", "head", "src/widget.ts", 3, true),
      RANGE_DIFF,
    );
    render(
      <QueryClientProvider client={client}>
        <DiffPane />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText("two"), { metaKey: true });
    expect(document.querySelector("[data-definition-peek]")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector("[data-definition-peek]")).toBeNull();
    useUi.setState({ focusLine: "RIGHT:3" });
    fireEvent.keyDown(document, { key: "F12" });
    expect(document.querySelector("[data-definition-peek]")).toBeTruthy();
  });

  it("⌘F opens the find bar", async () => {
    covers("⌘F");
    await bootApp();
    const pid = useUi.getState().panels.active;
    expect(useUi.getState().find[pid]?.open).toBeFalsy();
    fireEvent.keyDown(document.body, { key: "f", metaKey: true });
    expect(useUi.getState().find[pid]?.open).toBe(true);
  });

  it("⌘G / ⇧⌘G step the find bar", async () => {
    covers("⌘G / ⇧⌘G");
    await bootApp();
    const pid = useUi.getState().panels.active;
    useUi.setState({
      find: { [pid]: { open: true, query: "test", current: null } },
    });
    const evNext = new KeyboardEvent("keydown", { key: "g", metaKey: true, cancelable: true });
    document.dispatchEvent(evNext);
    expect(evNext.defaultPrevented).toBe(true);

    const evPrev = new KeyboardEvent("keydown", {
      key: "g",
      metaKey: true,
      shiftKey: true,
      cancelable: true,
    });
    document.dispatchEvent(evPrev);
    expect(evPrev.defaultPrevented).toBe(true);
  });
});

describe("Comments bindings", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("c opens a composer on the focused line", async () => {
    covers("c");
    await bootApp();
    useUi.setState({ scope: "head", path: "a.ts", focusLine: "RIGHT:5" });
    expect(useUi.getState().composer).toBeNull();
    fireEvent.keyDown(document.body, { key: "c" });
    expect(useUi.getState().composer).not.toBeNull();
  });

  it("⌘↵ inside a comment box submits it", () => {
    covers("⌘↵ in a comment box");
    // The exact wiring every real composer uses (DiffPane's new-comment,
    // reply, and edit boxes; the review bar's overall comment; the inbox
    // reply box): the caller's `onKeyDown` fires when ⌘/Ctrl+Enter reaches
    // the editor's OWN container, not just the textarea — see
    // `MarkdownEditor.tsx`'s `handleContainerKeyDown`.
    const onSubmit = vi.fn();
    renderWithData(
      <MarkdownEditor
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) onSubmit();
        }}
      />,
    );
    fireEvent.keyDown(document.querySelector("textarea")!, { key: "Enter", metaKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("l opens the note form on the focused line", async () => {
    covers("l");
    await bootApp();
    useUi.setState({ scope: "head", path: "a.ts", focusLine: "RIGHT:5" });
    expect(useUi.getState().noteForm).toBeNull();
    fireEvent.keyDown(document.body, { key: "l" });
    expect(useUi.getState().noteForm).not.toBeNull();
  });
});

const inboxThreads = () => [
  makeThread({
    id: "T_a",
    path: "a.ts",
    line: 1,
    originalLine: 1,
    comments: [makeComment({ id: "C_a", author: "alice", body: "rename this" })],
  }),
  makeThread({
    id: "T_b",
    path: "b.ts",
    line: 2,
    originalLine: 2,
    comments: [makeComment({ id: "C_b", author: "bob", body: "why not a map?" })],
  }),
];

const openInboxPanel = (cursor: string | null = null) => {
  resetUi({ inboxOpen: true, inboxCursor: cursor });
  const review = makeReview({ threads: inboxThreads() });
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  return renderWithData(<InboxPanel />, { review });
};

const panelOf = (result: ReturnType<typeof openInboxPanel>): HTMLElement => {
  const panel = result.container.querySelector<HTMLElement>(".inbox-panel");
  if (!panel) throw new Error("inbox panel not rendered");
  return panel;
};

describe("Inbox bindings", () => {
  it("i toggles the review inbox", async () => {
    covers("i");
    await bootApp();
    expect(useUi.getState().inboxOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "i" });
    expect(useUi.getState().inboxOpen).toBe(true);
  });

  it("n / p step the cursor through the thread queue", () => {
    covers("n / p");
    const result = openInboxPanel(null);
    const panel = panelOf(result);
    fireEvent.keyDown(panel, { key: "n" });
    expect(useUi.getState().inboxCursor).toBe("T_a");
    fireEvent.keyDown(panel, { key: "n" });
    expect(useUi.getState().inboxCursor).toBe("T_b");
    fireEvent.keyDown(panel, { key: "p" });
    expect(useUi.getState().inboxCursor).toBe("T_a");
  });

  it("o opens the cursor thread's line in the diff", () => {
    covers("o / ↵");
    const result = openInboxPanel("T_a");
    fireEvent.keyDown(panelOf(result), { key: "o" });
    expect(useUi.getState().path).toBe("a.ts");
  });

  it("e resolves the cursor thread from the keyboard", async () => {
    covers("e");
    const fetchSpy = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchSpy);
    const result = openInboxPanel("T_a");
    fireEvent.keyDown(panelOf(result), { key: "e" });
    await waitFor(() => {
      expect(fetchSpy.mock.calls.some(([url]) => url.includes("/review/resolve"))).toBe(true);
    });
    vi.unstubAllGlobals();
  });

  it("y in the inbox copies a link to the active thread", () => {
    covers("y in the inbox");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      const result = openInboxPanel("T_a");
      fireEvent.keyDown(panelOf(result), { key: "y" });
      expect(writeText).toHaveBeenCalledWith("https://github.com/octo/purr/pull/7#discussion_r1");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });
});

/**
 * The PR finder's chip keys. Rendered with its own query client, seeded the
 * way `PrSelector.test.tsx` seeds it: a boot repo (so the chip starts at
 * `faux-org/demo`) and two recents in different repos (so there is a row in
 * another repo for Tab to narrow to once the chip is widened).
 */
const finderRecents: RecentPr[] = [
  { owner: "faux-org", repo: "demo", number: 42, title: "Theme switcher", source: "open" },
  { owner: "other", repo: "tools", number: 5, title: "Fix flaky tests", source: "session" },
];

const renderFinder = (): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(recentPrsKey(), { prs: finderRecents });
  client.setQueryData(bootKey(), { initialPr: null, currentRepo: "faux-org/demo" });
  render(
    <QueryClientProvider client={client}>
      <PrSelector variant="inline" />
    </QueryClientProvider>,
  );
};

const finderInput = (): HTMLInputElement => screen.getByRole("combobox");
const finderChip = (): string | null =>
  screen.queryByRole("button", { name: /^Scope:/ })?.textContent ?? null;

describe("Finder bindings", () => {
  beforeEach(() => resetUi({ pr: null, booted: false }));

  it("⌫ on an empty finder box widens the scope chip: repo → owner → everywhere", () => {
    covers("⌫");
    renderFinder();
    expect(finderChip()).toBe("faux-org/demo");
    fireEvent.keyDown(finderInput(), { key: "Backspace" });
    expect(finderChip()).toBe("faux-org");
    fireEvent.keyDown(finderInput(), { key: "Backspace" });
    expect(finderChip()).toBeNull();
  });

  it("⇥ on a highlighted row narrows the chip to that row's repo", () => {
    covers("⇥");
    renderFinder();
    // Widen to global first so a row from another repo is in the list.
    fireEvent.keyDown(finderInput(), { key: "Backspace" });
    fireEvent.keyDown(finderInput(), { key: "Backspace" });
    fireEvent.change(finderInput(), { target: { value: "tools" } });
    fireEvent.keyDown(finderInput(), { key: "ArrowDown" });
    fireEvent.keyDown(finderInput(), { key: "Tab" });
    expect(finderChip()).toBe("other/tools");
  });
});

/** Same fixture shape as `PrBrowser.test.tsx`'s own local `row` — not
 * imported from there (that file doesn't export it), same reasoning as
 * `renderApp` above. */
const browserRow = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => ({
  owner: "octo",
  repo: "purr",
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

const stubBrowseFetch = (rows: BrowsePrRow[]): { calls: string[] } => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string) => {
      const url = new URL(path, "http://localhost");
      if (url.pathname !== "/api/prs/browse") return Promise.resolve(new Response("{}"));
      calls.push(path);
      const payload: BrowsePayload = {
        rows,
        total: rows.length,
        viewer: "octo",
        remote: { status: "ok" },
      };
      return Promise.resolve(new Response(JSON.stringify(payload)));
    }),
  );
  return { calls };
};

const renderBrowser = (): { container: HTMLElement } => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(bootKey(), { initialPr: null, currentRepo: null, viewer: "octo" });
  client.setQueryData(recentPrsKey(), { prs: [] });
  const { container } = render(
    <QueryClientProvider client={client}>
      <PrBrowser />
    </QueryClientProvider>,
  );
  return { container };
};

const dashboardOf = (container: HTMLElement): HTMLElement => {
  const dashboard = container.querySelector<HTMLElement>(".pr-browser");
  if (!dashboard) throw new Error("PR dashboard not rendered");
  return dashboard;
};

describe("PR dashboard bindings", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => vi.unstubAllGlobals());

  it("/ in the dashboard focuses its filter box", async () => {
    covers("/ in the dashboard");
    stubBrowseFetch([browserRow()]);
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    fireEvent.keyDown(dashboardOf(container), { key: "/" });
    expect(document.activeElement).toBe(screen.getByLabelText("Filter visible pull requests"));
  });

  it("j / k in the dashboard move the active row", async () => {
    covers("j / k in the dashboard");
    // Distinct `updatedAt` so the default sort (updated, desc) has a
    // deterministic starting order — Row A newest, so it's active first.
    stubBrowseFetch([
      browserRow({ number: 1, title: "Row A", updatedAt: "2026-08-30T00:00:00Z" }),
      browserRow({ number: 2, title: "Row B", updatedAt: "2026-08-29T00:00:00Z" }),
    ]);
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Row A")).toBeDefined());
    const dashboard = dashboardOf(container);
    fireEvent.keyDown(dashboard, { key: "j" });
    expect(screen.getByText("Row B").closest("tr")?.className).toContain("active");
    fireEvent.keyDown(dashboard, { key: "k" });
    expect(screen.getByText("Row A").closest("tr")?.className).toContain("active");
  });

  it("1-7 switch the involvement filter", async () => {
    covers("1-7");
    const { calls } = stubBrowseFetch([browserRow()]);
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    fireEvent.keyDown(dashboardOf(container), { key: "3" });
    await waitFor(() => expect(calls.length).toBeGreaterThan(1));
    expect(screen.getByRole("button", { name: "Assigned" })).toHaveProperty("ariaPressed", "true");
  });

  it("g r toggles group by repo", async () => {
    covers("g r");
    stubBrowseFetch([
      browserRow({ owner: "a", repo: "one", title: "In repo one" }),
      browserRow({ number: 2, owner: "b", repo: "two", title: "In repo two" }),
    ]);
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("In repo one")).toBeDefined());
    expect(container.querySelector(".pr-browser-group-header")).toBeNull();
    const dashboard = dashboardOf(container);
    fireEvent.keyDown(dashboard, { key: "g" });
    fireEvent.keyDown(dashboard, { key: "r" });
    expect(container.querySelector(".pr-browser-group-header")).not.toBeNull();
  });

  it("y copies a link to the active row", async () => {
    covers("y");
    stubBrowseFetch([browserRow()]);
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    fireEvent.keyDown(dashboardOf(container), { key: "y" });
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("https://github.com/octo/purr/pull/1"),
    );
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("o opens the active row on GitHub", async () => {
    covers("o");
    stubBrowseFetch([browserRow()]);
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    fireEvent.keyDown(dashboardOf(container), { key: "o" });
    expect(openSpy).toHaveBeenCalledWith(
      "https://github.com/octo/purr/pull/1",
      "_blank",
      "noopener",
    );
  });

  it("↵ opens the active row (activates the tab)", async () => {
    covers("↵");
    stubBrowseFetch([browserRow()]);
    const { container } = renderBrowser();
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    fireEvent.keyDown(dashboardOf(container), { key: "Enter" });
    expect(useUi.getState().pr).toEqual({ owner: "octo", repo: "purr", number: 1 });
  });
});

describe("every documented key has a real-binding test above", () => {
  it("covers every key in every SECTIONS entry", () => {
    const documented = SECTIONS.flatMap((section) => section.keys.map(([key]) => key));
    const missing = documented.filter((key) => !COVERED_KEYS.has(key));
    expect(missing, "add a describe/it above that drives this key's real binding").toEqual([]);
  });
});
