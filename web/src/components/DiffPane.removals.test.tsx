// Code a later push took away shows in All changes where it was: one folded line a spot, opened
// in place. The rows are measured by their place in the table, so holding the reader's line is
// checked as `DiffPane.splice.test.tsx` does.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  ChangedSinceReviewEntry,
  DiffLine,
  DiffResponse,
  ItemWrite,
  MarkBatchRequest,
  MarkBatchResponse,
  MarksPayload,
  MovedSinceReview,
  RemovalItem,
  RemovalPlacement,
  SessionPayload,
  Side,
} from "@purr/api-types";

import { resetGestureTrackingForTests, setGestureActiveForTesting } from "../lib/gesture.ts";
import { scrollMemory } from "../lib/panels.ts";
import {
  checkAnnotationsKey,
  diffKey,
  fileBlameKey,
  marksKey,
  marksPrefix,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import {
  beginLineSelection,
  focusOn,
  focusOnRow,
  openFileComposer,
  setActivePanelPath,
  toggleRemoval,
  toggleShowRemoved,
  useUi,
  type NavCursor,
} from "../store.ts";
import {
  emptyAnnotations,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { openTakenLines, toggleCurrentHunkReviewed } from "../actions.ts";
import { runLineComment, runLineNote } from "../lib/commandPalette.ts";
import { goneKey, isGoneKey } from "../lib/gonePath.ts";
import { resetPendingReview } from "../lib/pendingReview.ts";
import { queryClient } from "../queryClient.ts";
import { DiffPane } from "./DiffPane.tsx";

const PATH = "src/widget.ts";
const ROW = 20;
const PANE = { width: 800, height: 400 };

const range = (from: number, to: number): DiffLine[] =>
  Array.from({ length: to - from + 1 }, (_, index) => ({
    type: "context",
    oldNumber: from + index,
    newNumber: from + index,
    text: `line ${from + index}`,
  }));

/** Lines 10 to 19 with 15 changed; then 60 to 159 with 100 changed. */
const DIFF: DiffResponse = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: PATH,
      path: PATH,
      oldBlob: null,
      newBlob: null,
      displayPath: PATH,
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 2,
      hunks: [
        {
          header: "a()",
          oldStart: 10,
          newStart: 10,
          lines: [
            ...range(10, 14),
            { type: "del", oldNumber: 15, newNumber: null, text: "old 15" },
            { type: "add", oldNumber: null, newNumber: 15, text: "new 15" },
            ...range(16, 19),
          ],
        },
        {
          header: "b()",
          oldStart: 60,
          newStart: 60,
          lines: [
            ...range(60, 99),
            { type: "del", oldNumber: 100, newNumber: null, text: "old 100" },
            { type: "add", oldNumber: null, newNumber: 100, text: "new 100" },
            ...range(101, 159),
          ],
        },
      ],
    },
  ],
};

const above = (
  line: number,
  owner: number | null = null,
  side: Side = "RIGHT",
): RemovalPlacement => ({
  key: `${side}:${line}`,
  above: { side, line },
  headLine: line,
  owner: owner === null ? null : { side: "RIGHT", line: owner },
  look: [],
  onChanged: false,
  done: [],
  left: 1,
});

const removal = (
  id: string,
  lines: number,
  place: RemovalPlacement,
  over: Partial<RemovalItem> = {},
): RemovalItem => ({
  id,
  version: `${id}-v1`,
  kind: "removed",
  count: lines,
  left: lines,
  done: [],
  firstLine: `${id} says 1`,
  placements: [{ ...place, left: over.left ?? lines }],
  ...over,
});

const sessionWith = (items: RemovalItem[], path = PATH): SessionPayload => {
  const base = makeSession({ headFiles: [makeFile(path, { blob: "blob-at-head" })] });
  return {
    ...base,
    summary: {
      ...base.summary,
      changedSinceReview:
        items.length === 0
          ? []
          : [
              {
                path,
                headPath: path,
                status: "changed",
                lines: items.reduce((sum, item) => sum + item.left, 0),
                groups: [],
                fileId: "base:src/widget.ts",
                items,
              },
            ],
    },
  };
};

const requests: string[] = [];
/** Answers held until the test lets them go; null answers at once. */
let held: (() => void)[] | null = null;
let failText = false;
let items: RemovalItem[] = [];

const answer = (payload: unknown): Promise<unknown> => {
  const response = { ok: true, json: () => Promise.resolve(payload) };
  if (held === null) return Promise.resolve(response);
  return new Promise((resolve) => held!.push(() => resolve(response)));
};

/** The writes sent, each answered (with the items it left) or refused by the test. */
const writes: {
  body: MarkBatchRequest;
  answer: (
    left: RemovalItem[],
    removedLines: number,
    restoredLines?: number,
    movedLines?: number,
  ) => void;
  refuse: (code: string) => void;
}[] = [];

const batchAnswer = (
  left: RemovalItem[],
  removedLines: number,
  restoredLines = 0,
  movedLines = 0,
): Partial<MarkBatchResponse> => {
  const session = sessionWith(left);
  return {
    base: session.base,
    head: session.head,
    coverage: {},
    files: [],
    summary: session.summary,
    views: [],
    transactionId: "t1",
    blocked: [],
    removedLines,
    restoredLines,
    movedLines,
    at: 2,
    committed: 2,
    epoch: 1,
    undoTop: null,
    identities: {},
    mode: "shown",
  };
};

const stubFetch = (): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const params = new URL(url, "http://x").searchParams;
      if (url.includes("/marks/batch")) {
        const body: MarkBatchRequest = JSON.parse(typeof init?.body === "string" ? init.body : "");
        return new Promise((resolve) => {
          writes.push({
            body,
            answer: (...left) =>
              resolve({ ok: true, json: () => Promise.resolve(batchAnswer(...left)) }),
            refuse: (code) =>
              resolve({
                ok: false,
                status: 400,
                statusText: "no",
                json: () => Promise.resolve({ error: "no longer as it was shown", code }),
              }),
          });
        });
      }
      if (url.includes("/removed-text?")) {
        requests.push(url);
        if (failText) {
          return Promise.resolve({
            ok: false,
            status: 404,
            statusText: "no",
            text: () => Promise.resolve("no"),
            json: () => Promise.resolve({ error: "no" }),
          });
        }
        const item = items.find(({ id }) => id === params.get("item"))!;
        return answer({
          id: item.id,
          lines: Array.from({ length: item.count }, (_, i) => `${item.id} says ${i + 1}`),
          html: null,
        });
      }
      if (url.includes("/lines?")) {
        const from = Number(params.get("from"));
        const to = Number(params.get("to"));
        return answer({
          rev: params.get("rev") ?? "",
          path: params.get("path") ?? "",
          from,
          to,
          lines: Array.from({ length: to - from + 1 }, (_, index) => `L${from + index}`),
        });
      }
      if (url.includes("/blob?")) {
        return answer({
          owner: "acme",
          repo: "widgets",
          rev: params.get("rev") ?? "",
          oid: "b".repeat(40),
          path: params.get("path") ?? "",
          size: 9_000_000,
          tooLarge: true,
        });
      }
      return new Promise(() => {});
    }),
  );
};

type Observer = { callback: ResizeObserverCallback; targets: Set<Element>; self: ResizeObserver };
const observers: Observer[] = [];

const rowsOf = (root: Element): { row: Element; height: number }[] =>
  [...root.querySelectorAll("tr")].map((row) => {
    const style = (row as HTMLElement).style.height;
    return { row, height: style ? Number.parseFloat(style) : ROW };
  });

const geometry = (element: Element): DOMRect => {
  if (element.classList.contains("diff")) return new DOMRect(0, 0, PANE.width, PANE.height);
  const root = element.closest<HTMLElement>(".diff");
  if (root === null) return new DOMRect(0, 100_000, PANE.width, 0);
  let top = -root.scrollTop;
  let first: number | null = null;
  let height = 0;
  for (const { row, height: each } of rowsOf(root)) {
    if (element === row || element.contains(row)) {
      first ??= top;
      height += each;
    }
    top += each;
  }
  return first === null
    ? new DOMRect(0, 100_000, PANE.width, 0)
    : new DOMRect(0, first, PANE.width, height);
};

let pane: HTMLElement;
let client: QueryClient;

const frame = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  act(() => {
    for (const { callback, targets, self } of observers) {
      callback(
        [...targets].map((target): ResizeObserverEntry => {
          const box = target.isConnected ? geometry(target) : new DOMRect(0, 0, 0, 0);
          const size = [{ blockSize: box.height, inlineSize: box.width }];
          return {
            target,
            borderBoxSize: size,
            contentBoxSize: size,
            devicePixelContentBoxSize: size,
            contentRect: new DOMRect(0, 0, box.width, box.height),
          };
        }),
        self,
      );
    }
  });
};
const frames = async (count: number): Promise<void> => {
  for (let index = 0; index < count; index++) await frame();
};

const open = async (
  shown: RemovalItem[],
  scope = "head",
  {
    marks = emptyMarks,
    on,
    diff = DIFF,
    panelId,
    path = PATH,
    session = sessionWith(shown, path),
  }: {
    marks?: MarksPayload;
    on?: QueryClient;
    diff?: DiffResponse;
    panelId?: string;
    path?: string;
    session?: SessionPayload;
  } = {},
): Promise<void> => {
  items = shown;
  client =
    on ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), emptyReview);
  client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  client.setQueryData(movesKey(fixtureRef, "unbound", scope), {
    base: session.base,
    head: session.head,
    moves: [],
    limited: false,
    skippedFiles: 0,
    skippedPaths: [],
  });
  client.setQueryData(marksKey(fixtureRef, "unbound", scope, "shown"), marks);
  client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, marks);
  client.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);
  for (const hidden of isGoneKey(path) ? [] : [true, false]) {
    client.setQueryData(diffKey(fixtureRef, "unbound", scope, path, 3, hidden), diff);
  }
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<DiffPane panelId={panelId} />, { wrapper });
  pane = document.querySelector<HTMLElement>("[data-diff-root]")!;
  Object.defineProperty(pane, "clientHeight", { configurable: true, value: PANE.height });
  Object.defineProperty(pane, "clientWidth", { configurable: true, value: PANE.width });
  Object.defineProperty(pane, "scrollHeight", {
    configurable: true,
    get: () => rowsOf(pane).reduce((sum, { height }) => sum + height, 0),
  });
  await frames(3);
};

const heads = (): HTMLButtonElement[] =>
  screen.queryAllByRole<HTMLButtonElement>("button", {
    name: /you reviewed (was|were) removed here/,
  });
