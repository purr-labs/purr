import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffHunk, SameEditPlace, SameEditsPayload } from "@purr/api-types";

import {
  bulkSetReviewed,
  setRangeReviewed,
  setReviewed,
  toggleCurrentHunkReviewed,
  toggleReviewed,
  undoLastReview,
} from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { publishReviewModel } from "../lib/reviewModels.ts";
import type { Coverage } from "../lib/reviewProgress.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { fixtureRef, makeFile, makeSession, resetUi, seedSession } from "../test/fixtures.tsx";
import { SameEditOffer } from "./SameEditOffer.tsx";
import { Toast } from "./Toast.tsx";

const PATH = "src/widget.ts";
const { summary } = makeSession();

const place = (
  path: string,
  line: number,
  now = `getAccount(${String(line)});`,
): SameEditPlace => ({
  path,
  before: { start: line, end: line },
  after: { start: line + 1, end: line + 1 },
  was: `getUser(${String(line)});`,
  now,
});

const PLACES = [place("src/a.ts", 3), place("src/a.ts", 9), place("src/b.ts", 4), place(PATH, 40)];
const NEAR = [place("src/c.ts", 7, "getAccount(7, true);")];

const answerOf = (overrides: Partial<SameEditsPayload> = {}): SameEditsPayload => ({
  revs: { left: "left-oid", right: "right-oid" },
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

/** A server that answers `same-edits` with `next()`, and every write with the next revision. */
const serve = (next: () => SameEditsPayload | Promise<SameEditsPayload>): void => {
  let at = 1;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({
        url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const body = url.includes("/same-edits")
        ? await next()
        : init?.method === "POST"
          ? written(++at)
          : {};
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
const showTable = (coverage: Partial<Coverage> = {}): void => {
  withdrawTable = publishReviewModel(undefined, {
    path: PATH,
    scope: "head",
    revs: { left: "base-sha", right: "head-sha" },
    hunks: [HUNK],
    coverage: {
      state: "ready",
      coverage: { coveredNew: new Set(), coveredOld: new Set(), ...coverage },
    },
    titlesNew: new Map(),
    titlesOld: new Map(),
  });
};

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

describe("SameEditOffer", () => {
  beforeEach(() => {
    requests = [];
    resetUi({ path: PATH, scope: "head" });
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        snapshotId: "snap-1",
        headFiles: [makeFile(PATH), makeFile("src/a.ts"), makeFile("src/b.ts")],
      }),
    );
    serve(answerOf);
    render(
      <QueryClientProvider client={queryClient}>
        <SameEditOffer />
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
      expectedBase: "left-oid",
      expectedHead: "right-oid",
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
  ])("goes away for good on %s", async (_, move) => {
    act(toggleReviewed);
    await offered();
    act(move);
    await waitFor(() => expect(panel()).toBeNull());
    await waitFor(() => expect(useUi.getState().sameEditOffer).toBeNull());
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
    expect(useUi.getState().sameEditOffer).toBeNull();
  });

  it("goes with the mark an Undo takes back", async () => {
    act(toggleReviewed);
    await offered();
    await act(() => undoLastReview());
    await waitFor(() => expect(panel()).toBeNull());
  });

  it("keeps an offer through a mark that makes none, with what is left of it", async () => {
    act(toggleReviewed);
    await offered();
    fireEvent.click(button("Look"));
    serve(() => answerOf({ same: PLACES.slice(0, 1) }));
    await act(() => setReviewed("src/b.ts", true));
    expect(
      await screen.findByText("The same change, and nothing else, is in 1 other place"),
    ).toBeTruthy();
    // The list stays open: the reader goes through it, one mark after the other.
    expect(screen.getByRole("region", { name: "The same change" })).toBeTruthy();

    serve(() => answerOf({ same: [] }));
    await act(() => setReviewed("src/a.ts", true));
    await waitFor(() => expect(panel()).toBeNull());
  });

  it("shows a long list part by part", async () => {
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
});
