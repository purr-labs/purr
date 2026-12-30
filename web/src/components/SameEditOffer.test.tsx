import { atStop } from "../test/walkFixtures.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffHunk, SameEditPlace, SameEditsPayload, SessionPayload } from "@purr/api-types";

import {
  bulkSetReviewed,
  markSameEdits,
  setRangeReviewed,
  setReviewed,
  toggleCurrentHunkReviewed,
  toggleHunkMark,
  toggleReviewed,
  undoLastReview,
} from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { publishReviewModel } from "../lib/reviewModels.ts";
import { offerClientUndoToast } from "../lib/undoStack.ts";
import { bumpUndoIntentToken } from "../lib/undoToken.ts";
import { endNav, currentNav } from "../navTransaction.ts";
import { actingKey } from "../queries/acting.ts";
import type { Coverage } from "../lib/reviewProgress.ts";
import { queryClient } from "../queryClient.ts";
import { setActivePanelLocation, useUi } from "../store.ts";
import {
  fixtureRef,
  makeCommit,
  makeFile,
  makeEditSource,
  makeSession,
  resetUi,
  scopeFixturePrTo,
  seedSession,
} from "../test/fixtures.tsx";
import { PrRevisionProvider } from "./PrRevisionProvider.tsx";
import { SameEditOffer } from "./SameEditOffer.tsx";
import { Toast } from "./Toast.tsx";

const PATH = "src/widget.ts";
const { summary } = makeSession();

const place = (
  path: string,
  line: number,
  text = `getAccount(${String(line)});`,
): SameEditPlace => ({
  path,
  before: { start: line, end: line },
  after: { start: line + 1, end: line + 1 },
  at: { side: "RIGHT", line: line + 1, text },
});

const PLACES = [place("src/a.ts", 3), place("src/a.ts", 9), place("src/b.ts", 4), place(PATH, 40)];
const NEAR = [place("src/c.ts", 7, "getAccount(7, true);")];

const OTHER = [place("src/new.ts", 1), place("src/new.ts", 5), place("src/new.ts", 9)];

const answerOf = (overrides: Partial<SameEditsPayload> = {}): SameEditsPayload => ({
  revs: { left: "base-sha", right: "head-sha" },
  swaps: [{ from: "getUser", to: "getAccount" }],
  same: PLACES,
  near: NEAR,
  ...overrides,
});

/** What a write answers, whichever of its routes it goes to. */
const written = (at: number) => ({
  path: PATH,
  reviewed: true,
  headChanged: false,
  base: "base-sha",
  head: "head-sha",
  coverage: {},
  files: [],
  summary,
  views: [],
  syncPaths: [],
  transactionId: `t${String(at)}`,
  blocked: [],
  removedLines: 0,
  at,
  committed: at,
  epoch: 1,
  undoTop: null,
  identities: {},
  mode: "shown",
  undone: true,
  label: "Marked reviewed",
});

interface Request {
  url: string;
  body: any;
}
let requests: Request[] = [];
const sent = (route: string): Request[] => requests.filter(({ url }) => url.includes(route));

let at = 1;
/** The write to `route` answers once this is resolved. */
let held: { route: string; until: Promise<void> } | null = null;

/** A server that answers `same-edits` with `next(url)`, and every write with the next revision. */
const serve = (next: (url: string) => SameEditsPayload | Promise<SameEditsPayload>): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      requests.push({
        url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const body = url.includes("/same-edits")
        ? await next(url)
        : init?.method === "POST"
          ? written(++at)
          : {};
      if (held !== null && url.includes(held.route)) await held.until;
      return { ok: init?.method === "POST" || url.includes("/same-edits"), json: async () => body };
    }),
  );
};

const HUNK: DiffHunk = {
  header: "",
  oldStart: 1,
  newStart: 1,
  lines: [
    { type: "del", oldNumber: 3, newNumber: null, text: "getUser(1);" },
    { type: "add", oldNumber: null, newNumber: 3, text: "getAccount(1);" },
  ],
};

