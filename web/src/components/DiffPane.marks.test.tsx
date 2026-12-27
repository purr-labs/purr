import { configure } from "@testing-library/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beginNav, navMutate, openRequest } from "../navTransaction.ts";
import { paneApi, paneKey } from "../navRegistry.ts";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { DiffResponse, MarksPayload, SessionPayload, WhitespaceMode } from "@purr/api-types";
import { cleanupGutterDrag, DiffPane, DiffRowsSlice } from "./DiffPane.tsx";
import { FilePane } from "./FilePane.tsx";
import { Toolbar } from "./Toolbar.tsx";
import { useUi } from "../store.ts";
import { diffKey, marksKey, marksPrefix, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { runExplain } from "../ask.ts";
import { endGutterDrag, onWindowPointerMove } from "../lib/gutterDrag.ts";
import { AiReadyContext } from "../queries/ai.ts";
import { aiProviderKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { CLAUDE, fakeAiServer, openedByPurr } from "../test/aiFixtures.ts";
import {
  emptyChurn,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeCommit,
  makeFile,
  makeRangeView,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { batchSetMarks, resetActionLatches } from "../actions.ts";

const testMarksKey = (scope: string, ws?: WhitespaceMode) => {
  const mode = ws ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  return marksKey(fixtureRef, "unbound", scope, mode);
};
import { isInflight, marksWriteKey } from "../lib/inflight.ts";
import { busy } from "../lib/reviewQueue.ts";
import type { SessionWithRanges } from "../lib/scope.ts";

const frame = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  });

const emptyMarks: MarksPayload = {
  base: "base-sha",
  head: "head-sha",
  coverage: {},
  stamp: { epoch: 1, revision: 1 },
  identity: "marks-identity",
  complete: true,
  mode: "shown",
};

const SAMPLE_DIFF: DiffResponse = {
  files: [
    {
      path: "src/widget.ts",
      oldPath: "src/widget.ts",
      oldBlob: null,
      newBlob: null,
      status: "modified",
      binary: false,
      additions: 3,
      deletions: 1,
      displayPath: "src/widget.ts",
      hunks: [
        {
          header: "@@ -1,3 +1,5 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "context line" },
            { type: "del", oldNumber: 2, newNumber: null, text: "-old line" },
            { type: "add", oldNumber: null, newNumber: 2, text: "+new line 2" },
            { type: "add", oldNumber: null, newNumber: 3, text: "+new line 3" },
            { type: "add", oldNumber: null, newNumber: 4, text: "+new line 4" },
          ],
        },
      ],
    },
  ],
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
};

/** A `/marks/batch` fetch response whose scope coverage is `newLines` of src/widget.ts. */
const markBatchResponse = (newLines: number[]) => ({
  ok: true,
  json: () =>
    Promise.resolve({
      base: "base-sha",
      head: "head-sha",
      coverage: { "src/widget.ts": { newLines, oldLines: [] } },
      files: [],
      summary: {
        total: 1,
        reviewed: 0,
        remaining: 1,
        size: { total: 2, reviewed: newLines.length },
        sizeExcludingGenerated: { total: 2, reviewed: newLines.length },
        changedSinceReview: [],
        unplacedReviews: 0,
        carryOver: null,
      },
      views: [],
      transactionId: "tx",
    }),
});

const renderWithMarks = (
  diffData: DiffResponse,
  marks: Partial<MarksPayload> = emptyMarks,
  _view: "unified" | "split" = "unified",
  customSession?: SessionPayload,
  aiReady = false,
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  lastClient = client;
  const session = customSession ?? makeSession();
  const marksPayload: MarksPayload = { ...emptyMarks, ...marks };
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), emptyReview);
  client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  client.setQueryData(testMarksKey("head"), marksPayload);
  client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, marksPayload);
  const sid = session.snapshotId ?? "unbound";
  client.setQueryData(diffKey(fixtureRef, sid, "head", "src/widget.ts", 3, true), diffData);

  // Also seed singleton for actions
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(testMarksKey("head"), marks);
  queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, marks);
  queryClient.setQueryData(diffKey(fixtureRef, sid, "head", "src/widget.ts", 3, true), diffData);

  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>
      <AiReadyContext value={aiReady}>{children}</AiReadyContext>
    </QueryClientProvider>
  );
  return render(<DiffPane />, { wrapper });
};

/** The query client the last `renderWithMarks` rendered with. */
let lastClient: QueryClient | null = null;

/** The diff row carrying attribute selector `key` (e.g. `data-right-key="RIGHT:2"`). */
const rowBy = (key: string): Element | null => document.querySelector(`tr[${key}]`);

/** The hover title on the code cell of the row carrying attribute selector `key`. */
const codeTitle = (key: string): string | null =>
  rowBy(key)?.querySelector("td.code")?.getAttribute("title") ?? null;

/** Renders against the app's one client, which the actions write to. */
const withSharedClient = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

