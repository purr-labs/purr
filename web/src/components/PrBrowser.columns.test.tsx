// The dashboard table's column model and its row-level chrome — the three
// defects this file pins, all of them things jsdom CAN check once the markup
// carries the structure:
//
//  1. The `<colgroup>`, the `<thead>` and every `<tbody>` row must agree on
//     which columns exist. A `table-layout: fixed` table maps cells to
//     columns by POSITION, so any disagreement silently gives every cell
//     after it the wrong column's width (the CSS-only `display: none`
//     responsive hiding this replaces shifted each row's tail one column
//     left, which is what made "Updated" paint across the actions column).
//  2. A row's label list must not be able to grow the row: at most
//     `BROWSE_LABEL_CHIP_LIMIT` chips, then one "+N".
//  3. The `y`/`o` row actions are KEY HINTS, so each one needs a tooltip that
//     names its action and shows the key — with the `aria-label` untouched,
//     since the accessible name must stay the action, not the letter.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BrowsePayload, BrowsePrRow } from "@purr/api-types";

import { resetUi, stubMatchMedia } from "../test/fixtures.tsx";
import { BROWSE_LABEL_CHIP_LIMIT, browseColumns } from "../lib/browseColumns.ts";
import { PrBrowser } from "./PrBrowser.tsx";

const row = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow => ({
  owner: "octo",
  repo: "purr",
  number: 1,
  source: "search",
  title: "Fix the bug",
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-30T00:00:00Z",
  isDraft: false,
  headRefName: "fix-bug",
  reviewDecision: null,
  checks: null,
  mergeable: "UNKNOWN",
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  baseRefName: "main",
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
  ...overrides,
});

const okPayload = (rows: BrowsePrRow[]): BrowsePayload => ({
  rows,
  total: rows.length,
  viewer: "octo",
  remote: { status: "ok" },
});

const stubFetch = (payload: BrowsePayload): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string) => {
      const url = new URL(path, "http://localhost");
      if (url.pathname !== "/api/prs/browse") return Promise.resolve(new Response("{}"));
      return Promise.resolve(new Response(JSON.stringify(payload)));
    }),
  );
};

/** `currentRepo` is what decides the scope (and so whether the Repo column is
 * shown): `initialScope` falls back to a repo scope when boot names one, and
 * to global when it does not. */
const renderBrowser = (
  rows: BrowsePrRow[],
  currentRepo: string | null = null,
): { container: HTMLElement } => {
  stubFetch(okPayload(rows));
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(["boot"], { initialPr: null, currentRepo, viewer: "octo" });
  client.setQueryData(["recent-prs"], { prs: [] });
  const { container } = render(
    <QueryClientProvider client={client}>
      <PrBrowser />
    </QueryClientProvider>,
  );
  return { container };
};

const columnCounts = (
  container: HTMLElement,
): { cols: number; headers: number; cells: number[] } => ({
  cols: container.querySelectorAll(".pr-browser-table colgroup col").length,
  headers: container.querySelectorAll(".pr-browser-table thead th").length,
  cells: [...container.querySelectorAll(".pr-browser-table tbody tr.pr-browser-row")].map(
    (tr) => tr.children.length,
  ),
});

const ids = (repo: boolean, compact: boolean): string[] =>
  browseColumns({ repo, compact }).map((column) => column.id);

const labels = (count: number): BrowsePrRow["labels"] =>
  Array.from({ length: count }, (_, index) => ({ name: `label-${index}`, color: "aabbcc" }));

describe("browseColumns", () => {
  it("shows Repo only when asked, and drops Author/Created when compact", () => {
    expect(ids(true, false)).toEqual([
      "court",
      "repo",
      "number",
      "title",
      "author",
      "role",
      "rev",
      "checks",
      "comments",
      "created",
      "updated",
      "actions",
    ]);
    expect(ids(false, false)).not.toContain("repo");
    expect(ids(true, true)).not.toContain("author");
    expect(ids(true, true)).not.toContain("created");
    // Compact drops exactly two columns, and never the Repo column — which
    // is the one column a global-scope table cannot do without.
    expect(ids(true, true)).toContain("repo");
    expect(ids(true, true)).toHaveLength(ids(true, false).length - 2);
  });

  it("gives every column but Title a reserved width class", () => {
    const all = browseColumns({ repo: true, compact: false });
    const flexible = all.filter((column) => column.colClass === null);
    expect(flexible.map((column) => column.id)).toEqual(["title"]);
    // No two columns may share a width class by accident where their content
    // differs: `#` used to share the glyph columns' 36px, which is what made
    // "#12345" paint over the Title column.
    expect(new Set(all.map((column) => column.colClass)).size).toBeGreaterThan(5);
  });
});

