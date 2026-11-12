import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { DiffResponse } from "@purr/api-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  checkAnnotationsKey,
  diffKey,
  marksKey,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
} from "../queries.ts";
import { fileFilter } from "../lib/files.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyAnnotations,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { publishReviewModel } from "../lib/reviewModels.ts";
import { disposeFindController, findController, useFindSelector } from "../lib/findController.ts";
import { docIdOf } from "../lib/findEnv.ts";
import { findFilesOf, readFindSources } from "../lib/findSources.ts";
import { resetGestureTrackingForTests, setGestureActiveForTesting } from "../lib/gesture.ts";
import { publishReaderAnchor } from "../lib/readerAnchors.ts";
import { DiffPane } from "./DiffPane.tsx";
import { FindBar } from "./FindBar.tsx";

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

const path = "src/a.ts";
const line = (n: number, text = "needle") => ({
  type: "add" as const,
  text,
  oldNumber: null,
  newNumber: n,
});
const diff = (p = path, lines = [line(1)]): DiffResponse => ({
  revs: { left: "base", right: "head" },
  whitespaceOnly: false,
  files: [
    {
      path: p,
      displayPath: p,
      oldPath: p,
      oldBlob: "b",
      newBlob: "h",
      status: "modified",
      binary: false,
      additions: lines.length,
      deletions: 0,
      hunks: [{ header: "", oldStart: 0, newStart: 1, lines }],
    },
  ],
});

const flushFrame = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
};

function setup(extra: Parameters<typeof resetUi>[0] = {}) {
  resetUi({
    pr: fixtureRef,
    scope: "head",
    context: 3,
    hideWhitespace: false,
    path,
    dir: null,
    view: "unified",
    panels: { active: "main", panels: [{ id: "main", path, dir: null }] },
    ...extra,
  });
  seedSession(
    queryClient,
    fixtureRef,
    makeSession({ headFiles: [makeFile(path, { additions: 2 })] }),
  );
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, false), diff());
  act(() => {
    findController("main").open("needle");
  });
}

function seedAncillary(scope = "head") {
  const s = makeSession({ headFiles: [makeFile(path, { additions: 2 })] });
  seedSession(queryClient, fixtureRef, s);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(movesKey(fixtureRef, "unbound", scope), {
    base: s.base,
    head: s.head,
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
  queryClient.setQueryData(marksKey(fixtureRef, "unbound", scope, "shown"), emptyMarks);
  queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", scope), emptyAnnotations);
}

function renderPane() {
  return render(
    <QueryClientProvider client={queryClient}>
      <div>
        <DiffPane panelId="main" />
        <FindBar panelId="main" />
      </div>
    </QueryClientProvider>,
  );
}

const status = (): string =>
  screen.getByRole("search").querySelector('[role="status"]')!.textContent ?? "";

function seedTwoDisplays() {
  setup({ hideWhitespace: false });
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", "head", path, 3, false),
    diff(path, [line(1)]),
  );
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", "head", path, 3, true),
    diff(path, [line(1), line(2)]),
  );
  render(<FindBar panelId="main" />);
}

beforeEach(() => {
  waits.hold = false;
  waits.pending.length = 0;
  queryClient.clear();
  disposeFindController("main");
  resetGestureTrackingForTests();
});

afterEach(() => {
  waits.hold = false;
  waits.pending.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  disposeFindController("main");
  queryClient.clear();
  resetGestureTrackingForTests();
});

