// web/src/components/DiffPane.readerPlace.part3.test.tsx
// Integration tests for the reader-place hook: behaviour the pure rules
// cannot see (DOM events, the observer, the divider), and structural
// performance guards. Geometry comes from the same kind of layout model as
// DiffPane.threadCollapseScroll.test.tsx.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

import * as chunkRecyclerModule from "../lib/chunkRecycler.ts";
import { CHUNK_ROWS } from "../lib/largeDiff.ts";
import {
  checkAnnotationsKey,
  diffKey,
  highlightKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { emptyNotes, fixtureRef, makeReview, makeSession, resetUi } from "../test/fixtures.tsx";
import { setWrap, useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

// A pass-through, so the performance guards can count anchor captures.
vi.mock("../lib/panels.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/panels.ts")>();
  return { ...real, captureContextAnchors: vi.fn(real.captureContextAnchors) };
});

const ROWS = 60;

const oldBlobOf = (path: string): string => `old-${path}`;
const newBlobOf = (path: string): string => `new-${path}`;

const diffFor = (path: string, text: (i: number) => string = (i) => `line ${i}`) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      oldBlob: oldBlobOf(path),
      newBlob: newBlobOf(path),
      displayPath: path,
      status: "modified",
      binary: false,
      additions: ROWS,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: Array.from({ length: ROWS }, (_, i) => ({
            type: "add",
            oldNumber: null,
            newNumber: i + 1,
            text: text(i + 1),
          })),
        },
      ],
    },
  ],
});

let scroller: HTMLElement;
/** Row height: 20px, or 40px while `wrap` is on and the row's text is long. */
const rowHeight = (row: HTMLTableRowElement): number =>
  row.style.height
    ? Number.parseFloat(row.style.height)
    : useUi.getState().wrap && (row.textContent ?? "").length > 40
      ? 40
      : 20;

const rowDocTop = (row: HTMLTableRowElement): number => {
  let top = 0;
  for (const other of row.closest("table")?.rows ?? []) {
    if (other === row) return top;
    top += rowHeight(other);
  }
  return top;
};

const installLayoutModel = (): void => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === scroller || this.classList.contains("diff")) return new DOMRect(0, 0, 800, 500);
    const scrollerEl =
      this.closest<HTMLElement>(".diff") ??
      (this instanceof HTMLElement && this.classList.contains("diff") ? this : scroller);
    const scrollTop = scrollerEl?.scrollTop ?? 0;
    if (this instanceof HTMLTableSectionElement) {
      const rows = [...this.rows];
      const top = rows[0] ? rowDocTop(rows[0]) : 0;
      const height = rows.reduce((sum, row) => sum + rowHeight(row), 0);
      return new DOMRect(0, top - scrollTop, 800, height);
    }
    const row = this.closest("tr");
    if (row) return new DOMRect(0, rowDocTop(row) - scrollTop, 800, rowHeight(row));
    return new DOMRect(0, -scrollTop, 800, ROWS * 20);
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

/** Seeds a file's diff at every context the tests switch to. */
const seed = (path: string, text?: (i: number) => string): void => {
  for (const context of [3, 12]) {
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", path, context, true),
      diffFor(path, text),
    );
  }
};

const renderPane = (path: string, focusLine: string | null = null): void => {
  resetUi({ scope: "head", path, hideWhitespace: true, booted: true, view: "split", focusLine });
  const session = makeSession();
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  // Each side's highlighting is already known (and unhighlighted), so no test
  // depends on a /highlight fetch that nothing answers.
  for (const [blob, rev] of [
    [oldBlobOf(path), session.base],
    [newBlobOf(path), session.head],
  ] as const) {
    queryClient.setQueryData(highlightKey(fixtureRef, blob, rev, path), {
      blob,
      language: null,
      lines: null,
    });
  }
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview());
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  render(<DiffPane />, { wrapper });
  scroller = document.querySelector<HTMLElement>(".diff")!;
};

const scrollTo = (top: number): void => {
  act(() => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event("scroll"));
  });
};

/**
 * The hook's correction windows run on `performance.now()`. Here it moves only
 * through `settle`, by exactly the time a test says passes, so a busy machine
 * cannot lapse a window between two steps.
 */
