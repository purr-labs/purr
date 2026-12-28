import { configure as configureTestingLibrary } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, Profiler, type ReactElement, type ReactNode } from "react";
import type {
  BlobPayload,
  DiffResponse,
  RemovalItem,
  ReviewPayload,
  SessionPayload,
} from "@purr/api-types";

import { moveFile, pickFile, toggleFolderView } from "../actions.ts";
import { panelAnchors, SECTION_HEAD_ATTRIBUTE, type PanelLayout } from "../lib/panels.ts";
import { beginNav, openRequest, resetNav } from "../navTransaction.ts";
import type { SessionWithRanges } from "../lib/scope.ts";
import { goneKey } from "../lib/gonePath.ts";
import { diffBodyHeight } from "../lib/sectionEstimate.ts";
import { runLineComment, runLineNote } from "../lib/commandPalette.ts";
import { MIN_SECTION_HEIGHT, ROW_HEIGHT } from "../lib/sectionVirtualizer.ts";
import {
  checkAnnotationsKey,
  diffKey,
  diffShapeQuery,
  marksKey,
  marksPrefix,
  movesKey,
  notesKey,
  prBlobQuery,
  prefetchDiffs,
  reviewKey,
  sessionQuery,
  SessionContext,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { disposeFindController, findController } from "../lib/findController.ts";
import {
  emptyAnnotations,
  emptyChurn,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeComment,
  makeFile,
  makeFileThread,
  makeRangeView,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { openSplitPanel, setActivePanel, toggleShowRemoved, useUi } from "../store.ts";
import { DiffPane, openComposer } from "./DiffPane.tsx";
import { FolderDiff } from "./FolderDiff.tsx";
import { iconText } from "../test/iconText.ts";

const testMarksKey = (scope: string) => marksKey(fixtureRef, "unbound", scope, "shown");

const keeperCalls = vi.hoisted(() => ({
  revealInPane: vi.fn(),
}));

vi.mock("../lib/placeKeeper.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/placeKeeper.ts")>();
  return {
    ...actual,
    createPlaceKeeper: (options: Parameters<typeof actual.createPlaceKeeper>[0]) => {
      const keeper = actual.createPlaceKeeper(options);
      return {
        ...keeper,
        revealInPane: (element: Element, revealOptions?: ScrollIntoViewOptions) => {
          keeperCalls.revealInPane(element, revealOptions);
          keeper.revealInPane(element, revealOptions);
        },
      };
    },
  };
});

/** `queries.ts`'s `prKey` isn't exported; the diff query key mirrors it directly. */
const prKey = "octo/purr#7";

/** A small parsed diff for `path`: one del (4), one context (5/7), one add (8). */
const smallDiff = (path: string) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      displayPath: path,
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 4,
          newStart: 6,
          lines: [
            { type: "del", oldNumber: 4, newNumber: null, text: `gone in ${path}` },
            { type: "context", oldNumber: 5, newNumber: 7, text: `unchanged in ${path}` },
            { type: "add", oldNumber: null, newNumber: 8, text: `fresh in ${path}` },
          ],
        },
      ],
    },
  ],
});

// Four files under src/: two small ones, a huge one (whose ESTIMATED height
// pushes everything after it far beyond viewport + overscan), and a tail file
// that must therefore stay a placeholder.
const folderSession = (): SessionPayload =>
  makeSession({
    headFiles: [
      makeFile("src/widget.ts", { additions: 1, deletions: 1 }),
      makeFile("src/other.ts", { additions: 1, deletions: 1 }),
      makeFile("src/huge.ts", { additions: 5000, deletions: 0 }),
      makeFile("src/tail.ts", { additions: 1, deletions: 1 }),
      makeFile("README.md", { additions: 1, deletions: 0 }),
    ],
  });

/** `lines` reviewed lines gone from above `line` of the new file. */
const removalAt = (id: string, line: number, lines = 1): RemovalItem => ({
  id,
  version: `${id}-v1`,
  kind: "removed",
  count: lines,
  left: lines,
  done: [],
  firstLine: `${id} says 1`,
  placements: [
    {
      key: `RIGHT:${line}`,
      above: { side: "RIGHT", line },
      headLine: line,
      owner: null,
      look: [],
      onChanged: false,
      done: [],
      left: lines,
    },
  ],
});

/** A reviewed line that changed line `line` of the new file replaced. */
const rewriteOf = (line: number): RemovalItem => {
  const item = removalAt(`was-${line}`, line);
  return {
    ...item,
    kind: "rewritten",
    placements: item.placements.map((place) => ({
      ...place,
      owner: { side: "RIGHT", line },
      look: [[line, line]],
      onChanged: true,
    })),
  };
};

/** The folder's session, with what a later push took from its files. */
const sessionWithRemovals = (removed: Record<string, RemovalItem[]>): SessionPayload => {
  const session = folderSession();
  return {
    ...session,
    summary: {
      ...session.summary,
      changedSinceReview: Object.entries(removed).map(([path, items]) => ({
        path,
        headPath: path,
        status: "changed",
        lines: items.reduce((sum, item) => sum + item.left, 0),
        groups: [],
        fileId: `base:${path}`,
        items,
      })),
    },
  };
};

const seedDiff = (path: string): void => {
  const diff = smallDiff(path);
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, true), diff);
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, false), diff);
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

interface CustomFolderOptions {
  files: string[];
  deepMatch?: { path: string; row: number };
}

const renderFolder = (
  reviewOrCustom: ReviewPayload | CustomFolderOptions = emptyReview,
  onCommit?: () => void,
): void => {
  if ("files" in reviewOrCustom) {
    const { files, deepMatch } = reviewOrCustom;
    const session = makeSession({
      headFiles: files.map((p) =>
        makeFile(p, {
          additions: deepMatch?.path === p ? 150 : p === "src/f1.ts" ? 5000 : 2,
          deletions: 0,
        }),
      ),
    });
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
      base: session.base,
      head: session.head,
      moves: [],
      limited: false,
      skippedFiles: 0,
      skippedPaths: [],
    });
    queryClient.setQueryData(testMarksKey("head"), emptyMarks);
    queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
    queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);

    for (const p of files) {
      if (deepMatch && deepMatch.path === p) {
        const lines = Array.from({ length: 150 }, (_, i) => ({
          type: "add" as const,
          oldNumber: null,
          newNumber: i + 1,
          text: i + 1 === deepMatch.row ? "needle-deep" : `line ${i + 1}`,
        }));
        const diff = {
          revs: { left: "base-sha", right: "head-sha" },
          whitespaceOnly: false,
          files: [
            {
              oldPath: p,
              path: p,
              displayPath: p,
              status: "modified",
              binary: false,
              additions: lines.length,
              deletions: 0,
              hunks: [{ header: "", oldStart: 0, newStart: 1, lines }],
            },
          ],
        };
        queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", p, 3, true), diff);
        queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", p, 3, false), diff);
      } else {
        seedDiff(p);
      }
    }
    resetUi({
      pr: fixtureRef,
      dir: "",
      path: files[0]!,
      booted: true,
      scope: "head",
      loadedLargeDiffs: new Set(["src/f1.ts"]),
      panels: {
        active: "main",
        panels: [{ id: "main", path: files[0]!, dir: "" }],
      },
    });
    render(<DiffPane panelId="main" />, { wrapper });
    return;
  }
  const review = reviewOrCustom;
  const session = folderSession();
  seedSession(queryClient, fixtureRef, session);
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
    base: session.base,
    head: session.head,
    moves: [],
    limited: false,
    skippedFiles: 0,
    skippedPaths: [],
  });
  queryClient.setQueryData(testMarksKey("head"), emptyMarks);
  queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
  queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);
  // Near sections' diffs; src/tail.ts is deliberately NOT seeded — if it were
  // mounted (or fetched) the fetch spy would trip.
  seedDiff("src/widget.ts");
  seedDiff("src/other.ts");
  seedDiff("src/huge.ts");
  render(
    onCommit ? (
      <Profiler id="folder" onRender={onCommit}>
        <DiffPane />
      </Profiler>
    ) : (
      <DiffPane />
    ),
    { wrapper },
  );
};

/** A section's body at this moment: its real rows, its loading placeholder, or not mounted. */
const bodyOf = (path: string): "rows" | "loading" | "none" => {
  const section = document.querySelector(`[data-section-path="${path}"]`);
  if (section?.querySelector("td.code")) return "rows";
  if (section?.querySelector(".file-section-loading")) return "loading";
  return "none";
};

/** A split-view table's own resizable left code column. */
const codeCol = (table: HTMLTableElement): HTMLElement =>
  table.querySelector<HTMLElement>("colgroup col:nth-child(2)")!;

/** The pane's stored anchor capture. `panelAnchors` is keyed
 * `<prTabKey>|<panelId>` and these suites run a single pane. */
