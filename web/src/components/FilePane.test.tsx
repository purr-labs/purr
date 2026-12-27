import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";

import { selectFile } from "../actions.ts";
import {
  emptyChurn,
  fixtureRef,
  makeFile,
  makeRangeView,
  makeSession,
  renderWithData,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { fileFilter } from "../lib/files.ts";
import { readGlobal } from "../lib/uiState.ts";
import type { SessionWithRanges } from "../lib/scope.ts";
import { useUi } from "../store.ts";
import { FilePane } from "./FilePane.tsx";
import { iconText } from "../test/iconText.ts";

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

interface SingleReviewedRequest {
  path: string;
  reviewed: boolean;
}

const isSingleReviewedRequest = (value: unknown): value is SingleReviewedRequest =>
  typeof value === "object" &&
  value !== null &&
  "path" in value &&
  typeof value.path === "string" &&
  "reviewed" in value &&
  typeof value.reviewed === "boolean";

const jsonSingleBody = (init: RequestInit | undefined): SingleReviewedRequest => {
  if (typeof init?.body !== "string") throw new Error("expected a JSON string body");
  const parsed: unknown = JSON.parse(init.body);
  if (!isSingleReviewedRequest(parsed)) throw new Error("expected a reviewed request body");
  return parsed;
};

/** The folder-viewed checkbox on the directory row whose name button shows this label. */
const checkboxFor = (dirLabel: string): HTMLInputElement => {
  const nameButton = screen.getByRole("button", { name: dirLabel });
  const row = nameButton.closest("li")!;
  return row.querySelector<HTMLInputElement>("[data-dir-check]")!;
};

describe("FilePane", () => {
  beforeEach(() => resetUi());

  it("groups files under directory labels, using `(root)` for root-level files to distinguish from pinned `/`", () => {
    renderWithData(<FilePane />);
    const labels = [...document.querySelectorAll("[data-dir-label]")].map(
      (node) => node.textContent,
    );
    expect(labels).toEqual(["src", "(root)"]);
    expect(screen.getByText("widget.ts")).toBeTruthy();
    expect(screen.getByText("README.md")).toBeTruthy();
  });

  it("filters files and hides reviewed ones from store state", () => {
    resetUi({ filter: fileFilter("widget") });
    const { container } = renderWithData(<FilePane />);
    const fileNames = [...container.querySelectorAll("[data-file-name]")].map(
      (el) => el.textContent,
    );
    expect(fileNames).toEqual(["widget.ts"]);
    expect(
      [...container.querySelectorAll("[data-file-name] mark[data-filter-match]")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["widget"]);
    expect(screen.queryByText("README.md")).toBeNull();
  });

  it("shows the empty message when nothing matches", () => {
    resetUi({ filter: fileFilter("nope") });
    renderWithData(<FilePane />);
    expect(screen.getByText("no files match")).toBeTruthy();
  });

  it("fuzzy-matches path shards in flat mode and highlights matched characters", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/common/Actions.tsx"),
        makeFile("src/common/Reducer.ts"),
        makeFile("README.md"),
      ],
    });
    resetUi({ filter: fileFilter("s/c/a") });
    const { container } = renderWithData(<FilePane />, { session });
    expect(container.querySelector("[data-dir-label]")?.textContent).toBe("src/common");
    expect(
      [...container.querySelectorAll("[data-dir-label] mark[data-filter-match]")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["s", "c"]);
    expect(container.querySelector("[data-file-name]")?.textContent).toBe("Actions.tsx");
    expect(
      [...container.querySelectorAll("[data-file-name] mark[data-filter-match]")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["A"]);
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
    resetUi({ treeView: true, filter: fileFilter("s/comm/ac") });
    const { container } = renderWithData(<FilePane />, { session });
    expect([...container.querySelectorAll("[data-dir-name]")].map((el) => el.textContent)).toEqual([
      "/",
      "src/common",
    ]);
    expect(
      [...container.querySelectorAll("[data-dir-name] mark[data-filter-match]")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["s", "comm"]);
    expect(container.querySelector("[data-file-name]")?.textContent).toBe("Actions.tsx");
    expect(
      [...container.querySelectorAll("[data-file-name] mark[data-filter-match]")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["Ac"]);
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
    expect(row.querySelector("[data-file-old-path]")?.textContent).toBe("original.ts");
    expect(iconText(row.querySelector("[data-rename-arrow]")!)).toBe("[arrow-right]");
    expect(row.querySelector("[data-file-name]")?.textContent).toContain("renamed.ts");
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
    expect(row.querySelector("[data-file-old-path]")?.textContent).toBe("src/original.ts");
    expect(iconText(row.querySelector("[data-rename-arrow]")!)).toBe("[arrow-right]");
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

    it("renders a pinned `/` root row at depth 0 without a collapse chevron and without indenting sibling folders", () => {
      const { container } = renderWithData(<FilePane />, { session });
      const rootBtn = screen.getByRole("button", { name: "/" });
      const rootRow = rootBtn.closest("li")!;
      expect(rootRow.style.paddingLeft).toBe("8px");
      expect(screen.queryByLabelText("Collapse /")).toBeNull();
      expect(screen.getByText("1/3")).toBeTruthy();

      const srcRow = screen.getByRole("button", { name: "src" }).closest("li")!;
      expect(srcRow.style.paddingLeft).toBe("8px");
      expect(screen.getByText("1/2")).toBeTruthy();
      expect(screen.getByText("a.ts")).toBeTruthy();
      expect(screen.getByText("b.ts")).toBeTruthy();
      expect(screen.getByText("README.md")).toBeTruthy();
      // `[data-sb-group]` does not duplicate `1/3` above `/`.
      expect(container.querySelector("[data-sb-group]")?.textContent).not.toContain("1/3");
    });

    it("clicking the root `/` name opens the whole-repo ('All files') folder view", () => {
      seedSession(queryClient, fixtureRef, session);
      renderWithData(<FilePane />, { session });
      fireEvent.click(screen.getByRole("button", { name: "/" }));
      expect(useUi.getState().dir).toBe("");
      expect(useUi.getState().path).toBe("src/b.ts");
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
      const widget = document.querySelector<HTMLElement>("[data-dir-node] [data-churn-widget]");
      expect(widget).toBeTruthy();
      expect(widget?.textContent).toContain("+43");
      fireEvent.mouseEnter(widget!);
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip.textContent).toContain("Hand-written");
      expect(tooltip.textContent).toContain("pnpm-lock.yaml");
    });

    describe("folder checkbox", () => {
      afterEach(() => vi.unstubAllGlobals());

      it("is indeterminate when a file under it is only partly covered, and so are its ancestors", () => {
        const partly = makeSession({
          headFiles: [
            makeFile("src/x/a.ts", { reviewed: false, coverage: { covered: 2, total: 4 } }),
            makeFile("src/x/b.ts"),
          ],
        });
        renderWithData(<FilePane />, { session: partly });
        expect(checkboxFor("src/x").indeterminate).toBe(true);
        expect(checkboxFor("src/x").checked).toBe(false);
      });

      it("is indeterminate when a file under it has only a changed-since entry", () => {
        const entryOnly = makeSession({
          headFiles: [
            makeFile("src/a.ts", {
              reviewed: false,
              coverage: { covered: 0, total: 4, outstanding: 1 },
            }),
            makeFile("src/b.ts"),
          ],
        });
        renderWithData(<FilePane />, { session: entryOnly });
        expect(checkboxFor("src").indeterminate).toBe(true);
      });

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

      it("clicking the root `/` checkbox bulk-marks every file in the tree, including root-level files", async () => {
        const spy = fakeFetchSpy({
          "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
          "/reviewed/bulk": {
            summary: {
              total: 3,
              reviewed: 3,
              remaining: 0,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
              mode: "shown",
            },
            syncPaths: [],
            views: [],
            transactionId: "t-root",
            blocked: [],
            removedLines: 0,
          },
          "/session": makeSession({
            summary: {
              total: 3,
              reviewed: 3,
              remaining: 0,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
              mode: "shown",
            },
          }),
        });
        vi.stubGlobal("fetch", spy);
        renderWithData(<FilePane />, { session, client: queryClient });
        const rootBox = checkboxFor("/");
        expect(rootBox.indeterminate).toBe(true);
        await act(async () => {
          fireEvent.click(rootBox);
        });
        const bulkCall = spy.mock.calls.find(([url]) => url.includes("/reviewed/bulk"));
        expect(bulkCall).toBeDefined();
        const body = jsonBulkBody(bulkCall?.[1]);
        expect(body.reviewed).toBe(true);
        expect(new Set(body.paths)).toEqual(new Set(["src/a.ts", "src/b.ts", "README.md"]));
      });

      it("clicking `/` in flat mode with a path filter active bulk-marks only the matching files", async () => {
        const filteredSession = makeSession({
          headFiles: [
            makeFile("src/a.snap"),
            makeFile("web/b.snap"),
            makeFile("src/keep.ts"),
            makeFile("README.md"),
          ],
        });
        resetUi({ treeView: false, filter: fileFilter(".snap") });
        const spy = fakeFetchSpy({
          "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
          "/reviewed/bulk": {
            summary: {
              total: 4,
              reviewed: 2,
              remaining: 2,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
              mode: "shown",
            },
            syncPaths: [],
            views: [],
            transactionId: "t-filter",
            blocked: [],
            removedLines: 0,
          },
        });
        vi.stubGlobal("fetch", spy);
        renderWithData(<FilePane />, { session: filteredSession, client: queryClient });
        const rootBox = checkboxFor("/");
        expect(rootBox.checked).toBe(false);
        expect(rootBox.indeterminate).toBe(false);
        expect(screen.getByText("0/2")).toBeTruthy();
        await act(async () => {
          fireEvent.click(rootBox);
        });
        const bulkCall = spy.mock.calls.find(([url]) => url.includes("/reviewed/bulk"));
        expect(bulkCall).toBeDefined();
        const body = jsonBulkBody(bulkCall?.[1]);
        expect(body.reviewed).toBe(true);
        expect(new Set(body.paths)).toEqual(new Set(["src/a.snap", "web/b.snap"]));
      });

      it("aggregates `/` over the visible post-hideReviewed file set, matching folder rows like `src`", () => {
        const halfDone = makeSession({
          headFiles: [makeFile("src/a.ts", { reviewed: true }), makeFile("src/b.ts")],
        });
        resetUi({ treeView: true, hideReviewed: true });
        renderWithData(<FilePane />, { session: halfDone });
        const rootRow = folderRowOf("/");
        const srcRow = folderRowOf("src");
        expect(rootRow.querySelector("[data-dir-count]")?.textContent).toBe("0/1");
        expect(srcRow.querySelector("[data-dir-count]")?.textContent).toBe("0/1");
        expect(checkboxFor("/").checked).toBe(false);
        expect(checkboxFor("/").indeterminate).toBe(false);
        expect(checkboxFor("src").checked).toBe(false);
        expect(checkboxFor("src").indeterminate).toBe(false);
      });

      it("hides `/` along with every file row and shows 'all files reviewed' when Hide reviewed hides everything", () => {
        const allDone = makeSession({
          headFiles: [
            makeFile("src/a.ts", { reviewed: true }),
            makeFile("README.md", { reviewed: true }),
          ],
        });
        resetUi({ treeView: false, hideReviewed: true });
        renderWithData(<FilePane />, { session: allDone });
        expect(screen.getByText("all files reviewed")).toBeTruthy();
        expect(screen.queryByText("no files match")).toBeNull();
        expect(screen.queryByRole("button", { name: "/" })).toBeNull();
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
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
            },
            syncPaths: [],
            views: [],
            transactionId: "t2",
            blocked: [],
            removedLines: 0,
          },
          "/session": makeSession({
            summary: {
              total: 3,
              reviewed: 3,
              remaining: 0,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
              mode: "shown",
            },
          }),
        });
        vi.stubGlobal("fetch", spy);
        renderWithData(<FilePane />, { session: nested, client: queryClient });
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
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
              mode: "shown",
            },
            syncPaths: [],
            views: [],
            transactionId: "t2",
            blocked: [],
            removedLines: 0,
          },
          "/session": makeSession({
            summary: {
              total: 2,
              reviewed: 0,
              remaining: 2,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
              mode: "shown",
            },
          }),
        });
        vi.stubGlobal("fetch", spy);
        renderWithData(<FilePane />, { session: allReviewed, client: queryClient });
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
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
              mode: "shown",
            },
            syncPaths: [],
            views: [],
            transactionId: "t2",
            blocked: [],
            removedLines: 0,
          },
          "/session": makeSession({
            summary: {
              total: 2,
              reviewed: 2,
              remaining: 0,
              size: { total: 0, reviewed: 0 },
              sizeExcludingGenerated: { total: 0, reviewed: 0 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
              mode: "shown",
            },
          }),
        });
        renderWithData(<FilePane />, { session, client: queryClient });
        const box = checkboxFor("src");
        await act(async () => {
          fireEvent.click(box);
        });
        // Still expanded — files remain visible — and no folder-view was opened.
        expect(screen.getByText("a.ts")).toBeTruthy();
        expect(screen.getByText("b.ts")).toBeTruthy();
        expect(useUi.getState().dir).toBeNull();
      });

      it("clicking two folder checkboxes in quick succession sends two POST reviewed/bulk requests in click order and neither checkbox is disabled while the first is in flight", async () => {
        const twoFolders = makeSession({
          headFiles: [makeFile("src/a.ts"), makeFile("lib/b.ts")],
        });
        let releaseFirst!: (value: unknown) => void;
        let releaseSecond!: (value: unknown) => void;
        const firstBulk = new Promise((resolve) => (releaseFirst = resolve));
        const secondBulk = new Promise((resolve) => (releaseSecond = resolve));
        let callCount = 0;
        const spy = vi.fn<FakeFetch>((url) => {
          if (url.includes("/sync-status")) {
            return Promise.resolve({
              ok: true,
              json: () =>
                Promise.resolve({ pending: [], failed: [], staleSkipped: false, staleEpoch: 0 }),
            });
          }
          if (url.includes("/reviewed/bulk")) {
            callCount += 1;
            const p = callCount === 1 ? firstBulk : secondBulk;
            return p.then((payload) => ({
              ok: true,
              json: () => Promise.resolve(payload),
            }));
          }
          return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
        });
        vi.stubGlobal("fetch", spy);

        renderWithData(<FilePane />, { session: twoFolders, client: queryClient });
        const srcBox = checkboxFor("src");
        const libBox = checkboxFor("lib");

        // Click first folder checkbox
        fireEvent.click(srcBox);

        // Neither checkbox is disabled while the first request is in flight
        expect(srcBox.disabled).toBe(false);
        expect(libBox.disabled).toBe(false);

        // Click second folder checkbox in quick succession
        fireEvent.click(libBox);

        const bulkResponse = {
          summary: {
            total: 2,
            reviewed: 1,
            remaining: 1,
            size: { total: 0, reviewed: 0 },
            sizeExcludingGenerated: { total: 0, reviewed: 0 },
            changedSinceReview: [],
            unplacedReviews: 0,
          },
          syncPaths: [],
          views: [],
          transactionId: "t1",
          blocked: [],
          removedLines: 0,
        };

        // First bulk request is in flight; second is queued
        expect(callCount).toBe(1);

        // Release first request
        await act(async () => {
          releaseFirst(bulkResponse);
        });

        // Second request is sent in click order (not dropped)
        await vi.waitFor(() => expect(callCount).toBe(2));

        await act(async () => {
          releaseSecond({ ...bulkResponse, transactionId: "t2" });
        });

        const bulkCalls = spy.mock.calls.filter(([url]) => url.includes("/reviewed/bulk"));
        expect(bulkCalls).toHaveLength(2);
        expect(jsonBulkBody(bulkCalls[0]?.[1]).paths).toEqual(["src/a.ts"]);
        expect(jsonBulkBody(bulkCalls[1]?.[1]).paths).toEqual(["lib/b.ts"]);
      });

      it("re-clicking the same file checkbox while its write is in flight sends a second (reverse) write and is never disabled", async () => {
        const fileSession = makeSession({
          headFiles: [makeFile("src/a.ts", { reviewed: false })],
        });
        let releaseFirst!: (value: unknown) => void;
        let releaseSecond!: (value: unknown) => void;
        const firstPost = new Promise((resolve) => (releaseFirst = resolve));
        const secondPost = new Promise((resolve) => (releaseSecond = resolve));
        let callCount = 0;
        const spy = vi.fn<FakeFetch>((url) => {
          if (url.includes("/sync-status")) {
            return Promise.resolve({
              ok: true,
              json: () =>
                Promise.resolve({ pending: [], failed: [], staleSkipped: false, staleEpoch: 0 }),
            });
          }
          if (url.includes("/reviewed") && !url.includes("/reviewed/bulk")) {
            callCount += 1;
            const p = callCount === 1 ? firstPost : secondPost;
            return p.then((payload) => ({
              ok: true,
              json: () => Promise.resolve(payload),
            }));
          }
          return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
        });
        vi.stubGlobal("fetch", spy);

        renderWithData(<FilePane />, { session: fileSession, client: queryClient });
        const check = document.querySelector<HTMLInputElement>("input[data-file-check]")!;
        expect(check).toBeTruthy();

        // Click once to mark reviewed
        fireEvent.click(check);

        // Checkbox is NOT disabled while write is in flight
        expect(check.disabled).toBe(false);

        // Optimistic update reflects in the checkbox
        await vi.waitFor(() => expect(check.checked).toBe(true));

        // Click a second time to unmark
        fireEvent.click(check);

        expect(callCount).toBe(1);

        const checkResponse = {
          path: "src/a.ts",
          headChanged: false,
          summary: {
            total: 1,
            reviewed: 1,
            remaining: 0,
            size: { total: 0, reviewed: 0 },
            sizeExcludingGenerated: { total: 0, reviewed: 0 },
            changedSinceReview: [],
            unplacedReviews: 0,
          },
          views: [],
          transactionId: "t1",
          blocked: [],
          removedLines: 0,
        };

        // Release first request
        await act(async () => {
          releaseFirst({ ...checkResponse, reviewed: true });
        });

        // Second request is sent (reverse write)
        await vi.waitFor(() => expect(callCount).toBe(2));

        await act(async () => {
          releaseSecond({ ...checkResponse, reviewed: false, transactionId: "t2" });
        });

        const reviewedCalls = spy.mock.calls.filter(
          ([url]) => url.includes("/reviewed") && !url.includes("/reviewed/bulk"),
        );
        expect(reviewedCalls).toHaveLength(2);
        const body1 = jsonSingleBody(reviewedCalls[0]?.[1]);
        const body2 = jsonSingleBody(reviewedCalls[1]?.[1]);
        expect(body1.reviewed).toBe(true);
        expect(body2.reviewed).toBe(false);
      });
    });
  });
});