let clock = 0;
beforeEach(() => {
  clock = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});

const settle = async (ms = 100): Promise<void> => {
  clock += ms;
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
};

const topOf = (selector: string): number =>
  document.querySelector(selector)!.getBoundingClientRect().top;

/** Rows whose text is long enough to wrap to 40px while `wrap` is on. */
const alternatingLong = (i: number): string => (i % 2 ? "x".repeat(60) : "short");

const TIMEOUT = { timeout: 20_000 };

/** A head-side FAILURE annotation on one line of src/a.ts. */
const annotationAt = (line: number) => ({
  annotation: {
    id: `a${line}`,
    checkKey: "CI / lint",
    checkName: "CI / lint",
    workflowName: null,
    checkUrl: "https://github.com/octo/purr/actions/runs/1",
    path: "src/a.ts",
    startLine: line,
    endLine: line,
    startColumn: null,
    endColumn: null,
    level: "FAILURE" as const,
    title: "SyntaxError",
    message: `problem on ${line}`,
    rawDetails: null,
  },
  sourceRev: "head-sha",
  provenance: null,
});

describe("reader place: the window a display change asks for", TIMEOUT, () => {
  beforeEach(() => installLayoutModel());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("a context change holds the place for the long window: rows landing a second later are corrected", async () => {
    const fire: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class StubObserver implements ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          fire.push(() => callback([], this));
        }
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    seed("src/a.ts");
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy(),
    );
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => document.querySelectorAll("tr").length * 20,
    });
    act(() => fire.forEach((run) => run())); // the observer's baseline
    scrollTo(600);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    act(() => useUi.setState({ context: 12 }));
    // Past the short window (600ms), inside the long one (4s): CI annotations
    // above the focused line land, as they do once their line maps load.
    await settle(1500);
    act(() => {
      queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), {
        scope: "head",
        view: "head-sha",
        head: "head-sha",
        items: [annotationAt(5), annotationAt(10)],
        runs: [],
        truncated: [],
      });
    });
    await vi.waitFor(() => expect(document.querySelectorAll("tr.annotation-row")).toHaveLength(2));
    act(() => fire.forEach((run) => run()));
    await settle(100);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
  });
});

describe("reader place: a refetched file on the same document", TIMEOUT, () => {
  beforeEach(() => installLayoutModel());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("a whitespace refetch does not re-centre the focused line: the place holds", async () => {
    // Centring for real, as the browser does, so a stray centre call shows.
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      const pane = this.closest<HTMLElement>(".diff");
      if (!pane) return;
      const rect = this.getBoundingClientRect();
      pane.scrollTop += rect.top + rect.height / 2 - 250;
    });
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/a.ts", 3, true),
      diffFor("src/a.ts"),
    );
    // The whitespace-visible rows arrive from the server a moment later.
    const pending: { deliver?: (response: Response) => void } = {};
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/diff?") && !url.includes("ignoreWhitespace=1")) {
          return new Promise<Response>((resolve) => {
            pending.deliver = resolve;
          });
        }
        return new Promise(() => {});
      }),
    );
    renderPane("src/a.ts", "RIGHT:40");
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy(),
    );
    scrollTo(600);
    const before = topOf('tr[data-right-key="RIGHT:40"]');
    expect(before).not.toBe(240); // not already where centring would put it
    act(() => useUi.setState({ hideWhitespace: false }));
    // The correction settles; then the rows land, still inside its window.
    await settle(300);
    expect(pending.deliver).toBeDefined();
    act(() => pending.deliver?.(new Response(JSON.stringify(diffFor("src/a.ts")))));
    await vi.waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await settle(200);
    expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
  });
});