const anchorFor = (): { focusLine: string | null } | undefined => [...panelAnchors.values()][0];

const sectionFor = (path: string): HTMLElement => {
  const section = document.querySelector<HTMLElement>(`[data-section-path="${path}"]`);
  expect(section, path).toBeTruthy();
  return section!;
};

// Transient failures settle after the production quick-retry window.
configureTestingLibrary({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

describe("FolderDiff", () => {
  beforeEach(() => {
    resetUi({
      pr: fixtureRef,
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      // src/huge.ts is above the large-diff collapse threshold; these tests
      // rely on its ESTIMATED height pushing later sections out of the near
      // set, so it must count as already loaded (not gated to a 48px bar).
      loadedLargeDiffs: new Set(["src/huge.ts"]),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
    disposeFindController("main");
  });

  /**
   * Clicking a gutter number sets `focusLine` and fires no scroll event, so the
   * anchor capture taken on the previous scroll knows nothing about it.
   * Everything that later holds the reader's place reads that capture — the
   * context-cycle path and the sidebar/inspector path both do — so a stale one
   * meant falling back to preserving the topmost visible ROW instead of the
   * clicked line. At a wider context the rows in between expand, and the line
   * the user had just clicked ended up ~1000-3500px away. The pane therefore
   * re-captures whenever the focused line changes.
   */
  /**
   * A content-height change on its own must never move the reader.
   *
   * In folder view, scrolling IS a height change: the near-set observer mounts
   * and unmounts sections as they cross the viewport. An earlier version armed
   * a scroll correction from that observer unconditionally, so a fast scroll
   * fed itself — height changes, a correction writes `scrollTop` back toward an
   * anchor the reader has already left, that moves the near set, more sections
   * mount, the height changes again. The view shook and dragged itself
   * backwards against the scroll (measured: 48 of 50 scroll steps pulled back,
   * by up to 600px). Corrections are now gated on an explicit intent — a
   * context/view cycle, a pane toggle, a resize — and a height change may only
   * EXTEND a session one of those opened.
   */
  it("mounts a section other than the active one with its rows in a deferred render", () => {
    // Sections mount as they near the viewport, mid-scroll: their rows (DOM
    // for a whole chunk or two) must not land in the blocking render that
    // mounts the section or receives its diff.
    const other: string[] = [];
    const widget: string[] = [];
    renderFolder(emptyReview, () => {
      other.push(bodyOf("src/other.ts"));
      widget.push(bodyOf("src/widget.ts"));
    });
    expect(other.filter((body) => body !== "none")[0]).toBe("loading");
    expect(other.at(-1)).toBe("rows");
    // The active section (a jump's target) still renders its rows at once, so
    // the jump finds its line in the same commit.
    expect(widget.filter((body) => body !== "none")[0]).toBe("rows");
  });

  it("does not scroll when content height changes during ordinary scrolling", () => {
    const fires: (() => void)[] = [];
    class CapturingResizeObserver implements ResizeObserver {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element): void {
        // The pane observes every child of its `.diff` scrollport to notice
        // content-height changes; those are the callbacks this test drives.
        if (target.parentElement?.classList.contains("diff")) {
          fires.push(() => this.callback([], this));
        }
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
    // Run correction frames inline so any correction is observable here.
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    renderFolder();

    expect(fires.length, "the pane observes its content's height").toBeGreaterThan(0);
    const scroller = document.querySelector<HTMLElement>(".diff")!;
    let contentHeight = 100_000;
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => contentHeight,
    });
    const growContent = (): void => {
      contentHeight += 5_000;
      act(() => {
        for (const fire of fires) fire();
      });
    };

    // Give the pane a real anchor to aim at, otherwise a correction would bail
    // for want of one and this would pass without proving anything.
    act(() => useUi.setState({ focusLine: "RIGHT:8" }));
    expect(anchorFor()?.focusLine).toBe("RIGHT:8");

    const intoView = vi.spyOn(Element.prototype, "scrollIntoView");
    // Content height changing with no intent behind it — sections mounting
    // under a scroll. Nothing may move.
    growContent();
    expect(intoView).not.toHaveBeenCalled();

    // The same signal while a pane toggle's session is open must still
    // correct: that is what keeps late geometry from stranding the anchor.
    // (A pane toggle rather than a context cycle, because the fixture seeds
    // diffs only at context 3 — re-keying the query would leave no rows to aim
    // at.) The spy is cleared after the toggle's own correction so this
    // asserts the OBSERVER path specifically.
    act(() => useUi.setState({ sidebarOpen: !useUi.getState().sidebarOpen }));
    expect(intoView, "the toggle itself corrects").toHaveBeenCalled();
    intoView.mockClear();
    growContent();
    expect(intoView, "late content inside an open session corrects").toHaveBeenCalled();

    intoView.mockRestore();
  });

  it("re-captures the scroll anchor when the focused line changes", () => {
    renderFolder();

    act(() => useUi.setState({ focusLine: "RIGHT:2" }));
    expect(anchorFor()?.focusLine).toBe("RIGHT:2");

    // A different line must not leave the previous one cached.
    act(() => useUi.setState({ focusLine: "RIGHT:3" }));
    expect(anchorFor()?.focusLine).toBe("RIGHT:3");

    act(() => useUi.setState({ focusLine: null }));
    expect(anchorFor()?.focusLine).toBeNull();
  });

  it("renders one section per file under the folder, in list order", () => {
    renderFolder();
    const paths = [...document.querySelectorAll("[data-section-path]")].map((node) =>
      node.getAttribute("data-section-path"),
    );
    expect(paths).toEqual(["src/widget.ts", "src/other.ts", "src/huge.ts", "src/tail.ts"]);
    // README.md is outside the folder — no section.
    expect(document.querySelector('[data-section-path="README.md"]')).toBeNull();
    // Each section shows its full path in the sticky header.
    expect(screen.getByText("src/other.ts")).toBeTruthy();
  });

  // #12: each section header's churn widget is a per-FILE widget (no
  // `breakdown` — see `ChurnWidget.tsx`), same as a file-pane row's; its
  // always-visible +a −d already is the file's whole churn, so it renders
  // no tooltip trigger at all.
  it("renders no tooltip trigger for a section header's churn widget", () => {
    renderFolder();
    const widget = sectionFor("src/widget.ts").querySelector<HTMLElement>("[data-churn-widget]");
    expect(widget).toBeTruthy();
    fireEvent.mouseEnter(widget!);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("keeps far sections as fixed-height placeholders and never fetches their diffs", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    renderFolder();
    const tail = sectionFor("src/tail.ts");
    const placeholder = tail.querySelector<HTMLElement>(".file-section-placeholder");
    expect(placeholder).toBeTruthy();
    expect(Number.parseInt(placeholder!.style.height, 10)).toBeGreaterThan(0);
    expect(tail.querySelector(".diff-table")).toBeNull();
    // Near sections did mount for real.
    expect(sectionFor("src/widget.ts").querySelector(".diff-table")).toBeTruthy();
    // No diff request went out for the far section (its cache is unseeded, so
    // any mount would have fetched). The folder's shape is its own request.
    expect(
      fetchSpy.mock.calls.filter(([url]) => typeof url === "string" && url.includes("/diff")),
    ).toEqual([]);
  });

  it("shows a section's removed lines among its rows", async () => {
    renderFolder();
    act(() =>
      seedSession(
        queryClient,
        fixtureRef,
        sessionWithRemovals({ "src/widget.ts": [removalAt("gone", 8, 3)] }),
      ),
    );
    await waitFor(() =>
      expect(sectionFor("src/widget.ts").textContent).toContain(
        "3 lines you reviewed were removed here",
      ),
    );
    expect(sectionFor("src/other.ts").textContent).not.toContain("removed here");
  });

  // What the estimate comes from: the file's churn, its shape, or its cached diff.
  it.each(["churn", "shape", "diff"])(
    "counts a folded line for each spot in a section that never showed, from its %s",
    async (source) => {
      const heightOf = (path: string): number =>
        Number.parseInt(
          sectionFor(path).querySelector<HTMLElement>("[data-place-placeholder]")!.style.height,
          10,
        );
      renderFolder();
      const byChurn = heightOf("src/tail.ts");
      if (source === "shape") {
        const { queryKey } = diffShapeQuery(fixtureRef, "unbound", "head", "head-sha", true);
        act(() => {
          queryClient.setQueryData(queryKey, {
            files: [{ path: "src/tail.ts", regions: [100, 9, 100, 9], lengths: [18] }],
          });
        });
      }
      if (source === "diff") {
        const long = smallDiff("src/tail.ts");
        long.files[0]!.hunks[0]!.lines.push(
          ...Array.from({ length: 40 }, (_, i) => ({
            type: "context",
            oldNumber: 6 + i,
            newNumber: 9 + i,
            text: `line ${9 + i}`,
          })),
        );
        const key = diffKey(fixtureRef, "unbound", "head", "src/tail.ts", 3, true);
        act(() => {
          queryClient.setQueryData(key, long);
        });
      }
      if (source !== "churn") {
        await waitFor(() => expect(heightOf("src/tail.ts")).not.toBe(byChurn));
      }
      const before = heightOf("src/tail.ts");
      const removed = sessionWithRemovals({
        "src/tail.ts": [
          // Two gone from one place share a line.
          removalAt("one", 8, 5),
          removalAt("two", 8),
          removalAt("three", 20),
          // What a changed line was is said at its end: no line of its own.
          ...Array.from({ length: 12 }, (_, i) => rewriteOf(9 + i)),
        ],
      });
      act(() => seedSession(queryClient, fixtureRef, removed));
      await waitFor(() => expect(heightOf("src/tail.ts")).toBe(before + 2 * ROW_HEIGHT));

      act(() => toggleShowRemoved());
      expect(heightOf("src/tail.ts")).toBe(before);
    },
  );

  it("sizes a file All changes has no more by its folded lines, not by all they fold", async () => {
    renderFolder();
    const session = sessionWithRemovals({ "src/zz.ts": [removalAt("much", 8, 6000)] });
    const [entry] = session.summary.changedSinceReview;
    const gone = { ...entry!, headPath: null };
    const summary = { ...session.summary, changedSinceReview: [gone] };
    act(() => seedSession(queryClient, fixtureRef, { ...session, summary }));
    const section = await waitFor(() => sectionFor(goneKey(gone)));
    expect(section.textContent).not.toContain("Load diff");
    const placeholder = section.querySelector<HTMLElement>("[data-place-placeholder]")!;
    expect(Number.parseInt(placeholder.style.height, 10)).toBeLessThan(20 * ROW_HEIGHT);
  });

  // A section's placeholder stands in for its BODY, measured as the body
  // itself by the pane's place keeper (lib/placeKeeper.ts): never the header,
  // and never the section's bottom border, which stays when the body is
  // swapped out (counting it made every remounting section above the reader
  // move them by 1px).
  it("sizes a section's placeholder to its body's last observed height", async () => {
    const intersections: Array<(entries: IntersectionObserverEntry[]) => void> = [];
    class LeavingObserver {
      constructor(callback: (entries: IntersectionObserverEntry[]) => void) {
        intersections.push(callback);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    const resizes: Array<{
      callback: ResizeObserverCallback;
      targets: Set<Element>;
      self: ResizeObserver;
    }> = [];
    class WatchingObserver implements ResizeObserver {
      private readonly targets = new Set<Element>();
      constructor(callback: ResizeObserverCallback) {
        resizes.push({ callback, targets: this.targets, self: this });
      }
      observe(target: Element): void {
        this.targets.add(target);
      }
      unobserve(target: Element): void {
        this.targets.delete(target);
      }
      disconnect(): void {}
    }
    vi.stubGlobal("IntersectionObserver", LeavingObserver);
    vi.stubGlobal("ResizeObserver", WatchingObserver);
    renderFolder();
    const other = sectionFor("src/other.ts");
    await waitFor(() => expect(other.querySelector(".diff-table")).toBeTruthy());
    const body = other.querySelector(".file-section-body")!;
    const report = (height: number): void => {
      const size = [{ blockSize: height, inlineSize: 800 }];
      const entry: ResizeObserverEntry = {
        target: body,
        borderBoxSize: size,
        contentBoxSize: size,
        devicePixelContentBoxSize: size,
        contentRect: new DOMRect(0, 0, 800, height),
      };
      act(() => {
        for (const { callback, targets, self } of resizes) {
          if (targets.has(body)) callback([entry], self);
        }
      });
    };
    expect(resizes.some(({ targets }) => targets.has(body))).toBe(true);
    // A pane on screen (the keeper ignores a hidden, 0px-tall one), 800px
    // wide: heights are recorded at that width, and the placeholder must
    // look its height up at that same width, which the pane learns from its
    // own observer.
    const pane = document.querySelector(".diff")!;
    Object.defineProperty(pane, "clientHeight", { configurable: true, value: 800 });
    Object.defineProperty(pane, "clientWidth", { configurable: true, value: 800 });
    act(() => {
      for (const { callback, targets, self } of resizes) {
        if (targets.has(pane)) callback([], self);
      }
    });
    report(180);
    report(162); // its latest height: a thread collapsed
    const rect = { height: 200, top: 0, bottom: 200, left: 0, right: 0, width: 0, x: 0, y: 0 };
    const entry = {
      boundingClientRect: { ...rect, toJSON: () => rect },
      intersectionRatio: 0,
      intersectionRect: { ...rect, height: 0, toJSON: () => rect },
      isIntersecting: false,
      rootBounds: null,
      target: other,
      time: 0,
    } as IntersectionObserverEntry;
    act(() => intersections.forEach((callback) => callback([entry])));
    const placeholder = other.querySelector<HTMLElement>(".file-section-placeholder");
    expect(placeholder).toBeTruthy();
    expect(placeholder!.style.height).toBe("162px");
    // After a push the file's diff is another document: its height was the
    // old head's, and the placeholder goes back to an estimate.
    act(() => {
      seedSession(queryClient, fixtureRef, { ...folderSession(), head: "pushed" });
    });
    await waitFor(() =>
      expect(other.querySelector<HTMLElement>(".file-section-placeholder")!.style.height).not.toBe(
        "162px",
      ),
    );
  });

  it("renders a section's review threads exactly like the single-file view", () => {
    renderFolder(
      makeReview({
        threads: [
          makeThread({
            path: "src/other.ts",
            line: 8,
            originalLine: 8,
            comments: [makeComment({ body: "a note inside a folder section" })],
          }),
        ],
      }),
    );
    const other = sectionFor("src/other.ts");
    expect(other.textContent).toContain("a note inside a folder section");
    // The same anchor in a DIFFERENT file's section shows nothing.
    expect(sectionFor("src/widget.ts").textContent).not.toContain("a note inside a folder section");
  });

  it("renders a section's file-level thread above the hunk, in its own block", () => {
    renderFolder(
      makeReview({
        threads: [
          makeFileThread({
            path: "src/other.ts",
            comments: [makeComment({ body: "whole-file note in a folder section" })],
          }),
        ],
      }),
    );
    const other = sectionFor("src/other.ts");
    const block = other.querySelector("[data-file-threads-block]");
    expect(block?.textContent).toContain("whole-file note in a folder section");
    // It's not inside the diff table (that's for line-anchored threads).
    expect(other.querySelector(".diff-table")?.textContent).not.toContain(
      "whole-file note in a folder section",
    );
    expect(sectionFor("src/widget.ts").textContent).not.toContain(
      "whole-file note in a folder section",
    );
  });

  it("a section's file-comment button opens that section's file composer, not another section's", () => {
    renderFolder();
    fireEvent.click(
      sectionFor("src/other.ts").querySelector<HTMLElement>("[data-file-comment-button]")!,
    );
    expect(useUi.getState().fileComposerPath).toBe("src/other.ts");
    expect(sectionFor("src/other.ts").textContent).toContain("New comment on this file");
    expect(sectionFor("src/widget.ts").textContent).not.toContain("New comment on this file");
  });

  it("a section's header renders the copy menu trigger", () => {
    renderFolder();
    const copyBtn = sectionFor("src/widget.ts").querySelector<HTMLElement>(
      'button[aria-label="Copy…"]',
    );
    expect(copyBtn).not.toBeNull();
  });

  it("opens the composer in the ACTIVE section only", () => {
    renderFolder();
    act(() => openComposer("RIGHT", 8));
    expect(screen.getAllByText("New comment on line R8")).toHaveLength(1);
    const active = sectionFor("src/widget.ts");
    expect(active.textContent).toContain("New comment on line R8");
  });

  it("a click inside another section makes it the active file (hash/composer target)", () => {
    renderFolder();
    fireEvent.mouseDown(sectionFor("src/other.ts"));
    expect(useUi.getState().path).toBe("src/other.ts");
    expect(useUi.getState().dir).toBe("src");
    expect(sectionFor("src/other.ts").className).toContain("active");
  });

  /** A press of `label` in the strip of `path`'s line 8, as a mouse makes it: no mousedown (the
   * gutter prevents it), and the strip is a portal, so the section hears nothing. */
  const pressStrip = async (path: string, label: string): Promise<void> => {
    const row = sectionFor(path).querySelector('tr[data-right-key="RIGHT:8"]')!;
    fireEvent.pointerOver(row.querySelector("[data-action-host]")!);
    const button = await screen.findByRole("button", { name: label });
    fireEvent.pointerDown(button, { button: 0 });
    fireEvent.pointerUp(button, { button: 0 });
    fireEvent.click(button);
  };

  /** The line's number pressed, then the command its key and the palette run. */
  const byCommand = (run: () => void) => async (): Promise<void> => {
    const number = sectionFor("src/b.ts").querySelector('[data-line-key="RIGHT:8"]')!;
    fireEvent.pointerDown(number, { button: 0 });
    fireEvent.pointerUp(number, { button: 0 });
    await act(async () => run());
  };

  it.each([
    ["N", "New note on line 8", () => pressStrip("src/b.ts", "Note this line")],
    ["+", "New comment on line R8", () => pressStrip("src/b.ts", "Comment on this line")],
    ["the note command", "New note on line 8", byCommand(runLineNote)],
    ["the comment command", "New comment on line R8", byCommand(runLineComment)],
  ])(
    "%s on a line of a file that is not selected opens its form there",
    async (_how, title, press) => {
      renderFolder({ files: ["src/a.ts", "src/b.ts"] });
      await waitFor(() => expect(bodyOf("src/b.ts")).toBe("rows"));
      keeperCalls.revealInPane.mockClear();
      await press();
      expect(sectionFor("src/b.ts").textContent).toContain(title);
      expect(sectionFor("src/a.ts").textContent).not.toContain(title);
      expect(useUi.getState().panels.panels[0]).toMatchObject({ path: "src/b.ts", dir: "" });
      // The reader is at that line already: nothing scrolls to it.
      expect(keeperCalls.revealInPane).not.toHaveBeenCalled();
    },
  );

  /** `path`'s line 8 pressed by its number. */
  const pressNumber = (path: string): void => {
    const number = sectionFor(path).querySelector('[data-line-key="RIGHT:8"]')!;
    fireEvent.pointerDown(number, { button: 0 });
    fireEvent.pointerUp(number, { button: 0 });
  };

  it("an open note form never moves to the same line of another file", async () => {
    renderFolder({ files: ["src/a.ts", "src/b.ts"] });
    await waitFor(() => expect(bodyOf("src/b.ts")).toBe("rows"));
    await pressStrip("src/a.ts", "Note this line");
    const name = (): HTMLInputElement => screen.getByPlaceholderText("Name (required)");
    fireEvent.change(name(), { target: { value: "mine" } });
    pressNumber("src/b.ts");
    // Its own file picked: it stays, with what was typed.
    act(() => pickFile("src/a.ts"));
    expect(sectionFor("src/a.ts").contains(name())).toBe(true);
    expect(name().value).toBe("mine");
    pressNumber("src/b.ts");
    act(() => pickFile("src/b.ts"));
    expect(document.querySelector("[data-note-form]")).toBeNull();
    expect(useUi.getState().noteForm).toBeNull();
  });

  it("a line pressed in one file is not the focused one of another, split off after it", async () => {
    renderFolder({ files: ["src/a.ts", "src/b.ts"] });
    await waitFor(() => expect(bodyOf("src/b.ts")).toBe("rows"));
    expect(useUi.getState().path).toBe("src/a.ts");
    pressNumber("src/b.ts");
    const { pr, panels } = useUi.getState();
    expect(panels.panels[0]).toMatchObject({ path: "src/a.ts" });
    await waitFor(() =>
      expect(panelAnchors.get(`${pr!.locator}|${panels.active}`)).toMatchObject({
        focusLine: "RIGHT:8",
        focusedSectionPath: "src/b.ts",
      }),
    );
    act(() => void openSplitPanel("src/a.ts"));
    expect(useUi.getState().path).toBe("src/a.ts");
    expect(useUi.getState().focusLine).not.toBe("RIGHT:8");
  });

  it("picking a file goes to its start, whatever was pressed in it before", async () => {
    renderFolder({ files: ["src/a.ts", "src/b.ts"] });
    await waitFor(() => expect(bodyOf("src/b.ts")).toBe("rows"));
    const sentToB = (): void => {
      const [call] = keeperCalls.revealInPane.mock.calls;
      expect(call).toEqual([sectionFor("src/b.ts"), { block: "start" }]);
      keeperCalls.revealInPane.mockClear();
    };
    // Its line's number pressed, then scrolled away: `path` is on it already.
    const number = sectionFor("src/b.ts").querySelector('[data-line-key="RIGHT:8"]')!;
    fireEvent.pointerDown(number, { button: 0 });
    fireEvent.pointerUp(number, { button: 0 });
    keeperCalls.revealInPane.mockClear();
    act(() => pickFile("src/b.ts"));
    sentToB();
    // Picked once more: the reader may have scrolled away again.
    act(() => pickFile("src/b.ts"));
    sentToB();
    expect(useUi.getState()).toMatchObject({ path: "src/b.ts", dir: "", focusLine: null });
  });

  it("ctrl-clicking a section's path title opens it as its own split panel, leaving this document's own active section untouched", () => {
    // Rendered with an explicit panelId (like the "inactive panel" suite
    // below) so the folder-view panel's own state can be checked directly —
    // a single un-id'd `<DiffPane />`, once a split makes it inactive, would
    // rerender as the SPLIT's content, not the (still folder-view) original.
    useUi.setState({
      panels: { panels: [{ id: "p1", path: "src/widget.ts", dir: "src" }], active: "p1" },
    });
    seedSession(queryClient, fixtureRef, folderSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    seedDiff("src/widget.ts");
    seedDiff("src/other.ts");
    seedDiff("src/huge.ts");
    render(<DiffPane panelId="p1" />, { wrapper });

    const before = useUi.getState().panels.panels.length;
    const title = sectionFor("src/other.ts").querySelector(".file-section-path")!;
    // A real ctrl-click fires mousedown before click; the mousedown guard
    // must skip this document's own in-place section activation too.
    fireEvent.mouseDown(title, { ctrlKey: true });
    fireEvent.click(title, { ctrlKey: true });

    const state = useUi.getState();
    expect(state.panels.panels.length).toBe(before + 1);
    const p1 = state.panels.panels.find((panel) => panel.id === "p1")!;
    const newPanel = state.panels.panels.find((panel) => panel.id === state.panels.active)!;
    expect(newPanel.path).toBe("src/other.ts");
    expect(newPanel.dir).toBeNull(); // opened as a single-file split, not another folder view
    expect(state.panels.active).not.toBe("p1");
    // p1's own document is untouched: still folder view, still on widget.ts.
    expect(p1.path).toBe("src/widget.ts");
    expect(p1.dir).toBe("src");
    expect(sectionFor("src/widget.ts").className).toContain("active");
    expect(sectionFor("src/other.ts").className).not.toContain("active");
  });

  it("middle-clicking a section's path title also opens a new split panel", () => {
    renderFolder();
    const before = useUi.getState().panels.panels.length;
    const title = sectionFor("src/huge.ts").querySelector(".file-section-path")!;
    fireEvent.mouseDown(title, { button: 1 });
    fireEvent(title, new MouseEvent("auxclick", { bubbles: true, button: 1 }));

    const state = useUi.getState();
    expect(state.panels.panels.length).toBe(before + 1);
    expect(state.path).toBe("src/huge.ts");
  });

  it("a ctrl+right-click (auxclick, button 2) on a section's path title does not open a split", () => {
    renderFolder();
    const before = useUi.getState().panels.panels.length;
    const title = sectionFor("src/other.ts").querySelector(".file-section-path")!;
    fireEvent(
      title,
      new MouseEvent("auxclick", { bubbles: true, button: 2, ctrlKey: true, cancelable: true }),
    );
    expect(useUi.getState().panels.panels.length).toBe(before);
  });

  it("a ctrl-mousedown INSIDE a section's body (not its path title) still activates it normally — the split affordance is title-only", () => {
    renderFolder();
    const before = useUi.getState().panels.panels.length;
    const other = sectionFor("src/other.ts");
    const body = other.querySelector(
      ".diff-table, .file-section-loading, .file-section-placeholder",
    );
    expect(body).toBeTruthy();
    fireEvent.mouseDown(body!, { ctrlKey: true });
    // No split panel opened, but the section itself DID become active — a
    // held modifier away from the title must not silently skip activation.
    expect(useUi.getState().panels.panels.length).toBe(before);
    expect(useUi.getState().path).toBe("src/other.ts");
    expect(useUi.getState().dir).toBe("src");
    expect(other.className).toContain("active");
  });

  it("the header chevron collapses a section's body", () => {
    renderFolder();
    expect(sectionFor("src/widget.ts").querySelector(".diff-table")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Collapse src/widget.ts"));
    expect(sectionFor("src/widget.ts").querySelector(".diff-table")).toBeNull();
    fireEvent.click(screen.getByLabelText("Expand src/widget.ts"));
    expect(sectionFor("src/widget.ts").querySelector(".diff-table")).toBeTruthy();
  });

  it("a review-navigation reveal expands a collapsed section and acknowledges its start", async () => {
    renderFolder();
    fireEvent.click(screen.getByLabelText("Collapse src/widget.ts"));
    expect(sectionFor("src/widget.ts").querySelector(".diff-table")).toBeNull();
    const tx = beginNav("step", { record: true, departure: null });
    const { id: landedId, outcome: landed } = openRequest(tx, "file");
    act(() => {
      useUi.setState({
        revealRequest: {
          prTab: "t",
          panelId: "main",
          path: "src/widget.ts",
          scroll: "file-start",
          token: tx.token,
          id: landedId,
        },
      });
    });
    expect(sectionFor("src/widget.ts").querySelector(".diff-table")).toBeTruthy();
    expect(await landed).toBe("ok");
    resetNav();
  });

  it("a review-navigation line reveal finds a line inside a multi-line rendered Markdown block", async () => {
    const mdLines = ["First line of paragraph", "Second line of paragraph", "Third line"];
    const mdDiff: DiffResponse = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          path: "src/README.md",
          oldPath: "src/README.md",
          oldBlob: null,
          newBlob: "n".repeat(40),
          status: "added",
          binary: false,
          displayPath: "src/README.md",
          additions: 3,
          deletions: 0,
          hunks: [
            {
              header: "@@ -0,0 +1,3 @@",
              oldStart: 0,
              newStart: 1,
              lines: mdLines.map((text, idx) => ({
                type: "add" as const,
                oldNumber: null,
                newNumber: idx + 1,
                text,
              })),
            },
          ],
        },
      ],
    };
    const readme: BlobPayload = {
      owner: "octo",
      repo: "purr",
      path: "src/README.md",
      rev: "head-sha",
      oid: "n".repeat(40),
      content: mdLines.join("\n"),
      lines: mdLines,
      totalLines: mdLines.length,
      binary: false,
      size: mdLines.join("\n").length,
    };
    queryClient.setQueryData(
      prBlobQuery(fixtureRef, "unbound", "src/README.md", "head-sha").queryKey,
      readme,
    );
    renderFolder({ files: ["src/README.md"] });
    act(() => {
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/README.md", 3, true),
        mdDiff,
      );
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/README.md", 3, false),
        mdDiff,
      );
    });
    await waitFor(() =>
      expect(
        document.querySelector('[data-section-path="src/README.md"] table[data-md-rendered]'),
      ).toBeTruthy(),
    );
    const tx = beginNav("jump", { record: true, departure: null });
    const { id: lineId, outcome: landed } = openRequest(tx, "line");
    act(() => {
      useUi.setState({
        revealRequest: {
          prTab: "t",
          panelId: "main",
          path: "src/README.md",
          scroll: "line",
          target: "RIGHT:2",
          token: tx.token,
          id: lineId,
        },
      });
    });
    expect(await landed).toBe("ok");
    resetNav();
  });

  it("marking a section reviewed under hide-reviewed removes it and advances", async () => {
    useUi.setState({ hideReviewed: true });
    const fetchSpy = vi.fn((url: string) => {
      if (url.includes("/reviewed")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              path: "src/widget.ts",
              views: [],
              transactionId: "t1",
              blocked: [],
              removedLines: 0,
              reviewed: true,
              headChanged: false,
              summary: { total: 5, reviewed: 1, remaining: 4 },
            }),
        });
      }
      return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchSpy);
    renderFolder();
    const checkbox =
      sectionFor("src/widget.ts").querySelector<HTMLInputElement>("input[type=checkbox]");
    fireEvent.click(checkbox!);
    await waitFor(() =>
      expect(document.querySelector('[data-section-path="src/widget.ts"]')).toBeNull(),
    );
    // Auto-advance moved the active file to the next section in the folder.
    expect(useUi.getState().path).toBe("src/other.ts");
    expect(useUi.getState().dir).toBe("src");
  });
});