const headWith = (text: string): HTMLButtonElement =>
  heads().find((head) => head.textContent.includes(text))!;
const removedLines = (): string[] =>
  [...pane.querySelectorAll("tr[data-removed-line]")].map(
    (row) => row.textContent?.replace(/^−/, "") ?? "",
  );
/** The key of the folded row that says removal `id`'s first line. */
const removalKeyAt = (id: string): string =>
  heads()
    .find((head) => head.textContent.includes(`${id} says`))!
    .closest("tr")!
    .getAttribute("data-removal-key")!;
const [file] = DIFF.files;
/** `DIFF` with a line added after 65, or as a push leaves it without that. */
const diffAt = (isPushed: boolean): DiffResponse => ({
  ...DIFF,
  files: [
    {
      ...file!,
      newBlob: isPushed ? "pushed" : "before",
      hunks: file!.hunks.map((hunk, at) =>
        at === 0
          ? hunk
          : {
              ...hunk,
              lines: hunk.lines.flatMap((line): DiffLine[] => {
                const now =
                  line.newNumber === null || line.newNumber <= 65 || isPushed
                    ? line
                    : { ...line, newNumber: line.newNumber + 1 };
                return line.newNumber === 65 && !isPushed
                  ? [now, { type: "add", oldNumber: null, newNumber: 66, text: "kept" }]
                  : [now];
              }),
            },
      ),
    },
  ],
});
/** The push that takes that line, and leaves `items`. */
const pushTookLine = async (): Promise<void> => {
  act(() => {
    for (const hidden of [true, false]) {
      client.setQueryData(
        diffKey(fixtureRef, "after-the-push", "head", PATH, 3, hidden),
        diffAt(true),
      );
    }
    client.setQueryData(
      marksKey(fixtureRef, "after-the-push", "head", "shown"),
      client.getQueryData(marksKey(fixtureRef, "unbound", "head", "shown")),
    );
    client.setQueryData(sessionKey(fixtureRef), {
      ...sessionWith(items),
      snapshotId: "after-the-push",
    });
  });
  await frames(8);
};

/** What Shift+R says once its target is another, or gone. */
const LOST = "What you were on has changed. Click a line first";
/** Shift+R. */
const shortcut = async (): Promise<void> => {
  await act(async () => void toggleCurrentHunkReviewed());
  await frames(2);
};
/** A removed line's first line-number cell. */
const removedGutter = (row: HTMLTableRowElement): HTMLElement =>
  [...row.cells].find((cell) => !cell.matches("[data-blame-col]"))!;
const click = async (element: Element): Promise<void> => {
  fireEvent.click(element);
  await frames(6);
};
const rowAt = (line: number): HTMLElement =>
  pane.querySelector<HTMLElement>(`tr[data-right-key="RIGHT:${line}"]`)!;
const topOf = (element: Element): number => element.getBoundingClientRect().top;
const readAt = async (element: Element, offset: number): Promise<void> => {
  pane.scrollTop += topOf(element) - offset;
  fireEvent.scroll(pane);
  await frames(3);
};

beforeEach(() => {
  observers.length = 0;
  requests.length = 0;
  writes.length = 0;
  held = null;
  failText = false;
  scrollMemory.clear();
  resetGestureTrackingForTests();
  class WatchingObserver implements ResizeObserver {
    private readonly targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) {
      observers.push({ callback, targets: this.targets, self: this });
    }
    observe(target: Element): void {
      this.targets.add(target);
    }
    unobserve(target: Element): void {
      this.targets.delete(target);
    }
    disconnect(): void {
      this.targets.clear();
    }
  }
  vi.stubGlobal("ResizeObserver", WatchingObserver);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return geometry(this);
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  stubFetch();
  resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "unified" });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Code that came back (or for "check", that may have) at lines `from` to `to`. */
const returned = (
  kind: "back" | "check",
  from: number,
  to: number,
  owner: number | null = null,
): RemovalItem => {
  const left = to - from + 1;
  const place = {
    ...above(from, owner),
    look: [[from, to]] as [number, number][],
    onChanged: from === owner && from === to,
    left,
  };
  return removal(kind, left, place, { kind, placements: [place] });
};
const rewrite = (lines: number, line: number): RemovalItem =>
  removal(
    "old",
    lines,
    { ...above(line, line), look: [[line, line]], onChanged: true },
    { kind: "rewritten" },
  );
const wasButton = (): HTMLButtonElement =>
  screen.getByRole<HTMLButtonElement>("button", { name: "Show what this line was" });

describe.each(["unified", "split"] as const)(
  "other changes to reviewed code in %s view",
  (view) => {
    beforeEach(() => act(() => useUi.setState({ view, hideWhitespace: false })));

    it("a rewritten line says so at its end, and opens to what it was, right above it", async () => {
      await open([rewrite(2, 15)]);
      expect(heads()).toHaveLength(0);
      const line = rowAt(15);
      expect(line.contains(wasButton())).toBe(true);
      expect(requests).toEqual([]);
      const rows = pane.querySelectorAll("tr").length;
      await click(wasButton());
      expect(removedLines()).toEqual(["old says 1", "old says 2"]);
      expect(rowAt(15).previousElementSibling!.textContent).toContain("old says 2");
      expect(wasButton().getAttribute("aria-expanded")).toBe("true");
      // It is reviewed with the new line, so nothing here ticks it.
      expect(pane.querySelectorAll("[data-removed-line] [data-action-host]")).toHaveLength(0);
      expect(pane.querySelectorAll("tr")).toHaveLength(rows + 2);
      await click(wasButton());
      expect(removedLines()).toEqual([]);
    });

    it("a changed line that came back is marked at its end, with no line more", async () => {
      await open([]);
      const rows = pane.querySelectorAll("tr").length;
      cleanup();
      await open([returned("back", 15, 15, 15), returned("check", 100, 100, 100)]);
      expect(pane.querySelectorAll("tr")).toHaveLength(rows);
      expect(within(rowAt(15)).getByText("back again")).toBeTruthy();
      expect(within(rowAt(100)).getByText("check this")).toBeTruthy();
    });

    it("one that shows as unchanged has a line of its own above it, with nothing to open", async () => {
      await open([returned("back", 12, 13), returned("check", 103, 103)]);
      const back = screen.getByText("2 lines are back that you saw removed").closest("tr")!;
      expect(back.nextElementSibling).toBe(rowAt(12));
      const check = screen
        .getByText("Check this: a removal you reviewed may have come back")
        .closest("tr")!;
      expect(check.nextElementSibling).toBe(rowAt(103));
      for (const row of [back, check]) expect(within(row).queryByRole("button")).toBeNull();
    });
  },
);

describe("code that came back between two hunks", () => {
  it("opens to its lines and the ones around them, read from the file", async () => {
    await open([returned("back", 30, 31)]);
    const head = screen.getByRole("button", { name: /2 lines are back that you saw removed/ });
    await click(head);
    await waitFor(() => expect(rowAt(30)).toBeTruthy());
    expect([27, 28, 29, 30, 31, 32, 33, 34].map((n) => rowAt(n) !== null)).toEqual(
      Array.from({ length: 8 }, () => true),
    );
    expect(rowAt(35)).toBeNull();
    // Its lines are at head: there is no removed text to ask for.
    expect(requests).toEqual([]);
    await click(screen.getByRole("button", { name: /2 lines are back that you saw removed/ }));
    expect(rowAt(30)).toBeNull();
  });
});