/** An IntersectionObserver the test drives: it reports a chunk entering or leaving on demand. */
class DrivenObserver {
  static all: DrivenObserver[] = [];
  /** Where the test last put each target: in the near band or out of it. */
  static near = new Map<Element, boolean>();
  readonly targets: Element[] = [];
  constructor(private readonly callback: (entries: IntersectionObserverEntry[]) => void) {
    DrivenObserver.all.push(this);
  }
  /** Like a real observer, (re-)observing a target reports its current intersection, asynchronously. */
  observe(target: Element): void {
    this.targets.push(target);
    if (!DrivenObserver.near.has(target)) return;
    setTimeout(() => {
      const near = DrivenObserver.near.get(target);
      if (near !== undefined && this.targets.includes(target)) this.fire(target, near);
    }, 0);
  }
  unobserve(target: Element): void {
    const at = this.targets.indexOf(target);
    if (at >= 0) this.targets.splice(at, 1);
  }
  disconnect(): void {
    DrivenObserver.all = DrivenObserver.all.filter((observer) => observer !== this);
  }
  fire(target: Element, isIntersecting: boolean): void {
    const rect = target.getBoundingClientRect();
    const entry: IntersectionObserverEntry = {
      boundingClientRect: rect,
      intersectionRatio: isIntersecting ? 1 : 0,
      intersectionRect: rect,
      isIntersecting,
      rootBounds: null,
      target,
      time: 0,
    };
    this.callback([entry]);
  }
}

/** The chunk `<tbody>` holding the row with `key`, or its placeholder by position. */
const chunkOf = (key: string): Element =>
  document.querySelector(`tr[data-right-key="${key}"]`)!.closest("tbody")!;

const allChunks = (): Element[] => [...document.querySelectorAll(".diff-table > tbody")];

/** Reports `target` entering or leaving the near band to every observer watching it. */
const report = (target: Element, isIntersecting: boolean): void => {
  DrivenObserver.near.set(target, isIntersecting);
  for (const observer of DrivenObserver.all) {
    if (observer.targets.includes(target)) observer.fire(target, isIntersecting);
  }
};

const drive = (target: Element, isIntersecting: boolean): void => {
  act(() => report(target, isIntersecting));
};

/** 260 rows of mixed length: three chunks, heights 20px or 40px while wrapped. */
const seedTall = (): void => {
  const lines = Array.from({ length: 260 }, (_, i) => ({
    type: "add",
    oldNumber: null,
    newNumber: i + 1,
    text: alternatingLong(i + 1),
  }));
  const file = {
    ...diffFor("src/a.ts").files[0]!,
    additions: 260,
    hunks: [{ header: "", oldStart: 0, newStart: 1, lines }],
  };
  for (const context of [3, 12]) {
    queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/a.ts", context, true), {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [file],
    });
  }
};