describe("DiffPane marks shading & interactions", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    resetActionLatches();
  });

  afterEach(() => {
    cleanup();
    cleanupGutterDrag();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("shades covered lines with data-reviewed attribute on unified rows", () => {
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: {
        "src/widget.ts": {
          newLines: [2, 3], // lines 2 and 3 covered, line 4 uncovered
          oldLines: [],
        },
      },
    };

    renderWithMarks(SAMPLE_DIFF, marks, "unified");

    const row2 = document.querySelector('tr[data-right-key="RIGHT:2"]');
    const row3 = document.querySelector('tr[data-right-key="RIGHT:3"]');
    const row4 = document.querySelector('tr[data-right-key="RIGHT:4"]');
    const delRow = document.querySelector('tr[data-left-key="LEFT:2"]');

    expect(row2?.getAttribute("data-reviewed")).toBe("true");
    expect(row3?.getAttribute("data-reviewed")).toBe("true");
    expect(row4?.getAttribute("data-reviewed")).toBeNull();
    expect(delRow?.getAttribute("data-reviewed")).toBeNull();
  });

  it("shades covered lines on split rows and cells", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
    });
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: {
        "src/widget.ts": {
          newLines: [2],
          oldLines: [2],
        },
      },
    };

    renderWithMarks(SAMPLE_DIFF, marks, "split");

    const row = document.querySelector('tr[data-left-key="LEFT:2"]');
    expect(row?.getAttribute("data-reviewed")).toBeNull();

    const leftCell = row?.querySelector('td.code[data-side="LEFT"]');
    const rightCell = row?.querySelector('td.code[data-side="RIGHT"]');
    expect(leftCell?.getAttribute("data-reviewed")).toBe("true");
    expect(rightCell?.getAttribute("data-reviewed")).toBe("true");
  });

  it("flags the unified row's LEFT gutter cell as reviewed, on add and del rows alike", () => {
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: { "src/widget.ts": { newLines: [2], oldLines: [2] } },
    };

    renderWithMarks(SAMPLE_DIFF, marks, "unified");

    const gutter = (key: string, side: "LEFT" | "RIGHT") =>
      rowBy(key)?.querySelector(`td.num[data-side="${side}"]`)?.getAttribute("data-reviewed");
    expect(gutter('data-right-key="RIGHT:2"', "LEFT")).toBe("true");
    expect(gutter('data-left-key="LEFT:2"', "LEFT")).toBe("true");
    // One ✓ per row: the RIGHT cell never carries it.
    expect(gutter('data-right-key="RIGHT:2"', "RIGHT")).toBeNull();
    expect(gutter('data-right-key="RIGHT:3"', "LEFT")).toBeNull();
  });

  it("flags each split side's gutter cell as reviewed on its own", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
    });
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: { "src/widget.ts": { newLines: [2], oldLines: [] } },
    };

    renderWithMarks(SAMPLE_DIFF, marks, "split");

    const row = document.querySelector('tr[data-left-key="LEFT:2"]');
    expect(row?.querySelector('td.num[data-side="RIGHT"]')?.getAttribute("data-reviewed")).toBe(
      "true",
    );
    expect(
      row?.querySelector('td.num[data-side="LEFT"]')?.getAttribute("data-reviewed"),
    ).toBeNull();
  });

  it("a wheel on the pane cancels a running navigation command and drops its cursor", async () => {
    renderWithMarks(SAMPLE_DIFF, { base: "base-sha", head: "head-sha", coverage: {} }, "unified");
    const tx = beginNav("step", { record: true, departure: null });
    useUi.setState({
      navCursor: {
        scope: "head",
        panelId: "main",
        path: "src/widget.ts",
        target: { kind: "file" },
      },
    });
    fireEvent.wheel(document.querySelector(".diff")!);
    expect(await tx.done).toBe("cancelled");
    expect(useUi.getState().navCursor).toBeNull();
  });

  it("acknowledges a review-navigation landing once its row is shown, and a file start", async () => {
    renderWithMarks(SAMPLE_DIFF, { base: "base-sha", head: "head-sha", coverage: {} }, "unified");
    const tx = beginNav("step", { record: true, departure: null });
    const { id: lineId, outcome: line } = openRequest(tx, "line");
    act(() => {
      useUi.setState({
        revealRequest: {
          prTab: "t",
          panelId: "main",
          path: "src/widget.ts",
          scroll: "line",
          target: "RIGHT:2",
          token: tx.token,
          id: lineId,
        },
        focusLine: "RIGHT:2",
        flashLine: "RIGHT:2",
      });
    });
    expect(await line).toBe("ok");
    const { id: startId, outcome: start } = openRequest(tx, "file");
    act(() => {
      useUi.setState({
        revealRequest: {
          prTab: "t",
          panelId: "main",
          path: "src/widget.ts",
          scroll: "file-start",
          token: tx.token,
          id: startId,
        },
      });
    });
    expect(await start).toBe("ok");
  });

  it("waits for non-placeholder diff on a context-widening jump and acknowledges repeated jumps to the same line key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    renderWithMarks(SAMPLE_DIFF, { base: "base-sha", head: "head-sha", coverage: {} }, "unified");
    // Full-context fetch in flight (`contextOverride: 100000` unseeded -> placeholder from context=3)
    const tx1 = beginNav("jump", { record: true, departure: null });
    const { id: id1, outcome: out1 } = openRequest(tx1, "line");
    let settled1 = false;
    void out1.then(() => {
      settled1 = true;
    });
    act(() => {
      navMutate(() =>
        useUi.setState({
          contextOverride: 100000,
          focusLine: "RIGHT:2",
          flashLine: "RIGHT:2",
          revealRequest: {
            prTab: "t",
            panelId: "main",
            path: "src/widget.ts",
            scroll: "line",
            target: "RIGHT:2",
            token: tx1.token,
            id: id1,
          },
        }),
      );
    });
    // Must NOT prematurely ack against the context=3 keepPreviousData placeholder!
    await Promise.resolve();
    expect(settled1).toBe(false);

    // Once the full-context diff arrives, the landing acknowledges cleanly.
    act(() => {
      lastClient!.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 100000, true),
        SAMPLE_DIFF,
      );
      lastClient!.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 100000, false),
        SAMPLE_DIFF,
      );
    });
    expect(await out1).toBe("ok");

    // Immediately jumping AGAIN to the exact same `flashLine` ("RIGHT:2") still runs and acks!
    const tx2 = beginNav("jump", { record: true, departure: null });
    const { id: id2, outcome: out2 } = openRequest(tx2, "line");
    act(() => {
      useUi.setState({
        focusLine: "RIGHT:2",
        flashLine: "RIGHT:2",
        revealRequest: {
          prTab: "t",
          panelId: "main",
          path: "src/widget.ts",
          scroll: "line",
          target: "RIGHT:2",
          token: tx2.token,
          id: id2,
        },
      });
    });
    expect(await out2).toBe("ok");
  });

  it("carries out a Back/Forward restore using its provider and acknowledges it once the anchor holds", async () => {
    renderWithMarks(SAMPLE_DIFF, { base: "base-sha", head: "head-sha", coverage: {} }, "unified");
    // The app singleton has no matching diff: this pane must use its provider.
    queryClient.removeQueries({
      queryKey: diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
      exact: true,
    });
    const tx = beginNav("history", { record: false, departure: null });
    const { id: restoredId, outcome: restored } = openRequest(tx, "restore");
    const context = {
      focusLine: null,
      focusedOffsetTop: null,
      focusedInView: false,
      focusedSectionPath: null,
      anchors: [{ key: "RIGHT:2", sectionPath: null, offsetTop: 0 }],
    };
    act(() => {
      useUi.setState({
        restoreIntent: {
          prTab: "t",
          panelId: "main",
          token: tx.token,
          id: restoredId,
          place: {
            kind: "anchored",
            scope: "head",
            panelId: "main",
            dir: null,
            path: "src/widget.ts",
            revs: { left: "base-sha", right: "head-sha" },
            context,
            anchor: { kind: "row", sectionPath: null, key: "RIGHT:2", offsetTop: 0 },
          },
        },
      });
    });
    expect(
      await Promise.race([
        restored,
        new Promise((resolve) => setTimeout(() => resolve("unanswered"), 1000)),
      ]),
    ).toBe("ok");
  });

  it("stops holding a restore once a newer command drops it", async () => {
    // A restore whose anchor never mounts keeps aligning for its whole
    // window; a newer command (`n` after `g`, or a search jump into the same
    // file) drops it, and the pane must let go at once, not pull the next
    // landing back to the saved place.
    renderWithMarks(SAMPLE_DIFF, { base: "base-sha", head: "head-sha", coverage: {} }, "unified");
    const tx = beginNav("history", { record: false, departure: null });
    const { id } = openRequest(tx, "restore");
    const saved = { key: "RIGHT:999", sectionPath: null, offsetTop: 0 };
    act(() => {
      useUi.setState({
        restoreIntent: {
          prTab: "t",
          panelId: "main",
          token: tx.token,
          id,
          place: {
            kind: "anchored",
            scope: "head",
            panelId: "main",
            dir: null,
            path: "src/widget.ts",
            revs: { left: "base-sha", right: "head-sha" },
            context: {
              focusLine: null,
              focusedOffsetTop: null,
              focusedInView: false,
              focusedSectionPath: null,
              anchors: [saved],
            },
            anchor: { kind: "row", sectionPath: null, key: "RIGHT:999", offsetTop: 0 },
          },
        },
      });
    });
    const pane = paneApi(paneKey("main")!)!;
    await vi.waitFor(() => expect(pane.capture?.()?.anchors).toContainEqual(saved));
    act(() => {
      beginNav("step", { record: true, departure: null });
    });
    expect(pane.capture?.()?.anchors ?? []).not.toContainEqual(saved);
  });

  it("does not take a restore whose revisions differ from what it shows", async () => {
    renderWithMarks(SAMPLE_DIFF, { base: "base-sha", head: "head-sha", coverage: {} }, "unified");
    const tx = beginNav("history", { record: false, departure: null });
    const { id: restoredId, outcome: restored } = openRequest(tx, "restore");
    act(() => {
      useUi.setState({
        restoreIntent: {
          prTab: "t",
          panelId: "main",
          token: tx.token,
          id: restoredId,
          place: {
            kind: "anchored",
            scope: "head",
            panelId: "main",
            dir: null,
            path: "src/widget.ts",
            revs: { left: "base-sha", right: "OLD-head" },
            context: {
              focusLine: null,
              focusedOffsetTop: null,
              focusedInView: false,
              focusedSectionPath: null,
              anchors: [{ key: "RIGHT:2", sectionPath: null, offsetTop: 0 }],
            },
            anchor: { kind: "row", sectionPath: null, key: "RIGHT:2", offsetTop: 0 },
          },
        },
      });
    });
    // The pane never takes it: the request is still unanswered.
    const answer = await Promise.race([
      restored,
      new Promise((resolve) => setTimeout(() => resolve("unanswered"), 300)),
    ]);
    expect(answer).toBe("unanswered");
  });

  it("shows how many lines are left in a hunk, in a slot that keeps its box when done", () => {
    const view = renderWithMarks(
      SAMPLE_DIFF,
      {
        base: "base-sha",
        head: "head-sha",
        coverage: { "src/widget.ts": { newLines: [2], oldLines: [] } },
      },
      "unified",
    );
    const slot = document.querySelector<HTMLButtonElement>(".hunk-lead button.hunk-progress")!;
    expect(slot.textContent).toBe("3 left");
    expect(slot.getAttribute("aria-label")).toBe(
      "3 unreviewed lines in this hunk — jump to the first",
    );
    expect(slot.disabled).toBe(false);
    expect(slot.closest(".hunk-lead")!.querySelector("input.hunk-check")).toBeTruthy();
    view.unmount();

    renderWithMarks(
      SAMPLE_DIFF,
      {
        base: "base-sha",
        head: "head-sha",
        coverage: { "src/widget.ts": { newLines: [2, 3, 4], oldLines: [2] } },
      },
      "unified",
    );
    const done = document.querySelector<HTMLButtonElement>("button.hunk-progress")!;
    expect(done.className).toContain("hidden-slot");
    expect(done.disabled).toBe(true);
    expect(done.getAttribute("aria-hidden")).toBe("true");
    expect(done.getAttribute("aria-label")).toBeNull();
  });

  it("explains the lines a hunk changes, or removes, once AI is set up", async () => {
    const [file] = SAMPLE_DIFF.files;
    const [hunk] = file!.hunks;
    const removing: DiffResponse = {
      ...SAMPLE_DIFF,
      files: [
        { ...file!, hunks: [{ ...hunk!, lines: hunk!.lines.filter((l) => l.type !== "add") }] },
      ],
    };
    const button = () => screen.queryByRole("button", { name: "Explain this hunk" });
    renderWithMarks(SAMPLE_DIFF);
    expect(screen.getByRole("checkbox", { name: "Mark hunk reviewed" })).toBeTruthy();
    expect(button()).toBeNull();
    cleanup();
    openedByPurr();
    const server = fakeAiServer();
    for (const [diff, subject] of [
      [SAMPLE_DIFF, { left: { from: 2, to: 2 }, right: { from: 2, to: 4 } }],
      [removing, { left: { from: 2, to: 2 } }],
    ] as const) {
      renderWithMarks(diff, emptyMarks, "unified", makeSession(), true);
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "snap-1" }));
      fireEvent.click(button()!);
      await waitFor(() =>
        expect(server.of("POST", "conversations").at(-1)?.body.subject).toEqual({
          places: [{ path: "src/widget.ts", ...subject, revs: SAMPLE_DIFF.revs }],
          from: "hunk",
        }),
      );
      cleanup();
    }
    localStorage.clear();
  });

  it("explains the lines on screen, by their own versions, while a push's diff loads", async () => {
    openedByPurr();
    const server = fakeAiServer();
    const answer = fetch;
    // The diff of the new versions never comes.
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.includes("/ai/") ? answer(input, init) : new Promise(() => {}),
    );
    renderWithMarks(
      SAMPLE_DIFF,
      emptyMarks,
      "unified",
      makeSession({ snapshotId: "snap-1" }),
      true,
    );
    queryClient.setQueryData(aiProviderKey(), CLAUDE);
    const pushed = makeSession({ snapshotId: "snap-2", head: "new-head" });
    act(() => {
      lastClient!.setQueryData(sessionKey(fixtureRef), pushed);
      queryClient.setQueryData(sessionKey(fixtureRef), pushed);
      const panel = { id: "main", path: "src/widget.ts", dir: null };
      useUi.setState({ focusLine: "RIGHT:3", panels: { panels: [panel], active: "main" } });
    });
    await waitFor(() =>
      expect(
        lastClient!.getQueryState(diffKey(fixtureRef, "snap-2", "head", "src/widget.ts", 3, true))
          ?.fetchStatus,
      ).toBe("fetching"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Explain this hunk" }));
    act(() => runExplain());
    await waitFor(() => expect(server.of("POST", "conversations")).toHaveLength(2));
    for (const { path, body } of server.of("POST", "conversations")) {
      expect(path).toContain("snapshot=snap-2");
      expect(body.subject).toMatchObject({ places: [{ revs: SAMPLE_DIFF.revs }] });
    }
    localStorage.clear();
  });

  it.each(["unified", "split"] as const)(
    "explains selected lines by the versions they were selected in, once a push's diff is there (%s)",
    async (view) => {
      openedByPurr();
      const server = fakeAiServer();
      const answer = fetch;
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
        input.includes("/ai/") ? answer(input, init) : new Promise(() => {}),
      );
      useUi.setState({ view });
      renderWithMarks(SAMPLE_DIFF, emptyMarks, view, makeSession({ snapshotId: "snap-1" }), true);
      queryClient.setQueryData(aiProviderKey(), CLAUDE);
      const cell = (line: number) =>
        document.querySelector<HTMLElement>(`td[data-action-host][data-line-key="RIGHT:${line}"]`)!;
      const { revs } = SAMPLE_DIFF;
      const selected = (anchor: number, head: number) => ({
        path: "src/widget.ts",
        side: "RIGHT",
        anchor,
        head,
        revs,
      });
      // Each way a drag selects: the press, the pointer entering a cell, and moving over one.
      for (const press of [fireEvent.pointerDown, fireEvent.mouseDown]) {
        press(cell(2), { button: 0, buttons: 1 });
        expect(useUi.getState().lineSelection).toEqual(selected(2, 2));
        fireEvent.mouseEnter(cell(3), { buttons: 1 });
        expect(useUi.getState().lineSelection).toEqual(selected(2, 3));
        cleanupGutterDrag();
      }
      fireEvent.pointerOver(cell(3));
      await frame();
      const mark = cell(3).querySelector("button.mark-button")!;
      for (const press of [fireEvent.pointerDown, fireEvent.mouseDown]) {
        press(mark, { button: 0, buttons: 1 });
        expect(useUi.getState().lineSelection).toEqual(selected(3, 3));
        cleanupGutterDrag();
      }
      fireEvent.pointerDown(cell(2), { button: 0, buttons: 1 });
      // jsdom has no layout to find an element in.
      document.elementFromPoint = () => cell(4);
      act(() => onWindowPointerMove(new PointerEvent("pointermove", { buttons: 1 })));
      Reflect.deleteProperty(document, "elementFromPoint");
      endGutterDrag();
      expect(useUi.getState().lineSelection).toEqual(selected(2, 4));

      const pushed = makeSession({ snapshotId: "snap-2", head: "new-head" });
      const newRevs = { left: "base-sha", right: "new-head" };
      act(() => {
        for (const client of [lastClient!, queryClient]) {
          client.setQueryData(diffKey(fixtureRef, "snap-2", "head", "src/widget.ts", 3, true), {
            ...SAMPLE_DIFF,
            revs: newRevs,
          });
          client.setQueryData(sessionKey(fixtureRef), pushed);
        }
      });
      await waitFor(() =>
        expect(cell(2).closest<HTMLElement>("table")!.dataset.revRight).toBe("new-head"),
      );
      act(() => runExplain());
      await waitFor(() => expect(server.of("POST", "conversations")).toHaveLength(1));
      expect(server.of("POST", "conversations")[0]!.body.subject).toEqual({
        places: [{ path: "src/widget.ts", right: { from: 2, to: 4 }, revs }],
      });

      // One made of lines of both versions is of neither, and has to be made again.
      act(() => {
        fireEvent.mouseDown(cell(1), { button: 0, buttons: 1, shiftKey: true });
        endGutterDrag();
        runExplain();
      });
      expect(useUi.getState().lineSelection).toEqual({
        path: "src/widget.ts",
        side: "RIGHT",
        anchor: 2,
        head: 1,
      });
      expect(server.of("POST", "conversations")).toHaveLength(1);
      localStorage.clear();
    },
  );

  it.each(["unified", "split"] as const)(
    "a drag in an excerpt of another file stays in that file (%s)",
    async (view) => {
      resetUi({ pr: fixtureRef, scope: "head", path: "src/widget.ts", booted: true, view });
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
      const revs = { left: "base-sha", right: "head-sha" };
      const slice = (path: string): ReactElement => (
        <DiffRowsSlice
          file={{ ...SAMPLE_DIFF.files[0]!, path, displayPath: path }}
          revs={revs}
          scope="head"
          focusSide="RIGHT"
          focusLine={2}
          fromLine={1}
          toLine={8}
          view={view}
          panelId="rabbit-hole"
        />
      );
      render(
        <QueryClientProvider client={queryClient}>
          {slice("src/other.ts")}
          {slice("src/widget.ts")}
        </QueryClientProvider>,
      );
      const cell = (line: number, path = "src/other.ts") =>
        document.querySelector<HTMLElement>(
          `table[data-path="${path}"] td[data-action-host][data-line-key="RIGHT:${line}"]`,
        )!;
      const moveOver = (over: HTMLElement): void => {
        document.elementFromPoint = () => over;
        act(() => onWindowPointerMove(new PointerEvent("pointermove", { buttons: 1 })));
        Reflect.deleteProperty(document, "elementFromPoint");
      };
      fireEvent.pointerOver(cell(2));
      await frame();
      const starts = [
        () => fireEvent.pointerDown(cell(2), { button: 0, buttons: 1 }),
        () => fireEvent.mouseDown(cell(2), { button: 0, buttons: 1 }),
        () => {
          useUi.setState({
            lineSelection: { path: "src/other.ts", side: "RIGHT", anchor: 2, head: 2, revs },
          });
          fireEvent.mouseEnter(cell(2), { buttons: 1 });
        },
        ...[fireEvent.pointerDown, fireEvent.mouseDown].map((press) => () => {
          press(cell(2).querySelector("button.mark-button")!, { button: 0, buttons: 1 });
        }),
      ];
      for (const start of starts) {
        start();
        moveOver(cell(4));
        const selected = { path: "src/other.ts", side: "RIGHT", anchor: 2, head: 4, revs };
        expect(useUi.getState().lineSelection).toEqual(selected);
        // The rows of another file count its lines, not these.
        moveOver(cell(3, "src/widget.ts"));
        expect(useUi.getState().lineSelection).toEqual(selected);
        fireEvent.mouseEnter(cell(3, "src/widget.ts"), { buttons: 1 });
        expect(useUi.getState().lineSelection).toEqual(selected);
        cleanupGutterDrag();
      }
    },
  );

  it("explains an excerpt's hunk in the scope the excerpt is of, not the one on screen", async () => {
    openedByPurr();
    const server = fakeAiServer();
    const commit = makeCommit({ oid: "c".repeat(40), resolution: "commit-1" });
    const session = makeSession({ snapshotId: "snap-1", commits: [commit] });
    resetUi({ pr: fixtureRef, scope: "head", path: "src/widget.ts", booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    render(
      <QueryClientProvider client={queryClient}>
        <AiReadyContext value>
          <DiffRowsSlice
            file={SAMPLE_DIFF.files[0]!}
            revs={{ left: "base-sha", right: "head-sha" }}
            scope={commit.oid}
            focusSide="RIGHT"
            focusLine={2}
            fromLine={1}
            toLine={8}
            view="unified"
          />
        </AiReadyContext>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Explain this hunk" }));
    await waitFor(() =>
      expect(server.of("POST", "conversations")[0]?.body).toMatchObject({
        scope: commit.oid,
        resolution: "commit-1",
      }),
    );
    localStorage.clear();
  });

  it("moves focus to the hunk checkbox, without scrolling, when the focused slot's hunk is done", async () => {
    renderWithMarks(
      SAMPLE_DIFF,
      {
        base: "base-sha",
        head: "head-sha",
        coverage: { "src/widget.ts": { newLines: [2, 3], oldLines: [2] } },
      },
      "unified",
    );
    const slot = document.querySelector<HTMLButtonElement>("button.hunk-progress")!;
    slot.focus();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const full = {
      base: "base-sha",
      head: "head-sha",
      coverage: { "src/widget.ts": { newLines: [2, 3, 4], oldLines: [2] } },
    };
    act(() => {
      lastClient!.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, full);
    });
    // The query cache notifies on its own tick.
    await waitFor(() =>
      expect(document.querySelector("button.hunk-progress")!.className).toContain("hidden-slot"),
    );
    expect(document.activeElement?.classList.contains("hunk-check")).toBe(true);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    focus.mockRestore();
  });

  it("a reviewed row's hover names every view that reviewed it; an unreviewed row has none", () => {
    const c0 = "0".repeat(40);
    const c1 = "1".repeat(40);
    const base = makeSession();
    const session = makeSession({
      base: c0,
      commits: [{ ...base.commits[0]!, oid: c1 }],
    });
    const marks: MarksPayload = {
      ...emptyMarks,
      base: c0,
      head: c1,
      coverage: {
        "src/widget.ts": {
          newLines: [2, 3],
          oldLines: [2],
          newOwners: [["all", `pair:${c0}..${c1}`], ["all"]],
          oldOwners: [[`pair:${c0}..${c1}`]],
        },
      },
    };

    const diff = { ...SAMPLE_DIFF, revs: { left: c0, right: c1 } };
    renderWithMarks(diff, marks, "unified", session);

    expect(codeTitle('data-right-key="RIGHT:2"')).toBe(
      "Reviewed in All changes and in commit 1111111",
    );
    expect(codeTitle('data-right-key="RIGHT:3"')).toBe("Reviewed in All changes");
    expect(codeTitle('data-left-key="LEFT:2"')).toBe("Reviewed in commit 1111111");
    expect(codeTitle('data-right-key="RIGHT:4"')).toBeNull();
    // The hover sits on the code cell, as in split view, so it never competes
    // with the gutter mark button's own tooltip.
    for (const key of ['data-right-key="RIGHT:2"', 'data-left-key="LEFT:2"']) {
      expect(rowBy(key)?.hasAttribute("title")).toBe(false);
    }
  });

  it("provenance in All changes picks up an owner added in a commit view", async () => {
    const c0 = "0".repeat(40);
    const c1 = "1".repeat(40);
    const base = makeSession();
    const session = makeSession({ base: c0, commits: [{ ...base.commits[0]!, oid: c1 }] });
    const allOnly: MarksPayload = {
      ...emptyMarks,
      base: c0,
      head: c1,
      mode: "hidden",
      coverage: {
        "src/widget.ts": { newLines: [2], oldLines: [], newOwners: [["all"]], oldOwners: [] },
      },
    };
    const withCommit: MarksPayload = {
      ...allOnly,
      mode: "hidden",
      coverage: {
        "src/widget.ts": {
          newLines: [2],
          oldLines: [],
          newOwners: [["all", `pair:${c0}..${c1}`]],
          oldOwners: [],
        },
      },
    };
    // One client for the component and the actions, as in the app.
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    // All changes was loaded earlier, before the commit view's write.
    queryClient.setQueryData(testMarksKey("head"), allOnly);
    queryClient.setQueryData(testMarksKey(c1), { ...allOnly, base: c0, head: c1 });
    const diff = { ...SAMPLE_DIFF, revs: { left: c0, right: c1 } };
    const sid = session.snapshotId ?? "unbound";
    queryClient.setQueryData(diffKey(fixtureRef, sid, "head", "src/widget.ts", 3, true), diff);
    queryClient.setQueryData(diffKey(fixtureRef, sid, c1, "src/widget.ts", 3, true), diff);
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const body = url.includes("/session")
          ? session
          : url.includes("/marks/batch")
            ? {
                ...withCommit,
                files: [],
                summary: session.summary,
                views: [],
                transactionId: "t1",
              }
            : url.includes("/marks")
              ? withCommit
              : {};
        return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
      }),
    );
    resetUi({
      scope: c1,
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    render(<DiffPane />, { wrapper: withSharedClient });

    await act(async () => {
      await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 2, end: 2, on: true }]);
    });
    act(() => {
      useUi.setState({ scope: "head" });
    });

    await waitFor(() =>
      expect(codeTitle('data-right-key="RIGHT:2"')).toBe(
        "Reviewed in All changes and in commit 1111111",
      ),
    );
  });

  it("split cells carry the same provenance hover as unified rows", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
    });
    const c0 = "0".repeat(40);
    const c1 = "1".repeat(40);
    const base = makeSession();
    const session = makeSession({ base: c0, commits: [{ ...base.commits[0]!, oid: c1 }] });
    const marks: MarksPayload = {
      ...emptyMarks,
      base: c0,
      head: c1,
      coverage: {
        "src/widget.ts": {
          newLines: [2],
          oldLines: [2],
          newOwners: [["all"]],
          oldOwners: [["all", `pair:${c0}..${c1}`]],
        },
      },
    };

    const diff = { ...SAMPLE_DIFF, revs: { left: c0, right: c1 } };
    renderWithMarks(diff, marks, "split", session);

    const row = document.querySelector('tr[data-left-key="LEFT:2"]');
    expect(row?.hasAttribute("title")).toBe(false);
    expect(row?.querySelector('td.code[data-side="LEFT"]')?.getAttribute("title")).toBe(
      "Reviewed in All changes and in commit 1111111",
    );
    expect(row?.querySelector('td.code[data-side="RIGHT"]')?.getAttribute("title")).toBe(
      "Reviewed in All changes",
    );
  });

  it("renders hunk header control with indeterminate state when partially covered", () => {
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: {
        "src/widget.ts": {
          newLines: [2],
          oldLines: [],
        },
      },
    };

    renderWithMarks(SAMPLE_DIFF, marks, "unified");

    const hunkCheck = document.querySelector<HTMLInputElement>("input.hunk-check");
    expect(hunkCheck).toBeTruthy();
    expect(hunkCheck?.indeterminate).toBe(true);
    expect(hunkCheck?.checked).toBe(false);
  });

  it("renders hunk header control checked when all changed lines are covered", () => {
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: {
        "src/widget.ts": {
          newLines: [2, 3, 4],
          oldLines: [2],
        },
      },
    };

    renderWithMarks(SAMPLE_DIFF, marks, "unified");

    const hunkCheck = document.querySelector<HTMLInputElement>("input.hunk-check");
    expect(hunkCheck).toBeTruthy();
    expect(hunkCheck?.checked).toBe(true);
    expect(hunkCheck?.indeterminate).toBe(false);
  });

  it("clicking hunk header control toggles all changed lines in the hunk", async () => {
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: {
        "src/widget.ts": {
          newLines: [2],
          oldLines: [],
        },
      },
    };

    let postedBody: any = null;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          postedBody = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "base-sha",
                head: "head-sha",
                coverage: { "src/widget.ts": { newLines: [2, 3, 4], oldLines: [2] } },
                files: [],
                summary: {
                  total: 1,
                  reviewed: 1,
                  remaining: 0,
                  size: { total: 4, reviewed: 4 },
                  sizeExcludingGenerated: { total: 4, reviewed: 4 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                  carryOver: null,
                },
                views: [],
                transactionId: "t1",
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    renderWithMarks(SAMPLE_DIFF, marks, "unified");

    const hunkCheck = document.querySelector<HTMLInputElement>("input.hunk-check")!;
    fireEvent.click(hunkCheck);

    expect(postedBody?.changes).toContainEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      start: 2,
      end: 4,
      on: true,
    });
    expect(postedBody?.changes).toContainEqual({
      path: "src/widget.ts",
      side: "LEFT",
      start: 2,
      end: 2,
      on: true,
    });
  });

  it("a second hunk can be marked while the first hunk's write is still in flight", async () => {
    const twoHunks: DiffResponse = {
      ...SAMPLE_DIFF,
      files: [
        {
          ...SAMPLE_DIFF.files[0]!,
          hunks: [
            {
              header: "@@ -1,2 +1,2 @@",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "context", oldNumber: 1, newNumber: 1, text: "context line" },
                { type: "add", oldNumber: null, newNumber: 2, text: "+first" },
              ],
            },
            {
              header: "@@ -9,2 +10,2 @@",
              oldStart: 9,
              newStart: 10,
              lines: [
                { type: "context", oldNumber: 9, newNumber: 10, text: "context line" },
                { type: "add", oldNumber: null, newNumber: 11, text: "+second" },
              ],
            },
          ],
        },
      ],
    };

    const requests: any[] = [];
    let releaseFirst!: () => void;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
          if (requests.length === 1) {
            return new Promise((resolve) => {
              releaseFirst = () => resolve(markBatchResponse([2]));
            });
          }
          return Promise.resolve(markBatchResponse([2, 11]));
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    renderWithMarks(twoHunks, emptyMarks, "unified");

    const [first, second] = document.querySelectorAll<HTMLInputElement>("input.hunk-check");
    fireEvent.click(first!);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(busy(fixtureRef)).toBe(true);

    // The first write is still in flight: the other hunk must still take the click.
    expect(second!.disabled).toBe(false);
    fireEvent.click(second!);

    releaseFirst();
    await vi.waitFor(() => expect(busy(fixtureRef)).toBe(false));
    expect(requests).toHaveLength(2);
    expect(requests[1]?.changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 11, end: 11, on: true },
    ]);
  });

  it("a checked file renders all lines covered, hunk checked, and mark button sends on: false", async () => {
    // GET marks' real shape for a checked file: the check wrote marks on every
    // changed line, so each one is in `coverage` with its owning view.
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: {
        "src/widget.ts": {
          newLines: [2, 3, 4],
          oldLines: [2],
          newOwners: [["all"], ["all"], ["all"]],
          oldOwners: [["all"]],
        },
      },
    };

    let postedBody: any = null;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          postedBody = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "base-sha",
                head: "head-sha",
                coverage: { "src/widget.ts": { newLines: [3, 4], oldLines: [2] } },
                files: [
                  {
                    path: "src/widget.ts",
                    reviewed: false,
                    headReviewed: false,
                    coverage: { covered: 3, total: 4 },
                    headChanged: true,
                  },
                ],
                summary: {
                  total: 1,
                  reviewed: 0,
                  remaining: 1,
                  size: { total: 4, reviewed: 3 },
                  sizeExcludingGenerated: { total: 4, reviewed: 3 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                  carryOver: null,
                },
                views: [],
                transactionId: "t1",
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const session = makeSession({
      headFiles: [makeFile("src/widget.ts", { reviewed: true, additions: 3, deletions: 1 })],
    });

    renderWithMarks(SAMPLE_DIFF, marks, "unified", session);

    // 1. Hunk checkbox is checked
    const hunkCheck = document.querySelector<HTMLInputElement>("input.hunk-check")!;
    expect(hunkCheck.checked).toBe(true);

    // 2. Click mark button on line 2 -> sends on: false (an unmark)
    const addRow = document.querySelector('tr[data-right-key="RIGHT:2"]')!;
    const host = addRow.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const markBtn = host.querySelector<HTMLButtonElement>("button.mark-button")!;
    fireEvent.click(markBtn);

    expect(postedBody?.changes).toContainEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      start: 2,
      end: 2,
      on: false,
    });
  });

  it("clicking gutter mark button toggles single line and shift-click extends to range", async () => {
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: {
        "src/widget.ts": {
          newLines: [],
          oldLines: [],
        },
      },
    };

    const requests: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "base-sha",
                head: "head-sha",
                coverage: { "src/widget.ts": { newLines: [2], oldLines: [] } },
                files: [],
                summary: {
                  total: 1,
                  reviewed: 0,
                  remaining: 1,
                  size: { total: 4, reviewed: 1 },
                  sizeExcludingGenerated: { total: 4, reviewed: 1 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                  carryOver: null,
                },
                views: [],
                transactionId: "t1",
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    renderWithMarks(SAMPLE_DIFF, marks, "unified");

    // Click mark button on line 2
    const row2 = document.querySelector('tr[data-right-key="RIGHT:2"]')!;
    const host2 = row2.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host2);
    await frame();
    const markBtn2 = host2.querySelector<HTMLButtonElement>("button.mark-button");
    expect(markBtn2).toBeTruthy();
    fireEvent.click(markBtn2!);

    await vi.waitFor(() => expect(isInflight(marksWriteKey(fixtureRef))).toBe(false));
    expect(requests[0]?.changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 2, end: 2, on: true },
    ]);

    // Shift-click mark button on line 4
    const row4 = document.querySelector('tr[data-right-key="RIGHT:4"]')!;
    const host4 = row4.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host4);
    await frame();
    const markBtn4 = host4.querySelector<HTMLButtonElement>("button.mark-button");
    expect(markBtn4).toBeTruthy();
    fireEvent.click(markBtn4!, { shiftKey: true });

    await vi.waitFor(() => expect(isInflight(marksWriteKey(fixtureRef))).toBe(false));
    expect(requests[1]?.changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 2, end: 4, on: true },
    ]);
  });

  it("mark button has comment-button class, is absent on context lines, and honors active lineSelection", async () => {
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: {},
    };

    const requests: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "base-sha",
                head: "head-sha",
                coverage: { "src/widget.ts": { newLines: [2, 3], oldLines: [] } },
                files: [],
                summary: {
                  total: 1,
                  reviewed: 0,
                  remaining: 1,
                  size: { total: 4, reviewed: 2 },
                  sizeExcludingGenerated: { total: 4, reviewed: 2 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                  carryOver: null,
                },
                views: [],
                transactionId: "t1",
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    renderWithMarks(SAMPLE_DIFF, marks, "unified");

    // 1. Mark button on added line has comment-button class
    const addRow = document.querySelector('tr[data-right-key="RIGHT:2"]')!;
    const host = addRow.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const markBtn = host.querySelector<HTMLButtonElement>("button.mark-button");
    expect(markBtn).toBeTruthy();
    expect(markBtn?.classList.contains("comment-button")).toBe(true);

    // 2. Context line does not render mark button
    const ctxRow = document.querySelector('tr[data-right-key="RIGHT:1"]')!;
    const ctxHost = ctxRow.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(ctxHost);
    await frame();
    expect(ctxHost.querySelector("button.mark-button")).toBeNull();

    // 3. Set lineSelection to lines 2..3 and click mark button
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      lineSelection: { path: "src/widget.ts", side: "RIGHT", anchor: 2, head: 3 },
    });

    fireEvent.pointerOver(host);
    await frame();
    const freshMarkBtn = host.querySelector<HTMLButtonElement>("button.mark-button")!;
    fireEvent.click(freshMarkBtn);
    await vi.waitFor(() => expect(isInflight(marksWriteKey(fixtureRef))).toBe(false));
    expect(requests[0]?.changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 2, end: 3, on: true },
    ]);
  });

  it("dragging the mark button across lines marks the dragged range as reviewed without opening composer", async () => {
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: {},
    };

    const requests: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "base-sha",
                head: "head-sha",
                coverage: { "src/widget.ts": { newLines: [2, 3, 4], oldLines: [] } },
                files: [],
                summary: {
                  total: 1,
                  reviewed: 0,
                  remaining: 1,
                  size: { total: 4, reviewed: 3 },
                  sizeExcludingGenerated: { total: 4, reviewed: 3 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                  carryOver: null,
                },
                views: [],
                transactionId: "t1",
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    renderWithMarks(SAMPLE_DIFF, marks, "unified");

    // 1. Mouse down on line 2 mark button
    expect(document.documentElement.dataset.gutterDragging).toBeUndefined();
    const row2 = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:2"]')!;
    const host2 = row2.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host2);
    await frame();
    const markBtn2 = host2.querySelector<HTMLButtonElement>("button.mark-button");
    expect(markBtn2).toBeTruthy();
    fireEvent.mouseDown(markBtn2!, { button: 0, buttons: 1 });
    // Still not dragging until cursor moves to another line
    expect(document.documentElement.dataset.gutterDragging).toBeUndefined();

    // 2. Drag to line 3 then line 4 (suppresses line actions during drag)
    const row3 = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:3"]');
    const row4 = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:4"]');
    expect(row2).toBeTruthy();
    expect(row3).toBeTruthy();
    expect(row4).toBeTruthy();
    fireEvent.mouseEnter(row3!, { buttons: 1 });
    expect(document.documentElement.dataset.gutterDragging).toBe("true");
    fireEvent.mouseEnter(row4!, { buttons: 1 });
    expect(document.documentElement.dataset.gutterDragging).toBe("true");

    // 3. Mouse up on row 4 (drag ends; line actions restored cleanly)
    fireEvent.mouseUp(row4!, { button: 0, buttons: 0 });
    expect(document.documentElement.dataset.gutterDragging).toBeUndefined();

    await vi.waitFor(() => expect(isInflight(marksWriteKey(fixtureRef))).toBe(false));
    expect(requests[0]?.changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 2, end: 4, on: true },
    ]);

    // Composer must NOT be open!
    expect(useUi.getState().composer).toBeNull();
  });

  it("the hover strip on a covered line shows it covered, and a drag started there unmarks", async () => {
    const marks: MarksPayload = {
      ...emptyMarks,
      base: "base-sha",
      head: "head-sha",
      coverage: { "src/widget.ts": { newLines: [2, 3, 4], oldLines: [] } },
    };
    const requests: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
          return Promise.resolve(markBatchResponse([]));
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );
    renderWithMarks(SAMPLE_DIFF, marks, "unified");

    const row2 = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:2"]')!;
    const host2 = row2.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host2);
    await frame();
    const markBtn = host2.querySelector<HTMLButtonElement>("button.mark-button")!;
    expect(markBtn.classList.contains("covered")).toBe(true);
    expect(markBtn.getAttribute("aria-label")).toBe("Unmark line reviewed");

    fireEvent.mouseDown(markBtn, { button: 0, buttons: 1 });
    fireEvent.mouseEnter(document.querySelector('tr[data-right-key="RIGHT:3"]')!, { buttons: 1 });
    const row4 = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:4"]')!;
    fireEvent.mouseEnter(row4, { buttons: 1 });
    fireEvent.mouseUp(row4, { button: 0, buttons: 0 });
    await vi.waitFor(() => expect(isInflight(marksWriteKey(fixtureRef))).toBe(false));
    expect(requests[0]?.changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 2, end: 4, on: false },
    ]);
  });

  it("renamed file: the LEFT gutter mark and the hunk toggle write under the current path", async () => {
    const renamedDiff: DiffResponse = {
      files: [
        {
          path: "src/new-widget.ts",
          oldPath: "src/old-widget.ts",
          oldBlob: null,
          newBlob: null,
          status: "renamed",
          binary: false,
          additions: 1,
          deletions: 1,
          displayPath: "src/new-widget.ts",
          hunks: [
            {
              header: "@@ -1,1 +1,1 @@",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "del", oldNumber: 1, newNumber: null, text: "-old line" },
                { type: "add", oldNumber: null, newNumber: 1, text: "+new line" },
              ],
            },
          ],
        },
      ],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
    };

    const requests: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "base-sha",
                head: "head-sha",
                coverage: { "src/new-widget.ts": { newLines: [1], oldLines: [1] } },
                files: [],
                summary: {
                  total: 1,
                  reviewed: 1,
                  remaining: 0,
                  size: { total: 2, reviewed: 2 },
                  sizeExcludingGenerated: { total: 2, reviewed: 2 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                  carryOver: null,
                },
                views: [],
                transactionId: "t1",
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    resetUi({
      scope: "head",
      path: "src/new-widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });

    // One client, as in the app: the table shows what the writes return, and
    // every write acts on what the table shows.
    const client = queryClient;
    const session = makeSession();
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey("head"), emptyMarks);
    client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
    client.setQueryData(
      diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", "src/new-widget.ts", 3, true),
      renamedDiff,
    );

    const wrapper = withSharedClient;
    render(<DiffPane />, { wrapper });

    // 1. Click LEFT mark button (on del line 1)
    const delRow = document.querySelector('tr[data-left-key="LEFT:1"]')!;
    const delHost = delRow.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(delHost);
    await frame();
    const delMarkBtn = delHost.querySelector<HTMLButtonElement>("button.mark-button");
    expect(delMarkBtn).toBeTruthy();
    fireEvent.click(delMarkBtn!);

    await vi.waitFor(() => expect(busy(fixtureRef)).toBe(false));
    await frame();
    expect(requests[0]?.changes).toEqual([
      { path: "src/new-widget.ts", side: "LEFT", start: 1, end: 1, on: true },
    ]);

    // 2. Click hunk toggle
    const hunkCheck = document.querySelector<HTMLInputElement>("input.hunk-check")!;
    fireEvent.click(hunkCheck);

    await vi.waitFor(() => expect(busy(fixtureRef)).toBe(false));
    expect(requests[1]?.changes).toContainEqual({
      path: "src/new-widget.ts",
      side: "RIGHT",
      start: 1,
      end: 1,
      on: false,
    });
    expect(requests[1]?.changes).toContainEqual({
      path: "src/new-widget.ts",
      side: "LEFT",
      start: 1,
      end: 1,
      on: false,
    });

    // 3. When line 1 is marked, clicking LEFT mark button unmarks it (sends on: false)
    client.setQueryData(testMarksKey("head"), {
      base: session.base,
      head: session.head,
      coverage: {
        "src/new-widget.ts": { newLines: [], oldLines: [1] },
      },
    });
    queryClient.setQueryData(testMarksKey("head"), {
      base: session.base,
      head: session.head,
      coverage: {
        "src/new-widget.ts": { newLines: [], oldLines: [1] },
      },
    });

    fireEvent.pointerOver(delHost);
    await frame();
    const freshDelBtn = delHost.querySelector("button.mark-button");
    expect(freshDelBtn).toBeTruthy();
    fireEvent.click(freshDelBtn!);
    await vi.waitFor(() => expect(isInflight(marksWriteKey(fixtureRef))).toBe(false));
    expect(requests[requests.length - 1]?.changes).toEqual([
      { path: "src/new-widget.ts", side: "LEFT", start: 1, end: 1, on: false },
    ]);
  });

  it("does not paint file fully covered in range scope when file is only reviewed at head", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const session = makeSession();
    // Head file is marked reviewed
    session.headFiles[0]!.reviewed = true;
    // But in range scope c1..c2, the range view has reviewed: false
    const rangeScope = "c1oid..c2oid";
    (session as SessionWithRanges).ranges = {
      [rangeScope]: makeRangeView({
        from: "c1oid",
        to: "c2oid",
        left: "fake-left",
        baseline: "exact" as const,
        resolution: "fixture-exact",
        churn: emptyChurn,
        files: [{ ...session.headFiles[0]!, reviewed: false }],
      }),
    };

    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey(rangeScope), emptyMarks);
    client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
    client.setQueryData(
      diffKey(fixtureRef, session.snapshotId ?? "unbound", rangeScope, "src/widget.ts", 3, true),
      SAMPLE_DIFF,
    );

    resetUi({ scope: rangeScope, path: "src/widget.ts", booted: true });

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });

    // Lines in range scope should NOT have data-reviewed="true"
    const reviewedLines = document.querySelectorAll('tr[data-reviewed="true"]');
    expect(reviewedLines.length).toBe(0);
  });
});

