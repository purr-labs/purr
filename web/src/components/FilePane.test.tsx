import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";

import { selectFile } from "../actions.ts";
import {
  emptyChurn,
  fixtureRef,
  makeFile,
  makeSession,
  renderWithData,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { readGlobal } from "../lib/uiState.ts";
import type { SessionWithRanges } from "../lib/scope.ts";
import { useUi } from "../store.ts";
import { FilePane } from "./FilePane.tsx";

type FakeFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

/** Same routing as `stubFetch`, but returns the spy so a test can inspect what was sent. */
const fakeFetchSpy = (byUrl: Record<string, unknown>): ReturnType<typeof vi.fn<FakeFetch>> =>
  vi.fn<FakeFetch>((url) => {
    const hit = Object.entries(byUrl).find(([suffix]) => url.includes(suffix));
    if (!hit) return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    return Promise.resolve({ ok: true, json: () => Promise.resolve(hit[1]) });
  });

/** Routes a fake fetch by which endpoint the URL hits; unmatched requests 404. */
const stubFetch = (byUrl: Record<string, unknown>): void => {
  vi.stubGlobal("fetch", fakeFetchSpy(byUrl));
};

/** The `/reviewed/bulk` request body shape, for asserting what a folder checkbox click sent. */
interface BulkReviewedRequest {
  paths: string[];
  reviewed: boolean;
}

const isBulkReviewedRequest = (value: unknown): value is BulkReviewedRequest =>
  typeof value === "object" &&
  value !== null &&
  "paths" in value &&
  Array.isArray(value.paths) &&
  "reviewed" in value &&
  typeof value.reviewed === "boolean";

/** Parses a fetch call's `/reviewed/bulk` JSON body — every such request sends one via `JSON.stringify`. */
const jsonBulkBody = (init: RequestInit | undefined): BulkReviewedRequest => {
  if (typeof init?.body !== "string") throw new Error("expected a JSON string body");
  const parsed: unknown = JSON.parse(init.body);
  if (!isBulkReviewedRequest(parsed)) throw new Error("expected a bulk-reviewed request body");
  return parsed;
};

/** The folder-viewed checkbox on the directory row whose name button shows this label. */
const checkboxFor = (dirLabel: string): HTMLInputElement => {
  const nameButton = screen.getByRole("button", { name: dirLabel });
  const row = nameButton.closest("li")!;
  return row.querySelector<HTMLInputElement>(".dir-check")!;
};

describe("FilePane", () => {
  beforeEach(() => resetUi());

  it("groups files under directory labels", () => {
    renderWithData(<FilePane />);
    const labels = [...document.querySelectorAll(".dir-label")].map((node) => node.textContent);
    expect(labels).toEqual(["src", "/"]);
    expect(screen.getByText("widget.ts")).toBeTruthy();
    expect(screen.getByText("README.md")).toBeTruthy();
  });

  it("filters files and hides reviewed ones from store state", () => {
    resetUi({ filter: "widget" });
    renderWithData(<FilePane />);
    expect(screen.getByText("widget.ts")).toBeTruthy();
    expect(screen.queryByText("README.md")).toBeNull();
  });

  it("shows the empty message when nothing matches", () => {
    resetUi({ filter: "nope" });
    renderWithData(<FilePane />);
    expect(screen.getByText("no files match")).toBeTruthy();
  });

  it("fuzzy-matches path shards in flat mode", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/common/Actions.tsx"),
        makeFile("src/common/Reducer.ts"),
        makeFile("README.md"),
      ],
    });
    resetUi({ filter: "s/c/a" });
    renderWithData(<FilePane />, { session });
    expect(screen.getByText("Actions.tsx")).toBeTruthy();
    expect(screen.queryByText("Reducer.ts")).toBeNull();
    expect(screen.queryByText("README.md")).toBeNull();
  });

  it("fuzzy-matches path shards in tree mode and keeps the matching ancestor dir visible", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/common/Actions.tsx"),
        makeFile("src/common/Reducer.ts"),
        makeFile("README.md"),
      ],
    });
    resetUi({ treeView: true, filter: "s/comm/ac" });
    renderWithData(<FilePane />, { session });
    expect(screen.getByText("src/common")).toBeTruthy();
    expect(screen.getByText("Actions.tsx")).toBeTruthy();
    expect(screen.queryByText("Reducer.ts")).toBeNull();
  });

  it("displays renamed file with old and new names and arrow", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/renamed.ts", {
          status: "renamed",
          oldPath: "src/original.ts",
        }),
      ],
    });
    renderWithData(<FilePane />, { session });
    const row = screen.getByText("renamed.ts").closest("li")!;
    expect(row.querySelector(".file-old-path")?.textContent).toBe("original.ts");
    expect(row.querySelector(".rename-arrow")?.textContent?.trim()).toBe("→");
    expect(row.querySelector(".file-name")?.textContent).toContain("renamed.ts");
  });

  it("displays full paths for renamed file in flat view", () => {
    const session = makeSession({
      headFiles: [
        makeFile("dest/renamed.ts", {
          status: "renamed",
          oldPath: "src/original.ts",
        }),
      ],
    });
    resetUi({ treeView: false, groupByDirectory: false });
    renderWithData(<FilePane />, { session });
    const row = screen.getByText("dest/renamed.ts").closest("li")!;
    expect(row.querySelector(".file-old-path")?.textContent).toBe("src/original.ts");
    expect(row.querySelector(".rename-arrow")?.textContent?.trim()).toBe("→");
  });

  it("ctrl-clicking a file row opens it in a new split panel instead of selecting it in place", () => {
    resetUi({ path: "README.md" });
    renderWithData(<FilePane />);
    const before = useUi.getState().panels.panels.length;
    fireEvent.click(screen.getByText("widget.ts"), { ctrlKey: true });
    const state = useUi.getState();
    expect(state.panels.panels.length).toBe(before + 1);
    expect(state.path).toBe("src/widget.ts");
  });

  it("middle-clicking a file row opens it in a new split panel", () => {
    resetUi({ path: "README.md" });
    renderWithData(<FilePane />);
    const before = useUi.getState().panels.panels.length;
    fireEvent(
      screen.getByText("widget.ts"),
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    const state = useUi.getState();
    expect(state.panels.panels.length).toBe(before + 1);
    expect(state.path).toBe("src/widget.ts");
  });

  it("a ctrl+right-click (auxclick, button 2) does not open a split — that's the OS context-menu gesture, not a split-click", () => {
    resetUi({ path: "README.md" });
    renderWithData(<FilePane />);
    const before = useUi.getState().panels.panels.length;
    fireEvent(
      screen.getByText("widget.ts"),
      new MouseEvent("auxclick", { bubbles: true, button: 2, ctrlKey: true }),
    );
    expect(useUi.getState().panels.panels.length).toBe(before);
    expect(useUi.getState().path).toBe("README.md");
  });

  // Pins the binary-toggle convention: a single button whose aria-pressed
  // tracks the feature's on/off state, with a constant label ("Hide
  // reviewed" never flips to e.g. "Show reviewed").
  it("the Hide reviewed toggle's aria-pressed reflects hideReviewed state", () => {
    renderWithData(<FilePane />);
    const button = screen.getByText("Hide reviewed");
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);
    expect(useUi.getState().hideReviewed).toBe(true);
    expect(button.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(button);
    expect(useUi.getState().hideReviewed).toBe(false);
    expect(button.getAttribute("aria-pressed")).toBe("false");
  });

  it("clicking the Tree button switches to tree mode and persists it", () => {
    renderWithData(<FilePane />);
    fireEvent.click(screen.getByRole("button", { name: "Tree" }));
    expect(useUi.getState().treeView).toBe(true);
    expect(readGlobal().treeView).toBe(true);
    expect(screen.getByRole("button", { name: "Tree" }).getAttribute("aria-pressed")).toBe("true");
  });

  describe("tree mode", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/a.ts", { reviewed: true }),
        makeFile("src/b.ts"),
        makeFile("README.md"),
      ],
    });

    beforeEach(() => resetUi({ treeView: true }));

    it("renders a directory node with an aggregate reviewed/total badge", () => {
      renderWithData(<FilePane />, { session });
      expect(screen.getByText("src")).toBeTruthy();
      expect(screen.getByText("1/2")).toBeTruthy();
      expect(screen.getByText("a.ts")).toBeTruthy();
      expect(screen.getByText("b.ts")).toBeTruthy();
    });

    // Collapse moved to the CHEVRON alone when the folder view landed: the
    // directory NAME now opens the folder-view document instead of toggling.
    it("the chevron collapses a directory, hiding its files but keeping its row and badge", () => {
      renderWithData(<FilePane />, { session });
      fireEvent.click(screen.getByLabelText("Collapse src"));
      expect(screen.queryByText("a.ts")).toBeNull();
      expect(screen.queryByText("b.ts")).toBeNull();
      expect(screen.getByText("src")).toBeTruthy();
      expect(screen.getByText("1/2")).toBeTruthy();
      expect(screen.getByLabelText("Expand src").getAttribute("aria-expanded")).toBe("false");
    });

    it("the chevron expands it again, showing the files", () => {
      renderWithData(<FilePane />, { session });
      fireEvent.click(screen.getByLabelText("Collapse src"));
      fireEvent.click(screen.getByLabelText("Expand src"));
      expect(screen.getByText("a.ts")).toBeTruthy();
      expect(screen.getByText("b.ts")).toBeTruthy();
    });

    it("clicking the directory NAME opens the folder view rooted there, not a collapse", () => {
      // `openFolderView` picks the section off the actions module's own
      // query-client singleton, so it needs seeding alongside the render's.
      seedSession(queryClient, fixtureRef, session);
      renderWithData(<FilePane />, { session });
      fireEvent.click(screen.getByRole("button", { name: "src" }));
      expect(useUi.getState().dir).toBe("src");
      // First unreviewed file under the folder becomes the active section.
      expect(useUi.getState().path).toBe("src/b.ts");
      // The subtree did NOT collapse.
      expect(screen.getByText("a.ts")).toBeTruthy();
    });

    it("selecting a file auto-expands its collapsed ancestor directory", () => {
      resetUi({ treeView: true, collapsedDirs: new Set(["src"]) });
      seedSession(queryClient, fixtureRef, session);
      renderWithData(<FilePane />, { session });
      expect(screen.queryByText("a.ts")).toBeNull();
      act(() => selectFile("src/a.ts"));
      expect(useUi.getState().path).toBe("src/a.ts");
      expect(useUi.getState().collapsedDirs.has("src")).toBe(false);
      expect(screen.getByText("a.ts")).toBeTruthy();
    });

    it("shows a folder's aggregated churn widget with a hand-written/generated breakdown", () => {
      const treeSession = makeSession({
        headFiles: [
          makeFile("src/a.ts", { additions: 3, deletions: 1 }),
          makeFile("src/pnpm-lock.yaml", { additions: 40, deletions: 0, generated: true }),
        ],
      });
      renderWithData(<FilePane />, { session: treeSession });
      const widget = document.querySelector<HTMLElement>(".dir-node .churn-widget");
      expect(widget).toBeTruthy();
      expect(widget?.textContent).toContain("+43");
      fireEvent.mouseEnter(widget!);
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip.textContent).toContain("Hand-written");
      expect(tooltip.textContent).toContain("pnpm-lock.yaml");
    });

    describe("folder checkbox", () => {
      afterEach(() => vi.unstubAllGlobals());

      it("is unchecked, not indeterminate, when none of the folder's files are reviewed", () => {
        const noneReviewed = makeSession({
          headFiles: [makeFile("src/a.ts"), makeFile("src/b.ts")],
        });
        renderWithData(<FilePane />, { session: noneReviewed });
        const box = checkboxFor("src");
        expect(box.checked).toBe(false);
        expect(box.indeterminate).toBe(false);
      });

      it("is checked when every file the folder's badge counts is reviewed", () => {
        const allReviewed = makeSession({
          headFiles: [
            makeFile("src/a.ts", { reviewed: true }),
            makeFile("src/b.ts", { reviewed: true }),
          ],
        });
        renderWithData(<FilePane />, { session: allReviewed });
        const box = checkboxFor("src");
        expect(box.checked).toBe(true);
        expect(box.indeterminate).toBe(false);
      });

      it("is indeterminate when only some of the folder's files are reviewed", () => {
        renderWithData(<FilePane />, { session });
        const box = checkboxFor("src");
        expect(box.checked).toBe(false);
        expect(box.indeterminate).toBe(true);
      });

      it("clicking a partially-reviewed folder's checkbox marks every file under it, including nested subdirectories", async () => {
        const nested = makeSession({
          headFiles: [
            makeFile("src/a.ts", { reviewed: true }),
            makeFile("src/lib/b.ts"),
            makeFile("src/lib/deep/c.ts"),
          ],
        });
        const spy = fakeFetchSpy({
          "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
          "/reviewed/bulk": {
            summary: {
              total: 3,
              reviewed: 3,
              remaining: 0,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
            },
            syncPaths: [],
          },
          "/session": makeSession({
            summary: {
              total: 3,
              reviewed: 3,
              remaining: 0,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
            },
          }),
        });
        vi.stubGlobal("fetch", spy);
        renderWithData(<FilePane />, { session: nested });
        const box = checkboxFor("src");
        expect(box.indeterminate).toBe(true);
        await act(async () => {
          fireEvent.click(box);
        });
        const bulkCall = spy.mock.calls.find(([url]) => url.includes("/reviewed/bulk"));
        expect(bulkCall).toBeDefined();
        const body = jsonBulkBody(bulkCall?.[1]);
        expect(body.reviewed).toBe(true);
        expect(new Set(body.paths)).toEqual(
          new Set(["src/a.ts", "src/lib/b.ts", "src/lib/deep/c.ts"]),
        );
      });

      it("clicking a fully-reviewed folder's checkbox unmarks the same subtree", async () => {
        const allReviewed = makeSession({
          headFiles: [
            makeFile("src/a.ts", { reviewed: true }),
            makeFile("src/b.ts", { reviewed: true }),
          ],
        });
        const spy = fakeFetchSpy({
          "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
          "/reviewed/bulk": {
            summary: {
              total: 2,
              reviewed: 0,
              remaining: 2,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
            },
            syncPaths: [],
          },
          "/session": makeSession({
            summary: {
              total: 2,
              reviewed: 0,
              remaining: 2,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
            },
          }),
        });
        vi.stubGlobal("fetch", spy);
        renderWithData(<FilePane />, { session: allReviewed });
        const box = checkboxFor("src");
        expect(box.checked).toBe(true);
        await act(async () => {
          fireEvent.click(box);
        });
        const bulkCall = spy.mock.calls.find(([url]) => url.includes("/reviewed/bulk"));
        const body = jsonBulkBody(bulkCall?.[1]);
        expect(body.reviewed).toBe(false);
        expect(new Set(body.paths)).toEqual(new Set(["src/a.ts", "src/b.ts"]));
      });

      it("clicking the checkbox does not collapse the directory or open the folder view", async () => {
        stubFetch({
          "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
          "/reviewed/bulk": {
            summary: {
              total: 2,
              reviewed: 2,
              remaining: 0,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
            },
            syncPaths: [],
          },
          "/session": makeSession({
            summary: {
              total: 2,
              reviewed: 2,
              remaining: 0,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
            },
          }),
        });
        renderWithData(<FilePane />, { session });
        const box = checkboxFor("src");
        await act(async () => {
          fireEvent.click(box);
        });
        // Still expanded — files remain visible — and no folder-view was opened.
        expect(screen.getByText("a.ts")).toBeTruthy();
        expect(screen.getByText("b.ts")).toBeTruthy();
        expect(useUi.getState().dir).toBeNull();
      });
    });
  });
});