describe("FilePane file tools row layout", () => {
  beforeEach(() => resetUi());

  it("renders the toggles/sort/view-all controls in the file tools row", () => {
    renderWithData(<FilePane />);
    const controlsRow = document.querySelector("[data-file-tools]")!;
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
    expect(iconText(pathBtn)).toContain("[arrow-up]");
    const sizeBtn = screen.getByRole("button", { name: "Diff size" });
    expect(iconText(sizeBtn)).not.toContain("[arrow-up]");
    expect(iconText(sizeBtn)).not.toContain("[arrow-down]");
    expect(pathBtn.getAttribute("aria-pressed")).toBe("true");
    expect(sizeBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("clicking the inactive (Diff size) option switches to it in its default descending direction", () => {
    renderWithData(<FilePane />);
    fireEvent.click(screen.getByRole("button", { name: "Diff size" }));
    expect(useUi.getState().fileSort).toBe("size");
    expect(useUi.getState().fileSortDirection).toBe("desc");
    const sizeBtn = screen.getByRole("button", { name: "Diff size, descending" });
    expect(iconText(sizeBtn)).toContain("[arrow-down]");
    expect(sizeBtn.getAttribute("aria-pressed")).toBe("true");
  });

  it("clicking the already-active option toggles its direction in place, without switching mode", () => {
    renderWithData(<FilePane />);
    // Path starts active/ascending; clicking it again toggles to descending.
    fireEvent.click(screen.getByRole("button", { name: "Path, ascending" }));
    expect(useUi.getState().fileSort).toBe("path");
    expect(useUi.getState().fileSortDirection).toBe("desc");
    const pathBtn = screen.getByRole("button", { name: "Path, descending" });
    expect(iconText(pathBtn)).toContain("[arrow-down]");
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
    const labels = [...document.querySelectorAll("[data-dir-label]")].map(
      (node) => node.textContent,
    );
    expect(labels).toEqual([]);
    const fileNames = [...document.querySelectorAll("[data-file-row] [data-file-name]")].map(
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
    const labels = [...document.querySelectorAll("[data-dir-label]")].map(
      (node) => node.textContent,
    );
    // "hot" appears exactly once, ahead of "cold" (its best-ranked file leads).
    expect(labels).toEqual(["hot", "cold"]);
    // j/k order (file rows in the list) follows the same grouped order.
    const fileNames = [...document.querySelectorAll("[data-file-row] [data-file-name]")].map(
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
    const widget = document.querySelector<HTMLElement>("[data-file-row] [data-churn-widget]");
    expect(widget).toBeTruthy();
    expect(widget?.textContent).toContain("+7");
    expect(widget?.textContent).toContain("−2");
  });

  it("notes that a generated file is generated via aria-label, not a tooltip", () => {
    const session = makeSession({
      headFiles: [makeFile("pnpm-lock.yaml", { additions: 100, deletions: 3, generated: true })],
    });
    renderWithData(<FilePane />, { session });
    const widget = document.querySelector<HTMLElement>("[data-file-row] [data-churn-widget]");
    expect(widget?.getAttribute("aria-label")).toContain("generated file");
  });

  // #12: a file row's own churn widget always renders its per-file
  // ChurnWidget with no `breakdown` (see `ChurnWidget.tsx`), so it never
  // gets the rich hover — the always-visible +a −d already IS the file's
  // whole churn. The folder row above (`.dir-node [data-churn-widget]`) DOES
  // pass a breakdown and keeps its tooltip — see the "aggregated churn
  // widget" test in the tree-view describe block above.
  it("renders no tooltip trigger for a file's own churn widget", () => {
    const session = makeSession({
      headFiles: [makeFile("src/widget.ts", { additions: 7, deletions: 2 })],
    });
    renderWithData(<FilePane />, { session });
    const widget = document.querySelector<HTMLElement>("[data-file-row] [data-churn-widget]");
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
    resetUi({ scope: "head", filter: fileFilter("no-such-file-anywhere") });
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
    expect(fileRow.getAttribute("data-reverted")).toBe("true");
    expect(screen.getByText("(reverted later)")).toBeTruthy();
  });
});

/** A session with one partly reviewed file and one untouched file. */
const rowMenuSession = () =>
  makeSession({
    headFiles: [
      makeFile("src/widget.ts", {
        additions: 3,
        deletions: 1,
        coverage: { covered: 2, total: 4 },
      }),
      makeFile("README.md", { additions: 1, coverage: { covered: 0, total: 1 } }),
    ],
  });

/** The file row showing `name`. */
const fileRowOf = (name: string): HTMLElement => screen.getByText(name).closest("li")!;

describe("FilePane file row menu", () => {
  const summary = {
    total: 2,
    reviewed: 0,
    remaining: 2,
    size: { total: 4, reviewed: 0 },
    sizeExcludingGenerated: { total: 4, reviewed: 0 },
    changedSinceReview: [],
    unplacedReviews: 0,
    carryOver: null,
  };

  beforeEach(() => {
    resetUi({ path: "src/widget.ts", scope: "head" });
    seedSession(queryClient, fixtureRef, rowMenuSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("offers Reset review here for an indeterminate file; choosing it unchecks the file in this view", async () => {
    const spy = fakeFetchSpy({
      "/reviewed": {
        path: "src/widget.ts",
        reviewed: false,
        headChanged: false,
        summary,
        views: [],
        transactionId: "t1",
        blocked: [],
        removedLines: 0,
      },
    });
    vi.stubGlobal("fetch", spy);
    renderWithData(<FilePane />, { session: rowMenuSession(), client: queryClient });
    const check = fileRowOf("widget.ts").querySelector<HTMLInputElement>("input[data-file-check]");
    expect(check?.indeterminate).toBe(true);

    fireEvent.contextMenu(fileRowOf("widget.ts"), { clientX: 40, clientY: 60 });
    const item = await screen.findByRole("menuitem", { name: "Reset review here" });
    expect(item.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(item);

    await vi.waitFor(() =>
      expect(
        spy.mock.calls.some(([url]) => new URL(url, "http://x").pathname.endsWith("/reviewed")),
      ).toBe(true),
    );
    const call = spy.mock.calls.find(([url]) =>
      new URL(url, "http://x").pathname.endsWith("/reviewed"),
    );
    const parsedUrl = new URL(call![0], "http://x");
    expect(parsedUrl.searchParams.get("op")).not.toBeNull();
    expect(parsedUrl.searchParams.get("epoch")).not.toBeNull();
    const sent = call?.[1]?.body;
    const body: unknown = typeof sent === "string" ? JSON.parse(sent) : null;
    expect(body).toMatchObject({ path: "src/widget.ts", reviewed: false, commit: "head" });
    await vi.waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());
  });

  it("disables Reset review here for a file with no coverage in this view", async () => {
    const spy = fakeFetchSpy({});
    vi.stubGlobal("fetch", spy);
    renderWithData(<FilePane />, { session: rowMenuSession(), client: queryClient });
    fireEvent.contextMenu(fileRowOf("README.md"), { clientX: 40, clientY: 80 });
    const item = await screen.findByRole("menuitem", { name: "Reset review here" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item);
    expect(spy.mock.calls.some(([url]) => url.includes("/reviewed"))).toBe(false);
  });

  it("opens from the keyboard on a focused row (Shift+F10)", async () => {
    renderWithData(<FilePane />, { session: rowMenuSession(), client: queryClient });
    fireEvent.keyDown(fileRowOf("widget.ts"), { key: "F10", shiftKey: true });
    expect(await screen.findByRole("menu", { name: "Actions for src/widget.ts" })).toBeTruthy();
  });
});

describe("FilePane changed-since-review marker", () => {
  beforeEach(() => resetUi({ scope: "head", path: "README.md" }));

  it("marks a file with an entry, keeps its checkbox indeterminate, and opens the notice without selecting the row", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/widget.ts", {
          additions: 3,
          deletions: 1,
          coverage: { covered: 4, total: 4, outstanding: 2 },
        }),
        makeFile("README.md", { reviewed: true }),
      ],
    });
    renderWithData(<FilePane />, { session });
    const marker = screen.getByRole("button", {
      name: "2 reviewed lines changed since your review",
    });
    expect(iconText(marker)).toBe("[rotate-ccw]2");
    const check = fileRowOf("widget.ts").querySelector<HTMLInputElement>("input[data-file-check]");
    expect(check?.checked).toBe(false);
    expect(check?.indeterminate).toBe(true);

    fireEvent.click(marker);
    expect(useUi.getState().sinceNotice).toEqual({
      prKey: fixtureRef.locator,
      only: ["src/widget.ts"],
    });
    expect(useUi.getState().path).toBe("README.md");
  });

  it("shows no marker on files without an entry", () => {
    renderWithData(<FilePane />);
    expect(screen.queryByRole("button", { name: /changed since your review/ })).toBeNull();
  });
});

const folderSession = () =>
  makeSession({
    headFiles: [
      makeFile("src/a.ts", { reviewed: true, coverage: { covered: 2, total: 2 } }),
      makeFile("src/b.ts", { reviewed: false, coverage: { covered: 1, total: 2 } }),
      makeFile("lib/c.ts"),
    ],
  });
const folderRowOf = (label: string): HTMLElement =>
  screen.getByRole("button", { name: label }).closest("li")!;

describe("FilePane folder row menu", () => {
  const summary = {
    total: 3,
    reviewed: 1,
    remaining: 2,
    size: { total: 6, reviewed: 2 },
    sizeExcludingGenerated: { total: 6, reviewed: 2 },
    changedSinceReview: [],
    unplacedReviews: 0,
    carryOver: null,
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("Reset review here unchecks every file of the folder, reviewed ones hidden or not", async () => {
    resetUi({ treeView: true, hideReviewed: true, scope: "head", path: "src/b.ts" });
    seedSession(queryClient, fixtureRef, folderSession());
    const spy = fakeFetchSpy({
      "/reviewed/bulk": { summary, syncPaths: [], views: [], transactionId: "t1", blocked: [] },
    });
    vi.stubGlobal("fetch", spy);
    renderWithData(<FilePane />, { session: folderSession(), client: queryClient });
    fireEvent.contextMenu(folderRowOf("src"), { clientX: 40, clientY: 60 });
    const item = await screen.findByRole("menuitem", { name: "Reset review here" });
    expect(item.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(item);
    await vi.waitFor(() =>
      expect(
        spy.mock.calls.some(([url]) =>
          new URL(url, "http://x").pathname.endsWith("/reviewed/bulk"),
        ),
      ).toBe(true),
    );
    const bulkCall = spy.mock.calls.find(([url]) =>
      new URL(url, "http://x").pathname.endsWith("/reviewed/bulk"),
    );
    const parsedBulkUrl = new URL(bulkCall![0], "http://x");
    expect(parsedBulkUrl.searchParams.get("op")).not.toBeNull();
    expect(parsedBulkUrl.searchParams.get("epoch")).not.toBeNull();
    const sent = bulkCall?.[1]?.body;
    const body: unknown = typeof sent === "string" ? JSON.parse(sent) : null;
    expect(body).toMatchObject({ reviewed: false, commit: "head" });
    expect(
      typeof body === "object" && body !== null && "paths" in body && Array.isArray(body.paths)
        ? body.paths.map(String).toSorted((x, y) => x.localeCompare(y))
        : null,
    ).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("Reset review here on root `/` unchecks every file in the repo, including root-level files", async () => {
    const sessionWithRoot = makeSession({
      headFiles: [
        makeFile("src/a.ts", { reviewed: true, coverage: { covered: 2, total: 2 } }),
        makeFile("README.md", { reviewed: true, coverage: { covered: 1, total: 1 } }),
        makeFile("lib/c.ts"),
      ],
    });
    resetUi({ treeView: true, scope: "head", path: "lib/c.ts" });
    seedSession(queryClient, fixtureRef, sessionWithRoot);
    const spy = fakeFetchSpy({
      "/reviewed/bulk": { summary, syncPaths: [], views: [], transactionId: "t1", blocked: [] },
    });
    vi.stubGlobal("fetch", spy);
    renderWithData(<FilePane />, { session: sessionWithRoot, client: queryClient });
    fireEvent.contextMenu(folderRowOf("/"), { clientX: 40, clientY: 60 });
    const item = await screen.findByRole("menuitem", { name: "Reset review here" });
    expect(item.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(item);
    await vi.waitFor(() =>
      expect(
        spy.mock.calls.some(([url]) =>
          new URL(url, "http://x").pathname.endsWith("/reviewed/bulk"),
        ),
      ).toBe(true),
    );
    const bulkCall = spy.mock.calls.find(([url]) =>
      new URL(url, "http://x").pathname.endsWith("/reviewed/bulk"),
    );
    const sent = bulkCall?.[1]?.body;
    const body: unknown = typeof sent === "string" ? JSON.parse(sent) : null;
    expect(body).toMatchObject({ reviewed: false, commit: "head" });
    expect(
      typeof body === "object" && body !== null && "paths" in body && Array.isArray(body.paths)
        ? body.paths.map(String).toSorted((x, y) => x.localeCompare(y))
        : null,
    ).toEqual(["lib/c.ts", "README.md", "src/a.ts"]);
  });

  it("disables Reset review here for a folder nothing under which is touched", async () => {
    resetUi({ treeView: true, scope: "head", path: "src/b.ts" });
    seedSession(queryClient, fixtureRef, folderSession());
    const spy = fakeFetchSpy({});
    vi.stubGlobal("fetch", spy);
    renderWithData(<FilePane />, { session: folderSession(), client: queryClient });
    fireEvent.contextMenu(folderRowOf("lib"), { clientX: 40, clientY: 60 });
    const item = await screen.findByRole("menuitem", { name: "Reset review here" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item);
    expect(spy.mock.calls.some(([url]) => url.includes("/reviewed"))).toBe(false);
  });
});

describe("FilePane nothingToReview files", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("renders no checkbox and renders the neutral state on the file, its folder, and `/` when every file is nothingToReview", () => {
    resetUi({ treeView: true, scope: "head" });
    const session = makeSession({
      headFiles: [makeFile("src/whitespace.ts", { reviewed: false, nothingToReview: true })],
    });
    renderWithData(<FilePane />, { session });

    const wsRow = fileRowOf("whitespace.ts");
    const srcRow = folderRowOf("src");
    const rootRow = folderRowOf("/");
    expect(wsRow.querySelector<HTMLInputElement>("input[data-file-check]")).toBeNull();
    expect(srcRow.querySelector<HTMLInputElement>("input[data-dir-check]")).toBeNull();
    expect(rootRow.querySelector<HTMLInputElement>("input[data-dir-check]")).toBeNull();

    for (const row of [wsRow, srcRow, rootRow]) {
      const neutralMarker = row.querySelector("[data-nothing-to-review]");
      expect(neutralMarker).toBeTruthy();
      expect(neutralMarker?.getAttribute("aria-label")).toBe(
        "Only whitespace changed. Show whitespace to review it.",
      );
    }
  });

  it("a nothingToReview file stays listed with hide-reviewed on", () => {
    resetUi({ treeView: true, hideReviewed: true, scope: "head" });
    const session = makeSession({
      headFiles: [
        makeFile("src/a.ts", { reviewed: true }),
        makeFile("src/whitespace.ts", { reviewed: false, nothingToReview: true }),
      ],
    });
    renderWithData(<FilePane />, { session });

    expect(screen.queryByText("a.ts")).toBeNull();
    expect(fileRowOf("whitespace.ts")).toBeTruthy();
  });

  it("a folder check sends no write for a nothingToReview file", async () => {
    resetUi({ treeView: true, scope: "head" });
    const session = makeSession({
      headFiles: [
        makeFile("src/a.ts", { reviewed: false }),
        makeFile("src/whitespace.ts", { reviewed: false, nothingToReview: true }),
      ],
    });
    seedSession(queryClient, fixtureRef, session);
    const spy = fakeFetchSpy({
      "/sync-status": { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
      "/reviewed/bulk": {
        summary: {
          total: 1,
          reviewed: 1,
          remaining: 0,
          size: { total: 0, reviewed: 0 },
          sizeExcludingGenerated: { total: 0, reviewed: 0 },
          changedSinceReview: [],
          unplacedReviews: 0,
          carryOver: null,
        },
        syncPaths: [],
        views: [],
        transactionId: "t2",
        blocked: [],
        removedLines: 0,
      },
    });
    vi.stubGlobal("fetch", spy);
    renderWithData(<FilePane />, { session, client: queryClient });

    const box = checkboxFor("src");
    await act(async () => {
      fireEvent.click(box);
    });
    const bulkCall = spy.mock.calls.find(([url]) => url.includes("/reviewed/bulk"));
    expect(bulkCall).toBeDefined();
    const body = jsonBulkBody(bulkCall?.[1]);
    expect(body.paths).toEqual(["src/a.ts"]);
    expect(body.paths).not.toContain("src/whitespace.ts");
  });

  it("a folder with one counted reviewed file and one nothingToReview file shows a checked folder checkbox ('reads done')", () => {
    resetUi({ treeView: true, scope: "head" });
    const session = makeSession({
      headFiles: [
        makeFile("src/a.ts", { reviewed: true }),
        makeFile("src/whitespace.ts", { reviewed: false, nothingToReview: true }),
      ],
    });
    renderWithData(<FilePane />, { session });

    const box = checkboxFor("src");
    expect(box.checked).toBe(true);
    expect(box.indeterminate).toBe(false);
  });
});