describe("FilePane checkbox indeterminate state", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts", booted: true });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it("renders indeterminate file checkbox when file has partial coverage and no approval", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const session = makeSession({
      headFiles: [
        makeFile("src/widget.ts", {
          reviewed: false,
          coverage: { covered: 2, total: 4 },
        }),
      ],
    });
    client.setQueryData(sessionKey(fixtureRef), session);

    render(
      <QueryClientProvider client={client}>
        <FilePane />
      </QueryClientProvider>,
    );

    const check = document.querySelector<HTMLInputElement>("input[data-file-check]");
    expect(check).toBeTruthy();
    expect(check?.indeterminate).toBe(true);
    expect(check?.checked).toBe(false);
  });
});

describe("Toolbar changed-since-review chip", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts", booted: true });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it("shows the summary's unplaced reviews on the notice chip and hides at 0", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const session = makeSession();
    client.setQueryData(sessionKey(fixtureRef), {
      ...session,
      summary: { ...session.summary, unplacedReviews: 3 },
    });

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <Toolbar />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("button", { name: "3 unplaced reviews" })).toBeTruthy();

    client.setQueryData(sessionKey(fixtureRef), {
      ...session,
      summary: { ...session.summary, unplacedReviews: 0 },
    });

    rerender(
      <QueryClientProvider client={client}>
        <Toolbar />
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("button", { name: /unplaced review/ })).toBeNull();
  });
});