// The huge file comes FIRST here, so by ESTIMATE everything after it sits far
// beyond viewport + overscan — the virtualizer alone would keep those sections
// as placeholders, which is exactly what the pinning tests exercise.
const hugeFirstSession = (): SessionPayload =>
  makeSession({
    headFiles: [
      makeFile("src/huge.ts", { additions: 5000, deletions: 0 }),
      makeFile("src/widget.ts", { additions: 1, deletions: 1 }),
      makeFile("src/tail.ts", { additions: 1, deletions: 1 }),
    ],
  });

const renderHugeFirst = (review: ReviewPayload = emptyReview): void => {
  seedSession(queryClient, fixtureRef, hugeFirstSession());
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  seedDiff("src/huge.ts");
  seedDiff("src/widget.ts");
  seedDiff("src/tail.ts");
  render(<DiffPane />, { wrapper });
};

describe("FolderDiff pinned sections", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
    keeperCalls.revealInPane.mockClear();
  });

  it("keeps the ACTIVE section (the composer's home) mounted even far outside the near set", () => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      loadedLargeDiffs: new Set(["src/huge.ts"]),
    });
    renderHugeFirst();
    // By estimate src/widget.ts is ~95k px down — a placeholder if unpinned.
    const widget = sectionFor("src/widget.ts");
    expect(widget.querySelector(".file-section-placeholder")).toBeNull();
    expect(widget.querySelector(".diff-table")).toBeTruthy();
    // …and the open composer (uncontrolled textarea = the draft) lives there.
    act(() => openComposer("RIGHT", 8));
    expect(widget.querySelector(".comment-row.composer textarea")).toBeTruthy();
    // An unpinned far section stays virtualized.
    expect(sectionFor("src/tail.ts").querySelector(".file-section-placeholder")).toBeTruthy();
  });

  it("keeps a section with an open reply box mounted even far outside the near set", () => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/huge.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      replyTo: "PRRT_1",
      loadedLargeDiffs: new Set(["src/huge.ts"]),
    });
    renderHugeFirst(
      makeReview({
        threads: [
          makeThread({
            id: "PRRT_1",
            path: "src/tail.ts",
            line: 8,
            originalLine: 8,
            comments: [makeComment({ body: "thread being replied to" })],
          }),
        ],
      }),
    );
    const tail = sectionFor("src/tail.ts");
    expect(tail.querySelector(".file-section-placeholder")).toBeNull();
    expect(tail.querySelector(".diff-table")).toBeTruthy();
    expect(tail.querySelector("[data-reply-box] textarea")).toBeTruthy();
    // The middle section, pinned by nothing, stays a placeholder.
    expect(sectionFor("src/widget.ts").querySelector(".file-section-placeholder")).toBeTruthy();
  });

  it("keeps a section with an open comment EDITOR (and its draft) mounted after the active pin moves away", () => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      loadedLargeDiffs: new Set(["src/huge.ts"]),
    });
    renderHugeFirst(
      makeReview({
        threads: [
          makeThread({
            path: "src/widget.ts",
            line: 8,
            originalLine: 8,
            comments: [
              makeComment({ body: "editable comment", viewerCanUpdate: true, pending: false }),
            ],
          }),
        ],
      }),
    );
    // Open the editor (its draft is an uncontrolled textarea) and type.
    const widget = sectionFor("src/widget.ts");
    fireEvent.click(screen.getByText("Edit"));
    const editor = widget.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea");
    expect(editor).toBeTruthy();
    fireEvent.change(editor!, { target: { value: "half-typed edit" } });
    expect(useUi.getState().editingPaths.get("src/widget.ts")).toBe(1);

    // Activate ANOTHER section: src/widget.ts loses its active pin, and by
    // ESTIMATE it sits ~95k px down — only the editor registration keeps it.
    fireEvent.mouseDown(sectionFor("src/huge.ts"));
    expect(useUi.getState().path).toBe("src/huge.ts");
    const after = sectionFor("src/widget.ts");
    expect(after.querySelector(".file-section-placeholder")).toBeNull();
    expect(after.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea")?.value).toBe(
      "half-typed edit",
    );

    // Closing the editor releases the pin.
    fireEvent.click(screen.getByText("Cancel"));
    expect(useUi.getState().editingPaths.has("src/widget.ts")).toBe(false);
    expect(sectionFor("src/widget.ts").querySelector(".file-section-placeholder")).toBeTruthy();
  });

  it("keeps a section with find current match mounted even far outside the near set and reveals without activating", async () => {
    resetUi({
      pr: fixtureRef,
      scope: "head",
      dir: "src",
      path: "src/huge.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      loadedLargeDiffs: new Set(["src/huge.ts"]),
      panels: {
        active: "main",
        panels: [{ id: "main", path: "src/huge.ts", dir: "src" }],
      },
    });
    renderHugeFirst();
    // By estimate src/tail.ts is ~95k px down — a placeholder when unpinned.
    expect(sectionFor("src/tail.ts").querySelector(".file-section-placeholder")).toBeTruthy();

    act(() => {
      findController("main").open("fresh in src/tail.ts");
    });

    const tail = sectionFor("src/tail.ts");
    expect(tail.querySelector(".file-section-placeholder")).toBeNull();
    // After deferred render, rows are present
    await waitFor(() => {
      const row = tail.querySelector('tr[data-right-key="RIGHT:8"]');
      expect(row).toBeTruthy();
      expect(row?.querySelector("mark.find-current")).toBeTruthy();
      expect(keeperCalls.revealInPane).toHaveBeenCalledWith(row, { block: "center" });
    });

    // The active file and path remain unchanged (src/huge.ts was not switched away)
    expect(useUi.getState().path).toBe("src/huge.ts");
  });
});

