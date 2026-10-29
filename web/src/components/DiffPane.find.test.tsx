import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { StrictMode, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  checkAnnotationsKey,
  diffKey,
  highlightKey,
  marksKey,
  marksPrefix,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  rangeViewKey,
  reviewKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyAnnotations,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeRangeView,
  makeSession,
  resetUi,
  seedSession as seedSessionFixture,
} from "../test/fixtures.tsx";
import { closePanelById, setActivePanel, useUi } from "../store.ts";
import * as MoveUI from "./MoveMarkers.tsx";
import { DiffPane } from "./DiffPane.tsx";
import { disposeFindController, findController } from "../lib/findController.ts";
import { docIdOf } from "../lib/findEnv.ts";
import { panelAnchors } from "../lib/panels.ts";

type Wait = { find: () => unknown; done: (found: unknown) => void; live: boolean };
const waits = vi.hoisted(() => ({ hold: false, pending: [] as Wait[] }));
vi.mock("../lib/whenPresent.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/whenPresent.ts")>();
  return {
    whenPresent: <T,>(
      find: () => T | null,
      deadlineMs: number,
      done: (found: T | null) => void,
    ) => {
      if (!waits.hold) return actual.whenPresent(find, deadlineMs, done);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const wait: Wait = { find, done: done as (found: unknown) => void, live: true };
      waits.pending.push(wait);
      return () => {
        wait.live = false;
      };
    },
  };
});

const keeperCalls = vi.hoisted(() => ({
  revealInPane: vi.fn(),
  scrollPaneLeft: vi.fn(),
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
        scrollPaneLeft: (left: number) => {
          keeperCalls.scrollPaneLeft(left);
          keeper.scrollPaneLeft(left);
        },
      };
    },
  };
});

const PATH = "src/widget.ts";

const sampleDiff = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: PATH,
      path: PATH,
      oldBlob: "b",
      newBlob: "h",
      displayPath: PATH,
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "needle in context" },
            { type: "del", oldNumber: 2, newNumber: null, text: "haystack line" },
            { type: "add", oldNumber: null, newNumber: 2, text: "needle added" },
            { type: "add", oldNumber: null, newNumber: 3, text: "another needle here" },
          ],
        },
      ],
    },
  ],
};

const tallDiff = (path: string) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      displayPath: path,
      status: "modified",
      binary: false,
      additions: 260,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: Array.from({ length: 260 }, (_, i) => ({
            type: "add" as const,
            oldNumber: null,
            newNumber: i + 1,
            text: i === 199 ? "target needle at 200" : `line ${i + 1}`,
          })),
        },
      ],
    },
  ],
});

class InertObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const seedDiff = (path: string = PATH, texts?: string[], opts?: { scope?: string }) => {
  const scope = opts?.scope ?? "head";
  const lines = texts
    ? texts.map((text, i) => ({
        type: "add" as const,
        oldNumber: null,
        newNumber: i + 1,
        text,
      }))
    : sampleDiff.files[0]!.hunks[0]!.lines;
  const diff = {
    revs: { left: "base-sha", right: `${scope}-sha` },
    whitespaceOnly: false,
    files: [
      {
        oldPath: path,
        path,
        displayPath: path,
        status: "modified" as const,
        binary: false,
        additions: lines.length,
        deletions: 0,
        hunks: [
          {
            header: "",
            oldStart: 0,
            newStart: 1,
            lines,
          },
        ],
      },
    ],
  };
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", scope, path, 3, false), diff);
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", scope, path, 3, true), diff);
  return diff;
};

const seedSession = () => {
  const session = makeSession({
    headFiles: [makeFile("src/a.ts", { additions: 1, deletions: 0 })],
  });
  seedSessionFixture(queryClient, fixtureRef, session);
  seedDiff("src/a.ts", ["needle"], { scope: "head" });
  return session;
};