describe("review state on rows follows rows revisions (refresh window & writes)", () => {
  const revsA = { base: "base-A", head: "head-A" };
  const revsB = { left: "base-B", right: "head-B" };

  const diffB: DiffResponse = {
    ...SAMPLE_DIFF,
    revs: revsB,
  };

  const marksA: MarksPayload = {
    ...emptyMarks,
    base: revsA.base,
    head: revsA.head,
    coverage: {
      "src/widget.ts": {
        newLines: [2, 3],
        oldLines: [],
      },
    },
  };

  const marksB: MarksPayload = {
    ...emptyMarks,
    base: revsB.left,
    head: revsB.right,
    coverage: {
      "src/widget.ts": {
        newLines: [2, 3],
        oldLines: [],
      },
    },
  };

  beforeEach(() => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    resetActionLatches();
  });

  afterEach(() => {
    cleanup();
    cleanupGutterDrag();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("refresh window: renders unreviewed when diff is at revs B and marks are at revs A; shows coverage once marks B land, including hover strip", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const session = makeSession();
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey("head"), marksA);
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diffB);

    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(testMarksKey("head"), marksA);
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
      diffB,
    );

    render(
      <QueryClientProvider client={client}>
        <DiffPane />
      </QueryClientProvider>,
    );

    // 1. While marks are for revs A, rows must NOT be tinted
    const row2 = document.querySelector('tr[data-right-key="RIGHT:2"]');
    const row3 = document.querySelector('tr[data-right-key="RIGHT:3"]');
    expect(row2?.getAttribute("data-reviewed")).toBeNull();
    expect(row3?.getAttribute("data-reviewed")).toBeNull();

    // Hunk checkbox must be unchecked
    const hunkCheck = document.querySelector<HTMLInputElement>("input.hunk-check");
    expect(hunkCheck?.checked).toBe(false);
    expect(hunkCheck?.indeterminate).toBe(false);

    // Hover strip must also show unreviewed state (the registry is gated)
    const host2 = row2!.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host2);
    await frame();
    const markBtn2 = host2.querySelector<HTMLButtonElement>("button.mark-button");
    expect(markBtn2?.classList.contains("covered")).toBe(false);
    expect(markBtn2?.getAttribute("aria-label")).toBe("Mark line reviewed");

    // 2. Marks payload for revs B lands
    act(() => {
      client.setQueryData(testMarksKey("head"), marksB);
      queryClient.setQueryData(testMarksKey("head"), marksB);
    });

    // Coverage now shows on rows
    await waitFor(() => {
      expect(row2?.getAttribute("data-reviewed")).toBe("true");
      expect(row3?.getAttribute("data-reviewed")).toBe("true");
    });
    expect(hunkCheck?.checked).toBe(false);
    expect(hunkCheck?.indeterminate).toBe(true);

    // Hover strip now shows covered state
    expect(markBtn2?.classList.contains("covered")).toBe(true);
    expect(markBtn2?.getAttribute("aria-label")).toBe("Unmark line reviewed");
  });

  it("hunk checkbox click while marks are for A sends expectedBase/expectedHead = rows revs B", async () => {
    const requests: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "base-B",
                head: "head-B",
                coverage: { "src/widget.ts": { newLines: [2], oldLines: [] } },
                files: [],
                summary: {
                  total: 1,
                  reviewed: 0,
                  remaining: 1,
                  size: { total: 3, reviewed: 1 },
                  sizeExcludingGenerated: { total: 3, reviewed: 1 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                },
                views: [],
                transactionId: "t1",
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const session = makeSession();
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey("head"), marksA);
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diffB);

    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(testMarksKey("head"), marksA);
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
      diffB,
    );

    render(
      <QueryClientProvider client={client}>
        <DiffPane />
      </QueryClientProvider>,
    );

    // 1. Click hunk checkbox
    const hunkCheck = document.querySelector<HTMLInputElement>("input.hunk-check")!;
    fireEvent.click(hunkCheck);

    await waitFor(() => expect(requests.length).toBe(1));
    expect(requests[0].expectedBase).toBe("base-B");
    expect(requests[0].expectedHead).toBe("head-B");
    expect(requests[0].changes).toContainEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      start: 2,
      end: 4,
      on: true,
    });
  });

  it("line-gutter click while marks are for A sends expectedBase/expectedHead = rows revs B", async () => {
    const requests: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "base-B",
                head: "head-B",
                coverage: { "src/widget.ts": { newLines: [2], oldLines: [] } },
                files: [],
                summary: {
                  total: 1,
                  reviewed: 0,
                  remaining: 1,
                  size: { total: 3, reviewed: 1 },
                  sizeExcludingGenerated: { total: 3, reviewed: 1 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                },
                views: [],
                transactionId: "t1",
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const session = makeSession();
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey("head"), marksA);
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diffB);

    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(testMarksKey("head"), marksA);
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
      diffB,
    );

    render(
      <QueryClientProvider client={client}>
        <DiffPane />
      </QueryClientProvider>,
    );

    const row2 = document.querySelector('tr[data-right-key="RIGHT:2"]')!;
    const host2 = row2.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host2);
    await frame();
    const markBtn2 = host2.querySelector<HTMLButtonElement>("button.mark-button")!;
    fireEvent.click(markBtn2);

    await waitFor(() => expect(requests.length).toBe(1));
    expect(requests[0].expectedBase).toBe("base-B");
    expect(requests[0].expectedHead).toBe("head-B");
    expect(requests[0].changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 2, end: 2, on: true },
    ]);
  });

  it("gutter drag while marks are for A sends expectedBase/expectedHead = rows revs B", async () => {
    const requests: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                base: "base-B",
                head: "head-B",
                coverage: { "src/widget.ts": { newLines: [2, 3, 4], oldLines: [] } },
                files: [],
                summary: {
                  total: 1,
                  reviewed: 0,
                  remaining: 1,
                  size: { total: 3, reviewed: 3 },
                  sizeExcludingGenerated: { total: 3, reviewed: 3 },
                  changedSinceReview: [],
                  unplacedReviews: 0,
                },
                views: [],
                transactionId: "t1",
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const session = makeSession();
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey("head"), marksA);
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diffB);

    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(testMarksKey("head"), marksA);
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
      diffB,
    );

    render(
      <QueryClientProvider client={client}>
        <DiffPane />
      </QueryClientProvider>,
    );

    const row2 = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:2"]')!;
    const host2 = row2.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host2);
    await frame();
    const markBtn2 = host2.querySelector<HTMLButtonElement>("button.mark-button")!;

    // Start drag on line 2
    fireEvent.mouseDown(markBtn2, { button: 0, buttons: 1 });
    const row3 = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:3"]')!;
    const row4 = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:4"]')!;
    fireEvent.mouseEnter(row3, { buttons: 1 });
    fireEvent.mouseEnter(row4, { buttons: 1 });
    fireEvent.mouseUp(row4, { button: 0, buttons: 0 });

    await waitFor(() => expect(requests.length).toBe(1));
    expect(requests[0].expectedBase).toBe("base-B");
    expect(requests[0].expectedHead).toBe("head-B");
    expect(requests[0].changes).toEqual([
      { path: "src/widget.ts", side: "RIGHT", start: 2, end: 4, on: true },
    ]);
  });
});

// Transient query failures settle after the native quick retries.
configure({ asyncUtilTimeout: 9000 });
vi.setConfig({ testTimeout: 15000 });