/** Two panels: p1 shows the src folder view, p2 (ACTIVE) a single file. */
const twoPanelLayout = (): PanelLayout => ({
  panels: [
    { id: "p1", path: "src/widget.ts", dir: "src" },
    { id: "p2", path: "README.md", dir: null },
  ],
  active: "p2",
});

describe("FolderDiff in an inactive panel", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      panels: twoPanelLayout(),
      path: "README.md",
      dir: null,
    });
  });

  afterEach(() => queryClient.clear());

  it("a section click writes to ITS panel, never the (still) active one", () => {
    // Dockview activates a panel on focus, which fires AFTER mousedown — at
    // mousedown time p2 is still the active panel and must not be touched.
    seedSession(queryClient, fixtureRef, folderSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    seedDiff("src/widget.ts");
    seedDiff("src/other.ts");
    seedDiff("src/huge.ts");
    render(<DiffPane panelId="p1" />, { wrapper });

    fireEvent.mouseDown(sectionFor("src/other.ts"));
    const state = useUi.getState();
    const p1 = state.panels.panels.find((panel) => panel.id === "p1")!;
    const p2 = state.panels.panels.find((panel) => panel.id === "p2")!;
    expect(p1.path).toBe("src/other.ts");
    expect(p1.dir).toBe("src");
    expect(p2.path).toBe("README.md");
    expect(p2.dir).toBeNull();
    // The active panel's top-level mirrors are untouched.
    expect(state.panels.active).toBe("p2");
    expect(state.path).toBe("README.md");
    expect(state.dir).toBeNull();
    // The panel's own section highlight follows its own path.
    expect(sectionFor("src/other.ts").className).toContain("active");
  });

  it("expands a collapsed section on revealRequest even when global state.dir belongs to a single-file active panel", () => {
    seedSession(queryClient, fixtureRef, folderSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    seedDiff("src/widget.ts");
    seedDiff("src/other.ts");
    seedDiff("src/huge.ts");
    render(<DiffPane panelId="p1" />, { wrapper });

    const widgetSection = sectionFor("src/widget.ts");
    fireEvent.click(screen.getByLabelText("Collapse src/widget.ts"));
    expect(widgetSection.querySelector(".file-section-body")).toBeNull();
    expect(useUi.getState().dir).toBeNull();

    act(() => {
      useUi.setState({
        revealRequest: {
          prTab: "tab",
          token: {},
          id: {},
          panelId: "p1",
          path: "src/widget.ts",
          scroll: "expand",
        },
      });
    });

    expect(widgetSection.querySelector(".file-section-body")).not.toBeNull();
  });
});