describe("whole-branch adversarial regressions", () => {
  it("cached but collapsed generated file must remain not loaded", () => {
    setup();
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({ headFiles: [makeFile(path, { generated: true, additions: 2 })] }),
    );
    expect(useUi.getState().loadedLargeDiffs.has(path)).toBe(false);
    expect(findFilesOf(readFindSources("main")).notLoaded).toBe(1);
  });

  it("folder filtering must update the bar without editing query", async () => {
    setup({
      dir: "",
      panels: { active: "main", panels: [{ id: "main", path, dir: "" }] },
      fileSort: "path",
      fileSortDirection: "asc",
    });
    const b = "src/b.ts";
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        headFiles: [makeFile(path, { additions: 2 }), makeFile(b, { additions: 2 })],
      }),
    );
    queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", b, 3, false), diff(b));
    await flushFrame();
    render(<FindBar panelId="main" />);
    expect(status()).toBe("1 of 2");
    act(() => {
      useUi.setState({ filter: fileFilter("b.ts") });
    });
    await flushFrame();
    expect(findController("main").getSnapshot().index.matches).toHaveLength(1);
    expect(status()).toBe("1 of 1");
  });

  it("next after a mounted model gains spliced rows must update count", () => {
    setup();
    const cachedResponse = queryClient.getQueryData<DiffResponse>(
      diffKey(fixtureRef, "unbound", "head", path, 3, false),
    )!;
    const makeModel = (lines: ReturnType<typeof line>[]) => ({
      path,
      hunks: diff(path, lines).files[0]!.hunks,
      revs: { left: "base", right: "head" },
      coverage: { state: "mismatch" as const },
      titlesNew: new Map(),
      titlesOld: new Map(),
      source: { response: cachedResponse, file: cachedResponse.files[0]! },
    });
    const unpub1 = publishReviewModel("main", makeModel([line(1)]));
    render(<FindBar panelId="main" />);
    expect(status()).toBe("1 of 1");
    const unpub2 = publishReviewModel("main", makeModel([line(1), line(2)]));
    act(() => {
      findController("main").next();
    });
    expect(useUi.getState().find.main?.current?.line).toBe(2);
    const count = status();
    unpub2();
    unpub1();
    expect(count).toBe("2 of 2");
  });

  it("query result scheduled while idle must not commit once scroll starts before RAF", () => {
    setup();
    const { result } = renderHook(() => useFindSelector("main", (s) => s.index));
    let pending: FrameRequestCallback | undefined;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      pending = cb;
      return 123;
    });
    act(() => {
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "head", path, 3, false),
        diff(path, [line(1), line(2)]),
      );
    });
    expect(pending).toBeDefined();
    setGestureActiveForTesting(true);
    act(() => {
      pending!(0);
    });
    expect(result.current.matches).toHaveLength(1);
  });

  it("refocusing with Cmd-F must preserve pending typed text", () => {
    vi.useFakeTimers();
    setup();
    render(<FindBar panelId="main" />);
    const input = screen.getByRole("textbox");
    expect(input).toBeInstanceOf(HTMLInputElement);
    if (!(input instanceof HTMLInputElement)) throw new Error("not HTMLInputElement");
    fireEvent.change(input, { target: { value: "new query" } });
    act(() => {
      findController("main").open();
    });
    expect(input.value).toBe("new query");
  });

  it("next button must act on the draft query just typed", () => {
    vi.useFakeTimers();
    setup();
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", path, 3, false),
      diff(path, [line(1), line(2, "new")]),
    );
    render(<FindBar panelId="main" />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "new" } });
    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(useUi.getState().find.main?.query).toBe("new");
    expect(useUi.getState().find.main?.current?.line).toBe(2);
  });
});

describe("actual renderer and bar lifecycle", () => {
  it("a cached whitespace switch must count the new rendered rows", async () => {
    setup({ booted: true });
    seedAncillary();
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", path, 3, false),
      diff(path, [line(1), line(2)]),
    );
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", path, 3, true),
      diff(path, [line(2)]),
    );
    await flushFrame();
    const { container } = renderPane();
    expect(container.querySelectorAll("mark.find-match")).toHaveLength(2);
    expect(status()).toBe("1 of 2");
    act(() => {
      useUi.setState({ hideWhitespace: true });
    });
    await flushFrame();
    expect(container.querySelectorAll("mark.find-match")).toHaveLength(1);
    expect(status()).toBe("1 of 1");
  });

  it("a scope reload must not issue a new find reveal", async () => {
    setup({ booted: true });
    seedAncillary();
    seedAncillary("abc123");
    const rendered = renderPane();
    expect(rendered.container.querySelectorAll("mark.find-match")).toHaveLength(1);
    expect(status()).toBe("1 of 1");
    act(() => {
      useUi.setState({ scope: "abc123" });
    });
    await flushFrame();
    // Find reveals only through requests; the reload must issue none. (The
    // pane's own scroll-memory restore may scroll; that is not find's.)
    const before = findController("main").getSnapshot().reveal;
    act(() => {
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "abc123", path, 3, false),
        diff(path, [line(3)]),
      );
    });
    await waitFor(() => expect(status()).toBe("1 of 1"));
    const after = findController("main").getSnapshot().reveal;
    expect(after?.id).toBe(before?.id);
    expect(after?.state === "pending").toBe(false);
  });
});