describe("PrBrowser column model", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => vi.unstubAllGlobals());

  it("the colgroup, the headers and every row agree — global scope, wide", async () => {
    const { container } = renderBrowser([row(), row({ number: 2, title: "Another" })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const counts = columnCounts(container);
    const expected = browseColumns({ repo: true, compact: false }).length;
    expect(counts.cols).toBe(expected);
    expect(counts.headers).toBe(expected);
    expect(counts.cells).toEqual([expected, expected]);
    expect(screen.getByRole("columnheader", { name: "Repo" })).toBeDefined();
  });

  it("the colgroup, the headers and every row agree — repo scope (no Repo column)", async () => {
    const { container } = renderBrowser([row()], "octo/purr");
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const counts = columnCounts(container);
    const expected = browseColumns({ repo: false, compact: false }).length;
    expect(counts.cols).toBe(expected);
    expect(counts.headers).toBe(expected);
    expect(counts.cells).toEqual([expected]);
    expect(screen.queryByRole("columnheader", { name: "Repo" })).toBeNull();
  });

  it("the colgroup, the headers and every row agree — compact viewport", async () => {
    // The whole point of the JS column model: a narrow viewport DROPS the
    // Author/Created columns rather than hiding their cells in CSS, so the
    // `<col>` count falls with them and no cell inherits a neighbour's width.
    stubMatchMedia(true);
    const { container } = renderBrowser([row()]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const counts = columnCounts(container);
    const expected = browseColumns({ repo: true, compact: true }).length;
    expect(counts.cols).toBe(expected);
    expect(counts.headers).toBe(expected);
    expect(counts.cells).toEqual([expected]);
    expect(screen.queryByRole("columnheader", { name: "Author" })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Created" })).toBeNull();
    // Non-vacuous: the columns that survive are still there.
    expect(screen.getByRole("columnheader", { name: "Updated" })).toBeDefined();
  });

  it("the colgroup's classes are in the same order as the headers", async () => {
    const { container } = renderBrowser([row()]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const classes = [...container.querySelectorAll(".pr-browser-table colgroup col")].map(
      (col) => col.className,
    );
    expect(classes).toEqual(
      browseColumns({ repo: true, compact: false }).map((column) => column.colClass ?? ""),
    );
  });

  it("the group header's colSpan is the visible column count, not a hand-written number", async () => {
    const { container } = renderBrowser([
      row({ repo: "one" }),
      row({ number: 2, repo: "two", title: "Another" }),
    ]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Group by repo" }));

    const headerCell = await waitFor(() => {
      const found = container.querySelector(".pr-browser-group-header td");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(headerCell).toHaveProperty(
      "colSpan",
      browseColumns({ repo: true, compact: false }).length,
    );
  });

  it("the actions cell is a real table cell, not a flex box that leaves the row", async () => {
    // `display: flex` on the `<td>` is the defect (it stops being a
    // table-cell, so it no longer matches the row's height or vertical
    // alignment); the layout now lives on an inner wrapper.
    const { container } = renderBrowser([row()]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const actions = container.querySelector(".pr-browser-row-actions");
    expect(actions?.tagName).toBe("TD");
    expect(actions?.querySelector(".pr-browser-row-actions-inner")).not.toBeNull();
  });
});

describe("PrBrowser row labels", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => vi.unstubAllGlobals());

  it("renders every label as a chip in one cluster when they fit under the cap", async () => {
    const { container } = renderBrowser([row({ labels: labels(BROWSE_LABEL_CHIP_LIMIT) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const cluster = container.querySelector(".pr-browser-labels");
    expect(cluster).not.toBeNull();
    expect(cluster!.querySelectorAll(".chip")).toHaveLength(BROWSE_LABEL_CHIP_LIMIT);
    expect(container.querySelector(".pr-browser-labels-more")).toBeNull();
  });

  it("collapses the overflow into one '+N' rather than growing the row", async () => {
    const extra = 4;
    const { container } = renderBrowser([row({ labels: labels(BROWSE_LABEL_CHIP_LIMIT + extra) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const cluster = container.querySelector(".pr-browser-labels")!;
    // The cap plus exactly one "+N" chip — never one chip per label.
    expect(cluster.querySelectorAll(".chip")).toHaveLength(BROWSE_LABEL_CHIP_LIMIT + 1);
    const more = container.querySelector(".pr-browser-labels-more");
    expect(more?.textContent).toBe(`+${extra}`);
    // The hidden names stay reachable — the "+N" is a tooltip trigger, so
    // the information is collapsed, not lost.
    fireEvent.mouseEnter(more!);
    await waitFor(() => {
      const tip = document.querySelector('[role="tooltip"]');
      expect(tip?.textContent).toContain(`label-${BROWSE_LABEL_CHIP_LIMIT}`);
    });
  });

  it("renders no cluster at all for a row with no labels", async () => {
    const { container } = renderBrowser([row()]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(container.querySelector(".pr-browser-labels")).toBeNull();
  });
});

describe("PrBrowser row-action key hints", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => vi.unstubAllGlobals());

  it("copy: a tooltip names the action and shows the key, and the aria-label is untouched", async () => {
    renderBrowser([row({ number: 42 })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const copy = screen.getByRole("button", { name: "Copy link to octo/purr#42" });
    // The VISIBLE glyph is the key hint, not the name — the name above is.
    expect(copy.querySelector("kbd")?.textContent).toBe("y");

    fireEvent.mouseEnter(copy);
    const tip = await waitFor(() => {
      const found = document.querySelector('[role="tooltip"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(tip.textContent).toContain("Copy link to octo/purr#42");
    expect(tip.querySelector("kbd")?.textContent).toBe("y");
    // Still named by its `aria-label`, not by the tooltip or the glyph.
    expect(copy.getAttribute("aria-label")).toBe("Copy link to octo/purr#42");
  });

  it("open on GitHub: the same treatment, and FOCUS opens the tooltip too", async () => {
    renderBrowser([row({ number: 42 })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const open = screen.getByRole("button", { name: "Open octo/purr#42 on GitHub" });
    expect(open.querySelector("kbd")?.textContent).toBe("o");

    // Keyboard reachability matters at least as much as hover here: the
    // glyph is deliberately quiet until hover/focus, so focus MUST be able
    // to reveal what the button does.
    fireEvent.focus(open);
    const tip = await waitFor(() => {
      const found = document.querySelector('[role="tooltip"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(tip.textContent).toContain("Open on GitHub");
    expect(tip.querySelector("kbd")?.textContent).toBe("o");
    expect(open.getAttribute("aria-label")).toBe("Open octo/purr#42 on GitHub");
  });
});