describe("FolderDiff scroll retention across panel-tab switches", () => {
  afterEach(() => queryClient.clear());

  it("an active flip alone never scrolls; only a real section change does", () => {
    const layout: PanelLayout = {
      panels: [
        { id: "p1", path: "src/widget.ts", dir: "src" },
        { id: "p2", path: "README.md", dir: null },
      ],
      active: "p1",
    };
    resetUi({
      scope: "head",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      panels: layout,
      path: "src/widget.ts",
      dir: "src",
    });
    seedSession(queryClient, fixtureRef, folderSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    seedDiff("src/widget.ts");
    seedDiff("src/other.ts");
    seedDiff("src/huge.ts");
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    render(<DiffPane panelId="p1" />, { wrapper });
    spy.mockClear(); // the mount positions a deep link's section — allowed

    // Panel-tab switch away and back: `active` flips, path unchanged.
    act(() => setActivePanel("p2"));
    act(() => setActivePanel("p1"));
    expect(spy).not.toHaveBeenCalled();

    // A real section change (j/k) DOES scroll to the new header.
    act(() => moveFile(1));
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe("folder view j/k section navigation", () => {
  beforeEach(() => {
    seedSession(queryClient, fixtureRef, folderSession());
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
    });
  });

  afterEach(() => queryClient.clear());

  it("j moves to the next FILE SECTION within the folder, keeping the document open", () => {
    moveFile(1);
    expect(useUi.getState().path).toBe("src/other.ts");
    expect(useUi.getState().dir).toBe("src");
  });

  it("clamps at the folder's edges instead of escaping into outside files", () => {
    moveFile(-1);
    expect(useUi.getState().path).toBe("src/widget.ts");
    useUi.setState({ path: "src/tail.ts" });
    moveFile(1); // README.md is next in the scope but OUTSIDE the folder
    expect(useUi.getState().path).toBe("src/tail.ts");
    expect(useUi.getState().dir).toBe("src");
  });
});

// Two directories ("hot"/"cold") whose files interleave under size sort — the fixture
// for the "folder view section order agrees with j/k under size sort" regression below.
const interleavedSession = (): SessionPayload =>
  makeSession({
    headFiles: [
      makeFile("hot/big.ts", { additions: 100, deletions: 0 }),
      makeFile("cold/small.ts", { additions: 1, deletions: 0 }),
      makeFile("hot/also-big.ts", { additions: 90, deletions: 0 }),
    ],
  });

describe("folder view section order agrees with j/k under size sort", () => {
  // Regression: FolderDiff used to render sections straight from the raw sort order
  // (`visibleFiles`), not the grouped-by-directory order the sidebar and j/k
  // (`orderedVisible`/`flatFileOrder`) actually use — size sort interleaving two
  // directories ("hot"/"cold") made the document's section order diverge from j/k, so
  // scrolling non-monotonically. "View all" (`dir: ""`) reaches this trivially, since
  // it spans every directory.
  beforeEach(() => {
    seedSession(queryClient, fixtureRef, interleavedSession());
    resetUi({
      scope: "head",
      dir: "",
      path: "hot/big.ts",
      fileSort: "size",
      fileSortDirection: "desc",
      hideWhitespace: true,
      booted: true,
    });
  });

  afterEach(() => queryClient.clear());

  it("renders sections in the grouped (by-directory) order, not the raw interleaved sort order", () => {
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    seedDiff("hot/big.ts");
    seedDiff("cold/small.ts");
    seedDiff("hot/also-big.ts");
    render(<DiffPane />, { wrapper });
    const paths = [...document.querySelectorAll("[data-section-path]")].map((node) =>
      node.getAttribute("data-section-path"),
    );
    // Grouped order: both "hot" files together (its best-ranked file leads), then "cold" —
    // matching orderedVisible/flatFileOrder, not the raw big/small/also-big sort order.
    expect(paths).toEqual(["hot/big.ts", "hot/also-big.ts", "cold/small.ts"]);
  });

  it("j/k traverses the SAME order the document renders — scrolling monotonically", () => {
    moveFile(1);
    expect(useUi.getState().path).toBe("hot/also-big.ts");
    moveFile(1);
    expect(useUi.getState().path).toBe("cold/small.ts");
    moveFile(1); // clamped — last file in the grouped order
    expect(useUi.getState().path).toBe("cold/small.ts");
  });
});

/**
 * A minimal `ResizeObserver` stub — jsdom has none — giving the test direct
 * control over when a section's table reports itself "measured", with a real
 * `contentRect.width` payload. See `DiffPane.test.tsx`'s matching stub for
 * why: real browsers don't reliably resize a fixed-layout table's columns
 * when an existing `<col>`'s width is reassigned to a NEW `calc()` string
 * (only a plain length reassignment reliably does) — `useSplitTableWidth`
 * switches split view's colgroup to plain px once it has a real measurement,
 * and this is what stands in for that measurement in a folder-view section.
 */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  callback: (entries: { contentRect: { width: number } }[]) => void;
  constructor(callback: (entries: { contentRect: { width: number } }[]) => void) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

describe("FolderDiff split resize handle — measured-width px path, per section", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      loadedLargeDiffs: new Set(["src/huge.ts"]),
    });
  });

  afterEach(() => {
    FakeResizeObserver.instances = [];
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("resizes only the dragged section's own colgroup — an untouched section's stays put", () => {
    renderFolder();
    const widgetTable =
      sectionFor("src/widget.ts").querySelector<HTMLTableElement>("table.diff-table")!;
    const otherTable =
      sectionFor("src/other.ts").querySelector<HTMLTableElement>("table.diff-table")!;
    expect(widgetTable).toBeTruthy();
    expect(otherTable).toBeTruthy();
    vi.spyOn(widgetTable, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 100));
    vi.spyOn(otherTable, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 100));

    // Each section's FileDiffBody owns its own useSplitTableWidth instance —
    // as many FakeResizeObserver instances as mounted split tables.
    expect(FakeResizeObserver.instances.length).toBeGreaterThanOrEqual(2);
    act(() => {
      for (const instance of FakeResizeObserver.instances) {
        instance.callback([{ contentRect: { width: 1000 } }]);
      }
    });

    const widgetColBefore = codeCol(widgetTable).style.width;
    const otherColBefore = codeCol(otherTable).style.width;
    expect(widgetColBefore).toBe("436px"); // (1000 - 112 - 16 for the move lane) / 2
    expect(otherColBefore).not.toContain("calc"); // measured — plain px, not calc()

    const widgetHandle =
      sectionFor("src/widget.ts").querySelector<HTMLElement>(".split-resize-handle")!;
    fireEvent.pointerDown(widgetHandle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800, pointerId: 1 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    expect(codeCol(widgetTable).style.width).not.toContain("calc");
    expect(codeCol(widgetTable).style.width).not.toBe(widgetColBefore);
    // The section that wasn't dragged is untouched.
    expect(codeCol(otherTable).style.width).toBe(otherColBefore);
  });
});