describe("command and document transitions", () => {
  it("changing to a cached file starts at the new reader place, not old file ordinal", async () => {
    setup();
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", path, 3, false),
      diff(
        path,
        Array.from({ length: 210 }, (_, i) => line(i + 1, i === 199 ? "needle" : "hay")),
      ),
    );
    const b = "src/b.ts";
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", b, 3, false),
      diff(
        b,
        Array.from({ length: 210 }, (_, i) => line(i + 1, i === 9 || i === 199 ? "needle" : "hay")),
      ),
    );
    await flushFrame();
    render(<FindBar panelId="main" />);
    expect(useUi.getState().find.main?.current?.line).toBe(200);
    const unpub = publishReaderAnchor("main", () => ({
      key: "RIGHT:1",
      sectionPath: b,
      offsetTop: 0,
    }));
    act(() => {
      useUi.setState({
        path: b,
        panels: { active: "main", panels: [{ id: "main", path: b, dir: null }] },
      });
    });
    const newDocId = docIdOf(fixtureRef, "head", b, null)!;
    act(() => {
      findController("main").placeRestored(newDocId);
    });
    await flushFrame();
    const current = useUi.getState().find.main?.current;
    unpub();
    expect(current).toMatchObject({ section: b, line: 10 });
  });

  it("a new selection prefill into an open bar remains selected", () => {
    setup();
    render(<FindBar panelId="main" />);
    act(() => {
      findController("main").open("other");
    });
    const input = screen.getByRole("textbox");
    expect(input).toBeInstanceOf(HTMLInputElement);
    if (!(input instanceof HTMLInputElement)) throw new Error("not HTMLInputElement");
    expect(input.value).toBe("other");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
  });

  it("find-current requested again after scrolling away still reveals when there is just one match", async () => {
    setup({ booted: true });
    seedAncillary();
    renderPane();
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView");
    fireEvent.wheel(document.querySelector(".diff")!, { deltaY: 100 });
    act(() => {
      findController("main").next();
    });
    expect(reveal).toHaveBeenCalled();
  });
});

describe("geometry and cancellation", () => {
  it("an index rebuild after late loading must remeasure native scrollbar inset", async () => {
    setup();
    // Resize observations reach only the observers watching the element that
    // resized, as in a browser: a pane nobody observes never remeasures.
    const observers: { cb: () => void; watched: Set<Element> }[] = [];
    class StubRO {
      private readonly entry: { cb: () => void; watched: Set<Element> };
      constructor(cb: () => void) {
        this.entry = { cb, watched: new Set() };
        observers.push(this.entry);
      }
      observe(element: Element) {
        this.entry.watched.add(element);
      }
      unobserve(element: Element) {
        this.entry.watched.delete(element);
      }
      disconnect() {
        this.entry.watched.clear();
      }
    }
    const resized = (element: Element): void =>
      observers.filter((o) => o.watched.has(element)).forEach((o) => o.cb());
    vi.stubGlobal("ResizeObserver", StubRO);
    const { container } = render(
      <div>
        <div className="diff" data-diff-root />
        <FindBar panelId="main" />
      </div>,
    );
    const pane = container.querySelector(".diff")!;
    Object.defineProperty(pane, "offsetHeight", { value: 300, configurable: true });
    Object.defineProperty(pane, "clientHeight", { value: 285, configurable: true });
    await act(async () => {
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "head", path, 3, false),
        diff(path, [line(1), line(2)]),
      );
      resized(pane); // the late rows bring the pane's horizontal scrollbar
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    const parent = pane.parentElement;
    expect(parent).toBeInstanceOf(HTMLElement);
    if (!(parent instanceof HTMLElement)) throw new Error("not HTMLElement");
    expect(parent.style.getPropertyValue("--find-inset-bottom")).toBe("15px");
  });

  it("a wheel gesture cancels a deferred find reveal", async () => {
    setup({ booted: true });
    seedAncillary();
    waits.hold = true;
    const { container } = renderPane();
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() => {
      findController("main").open("needle");
    });
    const pane = container.querySelector(".diff")!;
    fireEvent.wheel(pane, { deltaY: 100 });
    await act(async () => {
      waits.hold = false;
      const row = document.createElement("tr");
      row.dataset.lineKey = "RIGHT:99";
      pane.querySelector("tbody")!.append(row);
      const live = waits.pending.filter((w) => w.live);
      live.forEach((w) => w.done(w.find()));
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(reveal).not.toHaveBeenCalled();
  });
});

describe("§10.9 acceptance", () => {
  it("a cached context or whitespace switch updates the count", async () => {
    seedTwoDisplays();
    await flushFrame(); // drain setup work, so only the switch can update the count
    act(() => {
      findController("main").open("needle");
    });
    await flushFrame();
    expect(status()).toBe("1 of 1");
    act(() => {
      useUi.setState({ hideWhitespace: true });
    });
    await flushFrame();
    expect(status()).toMatch(/of 2$/);
  });
});