const seedRangeView = (scope: string, files: string[]) => {
  const mode = useUi.getState().hideWhitespace ? "hidden" : "shown";
  queryClient.setQueryData(
    rangeViewKey(fixtureRef, "unbound", scope, mode),
    makeRangeView({
      files: files.map((f) =>
        makeFile(f, {
          status: "modified",
          additions: 1,
          deletions: 0,
        }),
      ),
      resolution: "",
      mode,
    }),
  );
  for (const f of files) {
    seedDiff(f, ["needle"], { scope });
  }
};

const renderPane = (options?: { strict?: boolean; panelId?: string }) => {
  const pid = options?.panelId ?? "main";
  const el = <DiffPane panelId={pid} />;
  const content = options?.strict ? (
    <StrictMode>
      <QueryClientProvider client={queryClient}>{el}</QueryClientProvider>
    </StrictMode>
  ) : (
    <QueryClientProvider client={queryClient}>{el}</QueryClientProvider>
  );
  return render(content);
};

const renderFolderPane = (opts?: { dir?: string; scope?: string }) => {
  const dir = opts?.dir ?? "";
  const scope = opts?.scope ?? "head";
  act(() => {
    useUi.setState({
      dir,
      path: null,
      scope,
      panels: {
        active: "main",
        panels: [{ id: "main", path: null, dir }],
      },
    });
  });
  return render(<DiffPane panelId="main" />, { wrapper });
};

const renderTwoPanels = () => {
  seedDiff(PATH, ["needle"]);
  act(() => {
    useUi.setState({
      path: PATH,
      dir: null,
      panels: {
        active: "p1",
        panels: [
          { id: "p1", path: PATH, dir: null },
          { id: "p2", path: PATH, dir: null },
        ],
      },
    });
  });
  return render(
    <div>
      <DiffPane panelId="p1" />
      <DiffPane panelId="p2" />
    </div>,
    { wrapper },
  );
};

import * as readerAnchorsMod from "../lib/readerAnchors.ts";

const rememberScroll = (path: string, { anchorKey }: { anchorKey: string; scope: string }) => {
  vi.spyOn(readerAnchorsMod, "readerAnchor").mockReturnValue({
    key: anchorKey,
    sectionPath: path,
    offsetTop: 0,
  });
};

const flushFrame = async () => {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
};

const setupClient = (diffData: unknown = sampleDiff) => {
  const session = makeSession({
    headFiles: [makeFile("src/widget.ts", { additions: 2, deletions: 1 })],
  });
  seedSessionFixture(queryClient, fixtureRef, session);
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
  queryClient.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
    moves: [],
    pending: false,
    incomplete: false,
  });
  queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), emptyMarks);
  queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
  queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
    diffData,
  );
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false),
    diffData,
  );
};