let withdrawTable = (): void => {};
const showTable = (coverage: Partial<Coverage> = {}, hunks = [HUNK]): void => {
  withdrawTable = publishReviewModel(undefined, {
    path: PATH,
    scope: "head",
    revs: { left: "base-sha", right: "head-sha" },
    hunks,
    coverage: {
      state: "ready",
      coverage: { coveredNew: new Set(), coveredOld: new Set(), ...coverage },
    },
    titlesNew: new Map(),
    titlesOld: new Map(),
  });
};

const NOTHING = { newest: null, offer: null };

const panel = (): HTMLElement | null =>
  screen.queryByRole("region", { name: "The same change in other places" });
const offered = (): Promise<HTMLElement> =>
  screen.findByRole("region", { name: "The same change in other places" });
const button = (name: string | RegExp): HTMLElement => screen.getByRole("button", { name });
/** Time for an offer to come up that should not. */
const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

const session = (overrides: Partial<SessionPayload> = {}): SessionPayload =>
  makeSession({
    snapshotId: "snap-1",
    headFiles: [makeFile(PATH), makeFile("src/a.ts"), makeFile("src/b.ts")],
    ...overrides,
  });

describe("SameEditOffer", () => {
  beforeEach(() => {
    requests = [];
    at = 1;
    held = null;
    resetUi({ path: PATH, scope: "head" });
    seedSession(queryClient, fixtureRef, session());
    serve(() => answerOf());
    render(
      <QueryClientProvider client={queryClient}>
        <PrRevisionProvider>
          <SameEditOffer />
        </PrRevisionProvider>
        <Toast />
      </QueryClientProvider>,
    );
  });

  afterEach(() => {
    cleanup();
    withdrawTable();
    vi.unstubAllGlobals();
    resetDismissStackForTests();
    queryClient.clear();
  });

  it("offers the other places after r, beside the Undo and without taking the focus", async () => {
    act(toggleReviewed);
    const offer = await offered();
    expect(
      within(offer).getByText("The same change, and nothing else, is in 4 other places"),
    ).toBeTruthy();
    expect(within(offer).getByText("getUser → getAccount")).toBeTruthy();
    expect(button("Undo")).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    const { searchParams } = new URL(sent("/same-edits")[0]!.url, "http://purr.test");
    expect(searchParams.get("path")).toBe(PATH);
    expect(searchParams.has("lines")).toBe(false);
    expect(searchParams.get("snapshot")).toBe("snap-1");
  });

  it("names every swap there is", async () => {
    const swaps = Array.from({ length: 6 }, (_, index) => ({
      from: `oldName${String(index)}`,
      to: `newName${String(index)}`,
    }));
    serve(() => answerOf({ swaps }));
    act(toggleReviewed);
    const offer = await offered();
    for (const { from, to } of swaps) {
      expect(within(offer).getByText(new RegExp(`${from} → ${to}`))).toBeTruthy();
    }
  });

  it("asks about the lines marked after a hunk is", async () => {
    showTable();
    await act(toggleCurrentHunkReviewed);
    await offered();
    const { searchParams } = new URL(sent("/same-edits")[0]!.url, "http://purr.test");
    expect(searchParams.get("lines")).toBe("RIGHT:3-3,LEFT:3-3");
  });

  it("makes no offer under three places", async () => {
    serve(() => answerOf({ same: PLACES.slice(0, 2) }));
    act(toggleReviewed);
    await waitFor(() => expect(sent("/same-edits")).toHaveLength(1));
    await settle();
    expect(panel()).toBeNull();
  });

  it("asks nothing after an unmark, a drag, a folder's tick or a mark that wrote nothing", async () => {
    showTable({ coveredNew: new Set([3]), coveredOld: new Set([3]) });
    await act(toggleCurrentHunkReviewed);
    expect(sent("/marks/batch")[0]!.body.changes[0].on).toBe(false);
    await act(() => setReviewed(PATH, false));
    await act(() => setRangeReviewed(PATH, "RIGHT", { start: 3, end: 3 }, true));
    await act(() => bulkSetReviewed([PATH, "src/a.ts"], true));
    const answer = { ...written(9), transactionId: "" };
    vi.stubGlobal("fetch", (url: string) => {
      requests.push({ url, body: undefined });
      return Promise.resolve({ ok: true, json: () => Promise.resolve(answer) });
    });
    await act(() => setReviewed(PATH, true));
    await settle();
    expect(sent("/same-edits")).toEqual([]);
    expect(panel()).toBeNull();
  });

  it("marks all of them, on both sides, in one write that one Undo takes back", async () => {
    act(toggleReviewed);
    await offered();
    fireEvent.click(button("Mark all reviewed"));
    expect(panel()).toBeNull();
    expect(await screen.findByText("Marked 4 places reviewed")).toBeTruthy();
    const writes = sent("/marks/batch");
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body).toMatchObject({
      scope: "head",
      expectedBase: "base-sha",
      expectedHead: "head-sha",
      mode: "shown",
      changes: PLACES.flatMap(({ path, before, after }) => [
        { path, side: "LEFT", ...before, on: true },
        { path, side: "RIGHT", ...after, on: true },
      ]),
    });

    fireEvent.click(button("Undo"));
    await waitFor(() => expect(sent("/review/undo")).toHaveLength(1));
    expect(sent("/review/undo")[0]!.body.transactionId).toBe("t3");
  });

  it("lists the places by file, those that change more apart, and goes to one", async () => {
    act(toggleReviewed);
    await offered();
    fireEvent.click(button("Look"));
    const same = within(screen.getByRole("region", { name: "The same change" }));
    expect(same.getAllByRole("button")).toHaveLength(4);
    expect(
      within(same.getByRole("group", { name: "src/a.ts" })).getAllByRole("button"),
    ).toHaveLength(2);
    const near = screen.getByRole("region", { name: "Also changes something else" });
    expect(within(near).getByText("Also changes something else: 1")).toBeTruthy();
    expect(within(near).getByRole("button", { name: /getAccount\(7, true\)/ })).toBeTruthy();

    fireEvent.click(same.getByRole("button", { name: /getAccount\(4\)/ }));
    expect(useUi.getState()).toMatchObject({ path: "src/b.ts", focusLine: "RIGHT:5" });
    // The offer stays, and its list is out of the way of the line.
    expect(panel()).not.toBeNull();
    expect(button("Look").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "The same change" })).toBeNull();

    fireEvent.click(button("Look"));
    expect(screen.getByRole("region", { name: "The same change" })).toBeTruthy();
  });

  it("closes with its button, and with Escape only while the list is open", async () => {
    act(toggleReviewed);
    await offered();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(panel()).not.toBeNull();
    fireEvent.click(button("Look"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(panel()).toBeNull();

    act(() => void setReviewed(PATH, true));
    await offered();
    fireEvent.click(button("Close"));
    expect(panel()).toBeNull();
  });

  it.each([
    ["another scope", () => useUi.setState({ scope: "c1oid0000000000" })],
    ["another pull request", () => useUi.setState({ pr: { ...fixtureRef, locator: "other" } })],
    [
      "other versions",
      () => seedSession(queryClient, fixtureRef, makeSession({ snapshotId: "snap-2" })),
    ],
    [
      "another resolution of the same versions",
      () =>
        seedSession(
          queryClient,
          fixtureRef,
          session({ identities: { head: "moved", commits: {} } }),
        ),
    ],
    ["another whitespace setting", () => useUi.setState({ hideWhitespace: true })],
  ])("goes away for good on %s", async (_, move) => {
    act(toggleReviewed);
    await offered();
    act(move);
    await waitFor(() => expect(panel()).toBeNull());
    await waitFor(() => expect(useUi.getState().sameEdits).toEqual(NOTHING));
  });

  it("makes no offer for versions the reader has left", async () => {
    const answer = Promise.withResolvers<SameEditsPayload>();
    serve(() => answer.promise);
    act(toggleReviewed);
    await waitFor(() => expect(sent("/same-edits")).toHaveLength(1));
    act(() => seedSession(queryClient, fixtureRef, makeSession({ snapshotId: "snap-2" })));
    answer.resolve(answerOf());
    await settle();
    expect(panel()).toBeNull();
    expect(useUi.getState().sameEdits).toEqual(NOTHING);
  });

  it("goes with the mark an Undo takes back", async () => {
    act(toggleReviewed);
    await offered();
    serve(() => answerOf({ swaps: [], same: [], near: [] }));
    await act(() => undoLastReview());
    await waitFor(() => expect(panel()).toBeNull());
  });

  it("keeps an offer through a mark that makes none, with what is left of it", async () => {
    act(toggleReviewed);
    await offered();
    serve(() => answerOf({ same: PLACES.slice(0, 1) }));
    await act(() => setReviewed("src/b.ts", true));
    expect(
      await screen.findByText("The same change, and nothing else, is in 1 other place"),
    ).toBeTruthy();

    serve(() => answerOf({ same: [] }));
    await act(() => setReviewed("src/a.ts", true));
    await waitFor(() => expect(panel()).toBeNull());
  });

  it("shows a long list part by part", { timeout: 30_000 }, async () => {
    const same = Array.from({ length: 450 }, (_, index) => place("src/a.ts", index + 1));
    serve(() => answerOf({ same, near: [] }));
    act(toggleReviewed);
    await offered();
    fireEvent.click(button("Look"));
    const list = within(screen.getByRole("region", { name: "The same change" }));
    expect(list.queryByRole("button", { name: /getAccount\(201\)/ })).toBeNull();
    fireEvent.click(button("Show 200 more"));
    fireEvent.click(button("Show 50 more"));
    expect(list.getAllByRole("button")).toHaveLength(450);
  });

  /** The edit of `src/b.ts` is found in other places than the first's, once `second` is resolved. */
  const servingTwo = (second: Promise<void>): void =>
    serve(async (url) => {
      if (!url.includes("path=src%2Fb.ts")) return answerOf();
      await second;
      return answerOf({ same: OTHER, swaps: [{ from: "send", to: "dispatch" }] });
    });

  it("never lets a press that began on one offer mark the places of the next", async () => {
    const second = Promise.withResolvers<void>();
    servingTwo(second.promise);
    act(toggleReviewed);
    await offered();
    fireEvent.click(button("Look"));
    const pressed = button("Mark all reviewed");
    fireEvent.pointerDown(pressed);
    fireEvent.mouseDown(pressed);
    pressed.focus();
    await act(() => setReviewed("src/b.ts", true));
    second.resolve();
    await screen.findByText(/send → dispatch/);

    // A click goes to an element only if it is still there, as a key pressed on it does.
    expect(pressed.isConnected).toBe(false);
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(pressed);
    await settle();
    expect(sent("/marks/batch")).toEqual([]);
    expect(button("Look").getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(button("Mark all reviewed"));
    await waitFor(() => expect(sent("/marks/batch")).toHaveLength(1));
    const { changes } = sent("/marks/batch")[0]!.body;
    expect(new Set(changes.map(({ path }: { path: string }) => path))).toEqual(
      new Set(["src/new.ts"]),
    );
  });

  it("writes nothing for an offer the page would not make now", async () => {
    act(toggleReviewed);
    await offered();
    const { offer } = useUi.getState().sameEdits;
    await act(() => markSameEdits({ ...offer!, answer: answerOf({ same: OTHER }) }));
    await act(() =>
      markSameEdits({ source: makeEditSource(), revision: 2, answer: answerOf({ same: OTHER }) }),
    );
    act(() => seedSession(queryClient, fixtureRef, session({ stamp: { epoch: 1, revision: 9 } })));
    await act(() => markSameEdits(offer!));
    expect(sent("/marks/batch")).toEqual([]);
  });

  it("shows only the names of the offer there is, one name that became two among them", async () => {
    const complaints = vi.spyOn(console, "error");
    const second = Promise.withResolvers<void>();
    serve(async (url) => {
      if (url.includes("path=src%2Fb.ts")) {
        await second.promise;
        return answerOf({ swaps: [{ from: "send", to: "dispatch" }] });
      }
      return answerOf({
        swaps: [
          { from: "user", to: "account" },
          { from: "user", to: "customer" },
        ],
      });
    });
    act(toggleReviewed);
    const names = (): string[] =>
      screen.queryAllByText(/→/).map((element) => element.textContent ?? "");
    await offered();
    expect(names()).toEqual(["user → account,", "user → customer"]);
    second.resolve();
    await act(() => setReviewed("src/b.ts", true));
    await waitFor(() => expect(names()).toEqual(["send → dispatch"]));
    expect(complaints).not.toHaveBeenCalled();
    complaints.mockRestore();
  });

  it("looks for nothing once the answer of the mark finds other versions on screen", async () => {
    const answer = Promise.withResolvers<void>();
    held = { route: "/marks/batch", until: answer.promise };
    showTable();
    act(() => void toggleCurrentHunkReviewed());
    await waitFor(() => expect(sent("/marks/batch")).toHaveLength(1));
    act(() => seedSession(queryClient, fixtureRef, session({ snapshotId: "snap-2" })));
    answer.resolve();
    await settle();
    expect(sent("/same-edits")).toEqual([]);
    expect(useUi.getState().sameEdits).toEqual(NOTHING);
  });

  it("offers nothing that was found in other versions than the mark was made on", async () => {
    serve(() => answerOf({ revs: { left: "base-sha", right: "newer" } }));
    act(toggleReviewed);
    await waitFor(() => expect(sent("/same-edits")).toHaveLength(1));
    await settle();
    expect(panel()).toBeNull();
  });

  it.each([
    ["another identity", { revision: "rev-home", incarnation: "two" }],
    ["the same one bound again", { incarnation: "two" }],
  ])("goes away once the pull request is under %s", async (_, binding) => {
    const uninstall = scopeFixturePrTo("one");
    try {
      seedSession(queryClient, fixtureRef, session());
      act(toggleReviewed);
      await offered();
      const { offer } = useUi.getState().sameEdits;
      act(() => {
        queryClient.setQueryData(actingKey(fixtureRef), (acting: object | undefined) => ({
          ...acting,
          ...binding,
        }));
      });
      await waitFor(() => expect(panel()).toBeNull());
      act(() => useUi.setState({ sameEdits: { newest: null, offer } }));
      await act(() => markSameEdits(offer!));
      expect(sent("/marks/batch")).toEqual([]);
    } finally {
      uninstall();
    }
  });

  it("goes away when a merge commit is shown against another parent", async () => {
    const oid = "c".repeat(40);
    const files = [makeFile(PATH), makeFile("src/a.ts"), makeFile("src/b.ts")];
    const shown = (resolution: string): SessionPayload =>
      session({ commits: [makeCommit({ oid, left: "parent", files, resolution })] });
    seedSession(queryClient, fixtureRef, shown("m1"));
    act(() => useUi.setState({ scope: oid }));
    serve(() => answerOf({ revs: { left: "parent", right: oid } }));
    act(toggleReviewed);
    await offered();
    const asked = sent("/same-edits").length;
    act(() => seedSession(queryClient, fixtureRef, shown("m2")));
    await waitFor(() => expect(panel()).toBeNull());
    await settle();
    expect(sent("/same-edits")).toHaveLength(asked);
  });

  it("sends a mark with the whitespace setting it was made in", async () => {
    const first = Promise.withResolvers<void>();
    held = { route: "/reviewed", until: first.promise };
    showTable();
    act(() => void setReviewed("src/a.ts", true));
    act(() => void setReviewed("src/b.ts", true));
    act(() => void bulkSetReviewed(["src/a.ts", "src/b.ts"], true));
    act(() => void toggleCurrentHunkReviewed());
    act(() => useUi.setState({ hideWhitespace: true }));
    first.resolve();
    await waitFor(() => expect(sent("/marks/batch")).toHaveLength(1));
    expect(sent("/reviewed").map(({ body }) => body.mode)).toEqual(["shown", "shown", "shown"]);
    expect(sent("/marks/batch")[0]!.body.mode).toBe("shown");
  });

  const requestsOf = (): (string | null)[] =>
    sent("/same-edits").map(({ url }) => new URL(url, "http://purr.test").searchParams.get("path"));

  it("asks once about each mark, however long the answers take", async () => {
    const answers = Promise.withResolvers<void>();
    serve(async () => {
      await answers.promise;
      return answerOf();
    });
    for (const [index, path] of [PATH, "src/a.ts", "src/b.ts"].entries()) {
      await act(() => setReviewed(path, true));
      await waitFor(() => expect(sent("/same-edits")).toHaveLength(index + 1));
    }
    answers.resolve();
    await offered();
    expect(requestsOf()).toEqual([PATH, "src/a.ts", "src/b.ts"]);
  });

  it("asks about the newest of the marks that are sent together, and only once", async () => {
    const first = Promise.withResolvers<void>();
    held = { route: "/reviewed", until: first.promise };
    act(() => {
      for (const path of [PATH, "src/a.ts", "src/b.ts"]) void setReviewed(path, true);
    });
    await settle();
    expect(sent("/same-edits")).toEqual([]);
    first.resolve();
    await offered();
    expect(requestsOf()).toEqual(["src/b.ts"]);
  });

  it("asks about the offer on screen again only once a later mark makes none", async () => {
    act(toggleReviewed);
    await offered();
    const second = Promise.withResolvers<void>();
    serve(async (url) => {
      if (!url.includes("path=src%2Fb.ts")) return answerOf({ same: PLACES.slice(0, 3) });
      await second.promise;
      return answerOf({ same: [] });
    });
    await act(() => setReviewed("src/b.ts", true));
    await waitFor(() => expect(sent("/same-edits")).toHaveLength(2));
    // What is left of the offer is not known: it stays in place, and marks nothing.
    expect(button("Mark all reviewed")).toHaveProperty("disabled", true);
    await act(async () => {
      second.resolve();
      await second.promise;
    });
    expect(await screen.findByText(/is in 3 other places/)).toBeTruthy();
    expect(button("Mark all reviewed")).toHaveProperty("disabled", false);
    await settle();
    expect(requestsOf()).toEqual([PATH, "src/b.ts", PATH]);
  });

  it("marks nothing while the mark it came from is being undone", async () => {
    act(toggleReviewed);
    await offered();
    const answer = Promise.withResolvers<void>();
    held = { route: "/review/undo", until: answer.promise };
    act(() => void undoLastReview());
    await waitFor(() => expect(sent("/review/undo")).toHaveLength(1));
    expect(button("Mark all reviewed")).toHaveProperty("disabled", true);
    fireEvent.click(button("Mark all reviewed"));
    // A press that was under way is stopped where it is acted on, too.
    await act(() => markSameEdits(useUi.getState().sameEdits.offer!));
    serve(() => answerOf({ swaps: [], same: [], near: [] }));
    answer.resolve();
    await waitFor(() => expect(panel()).toBeNull());
    expect(sent("/marks/batch")).toEqual([]);
  });

  it("marks nothing for a press during which its file is unchecked", async () => {
    act(toggleReviewed);
    await offered();
    const pressed = button("Mark all reviewed");
    fireEvent.pointerDown(pressed);
    fireEvent.mouseDown(pressed);
    const answer = Promise.withResolvers<void>();
    held = { route: "/reviewed", until: answer.promise };
    act(() => void setReviewed(PATH, false));
    fireEvent.mouseUp(pressed);
    fireEvent.click(pressed);
    serve(() => answerOf({ swaps: [], same: [], near: [] }));
    answer.resolve();
    await waitFor(() => expect(panel()).toBeNull());
    expect(sent("/marks/batch")).toEqual([]);
  });

  it("stays through an unmark of other lines of its file", async () => {
    const other: DiffHunk = {
      header: "",
      oldStart: 20,
      newStart: 20,
      lines: [{ type: "add", oldNumber: null, newNumber: 20, text: "more();" }],
    };
    showTable({ coveredNew: new Set([20]) }, [HUNK, other]);
    await act(() => toggleHunkMark(PATH, HUNK));
    await offered();
    await act(() => toggleHunkMark(PATH, other));
    expect(sent("/marks/batch").map(({ body }) => body.changes[0])).toMatchObject([
      { on: true, start: 3 },
      { on: false, start: 20 },
    ]);
    await waitFor(() => expect(sent("/same-edits")).toHaveLength(2));
    const lines = sent("/same-edits").map(({ url }) =>
      new URL(url, "http://purr.test").searchParams.get("lines"),
    );
    expect(lines).toEqual(["RIGHT:3-3,LEFT:3-3", "RIGHT:3-3,LEFT:3-3"]);
    await waitFor(() => expect(button("Mark all reviewed")).toHaveProperty("disabled", false));
  });

  it("does not come back with a scope that was left before the mark had landed", async () => {
    const first = Promise.withResolvers<void>();
    held = { route: "/reviewed", until: first.promise };
    act(toggleReviewed);
    await waitFor(() => expect(sent("/reviewed")).toHaveLength(1));
    act(() => useUi.setState({ scope: "c1oid0000000000" }));
    act(() => useUi.setState({ scope: "head" }));
    first.resolve();
    await settle();
    expect(sent("/same-edits")).toEqual([]);
    expect(panel()).toBeNull();
  });

  it("goes when the page becomes a stop of a walkthrough, and does not come back", async () => {
    act(toggleReviewed);
    await offered();
    const { offer } = useUi.getState().sameEdits;
    const files = useUi.getState().panels;
    const [main] = files.panels;
    act(() =>
      useUi.setState({ panels: { ...files, panels: [{ ...main!, stop: atStop("one") }] } }),
    );
    expect(panel()).toBeNull();
    await act(() => markSameEdits(offer!));
    expect(sent("/marks/batch")).toEqual([]);
    act(() => useUi.setState({ panels: files }));
    await settle();
    expect(panel()).toBeNull();
  });

  it("goes to the line of a place that the view draws", async () => {
    const nine = { start: 1, end: 9 };
    const drawn = (path: string, goal: SameEditPlace["at"]): SameEditPlace => ({
      path,
      before: nine,
      after: nine,
      at: goal,
    });
    const near = [
      drawn("src/a.ts", { side: "RIGHT", line: 9, text: "call(ABC, 2);" }),
      drawn("src/b.ts", { side: "LEFT", line: 7, text: "drop(AB);" }),
    ];
    serve(() => answerOf({ near }));
    act(toggleReviewed);
    await offered();
    fireEvent.click(button("Look"));
    fireEvent.click(button(/^9.*call\(ABC, 2\);$/));
    expect(useUi.getState()).toMatchObject({ path: "src/a.ts", focusLine: "RIGHT:9" });
    fireEvent.click(button("Look"));
    fireEvent.click(button(/^7.*drop\(AB\);$/));
    expect(useUi.getState()).toMatchObject({ path: "src/b.ts", focusLine: "LEFT:7" });
  });

  it("never shows places found before a later mark", async () => {
    const early = Promise.withResolvers<void>();
    serve(async () => {
      if (at > 2) return answerOf({ same: [] });
      await early.promise;
      return answerOf();
    });
    act(toggleReviewed);
    await waitFor(() => expect(sent("/same-edits")).toHaveLength(1));
    await act(() => bulkSetReviewed(["src/a.ts", "src/b.ts"], true));
    early.resolve();
    await settle();
    expect(sent("/same-edits")).toHaveLength(2);
    expect(panel()).toBeNull();
  });

  it("looks again once the review is known to have moved elsewhere", async () => {
    act(toggleReviewed);
    await offered();
    serve(() => answerOf({ same: PLACES.slice(0, 2) }));
    act(() => seedSession(queryClient, fixtureRef, session({ stamp: { epoch: 1, revision: 9 } })));
    expect(
      await screen.findByText("The same change, and nothing else, is in 2 other places"),
    ).toBeTruthy();
  });

  it("stays closed when an older mark's places are found after that", async () => {
    const early = Promise.withResolvers<void>();
    serve(async (url) => {
      if (!url.includes("path=src%2Fb.ts")) await early.promise;
      return answerOf();
    });
    act(toggleReviewed);
    await waitFor(() => expect(sent("/same-edits")).toHaveLength(1));
    await act(() => setReviewed("src/b.ts", true));
    await offered();
    fireEvent.click(button("Close"));
    early.resolve();
    await settle();
    expect(panel()).toBeNull();
  });

  it("does not come back with a scope that was left before the places were found", async () => {
    const early = Promise.withResolvers<void>();
    serve(async () => {
      await early.promise;
      return answerOf();
    });
    act(toggleReviewed);
    await waitFor(() => expect(sent("/same-edits")).toHaveLength(1));
    act(() => useUi.setState({ scope: "c1oid0000000000" }));
    act(() => useUi.setState({ scope: "head" }));
    early.resolve();
    await settle();
    expect(panel()).toBeNull();
  });

  /** Mark all is pressed, and its answer waits for the returned call. */
  const markAllHeld = async (): Promise<() => Promise<void>> => {
    act(toggleReviewed);
    await offered();
    const answer = Promise.withResolvers<void>();
    held = { route: "/marks/batch", until: answer.promise };
    fireEvent.click(button("Mark all reviewed"));
    await waitFor(() => expect(sent("/marks/batch")).toHaveLength(1));
    return async () => {
      answer.resolve();
      await settle();
    };
  };

  it("leaves the Undo of what was done while the places were marked", async () => {
    const release = await markAllHeld();
    const run = vi.fn(() => Promise.resolve());
    act(() => {
      offerClientUndoToast({
        prKey: fixtureRef.locator,
        text: "Draft discarded",
        token: bumpUndoIntentToken(),
        run,
      });
    });
    await release();
    expect(screen.getByText("Draft discarded")).toBeTruthy();
    expect(screen.queryByText("Marked 4 places reviewed")).toBeNull();
    await act(() => undoLastReview());
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "in another pull request",
      () => useUi.setState({ pr: { ...fixtureRef, locator: "other" }, toast: null }),
    ],
    [
      "for versions that are gone",
      () => {
        useUi.setState({ toast: null });
        seedSession(queryClient, fixtureRef, session({ snapshotId: "snap-2" }));
      },
    ],
  ])("says nothing of the marked places %s", async (_, move) => {
    const release = await markAllHeld();
    act(move);
    await release();
    expect(screen.queryByText(/Marked/)).toBeNull();
  });

  it("opens a file by itself that the filter leaves out of the open folder", async () => {
    const filter = { ...useUi.getState().filter, query: "widget" };
    act(() => {
      setActivePanelLocation(PATH, "src");
      useUi.setState({ filter });
    });
    act(toggleReviewed);
    await offered();
    fireEvent.click(button("Look"));
    fireEvent.click(button(/getAccount\(4\)/));
    expect(useUi.getState()).toMatchObject({ path: "src/b.ts", dir: null, filter });

    act(() => setActivePanelLocation(PATH, "src"));
    fireEvent.click(button("Look"));
    fireEvent.click(button(/getAccount\(40\)/));
    expect(useUi.getState()).toMatchObject({ path: PATH, dir: "src", filter });
  });

  it("steps aside when it would lie over the line it went to, and comes back for the next", async () => {
    const boxOf = (top: number, bottom: number): DOMRect => new DOMRect(0, top, 500, bottom - top);
    const tops: Record<string, number> = { "RIGHT:5": 740, "LEFT:4": 100, "RIGHT:4": 740 };
    const rows = render(
      <table>
        <tbody>
          {["LEFT:4", "RIGHT:5", "RIGHT:4", "LEFT:7", "RIGHT:8"].map((key) => (
            <tr key={key} data-line-key={key} data-testid="row" />
          ))}
        </tbody>
      </table>,
    );
    act(toggleReviewed);
    const offer = await offered();
    for (const row of rows.getAllByTestId("row")) {
      const top = (): number => tops[row.dataset["lineKey"]!] ?? 0;
      row.getBoundingClientRect = () => boxOf(top(), top() + 20);
    }
    offer.getBoundingClientRect = () => boxOf(696, 760);
    const goTo = async (name: RegExp): Promise<void> => {
      fireEvent.click(button("Look"));
      fireEvent.click(button(name));
      await act(async () => {
        endNav(currentNav()!, "landed");
        await Promise.resolve();
      });
    };
    const below = offer.className;
    await goTo(/getAccount\(4\)/);
    expect(offer.className).not.toBe(below);
    expect(button("Mark all reviewed")).toBeTruthy();
    tops["RIGHT:4"] = 400;
    await goTo(/getAccount\(3\)/);
    expect(offer.className).toBe(below);
    // The line that is removed there counts too.
    Object.assign(tops, { "LEFT:4": 740, "RIGHT:5": 760 });
    await goTo(/getAccount\(4\)/);
    expect(offer.className).not.toBe(below);
    // Of a place that does more, the view may draw only the line it goes to.
    Object.assign(tops, { "LEFT:7": 740, "RIGHT:8": 760 });
    await goTo(/getAccount\(7, true\)/);
    expect(offer.className).toBe(below);
  });
});