describe("FolderDiff range-scope loading", () => {
  const RANGE = "aaaa11..cccc33";

  const renderFolderAt = (session: SessionWithRanges, dir = "src"): void => {
    resetUi({ scope: RANGE, dir, path: null, booted: true, view: "unified" });
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    render(<DiffPane />, { wrapper });
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it('shows a loading line, not "No files under", while the range has not been fetched yet', () => {
    // No `ranges` field at all on the session — `useRangeScope` (App.tsx)
    // has not resolved this range's `/range` view.
    renderFolderAt(makeSession());
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(screen.queryByText(/No files under/)).toBeNull();
    // A whole pane waiting: the kraken, not the small spinner.
    expect(screen.getByRole("status").querySelector('[style*="--kraken-sprite"]')).toBeTruthy();
  });

  it('shows "No files under", not the spinner, once a fetched range RESOLVES to zero files', () => {
    // `rangeViewOf` returns a defined (empty) view — the range genuinely
    // loaded and genuinely has nothing in it, unlike the case above where
    // `session.ranges[RANGE]` is absent entirely. `=== undefined` (not a
    // falsy/empty check, see FolderDiff.tsx) is what tells the two apart.
    const session: SessionWithRanges = {
      ...makeSession(),
      ranges: {
        [RANGE]: makeRangeView({
          from: "aaaa11",
          to: "cccc33",
          left: "fake-left",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          files: [],
          churn: emptyChurn,
        }),
      },
    };
    renderFolderAt(session);
    expect(screen.getByText(/No files under/)).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("renders (reverted later) badge in section header when survivesToHead is false", () => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/reverted.png",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    const session = makeSession({
      headFiles: [
        makeFile("src/reverted.png", { additions: 1, deletions: 1, survivesToHead: false }),
      ],
    });
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    seedDiff("src/reverted.png");
    render(<DiffPane />, { wrapper });
    expect(screen.getByText("(reverted later)")).toBeTruthy();
    expect(screen.getByText(/This file was reverted or deleted in a later commit/)).toBeTruthy();
  });

  it("marks a file with a changed-since-review entry in its section header", () => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    const session = makeSession({
      headFiles: [
        makeFile("src/widget.ts", {
          additions: 1,
          deletions: 1,
          coverage: { covered: 2, total: 2, outstanding: 1 },
        }),
      ],
    });
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    seedDiff("src/widget.ts");
    render(<DiffPane />, { wrapper });
    const marker = screen.getByRole("button", {
      name: "1 reviewed line changed since your review",
    });
    expect(iconText(marker)).toBe("[rotate-ccw]1");
  });
});