describe.each(["unified", "split"] as const)("removed lines in %s view", (view) => {
  beforeEach(() => act(() => useUi.setState({ view })));

  it("stand folded where the code was, and say how many are left and how they start", async () => {
    await open([removal("four", 4, above(14, 15)), removal("one", 1, above(103, 100))]);
    const [four, one] = heads();
    expect(four!.textContent).toBe("4 lines you reviewed were removed herefour says 1");
    expect(one!.textContent).toBe("1 line you reviewed was removed hereone says 1");
    expect(four!.closest("tr")!.nextElementSibling).toBe(rowAt(14));
    expect(one!.closest("tr")!.nextElementSibling).toBe(rowAt(103));
    expect(four!.getAttribute("aria-expanded")).toBe("false");
    expect(removedLines()).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("open to every line, and fold again", async () => {
    await open([removal("many", 100, above(14, 15))]);
    await click(heads()[0]!);
    expect(heads()[0]!.getAttribute("aria-expanded")).toBe("true");
    expect(removedLines()).toEqual(Array.from({ length: 100 }, (_, i) => `many says ${i + 1}`));
    // The last one stands right above the row the removal does.
    const rows = [...pane.querySelectorAll("tr")].map((row): Element => row);
    expect(rows[rows.indexOf(rowAt(14)) - 1]!.textContent).toContain("many says 100");
    await click(heads()[0]!);
    expect(removedLines()).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("are red rows with no numbers, ticked where they were reviewed", async () => {
    await open([removal("some", 3, above(14, 15), { left: 2, done: [[2, 2]] })]);
    // Every row it opens to is one of the lines it says.
    expect(heads()[0]!.textContent).toBe(
      "3 lines you reviewed were removed here · 2 leftsome says 1",
    );
    await click(heads()[0]!);
    // The first line shows below by now.
    expect(heads()[0]!.textContent).toBe("3 lines you reviewed were removed here · 2 left");
    const rows = [...pane.querySelectorAll<HTMLTableRowElement>("tr[data-removed-line]")];
    expect(rows.map((row) => row.querySelector("[data-reviewed]") !== null)).toEqual([
      false,
      true,
      false,
    ]);
    for (const row of rows) {
      // No line number in any cell: only the code has text.
      expect([...row.cells].filter((cell) => cell.textContent !== "")).toHaveLength(1);
      const span = [...row.cells].reduce((sum, cell) => sum + cell.colSpan, 0);
      expect(span).toBe([...rowAt(14).querySelectorAll("td")].length);
    }
  });

  it("of one spot share a line and open together", async () => {
    await open([removal("first", 3, above(14, 15)), removal("second", 4, above(14, 15))]);
    expect(heads()).toHaveLength(1);
    expect(heads()[0]!.textContent).toBe("7 lines you reviewed were removed herefirst says 1");
    await click(heads()[0]!);
    expect(removedLines()).toHaveLength(7);
    // A thin rule between the two, and none over the first.
    const starts = [...pane.querySelectorAll("tr[data-removed-line]")].map((row) =>
      row.hasAttribute("data-removal-start"),
    );
    expect(starts).toEqual([false, false, false, true, false, false, false]);
  });
});

describe("removed lines", () => {
  it("open from the keyboard, as any button does", async () => {
    await open([removal("four", 4, above(14, 15))]);
    const head = heads()[0]!;
    head.focus();
    expect(document.activeElement).toBe(head);
    // A native button: Enter and Space are its click.
    expect(head.tagName).toBe("BUTTON");
    await click(head);
    expect(removedLines()).toHaveLength(4);
    expect(document.activeElement).toBe(heads()[0]);
  });

  it("keep the focus their button had when it is drawn anew, and take none it did not have", async () => {
    // Opened in a gap, the lines around it come too: other chunks, so another button.
    const drawnAnew = async (focused: boolean): Promise<Element | null> => {
      await open([removal("x", 2, above(30))]);
      const before = heads()[0]!;
      if (focused) before.focus();
      await click(before);
      await waitFor(() => expect(rowAt(29)).toBeTruthy());
      await frames(4);
      expect(before.isConnected).toBe(false);
      return document.activeElement;
    };
    expect(await drawnAnew(true)).toBe(heads()[0]);
    cleanup();
    act(() => useUi.setState({ openRemovals: new Set() }));
    expect(await drawnAnew(false)).toBe(document.body);
  });

  it("stay open when a push moves them, joined by one it adds beside them", async () => {
    await open([removal("four", 4, above(14, 15)), removal("shut", 2, above(103, 100))]);
    await click(heads()[0]!);
    expect(removedLines()).toHaveLength(4);
    held = [];
    items = [
      removal("four", 4, above(13)),
      removal("new", 1, above(13)),
      removal("shut", 2, above(102)),
    ];
    const pushed = { ...sessionWith(items), snapshotId: "after-the-push" };
    act(() => {
      client.setQueryData(diffKey(fixtureRef, "after-the-push", "head", PATH, 3, true), DIFF);
      client.setQueryData(sessionKey(fixtureRef), pushed);
    });
    await frames(6);
    await act(async () => {
      for (const go of held ?? []) go();
      await Promise.resolve();
    });
    await frames(4);
    expect(heads().map((head) => head.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
    expect(removedLines()).toEqual([1, 2, 3, 4].map((n) => `four says ${n}`).concat("new says 1"));
    await click(heads()[0]!);
    expect(removedLines()).toEqual([]);
  });

  it("wait for their text when a push adds lines to one", async () => {
    await open([removal("four", 4, above(14, 15))]);
    await click(heads()[0]!);
    held = [];
    items = [removal("four", 5, above(14, 15), { version: "four-v2" })];
    act(() => void client.setQueryData(sessionKey(fixtureRef), sessionWith(items)));
    await frames(6);
    expect(removedLines()).toEqual([]);
    await act(async () => {
      for (const go of held ?? []) go();
      await Promise.resolve();
    });
    await frames(4);
    expect(removedLines()).toHaveLength(5);
  });

  it("show what is known of them while a push has them read again", async () => {
    await open([removal("four", 4, above(14, 15))]);
    await click(heads()[0]!);
    held = [];
    items = [removal("four", 4, above(13))];
    const pushed = { ...sessionWith(items), snapshotId: "after-the-push" };
    act(() => {
      client.setQueryData(diffKey(fixtureRef, "after-the-push", "head", PATH, 3, true), DIFF);
      client.setQueryData(sessionKey(fixtureRef), pushed);
    });
    for (let i = 0; i < 6; i++) {
      await frames(1);
      expect(removedLines()).toHaveLength(4);
    }
    expect(heads()[0]!.closest("tr")!.parentElement!.textContent).toContain("four says 4");
  });

  it("do not break a run of lines last changed by one commit", async () => {
    const session = sessionWith([]);
    await open([removal("four", 4, above(14, 15))]);
    act(() => {
      client.setQueryData(
        fileBlameKey(fixtureRef, session.snapshotId ?? "unbound", PATH, session.head),
        {
          path: PATH,
          rev: session.head,
          from: 1,
          to: 40,
          history: "full",
          lines: Array.from({ length: 40 }, (_, i) => ({
            line: i + 1,
            oid: "one",
            short: "one",
            author: "octo",
            authorTime: "2026-01-01T00:00:00Z",
            summary: "a change",
          })),
        },
      );
      useUi.setState({ blameGutterOpen: true });
    });
    await frames(4);
    expect(rowAt(14).querySelector("[data-blame-oid]")).toBeTruthy();
    // Only the first line of a run names its author.
    expect(within(pane).queryAllByTitle("octo")).not.toHaveLength(0);
    expect(within(rowAt(14)).queryByTitle("octo")).toBeNull();
  });

  it("leave each line past them the line before it, in every chunk", async () => {
    const session = sessionWith([]);
    // The hunk's second chunk starts at line 108: the folded row took a place in its first.
    await open([removal("four", 4, above(62))]);
    act(() => {
      client.setQueryData(
        fileBlameKey(fixtureRef, session.snapshotId ?? "unbound", PATH, session.head),
        {
          path: PATH,
          rev: session.head,
          from: 1,
          to: 159,
          history: "full",
          lines: Array.from({ length: 159 }, (_, i) => ({
            line: i + 1,
            oid: i + 1 < 109 ? "one" : "two",
            short: i + 1 < 109 ? "one" : "two",
            author: "octo",
            authorTime: "2026-01-01T00:00:00Z",
            summary: "a change",
          })),
        },
      );
      useUi.setState({ blameGutterOpen: true });
    });
    await frames(4);
    expect(within(rowAt(108)).queryByTitle("octo")).toBeNull();
    expect(within(rowAt(109)).queryByTitle("octo")).not.toBeNull();
  });

  it("stay apart in a gap, and one opened there shows the lines around it, under no heading", async () => {
    await open([removal("x", 2, above(30)), removal("y", 1, above(40))]);
    expect(heads()).toHaveLength(2);
    expect(heads()[0]!.closest("tbody")!.querySelector("[data-hunk-head]")).toBeNull();
    const hunkHeads = pane.querySelectorAll("[data-hunk-head]").length;
    await click(heads()[0]!);
    await waitFor(() => expect(rowAt(29)).toBeTruthy());
    const order = [...pane.querySelectorAll("tr")]
      .map(
        (row) =>
          row.getAttribute("data-right-key") ??
          (row.hasAttribute("data-removed-line")
            ? "removed"
            : row.querySelector("button[aria-expanded]")
              ? "head"
              : ""),
      )
      .filter(Boolean);
    const at = order.indexOf("RIGHT:27");
    expect(order.slice(at, at + 10)).toEqual([
      "RIGHT:27",
      "RIGHT:28",
      "RIGHT:29",
      "head",
      "removed",
      "removed",
      "RIGHT:30",
      "RIGHT:31",
      "RIGHT:32",
      "head",
    ]);
    expect(pane.querySelectorAll("[data-hunk-head]")).toHaveLength(hunkHeads);
    expect(pane.textContent).not.toContain("context expanded around a comment");
    // What says that lines were skipped, where no heading does.
    const starts = [...pane.querySelectorAll("tbody[data-starts-gap] > tr:first-child")];
    expect(starts.map((row) => row.getAttribute("data-right-key") ?? "head")).toEqual([
      "RIGHT:27",
      "head",
    ]);
  });

  it("show in All changes only", async () => {
    const session = makeSession();
    const commit = session.commits[0]!.oid;
    act(() => useUi.setState({ scope: commit }));
    await open([removal("four", 4, above(14, 15))], commit);
    expect(rowAt(14)).toBeTruthy();
    expect(heads()).toEqual([]);
  });

  it("change nothing in a file that has none", async () => {
    await open([]);
    const without = pane.querySelector("table")!.outerHTML;
    cleanup();
    await open([removal("seen", 1, { ...above(14, 15), left: 0 }, { left: 0 })]);
    expect(pane.querySelector("table")!.outerHTML).toBe(without);
    expect(requests).toEqual([]);
  });

  it("say when they cannot be read, and try again", async () => {
    failText = true;
    await open([removal("four", 4, above(14, 15))]);
    await click(heads()[0]!);
    const row = (): HTMLElement => heads()[0]!.closest("tr")!;
    await waitFor(() => expect(row().textContent).toContain("Couldn't read these lines"));
    expect(removedLines()).toEqual([]);
    failText = false;
    await click(within(row()).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(removedLines()).toHaveLength(4));
    expect(row().textContent).not.toContain("Couldn't read these lines");
  });

  it("are not found by find in diff", async () => {
    await open([removal("four", 4, above(14, 15))]);
    await click(heads()[0]!);
    act(() => useUi.setState({ find: { main: { open: true, query: "line 1", current: null } } }));
    await frames(6);
    const found = (shown: Element, text: string): boolean =>
      [...shown.querySelectorAll("mark")].some((mark) => mark.textContent === text);
    expect(found(rowAt(14), "line 1")).toBe(true);
    act(() =>
      useUi.setState({ find: { main: { open: true, query: "four says", current: null } } }),
    );
    await frames(6);
    expect(removedLines()[0]).toBe("four says 1");
    expect(found(pane, "four says")).toBe(false);
  });

  it("leave a comment being written on the row below as it was", async () => {
    await open([removal("four", 4, above(14, 15))]);
    act(() => useUi.setState({ composer: { path: PATH, side: "RIGHT", line: 14 } }));
    await frames(2);
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "half a thought" } });
    act(() => box.focus());
    // Opened without a click, which would take the focus itself.
    act(() => toggleRemoval(["four"]));
    await frames(6);
    expect(removedLines()).toHaveLength(4);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("half a thought");
    expect(document.activeElement).toBe(screen.getByRole("textbox"));
  });
});

describe("the reader's line", () => {
  it("holds when a removal above it opens and folds", async () => {
    await open([removal("many", 100, above(62))]);
    await readAt(rowAt(90), 40);
    const before = topOf(rowAt(90));
    for (const lines of [100, 0]) {
      act(() => toggleRemoval(["many"]));
      await frames(8);
      expect(removedLines()).toHaveLength(lines);
      expect(topOf(rowAt(90)) - before).toBe(0);
    }
  });

  it("is the folded line itself when that is what is at the top: its lines open below it", async () => {
    await open([removal("many", 100, above(90))]);
    await readAt(heads()[0]!.closest("tr")!, 20);
    const before = topOf(heads()[0]!.closest("tr")!);
    await click(heads()[0]!);
    expect(removedLines()).toHaveLength(100);
    expect(topOf(heads()[0]!.closest("tr")!) - before).toBe(0);
  });

  it("holds when a push takes a removal away or adds one", async () => {
    await open([removal("x", 1, above(62)), removal("y", 1, above(64))]);
    await readAt(rowAt(90), 40);
    const before = topOf(rowAt(90));
    for (const now of [[removal("x", 1, above(62))], [], [removal("z", 1, above(70))]]) {
      items = now;
      act(() => void client.setQueryData(sessionKey(fixtureRef), sessionWith(now)));
      await frames(8);
      expect(heads()).toHaveLength(now.length);
      expect(topOf(rowAt(90)) - before).toBe(0);
    }
  });

  // A push that takes a line above it gives its number to the next one.
  it.each([
    ["the first on screen", false, false],
    ["in focus", true, false],
    ["in focus, just after the rows wrapped", true, true],
  ])("holds by what it is when it is %s", async (_how, isFocused, isSettling) => {
    const rowSaying = (text: string): Element =>
      [...pane.querySelectorAll("tr[data-right-key]")].find((row) =>
        row.querySelector("[data-code-cell]")!.textContent.trim().endsWith(text),
      )!;
    await open([], "head", { diff: diffAt(false) });
    await readAt(rowSaying("line 90"), 0);
    const reading = rowSaying(isFocused ? "line 95" : "line 90");
    if (isFocused) {
      act(() => useUi.setState({ focusLine: "RIGHT:96" }));
      await frames(3);
    }
    if (isSettling) act(() => useUi.setState(({ wrap }) => ({ wrap: !wrap })));
    const before = topOf(reading);
    // With no row for it, the lines below move up.
    items = isSettling ? [] : [removal("kept", 1, above(66))];
    await pushTookLine();
    expect(heads()).toHaveLength(items.length);
    expect(topOf(rowSaying(isFocused ? "line 95" : "line 90")) - before).toBe(0);
    // The keyboard goes on from the same line, not from the one that has its number now.
    expect(useUi.getState().focusLine).toBe(isFocused ? "RIGHT:95" : null);
  });

  describe("where the reader is goes on from the same line after a push", () => {
    // "line 95" is line 96 until the push takes the line above it.
    const openAt = async (): Promise<void> => {
      await open([], "head", { diff: diffAt(false) });
      act(() => beginLineSelection(PATH, "RIGHT", 96, false));
      await frames(3);
    };

    it("a comment opens on it", async () => {
      await openAt();
      await pushTookLine();
      act(() => runLineComment());
      expect(useUi.getState().composer).toMatchObject({ side: "RIGHT", line: 95 });
    });

    it("a selection of lines keeps those lines", async () => {
      await openAt();
      act(() => beginLineSelection(PATH, "RIGHT", 98, true));
      await pushTookLine();
      expect(useUi.getState().lineSelection).toMatchObject({ anchor: 95, head: 97 });
    });

    it("n and p leave from it", async () => {
      await openAt();
      const { scope, panels } = useUi.getState();
      const cursor = (path: string, line: number): NavCursor => ({
        scope,
        panelId: panels.active,
        path,
        target: { kind: "line", key: `RIGHT:${line}` },
      });
      act(() => useUi.setState({ navCursor: cursor(PATH, 96) }));
      await pushTookLine();
      expect(useUi.getState().navCursor).toEqual(cursor(PATH, 95));
    });

    it("nothing holds a line that is gone, whatever has its number now", async () => {
      await openAt();
      act(() => beginLineSelection(PATH, "RIGHT", 66, false));
      await pushTookLine();
      expect(useUi.getState()).toMatchObject({ focusLine: null, lineSelection: null });
    });

    it("another file's line, selection and cursor are left alone", async () => {
      await openAt();
      const selection = { path: "b.ts", side: "RIGHT", anchor: 96, head: 96 } as const;
      act(() => useUi.setState({ lineSelection: selection }));
      await pushTookLine();
      expect(useUi.getState().lineSelection).toEqual(selection);
    });

    it("a folded removal in focus stays in focus", async () => {
      const kept = [removal("low", 1, above(97))];
      await open(kept, "head", { diff: diffAt(false) });
      act(() => focusOnRow(removalKeyAt("low"), PATH));
      items = [removal("low", 1, above(96))];
      await pushTookLine();
      expect(heads()).toHaveLength(1);
      expect(useUi.getState().focusLine).toBe(removalKeyAt("low"));
    });
  });

  it("holds inside an open removal when a push moves it", async () => {
    // Long enough that no line of the diff is on screen; one above it goes as the push comes.
    await open([removal("x", 1, above(62)), removal("many", 100, above(70))]);
    await click(heads()[1]!);
    const lineSaying = (text: string): Element =>
      [...pane.querySelectorAll<HTMLTableRowElement>("tr[data-removed-line]")].find((row) =>
        row.textContent.endsWith(text),
      )!;
    await readAt(lineSaying("many says 40"), 40);
    const before = topOf(lineSaying("many says 40"));
    items = [removal("many", 100, above(69))];
    act(() => void client.setQueryData(sessionKey(fixtureRef), sessionWith(items)));
    await frames(8);
    expect(heads()).toHaveLength(1);
    expect(topOf(lineSaying("many says 40")) - before).toBe(0);
  });

  it("is not moved under a scrolling reader: the lines wait for it to end", async () => {
    await open([removal("many", 100, above(62))]);
    await readAt(rowAt(90), 40);
    held = [];
    act(() => toggleRemoval(["many"]));
    await frames(2);
    act(() => setGestureActiveForTesting(true));
    await act(async () => {
      for (const go of held ?? []) go();
      await Promise.resolve();
    });
    await frames(4);
    expect(removedLines()).toEqual([]);
    act(() => setGestureActiveForTesting(false));
    await frames(8);
    expect(removedLines()).toHaveLength(100);
  });
});

describe("in a file with no rows of its own", () => {
  const hiddenOnly: DiffResponse = { ...DIFF, whitespaceOnly: true, files: [] };
  const renamedOnly: DiffResponse = {
    ...DIFF,
    files: [{ ...DIFF.files[0]!, status: "renamed", oldPath: "src/old.ts", hunks: [] }],
  };

  it.each([
    ["Only whitespace changes (hidden)", hiddenOnly],
    ["File renamed without changes", renamedOnly],
  ])("they show under what else there is to say: %s", async (note, diff) => {
    const panelId = useUi.getState().panels.active;
    await open([removal("many", 3, above(62))], "head", { diff, panelId });
    expect(screen.getByText(note)).toBeTruthy();
    expect(heads()).toHaveLength(1);
    await click(heads()[0]!);
    expect(removedLines()).toHaveLength(3);
    act(() => toggleShowRemoved());
    await frames(4);
    expect(screen.getByText(note)).toBeTruthy();
    expect(heads()).toEqual([]);
    // A link to them brings them back, and lands.
    const [entry] = sessionWith(items).summary.changedSinceReview;
    act(() => openTakenLines(entry!));
    await frames(8);
    expect(heads()).toHaveLength(1);
    expect(useUi.getState().revealRequest).toBeNull();
    expect(pane.querySelector("tr[data-removal-key][data-pin]")).not.toBeNull();
  });
});

describe.each([
  ["Markdown", "docs/guide.md", "markdownDiffMode"],
  ["SVG", "art/logo.svg", "svgDiffMode"],
  ["Mermaid", "docs/flow.mmd", "mermaidDiffMode"],
] as const)("a rendered %s file", (_, path, mode) => {
  const named: DiffResponse = {
    ...DIFF,
    files: [{ ...DIFF.files[0]!, path, oldPath: path, displayPath: path }],
  };
  const openRendered = (shown: RemovalItem[], scope = "head"): Promise<void> => {
    act(() => {
      setActivePanelPath(path);
      useUi.setState({ [mode]: "rendered" });
    });
    return open(shown, scope, { diff: named, path });
  };
  const notice = (): HTMLElement | null =>
    screen.queryByText(/since your review (isn't|aren't) shown in the rendered view/);

  it("says how many changes it does not show, and shows them in the source", async () => {
    await openRendered([removal("many", 3, above(62)), rewrite(2, 15)]);
    expect(notice()!.textContent).toBe(
      "2 changes since your review aren't shown in the rendered view",
    );
    await click(screen.getByRole("button", { name: "Show source" }));
    expect(notice()).toBeNull();
    expect(useUi.getState()[mode]).toBe("raw");
    expect(heads()).toHaveLength(1);
    expect(wasButton()).toBeTruthy();
  });

  it("counts one change as one", async () => {
    await openRendered([removal("many", 3, above(62))]);
    expect(notice()!.textContent).toBe(
      "1 change since your review isn't shown in the rendered view",
    );
  });

  it("says nothing with nothing to show, with Removed off, or in a commit", async () => {
    await openRendered([]);
    expect(notice()).toBeNull();
    cleanup();
    await openRendered([removal("many", 3, above(62))]);
    expect(notice()).not.toBeNull();
    act(() => toggleShowRemoved());
    expect(notice()).toBeNull();
    act(() => toggleShowRemoved());
    cleanup();
    act(() => useUi.setState({ scope: "c1" }));
    await openRendered([removal("many", 3, above(62))], "c1");
    expect(notice()).toBeNull();
  });
});

describe("the Removed toggle", () => {
  const show = async (on: boolean): Promise<void> => {
    act(() => {
      if (useUi.getState().showRemoved !== on) toggleShowRemoved();
    });
    await frames(8);
  };

  it("hides the lines and brings them back as they were, and holds the reader's line", async () => {
    await open([removal("many", 100, above(62)), removal("gap", 2, above(40))]);
    await click(heads()[1]!);
    await readAt(rowAt(90), 40);
    const before = topOf(rowAt(90));
    for (const on of [false, true, false]) {
      await show(on);
      expect(heads()).toHaveLength(on ? 2 : 0);
      expect(removedLines()).toHaveLength(on ? 100 : 0);
      expect(topOf(rowAt(90)) - before).toBe(0);
    }
  });

  it("puts the nearest line where a removed line being read was", async () => {
    await open([removal("many", 100, above(90))]);
    await click(heads()[0]!);
    const line = pane.querySelectorAll("tr[data-removed-line]")[70]!;
    await readAt(line, 40);
    await click(line);
    const before = topOf(line);
    await show(false);
    expect(topOf(rowAt(90)) - before).toBe(0);
  });

  it("off, shows them for the one file asked for, while a pane is on it", async () => {
    act(() => toggleShowRemoved());
    await open([removal("many", 2, above(62))]);
    expect(heads()).toEqual([]);
    act(() => useUi.setState({ removalsRevealedFor: { prTab: fixtureRef.locator, path: PATH } }));
    await frames(4);
    expect(heads()).toHaveLength(1);
    expect(useUi.getState().showRemoved).toBe(false);
    await show(true);
    await show(false);
    expect(heads()).toEqual([]);
    act(() => useUi.setState({ removalsRevealedFor: { prTab: fixtureRef.locator, path: PATH } }));
    act(() => setActivePanelPath("src/other.ts"));
    expect(useUi.getState().removalsRevealedFor).toBeNull();
    act(() => setActivePanelPath(PATH));
    await frames(4);
    expect(heads()).toEqual([]);
  });
});

describe("ticking", () => {
  // The first hunk changes line 15; the second, line 100.
  const near = removal("four", 4, above(14, 15));
  const far = removal("far", 2, above(11));
  const noneMarked: MarksPayload = { ...emptyMarks, base: "base-sha", head: "head-sha" };
  const allMarked: MarksPayload = {
    ...noneMarked,
    coverage: {
      [PATH]: {
        newLines: [15, 100],
        newOwners: [[], []],
        oldLines: [15, 100],
        oldOwners: [[], []],
      },
    },
  };
  const tick = (id: string, over: Partial<ItemWrite> = {}): ItemWrite => ({
    fileId: "base:src/widget.ts",
    id,
    version: `${id}-v1`,
    done: [],
    ...over,
  });
  const box = (name: string): HTMLInputElement =>
    screen.getByRole<HTMLInputElement>("checkbox", { name });
  const openHere = (shown: RemovalItem[], marks = noneMarked, diff = DIFF): Promise<void> =>
    open(shown, "head", { marks, on: queryClient, diff });

  beforeEach(() => {
    act(() => useUi.setState({ hideWhitespace: false, toast: null }));
    resetPendingReview();
  });
  afterEach(() => {
    resetPendingReview();
    queryClient.clear();
  });

  it("a hunk covers its lines and the removals beside them, in one write", async () => {
    await openHere([near, far]);
    const hunkBox = box("Mark hunk reviewed, including 4 removed lines");
    expect(hunkBox.closest("tr")!.textContent).toContain("4 removed");
    await click(hunkBox);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body.changes).toEqual([
      { path: PATH, side: "RIGHT", start: 15, end: 15, on: true },
      { path: PATH, side: "LEFT", start: 15, end: 15, on: true },
    ]);
    expect(writes[0]!.body.items).toEqual([tick("four")]);
    // Gone at once; the one that is not the hunk's stays, with a box of its own.
    expect(heads().map((head) => head.textContent)).toEqual([
      "2 lines you reviewed were removed herefar says 1",
    ]);
    writes[0]!.answer([far], 4);
    await waitFor(() =>
      expect(useUi.getState().toast).toMatchObject({
        message: "Marked reviewed, including 4 removed lines",
        action: { label: "Undo" },
      }),
    );
    expect(heads()).toHaveLength(1);
  });

  describe("code a push moved to a place with a marker", () => {
    const moved = removal("moved", 3, above(12));
    const other = removal("other", 1, above(17));
    const move = (over: Partial<MovedSinceReview> = {}): MovedSinceReview => ({
      id: "m",
      reviewedAt: "r",
      comparison: { base: "r", head: "head-sha" },
      source: { path: PATH, startLine: 12, endLine: 14 },
      reviewed: [[12, 14]],
      target: { path: PATH, startLine: 100, endLine: 100 },
      changed: [[100, 100]],
      changedHidden: [[100, 100]],
      allChanges: { base: "base-sha", head: "head-sha" },
      anchorLine: 100,
      items: [{ fileId: "base:src/widget.ts", id: "moved", version: "moved-v1", done: [] }],
      ...over,
    });
    const answered = (moves: MovedSinceReview[], isPending = false): void => {
      const key = movedSinceReviewKey(fixtureRef, "unbound");
      queryClient.setQueryData(key, { moves, pending: isPending, incomplete: false });
    };
    const marker = (): Element | null => pane.querySelector("[data-witness-id]");
    const said = (): string[] => heads().map((head) => head.textContent.replace(/.*here/, ""));
    const hunkBoxes = (): HTMLInputElement[] =>
      screen.getAllByRole<HTMLInputElement>("checkbox", { name: /^Mark hunk reviewed/ });

    it("is asked for there only, from when that is known", async () => {
      answered([], true);
      await openHere([moved, other]);
      expect(said()).toEqual(["moved says 1", "other says 1"]);
      expect(marker()).toBeNull();
      const line = rowAt(70);
      await readAt(line, 60);
      act(() => answered([move()]));
      await frames(6);
      expect(said()).toEqual(["other says 1"]);
      expect(marker()?.nextElementSibling?.getAttribute("data-right-key")).toBe("RIGHT:100");
      expect(topOf(rowAt(70))).toBe(60);
    });

    it("is reviewed at both by reviewing the new place, in one write", async () => {
      answered([move()]);
      await openHere([moved, other]);
      await click(hunkBoxes()[1]!);
      expect(writes).toHaveLength(1);
      expect(writes[0]!.body.moved).toEqual([{ id: "m", items: [tick("moved")] }]);
      expect(writes[0]!.body.items).toBeUndefined();
      expect(marker()).toBeNull();
      expect(said()).toEqual(["other says 1"]);
      writes[0]!.answer([other], 0, 0, 3);
      await waitFor(() =>
        expect(useUi.getState().toast).toMatchObject({
          message: "Marked reviewed, including 3 lines that moved here",
          action: { label: "Undo" },
        }),
      );
      expect(said()).toEqual(["other says 1"]);
    });

    it("is said to be reviewed, with an Undo, when the write is sent again", async () => {
      answered([move()]);
      await openHere([moved]);
      await click(hunkBoxes()[1]!);
      writes[0]!.refuse("owner_changed");
      await waitFor(() =>
        expect(useUi.getState().toast).toMatchObject({ action: { label: "Send again" } }),
      );
      act(() => useUi.getState().toast!.action!.run());
      await waitFor(() => expect(writes).toHaveLength(2));
      expect(writes[1]!.body.moved).toEqual([{ id: "m", items: [tick("moved")] }]);
      writes[1]!.answer([], 0, 0, 3);
      await waitFor(() =>
        expect(useUi.getState().toast).toMatchObject({
          message: "Marked reviewed, including 3 lines that moved here",
          action: { label: "Undo" },
        }),
      );
    });

    describe("to a place with two changed lines", () => {
      const both = move({
        changed: [
          [15, 15],
          [100, 100],
        ],
      });

      it("stays asked for there until the last of them is reviewed", async () => {
        answered([both]);
        await openHere([moved]);
        await click(hunkBoxes()[0]!);
        expect(writes[0]!.body).not.toHaveProperty("moved");
        expect(marker()).not.toBeNull();
        expect(heads()).toHaveLength(0);
      });

      it("is reviewed with the last of them", async () => {
        answered([both]);
        const first = { newLines: [15], newOwners: [[]], oldLines: [15], oldOwners: [[]] };
        await openHere([moved], { ...noneMarked, coverage: { [PATH]: first } });
        await click(hunkBoxes()[0]!);
        expect(writes[0]!.body.moved).toEqual([{ id: "m", items: [tick("moved")] }]);
      });
    });

    it("is asked for at its marker again when that write is refused", async () => {
      answered([move()]);
      await openHere([moved]);
      await click(hunkBoxes()[1]!);
      expect(marker()).toBeNull();
      writes[0]!.refuse("bad-request");
      await waitFor(() => expect(marker()).not.toBeNull());
      expect(heads()).toHaveLength(0);
    });

    it("shows where it was once the new place is reviewed without it", async () => {
      answered([move()]);
      await openHere([moved], allMarked);
      expect(marker()).toBeNull();
      expect(said()).toEqual(["moved says 1"]);
    });
  });

  it("code that came back is ticked by its place, alone or with the hunk it is beside", async () => {
    const back = returned("back", 14, 14, 15);
    await openHere([back]);
    await click(box("Mark 1 restored line reviewed"));
    expect(writes[0]!.body.changes).toEqual([]);
    expect(writes[0]!.body.items).toEqual([tick("back", { at: "RIGHT:14" })]);
    writes[0]!.answer([], 0, 1);
    await waitFor(() =>
      expect(useUi.getState().toast).toMatchObject({ message: "Marked 1 restored line reviewed" }),
    );
    cleanup();
    writes.length = 0;
    resetPendingReview();
    await openHere([back, near]);
    await click(box("Mark hunk reviewed, including 4 removed lines and 1 restored line"));
    expect(writes[0]!.body.items).toEqual([tick("back", { at: "RIGHT:14" }), tick("four")]);
  });

  it("a rewrite is no more than its line: the hunk's box says and writes nothing of it", async () => {
    await openHere([rewrite(1, 15)]);
    await click(screen.getAllByRole("checkbox", { name: "Mark hunk reviewed" })[0]!);
    expect(writes[0]!.body.items).toBeUndefined();
  });

  it("one beside a changed line has its own box too, and needs no opening", async () => {
    await openHere([near, far]);
    const own = box("Mark 4 removed lines reviewed");
    expect(own.closest("tr")!.getAttribute("data-removal-key")).toBe(removalKeyAt("four"));
    await click(own);
    expect(removedLines()).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body.changes).toEqual([]);
    expect(writes[0]!.body.items).toEqual([tick("four")]);
    expect(heads().map((head) => head.textContent)).toEqual([
      "2 lines you reviewed were removed herefar says 1",
    ]);
    // The hunk's own lines are still to review, and no removal goes with them now.
    expect(screen.getAllByRole("checkbox", { name: "Mark hunk reviewed" })).toHaveLength(2);
    writes[0]!.answer([far], 4);
    await waitFor(() =>
      expect(useUi.getState().toast).toMatchObject({
        message: "Marked 4 removed lines reviewed",
        action: { label: "Undo" },
      }),
    );
  });

  it("unmarking a hunk asks for the removals reviewed with it, unless they are hidden", async () => {
    await openHere([], allMarked);
    const done = (): HTMLElement =>
      screen.getAllByRole("checkbox", { name: "Unmark hunk reviewed" })[0]!;
    await click(done());
    expect(writes[0]!.body).toMatchObject({
      changes: [
        { side: "RIGHT", start: 15, end: 15, on: false },
        { side: "LEFT", start: 15, end: 15, on: false },
      ],
      withRemovals: true,
    });
  });

  it("unmarking a hunk leaves the removals that are hidden", async () => {
    act(() => toggleShowRemoved());
    await openHere([], allMarked);
    await click(screen.getAllByRole("checkbox", { name: "Unmark hunk reviewed" })[0]!);
    expect(writes[0]!.body.changes).toHaveLength(2);
    expect(writes[0]!.body.withRemovals).toBeUndefined();
  });

  it("marking a hunk brings none back", async () => {
    await openHere([near]);
    await click(box("Mark hunk reviewed, including 4 removed lines"));
    expect(writes[0]!.body.withRemovals).toBeUndefined();
  });

  it("a hunk with only removals left is partly reviewed, and one click completes it", async () => {
    await openHere([near], allMarked);
    const hunkBox = box("Mark hunk reviewed, including 4 removed lines");
    expect(hunkBox.checked).toBe(false);
    expect(hunkBox.indeterminate).toBe(true);
    await click(hunkBox);
    expect(writes[0]!.body.changes).toEqual([]);
    expect(writes[0]!.body.items).toEqual([tick("four")]);
    expect(heads()).toEqual([]);
    // Both hunks are done now.
    const done = screen.getAllByRole<HTMLInputElement>("checkbox", {
      name: "Unmark hunk reviewed",
    });
    expect(done.map(({ checked }) => checked)).toEqual([true, true]);
  });

  it("the keyboard's hunk tick covers the same", async () => {
    await openHere([near], allMarked);
    act(() => useUi.setState({ focusLine: "RIGHT:14" }));
    await act(async () => void toggleCurrentHunkReviewed());
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toMatchObject({ changes: [], items: [tick("four")] });
  });

  it("a hunk covers no removal that is hidden", async () => {
    act(() => toggleShowRemoved());
    await openHere([near]);
    await click(screen.getAllByRole("checkbox", { name: "Mark hunk reviewed" })[0]!);
    expect(writes[0]!.body.changes).toHaveLength(2);
    expect(writes[0]!.body.items ?? []).toEqual([]);
  });

  it("one far from any change has its own box, for everything taken away there", async () => {
    await openHere([
      far,
      removal("too", 1, above(11), {
        left: 1,
        count: 3,
        done: [[1, 2]],
      }),
    ]);
    const own = box("Mark 3 removed lines reviewed");
    expect(own.closest("tr")).toBe(heads()[0]!.closest("tr"));
    expect(own.indeterminate).toBe(true);
    await click(own);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body.changes).toEqual([]);
    expect(writes[0]!.body.items).toEqual([tick("far"), tick("too", { done: [[1, 2]] })]);
    expect(heads()).toEqual([]);
    expect(screen.getAllByRole("checkbox", { name: "Mark hunk reviewed" }).length).toBeGreaterThan(
      0,
    );
  });

  it("a comment about one between hunks goes on the file", async () => {
    await openHere([removal("gap", 2, above(40))]);
    act(() => focusOnRow(removalKeyAt("gap"), PATH));
    act(() => runLineComment());
    expect(useUi.getState().toast?.action?.label).toBe("Comment on the file");
    act(() => useUi.getState().toast!.action!.run());
    expect(useUi.getState().fileComposerPath).toBe(PATH);
  });

  it("reviews that could not be compared have a line to tick, and nothing to open", async () => {
    await openHere([removal("lost", 1, above(1), { kind: "unread", firstLine: "" }), far]);
    const row = screen
      .getByText("Some lines you reviewed before a force-push could not be compared")
      .closest("tr")!;
    expect(within(row).queryByRole("button")).toBeNull();
    await click(box("Mark the lines that could not be compared reviewed"));
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body.changes).toEqual([]);
    expect(writes[0]!.body.items).toEqual([tick("lost")]);
    expect(row.isConnected).toBe(false);
    expect(heads()).toHaveLength(1);
    writes[0]!.answer([far], 0);
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Marked reviewed"));
  });

  it("one whose line is hidden has its own box", async () => {
    // Line 200 changed only in whitespace, so no row shows it.
    await openHere([removal("four", 4, above(12, 200))]);
    expect(box("Mark 4 removed lines reviewed")).toBeTruthy();
  });

  it("two before the first answer leave neither on screen, and a refused one comes back", async () => {
    await openHere([near, far]);
    await click(box("Mark hunk reviewed, including 4 removed lines"));
    await click(box("Mark 2 removed lines reviewed"));
    expect(heads()).toEqual([]);
    expect(writes).toHaveLength(1);
    writes[0]!.answer([far], 4);
    await waitFor(() => expect(writes).toHaveLength(2));
    await frames(2);
    expect(heads()).toEqual([]);
    writes[1]!.refuse("stale_revisions");
    await waitFor(() => expect(heads()).toHaveLength(1));
    expect(heads()[0]!.textContent).toContain("far says 1");
    expect(useUi.getState().toast?.message).toBe(
      "Not marked reviewed: these lines changed since they were shown",
    );
  });

  describe.each(["unified", "split"] as const)("an item with several places in %s view", (view) => {
    const places = [30, 45].map((line) => ({
      ...above(line),
      look: [[line, line]] as [number, number][],
      left: 1,
    }));
    const twice = removal("check", 1, above(30), { kind: "check", placements: places });
    const rowsOfIt = (): HTMLTableRowElement[] => [
      ...pane.querySelectorAll<HTMLTableRowElement>("tr.removal-spot"),
    ];
    beforeEach(() => act(() => useUi.setState({ view })));

    it("opens and is ticked one place at a time, and the row pressed stays put", async () => {
      await openHere([twice]);
      const second = rowsOfIt()[1]!;
      const top = topOf(second);
      await click(within(second).getByRole("button"));
      await waitFor(() => expect(rowAt(45)).not.toBeNull());
      expect(rowAt(30)).toBeNull();
      expect(topOf(rowsOfIt()[1]!)).toBe(top);
      await shortcut();
      expect(writes.map(({ body }) => body.items)).toEqual([[tick("check", { at: "RIGHT:45" })]]);
      // It is gone, and the reader is not on the other one instead.
      expect(rowsOfIt()).toHaveLength(1);
      await shortcut();
      expect(writes).toHaveLength(1);
    });

    it("the open one folds when a push moves it, and none opens for having its line now", async () => {
      await openHere([twice]);
      await click(within(rowsOfIt()[1]!).getByRole("button"));
      await waitFor(() => expect(rowAt(45)).not.toBeNull());
      const moved = [45, 55].map((line) => ({
        ...above(line),
        look: [[line, line]] as [number, number][],
        left: 1,
      }));
      act(() => {
        client.setQueryData(sessionKey(fixtureRef), {
          ...sessionWith([{ ...twice, placements: moved }]),
          head: "pushed-sha",
        });
      });
      await frames(6);
      expect(rowsOfIt()).toHaveLength(2);
      expect([rowAt(45), rowAt(55)]).toEqual([null, null]);
    });
  });

  describe.each(["unified", "split"] as const)("what a line was, in %s view", (view) => {
    beforeEach(() => act(() => useUi.setState({ view })));

    it("is not reviewed by itself: the shortcut on it is the hunk's", async () => {
      await openHere([rewrite(3, 15)]);
      await click(wasButton());
      const [, second] = pane.querySelectorAll<HTMLTableRowElement>("tr[data-removed-line]");
      await click(removedGutter(second!));
      expect(useUi.getState().lineSelection).toBeNull();
      await shortcut();
      expect(writes).toHaveLength(1);
      expect(writes[0]!.body.items).toBeUndefined();
      expect(writes[0]!.body.changes).toEqual([
        { path: PATH, side: "RIGHT", start: 15, end: 15, on: true },
        { path: PATH, side: "LEFT", start: 15, end: 15, on: true },
      ]);
    });

    it.each([
      ["what it was", () => removedGutter(pane.querySelector("tr[data-removed-line]")!)],
      ["its button", wasButton],
    ])("is not taken for lines selected elsewhere before: %s", async (_, pressed) => {
      await openHere([rewrite(3, 100)]);
      await click(wasButton());
      act(() => {
        beginLineSelection(PATH, "RIGHT", 14, false);
        beginLineSelection(PATH, "RIGHT", 16, true);
      });
      await click(pressed());
      await shortcut();
      expect(writes.map(({ body }) => body.changes)).toEqual([
        [
          { path: PATH, side: "RIGHT", start: 100, end: 100, on: true },
          { path: PATH, side: "LEFT", start: 100, end: 100, on: true },
        ],
      ]);
    });

    it.each([
      ["from the start", true],
      ["by the time the drag ends", false],
    ])("cannot be dragged over, %s", async (_, onChanged) => {
      const line = rewrite(3, 15);
      const [place] = line.placements;
      await openHere([{ ...line, placements: [{ ...place!, onChanged }] }]);
      await click(onChanged ? wasButton() : heads()[0]!);
      const gutter = (index: number): HTMLElement =>
        removedGutter(pane.querySelectorAll<HTMLTableRowElement>("tr[data-removed-line]")[index]!);
      try {
        document.elementFromPoint = () => gutter(2);
        fireEvent.pointerDown(gutter(0), { button: 0, pointerId: 1 });
        fireEvent.pointerMove(window, { pointerId: 1 });
        await frames(2);
        expect(pane.querySelectorAll("[data-dragged]")).toHaveLength(onChanged ? 0 : 3);
        act(() => void client.setQueryData(sessionKey(fixtureRef), sessionWith([line])));
        await frames(4);
        fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
        // The cell that was pressed holds the pointer, and gets the click a drag ends with.
        if (!onChanged) {
          await click(gutter(0));
          expect(useUi.getState().focusLine).toBeNull();
        }
      } finally {
        Reflect.deleteProperty(document, "elementFromPoint");
      }
      expect(useUi.getState().lineSelection).toBeNull();
      expect(writes).toEqual([]);
    });

    it("is let go when a folded line in focus becomes one", async () => {
      const folded = rewrite(3, 15);
      const [place] = folded.placements;
      await openHere([{ ...folded, placements: [{ ...place!, onChanged: false }] }]);
      act(() => focusOnRow(removalKeyAt("old"), PATH));
      act(() => void client.setQueryData(sessionKey(fixtureRef), sessionWith([folded])));
      await frames(4);
      expect(wasButton()).toBeTruthy();
      expect(useUi.getState().focusLine).toBeNull();
      await shortcut();
      expect(writes).toEqual([]);
      expect(useUi.getState().toast?.message).toBe(LOST);
    });
  });

  it("a link lands on what shows, though the signal says it is on a changed line", async () => {
    const panelId = useUi.getState().panels.active;
    // Line 62 shows as unchanged: the answer is of the other whitespace setting.
    const ahead = rewrite(1, 62);
    await open([ahead], "head", { marks: noneMarked, on: queryClient, panelId });
    expect(heads()).toHaveLength(1);
    act(() => openTakenLines(sessionWith([ahead]).summary.changedSinceReview[0]!));
    await frames(8);
    expect(useUi.getState().revealRequest).toBeNull();
    expect(useUi.getState().focusLine).toBe(removalKeyAt("old"));
    // And on the line itself where that has it.
    cleanup();
    const onLine = rewrite(1, 100);
    await open([onLine], "head", { marks: noneMarked, on: queryClient, panelId });
    act(() => openTakenLines(sessionWith([onLine]).summary.changedSinceReview[0]!));
    await frames(8);
    expect(useUi.getState().revealRequest).toBeNull();
    expect(useUi.getState().focusLine).toBe("RIGHT:100");
  });

  it("a link lands on what it was for, not on another that has its folded line by now", async () => {
    const panelId = useUi.getState().panels.active;
    const now = rewrite(1, 100);
    const other = removal("other", 1, above(100, 100));
    await open([now, other], "head", { marks: noneMarked, on: queryClient, panelId });
    // Made while whitespace was hidden: both were on one folded line then.
    const before = { ...now, placements: [{ ...now.placements[0]!, onChanged: false }] };
    act(() => openTakenLines(sessionWith([before, other]).summary.changedSinceReview[0]!));
    await frames(8);
    expect(useUi.getState().focusLine).toBe("RIGHT:100");
  });

  it("a write is of the whitespace setting it was made under", async () => {
    await openHere([near, far]);
    await click(box("Mark 4 removed lines reviewed"));
    // Waits behind the first, and the setting changes meanwhile.
    await click(box("Mark 2 removed lines reviewed"));
    act(() => useUi.setState({ hideWhitespace: true }));
    writes[0]!.answer([far], 4);
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.body.mode).toBe("shown");
    writes[1]!.refuse("stale_mode");
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toBe(
        "Not marked reviewed: the whitespace setting changed",
      ),
    );
  });

  describe("after a push took what was in focus", () => {
    it("the shortcut reviews nothing once it is gone, until another is chosen", async () => {
      items = [removal("four", 4, above(12))];
      await openHere(items, noneMarked, diffAt(false));
      act(() => beginLineSelection(PATH, "RIGHT", 66, false));
      await pushTookLine();
      await shortcut();
      expect(writes).toEqual([]);
      expect(useUi.getState().toast?.message).toBe(LOST);
      act(() => focusOn("RIGHT", 15, PATH));
      await shortcut();
      expect(writes).toHaveLength(1);
    });

    it.each([
      ["another removal took its place", "session", removal("b", 4, above(62))],
      ["another removal took its place with a push", "push", removal("b", 4, above(62))],
      ["lines joined it", "session", removal("a", 5, above(62), { version: "a-v2" })],
      ["lines joined it with a push", "push", removal("a", 5, above(62), { version: "a-v2" })],
    ])("a removal in focus is let go once %s", async (_how, comes, now) => {
      await openHere([removal("a", 4, above(62))], noneMarked, diffAt(false));
      act(() => focusOnRow(removalKeyAt("a"), PATH));
      items = [now];
      if (comes === "push") await pushTookLine();
      else {
        act(() => void client.setQueryData(sessionKey(fixtureRef), sessionWith(items)));
        await frames(3);
      }
      expect(heads()).toHaveLength(1);
      expect(useUi.getState().focusLine).toBeNull();
      await shortcut();
      expect(writes).toEqual([]);
    });

    it.each(["session", "push"])(
      "a line of an open removal is let go once another removal joins its spot: %s",
      async (comes) => {
        const a = removal("a", 4, above(62));
        await openHere([a], noneMarked, diffAt(false));
        await click(heads()[0]!);
        await click(pane.querySelectorAll("tr[data-removed-line]")[1]!);
        expect(useUi.getState()).toMatchObject({ lineSelection: null });
        expect(useUi.getState().focusLine).toContain("REMOVED:a@");
        items = [a, removal("b", 4, above(62))];
        if (comes === "push") await pushTookLine();
        else {
          act(() => void client.setQueryData(sessionKey(fixtureRef), sessionWith(items)));
          await frames(3);
        }
        expect(heads()).toHaveLength(1);
        await shortcut();
        expect(writes).toEqual([]);
        expect(useUi.getState().toast?.message).toBe(LOST);
      },
    );
  });

  describe("lines selected in a removal", () => {
    const gutterOf = (text: string): HTMLElement =>
      removedGutter(
        [...pane.querySelectorAll<HTMLTableRowElement>("tr[data-removed-line]")].find((row) =>
          row.textContent.endsWith(text),
        )!,
      );
    beforeEach(async () => {
      await openHere([near, far]);
      for (const head of heads()) await click(head);
      await click(gutterOf("far says 2"));
      expect(pane.querySelectorAll("[data-selected]")).toHaveLength(1);
    });

    it("are selected no more once the reader is on another removal, which the shortcut reviews", async () => {
      await click(headWith("4 lines"));
      expect(pane.querySelectorAll("[data-selected]")).toHaveLength(0);
      await shortcut();
      expect(writes[0]!.body.items).toEqual([tick("four")]);
    });

    it("nor once the reader is on a line of another", async () => {
      await click(gutterOf("four says 2").closest("tr")!);
      expect(pane.querySelectorAll("[data-selected]")).toHaveLength(0);
      expect(useUi.getState().lineSelection).toBeNull();
    });

    it("nor once it is folded: the shortcut reviews all of it", async () => {
      await click(headWith("2 lines"));
      await shortcut();
      expect(writes[0]!.body.items).toEqual([tick("far")]);
    });

    it("nor once the reader is on a line of the code, or removed lines are hidden", async () => {
      act(() => focusOn("RIGHT", 15, PATH));
      expect(useUi.getState().lineSelection).toBeNull();
      await click(gutterOf("far says 2"));
      expect(useUi.getState().lineSelection).not.toBeNull();
      act(() => toggleShowRemoved());
      expect(useUi.getState().lineSelection).toBeNull();
      act(() => toggleShowRemoved());
    });
  });

  describe.each(["unified", "split"] as const)("part of a removal in %s view", (view) => {
    const ten = removal("ten", 10, above(11), { left: 8, done: [[1, 2]] });
    const gutter = (line: number): HTMLElement =>
      removedGutter(pane.querySelectorAll<HTMLTableRowElement>("tr[data-removed-line]")[line - 1]!);
    /** Presses `element`, moves over line `to` and releases there, and clicks as a browser does. */
    const pressAndRelease = async (element: HTMLElement, to: number): Promise<void> => {
      const capture = vi.fn();
      // jsdom has none.
      HTMLElement.prototype.setPointerCapture = capture;
      fireEvent.pointerDown(element, { button: 0, pointerId: 1 });
      const over = gutter(to).contains(element) ? element : gutter(to);
      document.elementFromPoint = () => over;
      fireEvent.pointerMove(window, { pointerId: 1 });
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      // A click goes to what captured the pointer; else to what holds both ends of the press.
      const [captured] = capture.mock.contexts;
      const target = captured instanceof HTMLElement ? captured : over === element ? element : null;
      Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
      if (target) await click(target);
      else await frames(6);
    };
    const drag = (from: number, to: number): Promise<void> => pressAndRelease(gutter(from), to);
    /** The ✓ of `line`, which a pointer over it shows. */
    const tickOf = async (line: number): Promise<HTMLElement> => {
      fireEvent.pointerOver(gutter(line));
      await frames(2);
      return within(gutter(line)).getByRole("button");
    };
    /** The signal read again under the same revisions, with other lines in the removal. */
    const regroup = async (): Promise<void> => {
      act(() => {
        queryClient.setQueryData(
          sessionKey(fixtureRef),
          sessionWith([{ ...ten, version: "regrouped" }]),
        );
      });
      await frames(4);
    };
    const selected = (): number[] =>
      [...pane.querySelectorAll("tr[data-removed-line]")].flatMap((row, index) =>
        row.hasAttribute("data-selected") ? [index + 1] : [],
      );

    beforeEach(async () => {
      act(() => useUi.setState({ view }));
      await openHere([ten]);
      await click(heads()[0]!);
    });
    afterEach(() => {
      Reflect.deleteProperty(document, "elementFromPoint");
    });

    it("dragging over lines selects them, and writes nothing", async () => {
      await drag(3, 5);
      expect(writes).toEqual([]);
      expect(selected()).toEqual([3, 4, 5]);
      expect(useUi.getState().composer).toBeNull();
      await shortcut();
      expect(writes).toHaveLength(1);
      expect(writes[0]!.body.changes).toEqual([]);
      expect(writes[0]!.body.items).toEqual([tick("ten", { done: [[1, 2]], lines: [[3, 5]] })]);
      expect(heads()[0]!.textContent).toContain("10 lines you reviewed were removed here · 5 left");
      expect(selected()).toEqual([]);
      writes[0]!.answer([{ ...ten, left: 5, done: [[1, 5]] }], 3);
      await waitFor(() =>
        expect(useUi.getState().toast).toMatchObject({
          message: "Marked 3 removed lines reviewed",
          action: { label: "Undo" },
        }),
      );
    });

    it("dragging up selects as well, and shift extends it from where it began", async () => {
      await drag(6, 4);
      expect(selected()).toEqual([4, 5, 6]);
      fireEvent.click(gutter(8), { shiftKey: true });
      await frames(2);
      expect(selected()).toEqual([6, 7, 8]);
    });

    describe("the line's ✓", () => {
      const press = async (line: number, to = line): Promise<void> => {
        await pressAndRelease(await tickOf(line), to);
      };

      it("reviews that line, which a one-line removal has too", async () => {
        expect((await tickOf(4)).getAttribute("aria-label")).toBe("Mark line reviewed");
        await press(4);
        expect(writes).toHaveLength(1);
        expect(writes[0]!.body.items).toEqual([tick("ten", { done: [[1, 2]], lines: [[4, 4]] })]);
        expect(selected()).toEqual([]);
      });

      it("dragged from, reviews the lines it passes", async () => {
        await press(6, 4);
        expect(writes).toHaveLength(1);
        expect(writes[0]!.body.items).toEqual([tick("ten", { done: [[1, 2]], lines: [[4, 6]] })]);
        expect(selected()).toEqual([]);
      });

      it("reviews the lines selected around it", async () => {
        await drag(3, 5);
        expect((await tickOf(4)).getAttribute("aria-label")).toBe("Mark selected lines reviewed");
        await press(4);
        expect(writes[0]!.body.items).toEqual([tick("ten", { done: [[1, 2]], lines: [[3, 5]] })]);
        expect(selected()).toEqual([]);
      });

      it("is on no line that is reviewed", async () => {
        fireEvent.pointerOver(gutter(2));
        await frames(2);
        expect(within(gutter(2)).queryByRole("button")).toBeNull();
      });
    });

    it("a press that slips within its line selects it", async () => {
      await drag(4, 4);
      expect(writes).toEqual([]);
      expect(selected()).toEqual([4]);
    });

    it("a press selects a line, one with shift extends to it, and the shortcut reviews them", async () => {
      await click(gutter(4));
      expect(selected()).toEqual([4]);
      fireEvent.click(gutter(6), { shiftKey: true });
      await frames(2);
      expect(selected()).toEqual([4, 5, 6]);
      expect(writes).toEqual([]);
      await shortcut();
      expect(writes[0]!.body).toMatchObject({
        changes: [],
        items: [tick("ten", { done: [[1, 2]], lines: [[4, 6]] })],
      });
      expect(selected()).toEqual([]);
    });

    it("the shortcut reviews all of it from its folded line, and nothing else once it is gone", async () => {
      await shortcut();
      expect(writes[0]!.body).toMatchObject({
        changes: [],
        items: [tick("ten", { done: [[1, 2]] })],
      });
      expect(heads()).toEqual([]);
      await shortcut();
      writes[0]!.answer([], 8);
      await frames(4);
      expect(writes).toHaveLength(1);
    });

    it("a push during a drag selects nothing: the lines are not the ones it was over", async () => {
      fireEvent.pointerDown(gutter(4), { button: 0, pointerId: 1 });
      document.elementFromPoint = () => gutter(6);
      fireEvent.pointerMove(window, { pointerId: 1 });
      const pushed = sessionWith([ten]);
      act(() => {
        for (const hidden of [true, false]) {
          queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, 3, hidden), {
            ...DIFF,
            revs: { ...DIFF.revs, right: "pushed-sha" },
          });
        }
        queryClient.setQueryData(sessionKey(fixtureRef), { ...pushed, head: "pushed-sha" });
      });
      await frames(4);
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      await frames(2);
      expect(selected()).toEqual([]);
      // Nor is what was in focus before it what the reader now means.
      await shortcut();
      expect(writes).toEqual([]);
      expect(useUi.getState().toast?.message).toBe(LOST);
    });

    it("nor does one that ends on the same removal with other lines", async () => {
      fireEvent.pointerDown(gutter(4), { button: 0, pointerId: 1 });
      document.elementFromPoint = () => gutter(6);
      fireEvent.pointerMove(window, { pointerId: 1 });
      await regroup();
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      await frames(2);
      expect(selected()).toEqual([]);
      await shortcut();
      expect(writes).toEqual([]);
      expect(useUi.getState().toast?.message).toBe(LOST);
    });

    it("nor does a tick that ends so: nothing is sent, and nothing else is what the reader means", async () => {
      act(() => focusOn("RIGHT", 15, PATH));
      fireEvent.pointerDown(await tickOf(4), { button: 0, pointerId: 1 });
      document.elementFromPoint = () => gutter(6);
      fireEvent.pointerMove(window, { pointerId: 1 });
      await regroup();
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      await frames(2);
      expect(writes).toEqual([]);
      await shortcut();
      expect(writes).toEqual([]);
      expect(useUi.getState().toast?.message).toBe(LOST);
    });

    it("a tick the server refuses as stale leaves the reader on nothing, unless they went on", async () => {
      const select = (): void => {
        beginLineSelection(PATH, "RIGHT", 15, false);
        beginLineSelection(PATH, "RIGHT", 17, true);
        useUi.setState({ focusLine: "RIGHT:15" });
      };
      for (const [goOn, focus] of [
        [() => {}, null],
        [() => focusOn("RIGHT", 16, PATH), "RIGHT:16"],
        [select, "RIGHT:15"],
      ] as const) {
        act(() => focusOn("RIGHT", 15, PATH));
        await pressAndRelease(await tickOf(4), 4);
        const write = writes.at(-1)!;
        act(goOn);
        await act(async () => write.refuse("stale_revisions"));
        await frames(4);
        expect(useUi.getState().focusLine).toBe(focus);
        expect(useUi.getState().lineSelection !== null).toBe(goOn === select);
      }
    });

    it("lines selected before it got others are not marked: they may be different ones", async () => {
      await drag(4, 6);
      await regroup();
      expect(selected()).toEqual([]);
      await shortcut();
      expect(writes).toEqual([]);
      expect(useUi.getState().toast?.message).toBe(LOST);
    });

    it("offers no comment on a line that a push replaced since", async () => {
      await click(gutter(4));
      act(() => runLineComment());
      const { action } = useUi.getState().toast!;
      act(() => {
        for (const hidden of [true, false]) {
          queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, 3, hidden), {
            ...DIFF,
            revs: { ...DIFF.revs, right: "pushed-sha" },
          });
        }
        queryClient.setQueryData(sessionKey(fixtureRef), {
          ...sessionWith([ten]),
          head: "pushed-sha",
        });
      });
      await frames(4);
      act(() => action!.run());
      expect(useUi.getState().composer).toBeNull();
      expect(useUi.getState().toast?.message).toBe(LOST);
    });

    it("takes no note, and a comment only on the line beside it", async () => {
      await click(gutter(4));
      act(() => runLineNote());
      expect(useUi.getState().noteForm).toBeNull();
      expect(useUi.getState().toast?.message).toBe("Removed lines can't have notes");
      act(() => runLineComment());
      expect(useUi.getState().composer).toBeNull();
      expect(useUi.getState().toast).toMatchObject({
        message: "Removed lines can't have comments",
        action: { label: "Comment on line 11" },
      });
      act(() => useUi.getState().toast!.action!.run());
      expect(useUi.getState().composer).toMatchObject({ path: PATH, side: "RIGHT", line: 11 });
    });
  });
});