describe("FilePane file tools row layout", () => {
  beforeEach(() => resetUi());

  it("renders the toggles/sort/view-all controls in the file tools row", () => {
    renderWithData(<FilePane />);
    const controlsRow = document.querySelector(".file-filter-controls")!;
    expect(controlsRow.contains(screen.getByRole("button", { name: "Flat" }))).toBe(true);
    expect(controlsRow.contains(screen.getByRole("button", { name: "Tree" }))).toBe(true);
    expect(controlsRow.contains(screen.getByText("Hide reviewed"))).toBe(true);
    expect(controlsRow.contains(screen.getByText("View all"))).toBe(true);
  });
});

describe("FilePane sort direction", () => {
  beforeEach(() => resetUi());

  it("shows no arrow on the inactive option and an ascending arrow on the default-active Path option", () => {
    renderWithData(<FilePane />);
    const pathBtn = screen.getByRole("button", { name: "Path, ascending" });
    expect(pathBtn.textContent).toContain("↑");
    const sizeBtn = screen.getByRole("button", { name: "Diff size" });
    expect(sizeBtn.textContent).not.toContain("↑");
    expect(sizeBtn.textContent).not.toContain("↓");
    expect(pathBtn.getAttribute("aria-pressed")).toBe("true");
    expect(sizeBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("clicking the inactive (Diff size) option switches to it in its default descending direction", () => {
    renderWithData(<FilePane />);
    fireEvent.click(screen.getByRole("button", { name: "Diff size" }));
    expect(useUi.getState().fileSort).toBe("size");
    expect(useUi.getState().fileSortDirection).toBe("desc");
    const sizeBtn = screen.getByRole("button", { name: "Diff size, descending" });
    expect(sizeBtn.textContent).toContain("↓");
    expect(sizeBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("clicking the already-active option toggles its direction in place, without switching mode", () => {
    renderWithData(<FilePane />);
    // Path starts active/ascending; clicking it again toggles to descending.
    fireEvent.click(screen.getByRole("button", { name: "Path, ascending" }));
    expect(useUi.getState().fileSort).toBe("path");
    expect(useUi.getState().fileSortDirection).toBe("desc");
    const pathBtn = screen.getByRole("button", { name: "Path, descending" });
    expect(pathBtn.textContent).toContain("↓");
  });

  it("persists the sort mode and direction through the ui-state store", () => {
    renderWithData(<FilePane />);
    fireEvent.click(screen.getByRole("button", { name: "Diff size" }));
    expect(readGlobal().fileSort).toBe("size");
    expect(readGlobal().fileSortDirection).toBe("desc");
    fireEvent.click(screen.getByRole("button", { name: "Diff size, descending" }));
    expect(readGlobal().fileSortDirection).toBe("asc");
  });
});

describe("FilePane flat-view directory grouping", () => {
  it("does not group by directory by default under size-sort, keeping pure diff-size order", () => {
    const session = makeSession({
      headFiles: [
        makeFile("hot/big.ts", { additions: 100 }),
        makeFile("cold/small.ts", { additions: 1 }),
        makeFile("hot/also-big.ts", { additions: 90 }),
      ],
    });
    resetUi({ fileSort: "size", fileSortDirection: "desc" });
    renderWithData(<FilePane />, { session });
    const labels = [...document.querySelectorAll(".dir-label")].map((node) => node.textContent);
    expect(labels).toEqual([]);
    const fileNames = [...document.querySelectorAll(".file .file-name")].map(
      (node) => node.textContent,
    );
    expect(fileNames).toEqual(["hot/big.ts", "hot/also-big.ts", "cold/small.ts"]);
  });

  it("groups a directory's files into one section when groupByDirectory is toggled on", () => {
    const session = makeSession({
      headFiles: [
        makeFile("hot/big.ts", { additions: 100 }),
        makeFile("cold/small.ts", { additions: 1 }),
        makeFile("hot/also-big.ts", { additions: 90 }),
      ],
    });
    resetUi({ fileSort: "size", fileSortDirection: "desc", groupByDirectory: true });
    renderWithData(<FilePane />, { session });
    const labels = [...document.querySelectorAll(".dir-label")].map((node) => node.textContent);
    // "hot" appears exactly once, ahead of "cold" (its best-ranked file leads).
    expect(labels).toEqual(["hot", "cold"]);
    // j/k order (file rows in the list) follows the same grouped order.
    const fileNames = [...document.querySelectorAll(".file .file-name")].map(
      (node) => node.textContent,
    );
    expect(fileNames).toEqual(["big.ts", "also-big.ts", "small.ts"]);
  });
});

describe("FilePane view-all affordance", () => {
  beforeEach(() => resetUi());

  it("opens the whole scope as a folder-view document", () => {
    seedSession(queryClient, fixtureRef, makeSession());
    renderWithData(<FilePane />);
    fireEvent.click(screen.getByRole("button", { name: "View all" }));
    expect(useUi.getState().dir).toBe("");
    expect(useUi.getState().path).toBe("src/widget.ts");
  });
});

describe("FilePane churn widget", () => {
  beforeEach(() => resetUi());

  it("shows each file row's own additions/deletions", () => {
    const session = makeSession({
      headFiles: [makeFile("src/widget.ts", { additions: 7, deletions: 2 })],
    });
    renderWithData(<FilePane />, { session });
    const widget = document.querySelector<HTMLElement>(".file .churn-widget");
    expect(widget).toBeTruthy();
    expect(widget?.textContent).toContain("+7");
    expect(widget?.textContent).toContain("−2");
  });

  it("notes that a generated file is generated via aria-label, not a tooltip", () => {
    const session = makeSession({
      headFiles: [makeFile("pnpm-lock.yaml", { additions: 100, deletions: 3, generated: true })],
    });
    renderWithData(<FilePane />, { session });
    const widget = document.querySelector<HTMLElement>(".file .churn-widget");
    expect(widget?.getAttribute("aria-label")).toContain("generated file");
  });

  // #12: a file row's own churn widget always renders its per-file
  // ChurnWidget with no `breakdown` (see `ChurnWidget.tsx`), so it never
  // gets the rich hover — the always-visible +a −d already IS the file's
  // whole churn. The folder row above (`.dir-node .churn-widget`) DOES
  // pass a breakdown and keeps its tooltip — see the "aggregated churn
  // widget" test in the tree-view describe block above.
  it("renders no tooltip trigger for a file's own churn widget", () => {
    const session = makeSession({
      headFiles: [makeFile("src/widget.ts", { additions: 7, deletions: 2 })],
    });
    renderWithData(<FilePane />, { session });
    const widget = document.querySelector<HTMLElement>(".file .churn-widget");
    fireEvent.mouseEnter(widget!);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

describe("FilePane range-scope loading", () => {
  const RANGE = "aaaa11..cccc33";
  beforeEach(() => resetUi());

  it('shows a loading line instead of "no files match" while a fetched scope\'s view is still loading', () => {
    resetUi({ scope: RANGE });
    renderWithData(<FilePane />);
    // The range has not been fetched (no `session.ranges[RANGE]` merged in
    // yet — see `useRangeScope`/`ensureRangeView`, App.tsx/actions.ts), so
    // `filesInScope` reports zero files exactly like a genuinely empty
    // range would. Only the loading line distinguishes the two.
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(screen.queryByText("no files match")).toBeNull();
  });

  it("still shows the plain empty message for a genuinely empty (loaded) scope", () => {
    resetUi({ scope: "head", filter: "no-such-file-anywhere" });
    renderWithData(<FilePane />);
    expect(screen.getByText("no files match")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the plain empty message, not the spinner, once a fetched range RESOLVES to zero files", () => {
    resetUi({ scope: RANGE });
    // `rangeViewOf` returns a defined (if empty) view here — the range has
    // genuinely loaded and genuinely has no files, unlike the "not fetched
    // yet" case above where `session.ranges[RANGE]` is absent entirely.
    // `=== undefined` (not a falsy/empty check) is what tells the two apart.
    const session: SessionWithRanges = {
      ...makeSession(),
      ranges: {
        [RANGE]: {
          from: "aaaa11",
          to: "cccc33",
          left: "fake-left",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          files: [],
          churn: emptyChurn,
        },
      },
    };
    renderWithData(<FilePane />, { session });
    expect(screen.getByText("no files match")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("renders strikethrough and (reverted later) badge when survivesToHead is false", () => {
    const baseCommit = makeSession().commits[0]!;
    const session: SessionWithRanges = {
      ...makeSession(),
      commits: [
        {
          ...baseCommit,
          oid: "commit1",
          files: [
            {
              oldPath: "temp.png",
              path: "temp.png",
              status: "modified",
              additions: 10,
              deletions: 0,
              blob: "blob1",
              reviewed: false,
              generated: false,
              survivesToHead: false,
            },
          ],
        },
      ],
    };
    resetUi({ scope: "commit1" });
    renderWithData(<FilePane />, { session });

    const fileRow = screen.getByText("temp.png").closest("li")!;
    expect(fileRow.className).toContain("reverted");
    expect(screen.getByText("(reverted later)")).toBeTruthy();
  });
});