describe("DiffPane find in pane", () => {
  beforeEach(() => {
    panelAnchors.clear();
    waits.hold = false;
    waits.pending.length = 0;
    keeperCalls.revealInPane.mockClear();
    keeperCalls.scrollPaneLeft.mockClear();
    queryClient.clear();
    disposeFindController("main");
    disposeFindController("p1");
    disposeFindController("p2");
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      panels: {
        panels: [{ id: "main", path: "src/widget.ts", dir: null }],
        active: "main",
      },
    });
    setupClient();
  });

  afterEach(() => {
    panelAnchors.clear();
    cleanup();
    queryClient.clear();
    disposeFindController("main");
    disposeFindController("p1");
    disposeFindController("p2");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // 1. With find[pid] = { open: true, query: "needle", current: null }, every code cell
  // with "needle" contains mark.find-match, and no other cell does.
  it("marks all matching cells with mark.find-match when find is open with query", () => {
    act(() => {
      useUi.setState({
        find: {
          main: { open: true, query: "needle", current: null },
        },
      });
    });
    render(<DiffPane panelId="main" />, { wrapper });

    const contextCell = document.querySelector('tr[data-right-key="RIGHT:1"] td.code')!;
    expect(contextCell.querySelector("mark.find-match")?.textContent).toBe("needle");

    const haystackCell = document.querySelector('tr[data-left-key="LEFT:2"] td.code')!;
    expect(haystackCell.querySelector("mark.find-match")).toBeNull();

    const addCell1 = document.querySelector('tr[data-right-key="RIGHT:2"] td.code')!;
    expect(addCell1.querySelector("mark.find-match")?.textContent).toBe("needle");

    const addCell2 = document.querySelector('tr[data-right-key="RIGHT:3"] td.code')!;
    expect(addCell2.querySelector("mark.find-match")?.textContent).toBe("needle");
  });

  // 2. With current set to a match, its row has data-pin and contains mark.find-current.
  it("pins and marks the current match row with mark.find-current", () => {
    act(() => {
      useUi.setState({
        find: {
          main: {
            open: true,
            query: "needle",
            current: { section: "src/widget.ts", side: "RIGHT", line: 2, start: 0 },
          },
        },
      });
    });
    render(<DiffPane panelId="main" />, { wrapper });

    const row = document.querySelector('tr[data-right-key="RIGHT:2"]')!;
    expect(row.getAttribute("data-pin")).toBeTruthy();
    expect(row.querySelector("mark.find-current")?.textContent).toBe("needle");

    const otherRow = document.querySelector('tr[data-right-key="RIGHT:3"]')!;
    expect(otherRow.getAttribute("data-pin")).toBeNull();
    expect(otherRow.querySelector("mark.find-current")).toBeNull();
    expect(otherRow.querySelector("mark.find-match")).toBeTruthy();
  });

  // 3. Changing current from row A to row B re-renders only A and B.
  it("re-renders only the old and new current rows when current match changes", () => {
    act(() => {
      useUi.setState({
        find: {
          main: {
            open: true,
            query: "needle",
            current: { section: "src/widget.ts", side: "RIGHT", line: 2, start: 0 },
          },
        },
      });
    });
    render(<DiffPane panelId="main" />, { wrapper });

    const moveSpy = vi.spyOn(MoveUI, "useMoveRowClass");
    act(() => {
      useUi.setState({
        find: {
          main: {
            open: true,
            query: "needle",
            current: { section: "src/widget.ts", side: "RIGHT", line: 3, start: 8 },
          },
        },
      });
    });

    // Exactly rows RIGHT:2 and RIGHT:3 should re-render
    expect(moveSpy).toHaveBeenCalledTimes(2);
  });

  // 4. In split view, a context line's left and right cells both carry marks.
  it("marks both left and right cells of a context line in split view", () => {
    act(() => {
      useUi.setState({
        view: "split",
        find: {
          main: { open: true, query: "needle", current: null },
        },
      });
    });
    render(<DiffPane panelId="main" />, { wrapper });

    const row = document.querySelector('tr[data-right-key="RIGHT:1"]')!;
    const leftCell = row.querySelector('td.code[data-side="LEFT"]')!;
    const rightCell = row.querySelector('td.code[data-side="RIGHT"]')!;

    expect(leftCell.querySelector("mark.find-match")?.textContent).toBe("needle");
    expect(rightCell.querySelector("mark.find-match")?.textContent).toBe("needle");
  });

  // 5. Review Focus 3. Render with highlight lines absent, then supply the highlight context:
  // the marks still wrap "needle".
  it("keeps find marks wrapping match after late highlight context arrives", async () => {
    act(() => {
      useUi.setState({
        find: {
          main: { open: true, query: "needle", current: null },
        },
      });
    });
    render(<DiffPane panelId="main" />, { wrapper });

    const cellBefore = document.querySelector('tr[data-right-key="RIGHT:2"] td.code')!;
    expect(cellBefore.querySelector("mark.find-match")?.textContent).toBe("needle");

    act(() => {
      queryClient.setQueryData(highlightKey(fixtureRef, "h", "head-sha", "src/widget.ts"), {
        blob: "h",
        language: "typescript",
        lines: [
          "needle in context",
          '<span class="hljs-keyword">needle</span> added',
          "another needle here",
        ],
      });
    });

    await waitFor(() => {
      const cellAfter = document.querySelector('tr[data-right-key="RIGHT:2"] td.code')!;
      expect(cellAfter.querySelector(".hljs-keyword")).toBeTruthy();
      expect(cellAfter.querySelector("mark.find-match")?.textContent).toBe("needle");
    });
  });

  // 6. Reveal. Setting current to a row in a chunk outside the initial window mounts that chunk,
  // and calls the place keeper's revealInPane with that row's element and { block: "center" }.
  it("mounts chunk and calls revealInPane with block center when current is set outside window", async () => {
    vi.stubGlobal("IntersectionObserver", InertObserver);
    setupClient(tallDiff("src/widget.ts"));

    render(<DiffPane panelId="main" />, { wrapper });

    // Row 200 should be inside an unmounted chunk placeholder
    expect(document.querySelector('tr[data-right-key="RIGHT:200"]')).toBeNull();
    const visitsBefore = useUi.getState().visits.stack.length;

    act(() => {
      findController("main").open("target needle");
    });

    await waitFor(() => {
      expect(keeperCalls.revealInPane).toHaveBeenCalled();
    });

    const targetRow = document.querySelector('tr[data-right-key="RIGHT:200"]')!;
    expect(targetRow).toBeTruthy();
    expect(targetRow.getAttribute("data-pin")).toBeTruthy();
    expect(keeperCalls.revealInPane).toHaveBeenCalledWith(targetRow, { block: "center" });

    // FocusLine, flashLine, and visit list length are unchanged
    expect(useUi.getState().focusLine).toBeNull();
    expect(useUi.getState().flashLine).toBeNull();
    expect(useUi.getState().visits.stack.length).toBe(visitsBefore);
  });

  // 7. With the bar open, .diff has the find-open class; when closed, it doesn't.
  it("adds find-open class to .diff when find bar is open", () => {
    act(() => {
      useUi.setState({
        find: {
          main: { open: false, query: "", current: null },
        },
      });
    });
    render(<DiffPane panelId="main" />, { wrapper });
    const diffEl = document.querySelector(".diff")!;
    expect(diffEl.classList.contains("find-open")).toBe(false);

    act(() => {
      findController("main").open("foo");
    });
    expect(diffEl.classList.contains("find-open")).toBe(true);
  });

  // 8. Horizontal reveal in unified view when wrap is off.
  it("scrolls horizontally in unified view when current mark is outside visible span and wrap is off", async () => {
    act(() => {
      useUi.setState({
        wrap: false,
        find: {
          main: {
            open: true,
            query: "needle",
            current: null,
          },
        },
      });
    });

    render(<DiffPane panelId="main" />, { wrapper });

    const diffEl = document.querySelector(".diff")!;
    vi.spyOn(diffEl, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 400));
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this.tagName.toLowerCase() === "mark" && this.getAttribute("data-find") === "current") {
          return new DOMRect(600, 100, 50, 20);
        }
        return new DOMRect(0, 0, 0, 0);
      },
    );

    act(() => {
      findController("main").open("needle");
    });

    await waitFor(() => {
      expect(keeperCalls.scrollPaneLeft).toHaveBeenCalled();
    });
    expect(keeperCalls.scrollPaneLeft).toHaveBeenCalledWith(190);
  });

  // 9. Horizontal reveal in split view when wrap is off.
  it("scrolls split scrollbar horizontally when current mark is outside visible span and wrap is off", async () => {
    act(() => {
      useUi.setState({
        view: "split",
        wrap: false,
        find: {
          main: {
            open: true,
            query: "needle",
            current: null,
          },
        },
      });
    });

    render(<DiffPane panelId="main" />, { wrapper });

    const scrollbar = document.querySelector<HTMLElement>('[data-split-scrollbar="right"]')!;
    expect(scrollbar).toBeTruthy();

    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this.tagName.toLowerCase() === "mark" && this.getAttribute("data-find") === "current") {
          return new DOMRect(1100, 100, 50, 20);
        }
        if (this.tagName.toLowerCase() === "td" && this.getAttribute("data-side") === "RIGHT") {
          return new DOMRect(500, 0, 500, 400);
        }
        return new DOMRect(0, 0, 0, 0);
      },
    );

    act(() => {
      findController("main").open("needle added");
    });

    await waitFor(() => {
      expect(scrollbar.scrollLeft).toBe(190);
    });
  });

  // 10. Activation, wrap, or view toggles do not re-reveal when match hasn't moved.
  it("does not re-reveal when wrap or view changes or panel re-activates with same match", async () => {
    render(<DiffPane panelId="main" />, { wrapper });
    act(() => {
      findController("main").open("needle");
    });

    await waitFor(() => {
      expect(keeperCalls.revealInPane).toHaveBeenCalledTimes(1);
    });

    // Toggle wrap
    act(() => {
      useUi.setState({ wrap: true });
    });
    expect(keeperCalls.revealInPane).toHaveBeenCalledTimes(1);

    // Toggle view
    act(() => {
      useUi.setState({ view: "split" });
    });
    expect(keeperCalls.revealInPane).toHaveBeenCalledTimes(1);

    // Re-activate panel
    act(() => {
      useUi.setState({ panels: { ...useUi.getState().panels, active: "other" } });
    });
    act(() => {
      useUi.setState({ panels: { ...useUi.getState().panels, active: "main" } });
    });
    expect(keeperCalls.revealInPane).toHaveBeenCalledTimes(1);
  });

  // 11. Panel goes inactive while row is still pending, then active again.
  it("reveals when row lands after panel was inactive while row was pending", async () => {
    setupClient(sampleDiff);

    waits.hold = true;
    render(<DiffPane panelId="main" />, { wrapper });

    act(() => {
      findController("main").open("needle added");
    });

    const live = waits.pending.filter((w) => w.live);
    expect(live).toHaveLength(1);
    expect(keeperCalls.revealInPane).not.toHaveBeenCalled();

    // Make panel inactive before it lands, then active again
    act(() => {
      useUi.setState({ panels: { ...useUi.getState().panels, active: "other" } });
    });
    act(() => {
      useUi.setState({ panels: { ...useUi.getState().panels, active: "main" } });
    });

    // Row lands
    waits.hold = false;
    const live2 = waits.pending.filter((w) => w.live);
    act(() => {
      live2[0]?.done(live2[0].find());
    });

    // Once present, revealInPane is called exactly once
    expect(keeperCalls.revealInPane).toHaveBeenCalledTimes(1);
    const targetRow = document.querySelector('tr[data-right-key="RIGHT:2"]')!;
    expect(keeperCalls.revealInPane).toHaveBeenCalledWith(targetRow, { block: "center" });
  });

  it("Strict Mode keeps a request pending across the mount replay and lands it once", async () => {
    // The request exists before the pane mounts (Strict Mode replays effects on
    // mount only), and the wait is held, so the request is pending throughout
    // the effect, its cleanup and its re-run.
    seedDiff(); // the sample file, through the app queryClient
    act(() => findController("main").open("needle"));
    const { id, docId } = findController("main").getSnapshot().reveal!;
    waits.hold = true;
    renderPane({ strict: true });
    const live = waits.pending.filter((w) => w.live);
    expect(live).toHaveLength(1);
    expect(findController("main").isPending(id, docId)).toBe(true);
    act(() => live[0]!.done(live[0]!.find()));
    waits.hold = false;
    expect(keeperCalls.revealInPane).toHaveBeenCalledTimes(1);
    // Acknowledged at once (working state), published on the next frame.
    expect(findController("main").isPending(id, docId)).toBe(false);
    await flushFrame();
    expect(findController("main").getSnapshot().reveal).toMatchObject({ id, state: "applied" });
    act(() => useUi.setState({ wrap: !useUi.getState().wrap }));
    expect(keeperCalls.revealInPane).toHaveBeenCalledTimes(1);
  });

  it("two panels: an inactive panel's pending reveal runs on activation; disposal revokes it", async () => {
    renderTwoPanels(); // panels "p1" (active) and "p2", both showing the sample file
    act(() => findController("p2").open("needle"));
    expect(keeperCalls.revealInPane).not.toHaveBeenCalled();
    act(() => setActivePanel("p2"));
    await waitFor(() => expect(keeperCalls.revealInPane).toHaveBeenCalledTimes(1));
    act(() => setActivePanel("p2")); // p1 inactive: its request stays pending
    const c1 = findController("p1");
    act(() => c1.open("needle"));
    const { id, docId } = c1.getSnapshot().reveal!;
    act(() => closePanelById("p1"));
    expect(c1.isPending(id, docId)).toBe(false); // keep the reference: findController("p1") would create a new one
  });

  it("keyboard scroll and wheel reach find through the one gesture path", () => {
    renderPane();
    act(() => findController("main").open("needle"));
    const gesture = vi.spyOn(findController("main"), "gesture");
    fireEvent.keyDown(document.body, { key: "PageDown" });
    expect(gesture).toHaveBeenCalledTimes(1);
    fireEvent.wheel(document.querySelector("[data-diff-root]")!);
    expect(gesture).toHaveBeenCalledTimes(2);
  });

  it("ordinary scroll captures send find no notifications", () => {
    renderPane();
    act(() => findController("main").open("needle"));
    const listener = vi.fn();
    const off = findController("main").subscribe(listener);
    fireEvent.scroll(document.querySelector("[data-diff-root]")!);
    expect(listener).not.toHaveBeenCalled();
    off();
  });

  it("a same-path scope switch reports the restored place only once the new scope's rows are real", async () => {
    seedDiff(PATH, ["needle"], { scope: "head" });
    renderPane();
    act(() => findController("main").open("needle"));
    const restored = vi.spyOn(findController("main"), "placeRestored");
    const baseDoc = docIdOf(useUi.getState().pr, "base", PATH, null)!;
    // Same file, new scope whose diff is not cached: the pane keeps the old
    // scope's rows as placeholder data (same path, so `file` is not null).
    act(() => useUi.setState({ scope: "base" }));
    await flushFrame();
    expect(restored).not.toHaveBeenCalledWith(baseDoc);
    expect(useUi.getState().find.main?.current ?? null).toBeNull();
    act(() => {
      seedDiff(PATH, ["needle", "x", "x", "needle"], { scope: "base" });
    }); // matches at 1 and 4
    rememberScroll(PATH, { anchorKey: "RIGHT:3", scope: "base" }); // the restore lands at RIGHT:3
    await waitFor(() => expect(restored).toHaveBeenCalledWith(baseDoc));
    await waitFor(() => expect(useUi.getState().find.main?.current?.line).toBe(4));
  });

  it("switching a folder into an uncached fetched scope reports readiness only once its range view arrives", async () => {
    seedSession(); // the base session; folder "src" with src/a.ts cached at scope "head"
    renderFolderPane({ dir: "src", scope: "head" });
    act(() => findController("main").open("needle"));
    const restored = vi.spyOn(findController("main"), "placeRestored");
    const sinceDoc = docIdOf(useUi.getState().pr, "since:abcd", null, "src")!;
    act(() => useUi.setState({ scope: "since:abcd" })); // document replacement: init pending
    await flushFrame();
    expect(restored).not.toHaveBeenCalledWith(sinceDoc); // FolderDiff still shows "Loading…"
    expect(useUi.getState().find.main?.current ?? null).toBeNull();
    act(() => {
      seedRangeView("since:abcd", ["src/a.ts"]);
    }); // the range view and its diff arrive
    await waitFor(() => expect(restored).toHaveBeenCalledWith(sinceDoc));
    await waitFor(() => expect(useUi.getState().find.main?.current?.section).toBe("src/a.ts"));
  });

  it("a view toggle after closing keeps the tail (view is not part of the document)", () => {
    renderPane();
    act(() => findController("main").open("needle"));
    const pane = document.querySelector<HTMLElement>("[data-diff-root]")!;
    const doc = pane.querySelector<HTMLElement>("[data-diff-document]")!;
    doc.style.paddingBottom = "200px"; // the open padding in effect (jsdom has no stylesheet)
    act(() => findController("main").close());
    expect(pane.style.getPropertyValue("--find-tail")).toBe("200px");
    act(() => useUi.setState({ view: useUi.getState().view === "split" ? "unified" : "split" }));
    expect(pane.style.getPropertyValue("--find-tail")).toBe("200px");
  });
});