describe("FolderDiff position preservation on display preference changes", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      context: 3,
    });
    seedSession(queryClient, fixtureRef, folderSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    seedDiff("src/widget.ts");
    seedDiff("src/other.ts");
  });

  afterEach(() => queryClient.clear());

  it("keeps focused line in view when cycling diff context in folder view", () => {
    render(<DiffPane />, { wrapper });
    act(() => useUi.setState({ focusLine: "RIGHT:8" }));
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() => useUi.setState({ context: 12 }));
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("keeps focused line in view when toggling view mode (unified <-> split) in folder view", () => {
    render(<DiffPane />, { wrapper });
    act(() => useUi.setState({ focusLine: "RIGHT:8" }));
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() => useUi.setState({ view: "split" }));
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("preserves focusLine and position when entering folder view", () => {
    resetUi({
      scope: "head",
      dir: null,
      path: "src/widget.ts",
      focusLine: "RIGHT:8",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    seedSession(queryClient, fixtureRef, folderSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    seedDiff("src/widget.ts");
    render(<DiffPane />, { wrapper });
    act(() => toggleFolderView());
    expect(useUi.getState().dir).toBe("src");
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
  });

  it("preserves focusLine and position when exiting folder view to single-file view", () => {
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      focusLine: "RIGHT:8",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    seedSession(queryClient, fixtureRef, folderSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    seedDiff("src/widget.ts");
    render(<DiffPane />, { wrapper });
    act(() => toggleFolderView());
    expect(useUi.getState().dir).toBeNull();
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
  });

  it("preserves focusLine and position when collapsing the left sidebar in folder view", () => {
    render(<DiffPane />, { wrapper });
    act(() => useUi.setState({ focusLine: "RIGHT:8", sidebarOpen: true }));
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() => useUi.setState({ sidebarOpen: false }));
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("preserves focusLine and position when collapsing the inspector right sidebar in folder view", () => {
    render(<DiffPane />, { wrapper });
    act(() =>
      useUi.setState({
        focusLine: "RIGHT:8",
        inspector: { open: true, tab: "convo" },
      }),
    );
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() =>
      useUi.setState({
        inspector: { open: false, tab: "convo" },
      }),
    );
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("shows rename in section header with oldPath and newPath", () => {
    const sessionWithRename = makeSession({
      headFiles: [
        makeFile("src/moved.ts", {
          status: "renamed",
          oldPath: "src/old-name.ts",
          additions: 0,
          deletions: 0,
        }),
      ],
    });
    seedSession(queryClient, fixtureRef, sessionWithRename);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/moved.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    render(<DiffPane />, { wrapper });
    const section = sectionFor("src/moved.ts");
    expect(section.querySelector(".file-section-old-path")?.textContent).toBe("src/old-name.ts");
    expect(iconText(section.querySelector(".file-section-rename-arrow")!).trim()).toBe(
      "[arrow-right]",
    );
    expect(section.querySelector(".file-section-new-path")?.textContent).toBe("src/moved.ts");
  });

  it("folder view with several files renders the limited banner exactly once, while single-file view still renders it", () => {
    const session = folderSession();
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head", "hidden"), {
      base: session.base,
      head: session.head,
      moves: [],
      limited: true,
      skippedFiles: 1,
      skippedPaths: ["src/generated/schema.ts"],
    });
    queryClient.setQueryData(testMarksKey("head"), emptyMarks);
    queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
    seedDiff("src/widget.ts");
    seedDiff("src/other.ts");
    seedDiff("src/huge.ts");

    // 1. Folder view with multiple files under src
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    const { unmount } = render(<DiffPane />, { wrapper });

    const banners = document.querySelectorAll('[data-move-status="limited"]');
    expect(banners.length).toBe(1);
    expect(banners[0]?.textContent).toContain(
      "Move analysis stopped early — src/generated/schema.ts wasn't scanned",
    );

    // Verify it is placed at the top of .folder-diff and not repeated in .file-section bodies
    const folderDiff = document.querySelector(".folder-diff");
    // (inside its place-keeper host, which stays while the banner is absent)
    expect(folderDiff?.firstElementChild?.firstElementChild).toBe(banners[0]);
    expect(document.querySelectorAll(".file-section [data-move-status]").length).toBe(0);

    unmount();

    // 2. Single-file view still renders it
    resetUi({
      scope: "head",
      dir: null,
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    render(<DiffPane />, { wrapper });

    const singleBanners = document.querySelectorAll('[data-move-status="limited"]');
    expect(singleBanners.length).toBe(1);
    expect(singleBanners[0]?.textContent).toContain(
      "Move analysis stopped early — src/generated/schema.ts wasn't scanned",
    );
  });

  it("folder view renders the loading state exactly once", () => {
    const session = folderSession();
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(testMarksKey("head"), emptyMarks);
    queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
    seedDiff("src/widget.ts");
    seedDiff("src/other.ts");
    seedDiff("src/huge.ts");

    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });

    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/moves")) {
        return new Promise<Response>(() => {}); // Stays pending
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchSpy);

    render(<DiffPane />, { wrapper });

    const loadingBanners = document.querySelectorAll('[data-move-status="loading"]');
    expect(loadingBanners.length).toBe(1);
    expect(loadingBanners[0]?.textContent).toContain("Checking for moved code…");
    expect(document.querySelectorAll(".file-section [data-move-status]").length).toBe(0);
  });

  it("folder view renders the error state exactly once", async () => {
    const session = folderSession();
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(testMarksKey("head"), emptyMarks);
    queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
    seedDiff("src/widget.ts");
    seedDiff("src/other.ts");
    seedDiff("src/huge.ts");

    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });

    const errorFetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/moves")) {
        return new Response(JSON.stringify({ error: "moves daemon disconnected" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", errorFetchSpy);

    render(<DiffPane />, { wrapper });

    await waitFor(() => {
      const errorBanners = document.querySelectorAll('[data-move-status="error"]');
      expect(errorBanners.length).toBe(1);
      expect(errorBanners[0]?.textContent).toContain(
        "Moved code detection unavailable: moves daemon disconnected",
      );
    });
    expect(document.querySelectorAll(".file-section [data-move-status]").length).toBe(0);
  });

  it("folder view renders the in-progress complete: false state exactly once", () => {
    const session = folderSession();
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(testMarksKey("head"), emptyMarks);
    queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
    queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head", "hidden"), {
      base: session.base,
      head: session.head,
      moves: [],
      complete: false,
      limited: false,
      skippedFiles: 0,
      skippedPaths: [],
    });
    seedDiff("src/widget.ts");
    seedDiff("src/other.ts");
    seedDiff("src/huge.ts");

    resetUi({
      scope: "head",
      dir: "src",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });

    render(<DiffPane />, { wrapper });

    const banners = document.querySelectorAll('[data-move-status="loading"]');
    expect(banners.length).toBe(1);
    expect(banners[0]?.textContent).toContain("Move analysis is still running…");

    // Placed once at the top of .folder-diff and not inside individual file sections
    const folderDiff = document.querySelector(".folder-diff");
    // (inside its place-keeper host, which stays while the banner is absent)
    expect(folderDiff?.firstElementChild?.firstElementChild).toBe(banners[0]);
    expect(document.querySelectorAll(".file-section [data-move-status]").length).toBe(0);
  });

  it("renders the neutral state and no checkbox in the file header for a nothingToReview file", () => {
    const session = makeSession({
      headFiles: [makeFile("src/ws.ts", { reviewed: false, nothingToReview: true })],
    });
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(testMarksKey("head"), emptyMarks);
    queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);
    seedDiff("src/ws.ts");
    resetUi({
      scope: "head",
      dir: "src",
      path: "src/ws.ts",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });

    render(<DiffPane />, { wrapper });

    const header = document.querySelector(".file-section-head");
    expect(header).not.toBeNull();
    // Read as covering the rows under it (`stickyTopEdge`) by its mark, first in its section.
    expect(header!.parentElement!.firstElementChild).toBe(header);
    expect(header!.hasAttribute(SECTION_HEAD_ATTRIBUTE)).toBe(true);
    expect(header!.querySelector("input[type='checkbox']")).toBeNull();
    const neutral = header!.querySelector("[data-nothing-to-review]");
    expect(neutral).not.toBeNull();
    expect(neutral!.getAttribute("title")).toBe(
      "Only whitespace changed. Show whitespace to review it.",
    );
    expect(iconText(neutral!)).toBe("[equal-approximately]");
  });

  it("a deep match in a far section mounts, lands and stays mounted with its IO notification withheld", async () => {
    class ControlledObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal("IntersectionObserver", ControlledObserver);

    // 3 sections; the last one's match is on row 120 (chunk 3 of 50-row chunks).
    renderFolder({
      files: ["src/f0.ts", "src/f1.ts", "src/f2.ts"],
      deepMatch: { path: "src/f2.ts", row: 120 },
    });
    expect(
      document.querySelector('[data-section-path="src/f2.ts"] [data-find="current"]'),
    ).toBeNull();
    act(() => findController("main").open("needle-deep"));
    await waitFor(() => expect(findController("main").getSnapshot().reveal?.state).toBe("applied"));
    const section = document.querySelector('[data-section-path="src/f2.ts"]')!;
    expect(section.querySelector('[data-find="current"]')).not.toBeNull();
    expect(useUi.getState().path).toBe("src/f0.ts"); // activePath unchanged
    await act(async () => {
      await new Promise(requestAnimationFrame);
    });
    expect(section.querySelector('[data-find="current"]')).not.toBeNull(); // still mounted after ack
  });

  it("folder may go from no files to files without adding hooks", () => {
    queryClient.clear();
    resetUi({ pr: fixtureRef, scope: "head" });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ files: [], threads: [], comments: [], moves: [] }), {
            status: 200,
          }),
      ),
    );
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const element = (files: any[]) =>
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          SessionContext.Provider,
          {
            value: {
              prKey,
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion
              session: { ...makeSession({ headFiles: files }), ranges: {} } as any,
            },
          },
          createElement(FolderDiff, { dir: "", active: true }),
        ),
      );
    const h = render(element([]));
    expect(() => h.rerender(element([makeFile("f")]))).not.toThrow();
    cleanup();
    vi.unstubAllGlobals();
  });

  // "single": the diff lands by a non-bulk route after render (e.g. another
  // pane's own read), which no bulk fetching count reflects.
  it.each(["before", "bulk", "single"] as const)(
    "offscreen cached diff estimate, diff arrives %s",
    async (arrival) => {
      queryClient.clear();
      const pr = fixtureRef;
      const session = {
        ...makeSession({
          snapshotId: "A",
          headFiles: [
            makeFile("big.ts", { additions: 10000 }),
            makeFile("tail.ts", { additions: 1 }),
          ],
        }),
        ranges: {},
      };
      resetUi({
        pr,
        scope: "head",
        dir: "",
        path: "big.ts",
        booted: true,
        view: "unified",
        loadedLargeDiffs: new Set(["big.ts"]),
      });
      queryClient.setQueryData(sessionQuery(pr).queryKey, session);
      queryClient.setQueryData(reviewKey(pr), emptyReview);
      queryClient.setQueryData(notesKey(pr, "A"), emptyNotes);
      queryClient.setQueryData(marksKey(pr, "A", "head", "shown"), emptyMarks);
      queryClient.setQueryData(movesKey(pr, "A", "head"), {
        moves: [],
        base: session.base,
        head: session.head,
        complete: true,
      });
      const key = diffKey(pr, "A", "head", "tail.ts", 3, false);
      const file = {
        path: "tail.ts",
        displayPath: "tail.ts",
        oldPath: "tail.ts",
        oldBlob: null,
        newBlob: null,
        status: "modified" as const,
        binary: false,
        additions: 100,
        deletions: 0,
        hunks: [
          {
            header: "",
            oldStart: 1,
            newStart: 1,
            lines: Array.from({ length: 100 }, (_, i) => ({
              type: "add" as const,
              oldNumber: null,
              newNumber: i + 1,
              text: "x",
            })),
          },
        ],
      };
      const bulkResponse = Promise.withResolvers<Response>();
      vi.stubGlobal(
        "fetch",
        vi.fn((input: unknown) => {
          if (String(input).includes("/diff/bulk")) return bulkResponse.promise;
          return new Promise<Response>(() => {});
        }),
      );
      if (arrival === "before") {
        queryClient.setQueryData(key, {
          files: [file],
          revs: { left: session.base, right: session.head },
          whitespaceOnly: false,
        });
      }
      const h = render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(
            SessionContext.Provider,
            { value: { prKey, session } },
            createElement(FolderDiff, { dir: "", active: true }),
          ),
        ),
      );
      try {
        const placeholder = h.container.querySelector<HTMLElement>(
          '[data-section-path="tail.ts"] .file-section-placeholder',
        )!;
        expect(placeholder).not.toBeNull();
        if (arrival === "single") {
          await act(async () => {
            queryClient.setQueryData(key, {
              files: [file],
              revs: { left: session.base, right: session.head },
              whitespaceOnly: false,
            });
            await new Promise((r) => setTimeout(r, 0));
          });
        }
        if (arrival === "bulk") {
          let pending!: Promise<void>;
          await act(async () => {
            pending = prefetchDiffs(pr, "A", "head", ["tail.ts"], 3, false);
            await new Promise((r) => setTimeout(r, 0));
          });
          await act(async () => {
            bulkResponse.resolve(
              new Response(
                JSON.stringify({
                  diffs: [
                    {
                      files: [file],
                      revs: { left: session.base, right: session.head },
                      whitespaceOnly: false,
                    },
                  ],
                }),
                { status: 200 },
              ),
            );
            await pending;
            await new Promise((r) => setTimeout(r, 0));
          });
        }
        expect(placeholder.style.height).toBe(
          `${Math.max(MIN_SECTION_HEIGHT, diffBodyHeight(file, "unified", null))}px`,
        );
      } finally {
        h.unmount();
        cleanup();
        vi.unstubAllGlobals();
        queryClient.clear();
      }
    },
  );
});