describe.each(["unified", "split"] as const)(
  "a file All changes has no more, in %s view",
  (view) => {
    const OLD = "docs/legacy.md";
    const goneSession = (
      left: RemovalItem[],
      atHead?: ChangedSinceReviewEntry["atHead"],
    ): SessionPayload => {
      const base = sessionWith(left);
      const [entry] = base.summary.changedSinceReview;
      return {
        ...base,
        summary: {
          ...base.summary,
          changedSinceReview: entry
            ? [
                {
                  ...entry,
                  path: OLD,
                  headPath: null,
                  status: "removed",
                  fileId: `base:${OLD}`,
                  ...(atHead ? { atHead } : {}),
                },
              ]
            : [],
        },
      };
    };
    const key = goneKey({ path: OLD, fileId: `base:${OLD}` });
    const openGone = async (
      left: RemovalItem[],
      atHead?: ChangedSinceReviewEntry["atHead"],
      on?: QueryClient,
    ): Promise<void> => {
      act(() => useUi.setState({ view, path: key }));
      await open(left, "head", { path: key, session: goneSession(left, atHead), on });
    };
    /** Its key is the client's own: no server knows it. */
    afterEach(() => {
      const textOf = (part: unknown): string => (typeof part === "string" ? part : "");
      const sent = vi
        .mocked(fetch)
        .mock.calls.map(
          ([url, init]) => `${decodeURIComponent(textOf(url))} ${textOf(init?.body)}`,
        );
      expect(sent.filter((request) => request.includes("//gone/"))).toEqual([]);
    });
    const two = [removal("a", 2, above(1)), removal("b", 1, above(1, null, "LEFT"))];

    it("shows what was in it, folded, and why it is not listed otherwise", async () => {
      await openGone(two);
      expect(
        screen.getByText("This file was deleted, so All changes no longer has it."),
      ).toBeTruthy();
      expect(heads()).toHaveLength(2);
      await click(headWith("a says"));
      expect(removedLines()).toEqual(["a says 1", "a says 2"]);
      expect(requests).toHaveLength(1);
    });

    it("says so when it is back to what the base has, with the lines around", async () => {
      await openGone([removal("a", 2, above(12))], { path: OLD, blob: "b10b" });
      expect(
        screen.getByText(
          "This file is back to what the base has, so All changes no longer has it.",
        ),
      ).toBeTruthy();
      await click(heads()[0]!);
      expect(removedLines()).toEqual(["a says 1", "a says 2"]);
      expect(pane.textContent).toContain("L12");
    });

    it("is read as source, whatever its name", async () => {
      act(() => useUi.setState({ markdownDiffMode: "rendered" }));
      await openGone(two);
      expect(heads()).toHaveLength(2);
      expect(screen.queryByLabelText("Markdown diff view")).toBeNull();
    });

    it("says that nothing is left once its last lines are reviewed", async () => {
      await openGone(two);
      act(() => void client.setQueryData(sessionKey(fixtureRef), goneSession([])));
      await frames(3);
      expect(heads()).toHaveLength(0);
      expect(screen.getByText("Nothing is left to review in this file.")).toBeTruthy();
    });

    it("says only that when it opens with nothing left", async () => {
      await openGone([]);
      expect(screen.getByText("Nothing is left to review in this file.")).toBeTruthy();
      expect(screen.queryByText("No textual diff for this file")).toBeNull();
    });

    it("shows what Undo brings back to one opened with nothing left", async () => {
      await openGone([]);
      const back = [removal("a", 2, above(12))];
      items = back;
      const session = goneSession(back, { path: OLD, blob: "b10b" });
      act(() => void client.setQueryData(sessionKey(fixtureRef), session));
      await frames(3);
      expect(screen.queryByText("Nothing is left to review in this file.")).toBeNull();
      await click(heads()[0]!);
      expect(removedLines()).toEqual(["a says 1", "a says 2"]);
      expect(pane.textContent).toContain("L12");
    });

    it("takes no comment: there is no line of it to be on", async () => {
      await openGone([removal("a", 2, above(12))], { path: OLD, blob: "b10b" }, queryClient);
      const [spot] = heads();
      // Nor is the line beside it, which other files offer instead.
      await click(spot!);
      expect(pane.textContent).toContain("L12");
      act(() =>
        useUi.setState({ focusLine: spot!.closest("tr")!.getAttribute("data-removal-key") }),
      );
      act(() => runLineComment());
      expect(useUi.getState().toast).toMatchObject({
        message: "Removed lines can't have comments",
      });
      expect(useUi.getState().toast?.action).toBeUndefined();
      act(() => openFileComposer(key));
      await frames(2);
      expect(useUi.getState()).toMatchObject({ composer: null });
      expect(screen.queryByRole("textbox")).toBeNull();
    });
  },
);