describe("reader place: recycled chunks", TIMEOUT, () => {
  beforeEach(() => {
    installLayoutModel();
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      const pane = this.closest<HTMLElement>(".diff");
      if (!pane) return;
      const rect = this.getBoundingClientRect();
      pane.scrollTop += rect.top + rect.height / 2 - 250;
      pane.dispatchEvent(new Event("scroll"));
    });
    DrivenObserver.all = [];
    DrivenObserver.near = new Map();
    vi.stubGlobal("IntersectionObserver", DrivenObserver);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  /** Mounts every chunk (all "near"), as a reader who scrolled through would have. */
  const mountAll = async (): Promise<void> => {
    for (const target of allChunks()) drive(target, true);
    await settle(50);
  };

  it("a chunk recycled above the reader leaves the focused line where it was", async () => {
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await mountAll();
    await vi.waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:180"]')).toBeTruthy(),
    );
    scrollTo(3020);
    await settle(700); // past any window the mount opened
    const before = topOf('tr[data-right-key="RIGHT:180"]');
    const first = chunkOf("RIGHT:1");
    drive(first, false);
    await settle(50);
    expect(first.classList.contains("row-chunk-placeholder")).toBe(true);
    expect(topOf('tr[data-right-key="RIGHT:180"]')).toBe(before);
  });

  it("a jump into a recycled chunk mounts it in the same render", async () => {
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await mountAll();
    await settle(700);
    const first = chunkOf("RIGHT:1");
    drive(first, false);
    await settle(50);
    expect(document.querySelector('tr[data-right-key="RIGHT:5"]')).toBeNull();
    act(() => useUi.setState({ flashLine: "RIGHT:5" }));
    expect(document.querySelector('tr[data-right-key="RIGHT:5"]')).toBeTruthy();
    act(() => useUi.setState({ flashLine: null }));
    expect(document.querySelector('tr[data-right-key="RIGHT:5"]')).toBeTruthy();
  });

  it("a chunk with an open composer keeps its text and stays mounted when it scrolls away", async () => {
    let unmounted = false;
    const realCreate = chunkRecyclerModule.createChunkRecycler;
    vi.spyOn(chunkRecyclerModule, "createChunkRecycler").mockImplementation((deps) => {
      const recycler = realCreate(deps);
      return {
        ...recycler,
        requestUnmount: (element, request) => {
          const original = request.unmount;
          recycler.requestUnmount(element, {
            ...request,
            unmount: () => {
              unmounted = true;
              original();
            },
          });
        },
      };
    });
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await mountAll();
    await settle(700);
    act(() =>
      useUi.setState({
        composer: { path: "src/a.ts", side: "RIGHT", line: 10 },
        focusLine: "RIGHT:180",
      }),
    );
    const box = await vi.waitFor(() => {
      const found = document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea");
      expect(found).toBeTruthy();
      return found!;
    });
    fireEvent.change(box, { target: { value: "half a thought" } });
    drive(chunkOf("RIGHT:1"), false);
    await settle(50);
    expect(unmounted).toBe(false);
    expect(document.querySelector('tr[data-right-key="RIGHT:10"]')).toBeTruthy();
    expect(
      document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea")?.value,
    ).toBe("half a thought");
  });

  it("a pinned chunk that left the band unmounts once its pin clears", async () => {
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await mountAll();
    await settle(700);
    act(() => useUi.setState({ focusLine: "RIGHT:5" }));
    await settle(700);
    const first = chunkOf("RIGHT:1");
    drive(first, false);
    await settle(50);
    expect(first.classList.contains("row-chunk-placeholder")).toBe(false);
    act(() => useUi.setState({ focusLine: "RIGHT:180" }));
    await settle(700);
    expect(first.classList.contains("row-chunk-placeholder")).toBe(true);
  });

  it("a chunk whose mount lands after it left the band unmounts again", async () => {
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await settle(50);
    const late = allChunks()[4]!;
    expect(late.classList.contains("row-chunk-placeholder")).toBe(true);
    let switches = 0;
    const seen = new MutationObserver((records) => {
      switches += records.length;
    });
    seen.observe(late, { attributeFilter: ["class"] });
    // In and out before the transition that mounts it renders.
    act(() => {
      report(late, true);
      report(late, false);
    });
    // The mount is a transition: on a slow machine it can land after any fixed wait.
    await vi.waitFor(() => expect(switches).toBeGreaterThanOrEqual(2), { timeout: 5000 });
    seen.disconnect();
    expect(late.classList.contains("row-chunk-placeholder")).toBe(true);
  });

  it("an unmount waits for the correction session to end", async () => {
    seedTall();
    renderPane("src/a.ts", "RIGHT:180");
    await mountAll();
    await settle(700);
    act(() => setWrap(false)); // opens a 600ms session
    const first = chunkOf("RIGHT:1");
    drive(first, false);
    await settle(50);
    expect(first.classList.contains("row-chunk-placeholder")).toBe(false);
    await settle(700);
    expect(first.classList.contains("row-chunk-placeholder")).toBe(true);
  });

  // 50 chunks show the bound as well as 200 would; the browser benchmark
  // (perf/, `single-full-scroll`) scrolls the 10,000-line file for real.
  it(
    "scrolling a 2,500-line file end to end keeps the mounted rows bounded",
    { timeout: 20_000 },
    async () => {
      const lines = Array.from({ length: 2_500 }, (_, i) => ({
        type: "add",
        oldNumber: null,
        newNumber: i + 1,
        text: `l${i + 1}`,
      }));
      const file = {
        ...diffFor("src/a.ts").files[0]!,
        additions: 2_500,
        hunks: [{ header: "", oldStart: 0, newStart: 1, lines }],
      };
      queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/a.ts", 3, true), {
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
        files: [file],
      });
      renderPane("src/a.ts");
      await settle(50);
      // The near band moves down the file: each step one chunk enters, the one three back leaves.
      for (let index = 0; index < allChunks().length; index++) {
        drive(allChunks()[index]!, true);
        if (index >= 3) drive(allChunks()[index - 3]!, false);
        await settle(20);
        expect(document.querySelectorAll("tr[data-right-key]").length).toBeLessThanOrEqual(
          4 * CHUNK_ROWS,
        );
      }
    },
  );
});
