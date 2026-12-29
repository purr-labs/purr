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
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BrowsePrRow } from "@purr/api-types";
import { launchKey, recentPrsKey } from "../queries.ts";

import { makeAuth, resetUi, stubResizeObserver } from "../test/fixtures.tsx";
import {
  browseColumns,
  browseLabelChipLimit,
  browseLabelSummary,
  fitChipCount,
} from "../lib/browseColumns.ts";
import { PrBrowser, colWidthRecipe } from "./PrBrowser.tsx";
import { seedAuth, launchAnswer } from "../test/hosts.ts";
import { scoped } from "../test/scopes.ts";
import { listsFetch, heldRecents, type FoundRows } from "../test/lists.ts";

/**
 * Stubs `matchMedia` so every `(min-width: Npx)`/`(max-width: Npx)` query the
 * component asks resolves against ONE viewport width — the whole point being
 * that the column set and the label chip cap are then driven by the same
 * number a real browser would use, rather than by a blanket "everything
 * matches" stub (which can answer both `min-width: 1280` and
 * `max-width: 1024` yes at once, a width that does not exist).
 */
const stubViewportWidth = (width: number): void => {
  const evaluate = (query: string): boolean => {
    const min = /\(min-width:\s*(\d+)px\)/.exec(query);
    if (min) return width >= Number(min[1]);
    const max = /\(max-width:\s*(\d+)px\)/.exec(query);
    if (max) return width <= Number(max[1]);
    throw new Error(`stubViewportWidth cannot evaluate: ${query}`);
  };
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: evaluate(query),
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
};

const row = (overrides: Partial<BrowsePrRow> = {}): BrowsePrRow =>
  scoped({
    locator: `L${overrides.number ?? 1}`,
    repoPath: "octo/purr",
    repoName: "purr",
    repoOwner: "octo",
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

const okPayload = (rows: BrowsePrRow[]): FoundRows => ({
  rows,
  total: rows.length,
  remote: { status: "ok" },
});

/** Answers each involvement filter with its own payload, so clicking a filter
 * is a refetch whose ROWS differ — the only way to model "a refetch changed
 * this row's title" from outside the component. */
const stubFetchByFilter = (byFilter: Record<string, FoundRows>): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      listsFetch((path: string) => {
        const url = new URL(path, "http://localhost");
        if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
        const filter = url.searchParams.get("filter") ?? "involves";
        return Promise.resolve(new Response(JSON.stringify(byFilter[filter] ?? byFilter.involves)));
      }),
    ),
  );
};

const stubFetch = (payload: FoundRows): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      listsFetch((path: string) => {
        const url = new URL(path, "http://localhost");
        if (url.pathname !== "/api/lists/browse") return Promise.resolve(new Response("{}"));
        return Promise.resolve(new Response(JSON.stringify(payload)));
      }),
    ),
  );
};

/** `currentRepo` is what decides the scope (and so whether the Repo column is
 * shown): `initialScope` falls back to a repo scope when the launch names one, and
 * to global when it does not. */
const renderBrowser = (
  rows: BrowsePrRow[],
  currentRepo: string | null = null,
): { container: HTMLElement; unmount: () => void } => {
  stubFetch(okPayload(rows));
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  seedAuth(makeAuth());
  client.setQueryData(launchKey, launchAnswer({ currentRepo }));
  client.setQueryData(recentPrsKey(), heldRecents());
  const { container, unmount } = render(
    <QueryClientProvider client={client}>
      <PrBrowser />
    </QueryClientProvider>,
  );
  return { container, unmount };
};

const columnCounts = (
  container: HTMLElement,
): { cols: number; headers: number; cells: number[] } => ({
  cols: container.querySelectorAll("[data-browse-table] colgroup col").length,
  headers: container.querySelectorAll("[data-browse-table] thead th").length,
  cells: [...container.querySelectorAll("[data-browse-table] tbody tr[data-browse-row]")].map(
    (tr) => tr.children.length,
  ),
});

const ids = (repo: boolean, compact: boolean, as = false): string[] =>
  browseColumns({ repo, compact, as }).map((column) => column.id);

const labels = (count: number): BrowsePrRow["labels"] =>
  Array.from({ length: count }, (_, index) => ({ name: `label-${index}`, color: "aabbcc" }));

/** The chip cap a viewport width lands on, via the same three tier matches the
 * component computes from `matchMedia`. */
const chipLimitAt = (width: number): number =>
  browseLabelChipLimit({ wide: width >= 1280, medium: width >= 1024, narrow: width >= 800 });

/** The label chips actually rendered. The collapse chip is deliberately NOT
 * among them — it is the cluster's sibling, not its child. */
const chipsOf = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('[data-browse-part="labels-cluster"] [data-browse-chip]')].map(
    (chip) => chip.textContent ?? "",
  );

/**
 * jsdom lays nothing out, so the label fit measurement has to be fed its
 * geometry: every chip reports `chip` px wide and the cluster reports
 * `available` px. Also COUNTS how often a cluster's rect is read, which is
 * exactly once per measurement pass — the assertion that the two-render
 * protocol has not become a measure/render loop.
 *
 * `getComputedStyle` is deliberately NOT stubbed: jsdom resolves `columnGap`
 * to "" and the component falls back to a 0 gap, so a test just states widths
 * that already include whatever spacing it means to model.
 */
const rectAt = (width: number, right: number): DOMRect => ({
  width,
  height: 0,
  x: right - width,
  y: 0,
  top: 0,
  right,
  bottom: 0,
  left: right - width,
  toJSON: () => ({}),
});

/**
 * jsdom lays nothing out, so the label fit measurement has to be fed its
 * geometry. The stub lays the title line out for real, in order: every `.chip`
 * is `geometry.chip` wide, the cluster is as wide as the chips it holds (what a
 * content-sized box does), everything else is zero, and the items are packed
 * contiguously from the line's start. The line itself is then as wide as its
 * items plus `geometry.spare` — so a test states the line's SPARE width and the
 * component derives the same number the browser would.
 *
 * Laying items out rather than answering per-element widths matters: the
 * component measures the spare width as `lineWidth - extent(items)`, so a stub
 * that put every item at the same origin would report an extent as wide as the
 * whole line and a spare width of nothing.
 *
 * `reads` counts requests for the LINE's own rect, which the component makes
 * exactly once per measurement pass — the assertion that the two-render
 * protocol has not become a measure/render loop. `getComputedStyle` is
 * deliberately NOT stubbed: jsdom resolves `columnGap` to "" and the component
 * falls back to a 0 gap, so a test states widths that already include whatever
 * spacing it means to model. The `geometry` object is read on every call, so a
 * test may MUTATE it between passes to model a layout change.
 */
const stubChipGeometry = (geometry: { chip: number; spare: number }): { reads: number } => {
  const counter = { reads: 0 };
  const widthOf = (item: Element): number => {
    if (item.getAttribute("data-browse-part") === "labels-cluster") {
      return item.children.length * geometry.chip;
    }
    return item.hasAttribute("data-browse-chip") ? geometry.chip : 0;
  };
  /** Each item's [left, right] on the line, packed from 0, plus the total. */
  const layoutOf = (line: Element): { spans: Map<Element, number[]>; total: number } => {
    const spans = new Map<Element, number[]>();
    let x = 0;
    for (const item of line.children) {
      const width = widthOf(item);
      spans.set(item, [x, x + width]);
      x += width;
    }
    return { spans, total: x };
  };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element,
  ): DOMRect {
    if (this.getAttribute("data-browse-part") === "title-inner") {
      counter.reads += 1;
      const width = layoutOf(this).total + geometry.spare;
      return rectAt(width, width);
    }
    const line = this.parentElement;
    if (line?.getAttribute("data-browse-part") === "title-inner") {
      const span = layoutOf(line).spans.get(this) ?? [0, 0];
      return rectAt((span[1] ?? 0) - (span[0] ?? 0), span[1] ?? 0);
    }
    // A chip inside the cluster: only its width is ever read.
    return rectAt(this.hasAttribute("data-browse-chip") ? geometry.chip : 0, 0);
  });
  return counter;
};

describe("browseColumns", () => {
  it("the As column sits between Author and Size, only when asked", () => {
    expect(ids(true, false, true)).toEqual([
      "court",
      "repo",
      "number",
      "title",
      "author",
      "as",
      "size",
      "role",
      "rev",
      "checks",
      "comments",
      "created",
      "updated",
      "actions",
    ]);
    expect(ids(true, false)).not.toContain("as");
    // Compact still drops exactly Author and Created; As survives.
    expect(ids(true, true, true)).toContain("as");
    expect(ids(true, true, true)).toHaveLength(ids(true, false, true).length - 2);
  });

  it("shows Repo only when asked, and drops Author/Created when compact", () => {
    expect(ids(true, false)).toEqual([
      "court",
      "repo",
      "number",
      "title",
      "author",
      "size",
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
    const flexible = all.filter((column) => colWidthRecipe({ col: column.id }) === "");
    expect(flexible.map((column) => column.id)).toEqual(["title"]);
    // No two columns may share a width class by accident where their content
    // differs: `#` used to share the glyph columns' 36px, which is what made
    // "#12345" paint over the Title column.
    expect(new Set(all.map((column) => colWidthRecipe({ col: column.id }))).size).toBeGreaterThan(
      5,
    );
  });
});

const cellOf = (title: string): Element =>
  screen.getByText(title).closest("tr")!.querySelector("td:nth-child(6)")!;

describe("PrBrowser column model", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => vi.unstubAllGlobals());

  const identities = [
    { identityKey: "u-octo", login: "octocat", source: "gh" as const, status: "active" as const },
    {
      identityKey: "u-hubot",
      login: "hubot",
      source: "token" as const,
      status: "available" as const,
    },
    {
      identityKey: "u-carol",
      login: "carol",
      source: "token" as const,
      status: "available" as const,
    },
  ].map((identity) => ({ ...identity, confirmed: true }));

  it("merged answer: the As column shows octocat and hubot tags on a shared row; column count agrees in colgroup, thead and cells", async () => {
    stubFetch({
      ...okPayload([
        row({ number: 1, title: "Shared", as: ["u-octo", "u-hubot"] }),
        row({ number: 2, title: "Mine", as: ["u-octo"] }),
        row({ number: 3, title: "Plain" }),
        row({ number: 4, title: "Three", as: ["u-octo", "u-hubot", "u-carol"] }),
      ]),
      sources: identities.map((identity) => ({
        identityKey: identity.identityKey,
        status: "ok" as const,
      })),
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedAuth(makeAuth({ you: ["octocat", "hubot", "carol"], identities }));
    client.setQueryData(launchKey, launchAnswer());
    client.setQueryData(recentPrsKey(), heldRecents());
    const { container } = render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText("Shared")).toBeDefined());
    await waitFor(() =>
      expect(container.querySelectorAll("[data-identity-tag]").length).toBeGreaterThan(0),
    );

    const counts = columnCounts(container);
    const expected = browseColumns({ repo: true, compact: false, as: true }).length;
    expect(counts.cols).toBe(expected);
    expect(counts.headers).toBe(expected);
    expect(counts.cells).toEqual([expected, expected, expected, expected]);
    expect(screen.getByRole("columnheader", { name: "As" })).toBeDefined();
    const tagUsers = (title: string): (string | null)[] =>
      [...cellOf(title).querySelectorAll("[data-identity-tag]")].map((tag) =>
        tag.getAttribute("data-identity-user"),
      );
    expect(tagUsers("Shared")).toEqual(["u-octo", "u-hubot"]);
    expect(tagUsers("Mine")).toEqual(["u-octo"]);
    expect(tagUsers("Plain")).toEqual([]);
    // Past two: two tags and a +N that names the rest.
    expect(tagUsers("Three")).toEqual(["u-octo", "u-hubot"]);
    expect(cellOf("Three").textContent).toContain("+1");
    // The tag is the header chip's anatomy: mark, tone dot, login.
    const tag = cellOf("Shared").querySelector("[data-identity-tag]")!;
    expect(tag.querySelector("[data-provider-mark]")).not.toBeNull();
    expect(tag.querySelector("[data-identity-dot]")?.getAttribute("data-identity-dot")).toBe(
      "purple",
    );
    expect(tag.textContent).toBe("octocat");
    expect(
      cellOf("Shared")
        .querySelectorAll("[data-identity-dot]")[1]
        ?.getAttribute("data-identity-dot"),
    ).toBe("teal");
  });

  it("compact viewport: the As cell is one tag and a +N that names the rest", async () => {
    stubViewportWidth(1024);
    stubFetch({
      ...okPayload([row({ number: 4, title: "Three", as: ["u-octo", "u-hubot", "u-carol"] })]),
      sources: identities.map((identity) => ({
        identityKey: identity.identityKey,
        status: "ok" as const,
      })),
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedAuth(makeAuth({ you: ["octocat", "hubot", "carol"], identities }));
    client.setQueryData(launchKey, launchAnswer());
    client.setQueryData(recentPrsKey(), heldRecents());
    render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText("Three")).toBeDefined());
    await waitFor(() => expect(document.querySelectorAll("[data-identity-tag]")).toHaveLength(1));
    const cell = screen.getByText("Three").closest("tr")!.querySelector("td:nth-child(5)")!;
    expect(cell.textContent).toContain("+2");
  });

  it("one identity: no As column, no tags", async () => {
    const { container } = renderBrowser([row({ as: ["1"] })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(screen.queryByRole("columnheader", { name: "As" })).toBeNull();
    expect(container.querySelector("[data-identity-tag]")).toBeNull();
    expect(columnCounts(container).cols).toBe(browseColumns({ repo: true, compact: false }).length);
  });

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
    stubViewportWidth(1024);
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
    expect(screen.getByRole("columnheader", { name: "Size" })).toBeDefined();
  });

  it("renders the Size column with additions, deletions, file count, and size tier", async () => {
    renderBrowser([row({ additions: 240, deletions: 35, changedFiles: 6 })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const size = screen.getByLabelText("240 additions, 35 deletions, 6 files, Medium diff");
    expect(size.getAttribute("data-diff-size-tier")).toBe("M");
    expect(size.textContent).toContain("+240");
    expect(size.textContent).toContain("−35");
    expect(size.textContent).toContain("6f");
  });

  it("the colgroup's classes are in the same order as the headers", async () => {
    const { container } = renderBrowser([row()]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const cols = [...container.querySelectorAll("[data-browse-table] colgroup col")];
    expect(cols.map((col) => col.getAttribute("data-browse-col"))).toEqual(
      browseColumns({ repo: true, compact: false }).map((column) => column.id),
    );
    expect(cols.map((col) => col.className)).toEqual(
      browseColumns({ repo: true, compact: false }).map((column) =>
        colWidthRecipe({ col: column.id }),
      ),
    );
  });

  it("the group header's colSpan is the visible column count, not a hand-written number", async () => {
    const { container } = renderBrowser([
      row({ repoPath: "octo/one", repoName: "one", repoOwner: "octo" }),
      row({
        number: 2,
        repoPath: "octo/two",
        repoName: "two",
        repoOwner: "octo",
        title: "Another",
      }),
    ]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Group by repo" }));

    const headerCell = await waitFor(() => {
      const found = container.querySelector('[data-browse-part="group-header"] td');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(headerCell).toHaveProperty(
      "colSpan",
      browseColumns({ repo: true, compact: false }).length,
    );
  });

  it("renders one row per PR even when two fetched pages name the same one", async () => {
    // "Load more" is a SECOND fetch a cursor page later, and a PR updated
    // between the two moves in the sort order — so the same PR can arrive in
    // both pages. Two React siblings with the same `key` are what the column
    // mapping ultimately rests on (see `lib/browseColumns.ts`): React resolves
    // the collision by reusing one row's DOM for the other, which a live
    // resize probe caught desyncing 7 rows' cells for a frame. The rows are
    // deduped by key before they are rendered.
    const duplicated = [
      row({ number: 1, title: "Fix the bug" }),
      row({ number: 2, title: "Another" }),
      row({ number: 1, title: "Fix the bug" }),
    ];
    const { container } = renderBrowser(duplicated);
    await waitFor(() => expect(screen.getByText("Another")).toBeDefined());

    expect(container.querySelectorAll("tr[data-browse-row]")).toHaveLength(2);
    // Non-vacuous: both DISTINCT rows survive; it is only the repeat that goes.
    // Sorted, because these two share an `updatedAt` and the default sort's
    // tie order is not what this test is about.
    expect(
      [...container.querySelectorAll('[data-browse-part="number"]')]
        .map((cell) => cell.textContent)
        .toSorted(),
    ).toEqual(["#1", "#2"]);
  });

  it("the actions cell is a real table cell, not a flex box that leaves the row", async () => {
    // `display: flex` on the `<td>` is the defect (it stops being a
    // table-cell, so it no longer matches the row's height or vertical
    // alignment); the layout now lives on an inner wrapper.
    const { container } = renderBrowser([row()]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const actions = container.querySelector('[data-browse-part="row-actions"]');
    expect(actions?.tagName).toBe("TD");
    expect(actions?.querySelector('[data-browse-part="row-actions-inner"]')).not.toBeNull();
  });
});

describe("browseLabelChipLimit", () => {
  it("steps the chip cap down a tier at a time, to zero below 800px", () => {
    expect(chipLimitAt(1440)).toBe(3);
    expect(chipLimitAt(1280)).toBe(3);
    expect(chipLimitAt(1279)).toBe(2);
    expect(chipLimitAt(1024)).toBe(2);
    expect(chipLimitAt(1023)).toBe(1);
    expect(chipLimitAt(800)).toBe(1);
    expect(chipLimitAt(799)).toBe(0);
    expect(chipLimitAt(640)).toBe(0);
  });

  it("names the collapse chip after what it stands for", () => {
    // Beside real chips it is a count of the REST; with no real chips it has
    // to describe the whole list, since nothing else on the row does.
    expect(browseLabelSummary(3, 3)).toBe("+3");
    expect(browseLabelSummary(1, 1)).toBe("+1");
    expect(browseLabelSummary(4, 0)).toBe("4 labels");
    expect(browseLabelSummary(1, 0)).toBe("1 label");
  });
});

describe("fitChipCount", () => {
  // Numbered cases over one shape: three 100px chips, a 10px gap.
  const widths = [100, 100, 100];
  const gap = 10;

  it("1. an exact fit takes every chip it measures", () => {
    // 100 + 10 + 100 + 10 + 100 = 320, plus the 1px integer-rounding margin.
    expect(fitChipCount(widths, gap, 321, 3)).toBe(3);
  });

  it("2. one pixel under an exact fit drops the last chip whole", () => {
    // All-or-nothing: 2 chips, not "2 and a sliver". A sliver is the defect.
    expect(fitChipCount(widths, gap, 320, 3)).toBe(2);
  });

  it("3. counts the gaps BETWEEN chips, never before the first", () => {
    expect(fitChipCount(widths, gap, 101, 3)).toBe(1);
    // One chip fits at 101 but two need 210 + the margin, not 200.
    expect(fitChipCount(widths, gap, 210, 3)).toBe(1);
    expect(fitChipCount(widths, gap, 211, 3)).toBe(2);
  });

  it("4. zero when not even the first chip fits", () => {
    expect(fitChipCount(widths, gap, 100, 3)).toBe(0);
    expect(fitChipCount(widths, gap, 0, 3)).toBe(0);
    // Negative available (a cluster the flex layout squeezed to nothing) is
    // not a crash and not a chip.
    expect(fitChipCount(widths, gap, -50, 3)).toBe(0);
  });

  it("5. the limit binds even when there is room to spare", () => {
    expect(fitChipCount(widths, gap, 10_000, 2)).toBe(2);
    expect(fitChipCount(widths, gap, 10_000, 0)).toBe(0);
    // A limit past the end of the list is the list.
    expect(fitChipCount(widths, gap, 10_000, 99)).toBe(3);
  });

  it("6. an empty chip list is zero, whatever the room", () => {
    expect(fitChipCount([], gap, 10_000, 3)).toBe(0);
    expect(fitChipCount([], gap, 0, 0)).toBe(0);
  });

  it("7. is greedy from the LEFT — DOM order, not best-fit packing", () => {
    // A narrow chip after a wide one that did not fit stays hidden: promoting
    // it would reorder the row's labels, and "+N" would stop meaning "the
    // last N".
    expect(fitChipCount([500, 10, 10], 0, 100, 3)).toBe(0);
    expect(fitChipCount([10, 500, 10], 0, 100, 3)).toBe(1);
  });
});

describe("PrBrowser row labels", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [] }));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Room for everything, so the WIDTH TIER is the only thing that can bind —
   * which is what the tier tests below are about. The fit's own arithmetic is
   * covered by `fitChipCount` above and by the two tests at the end of this
   * block. */
  const roomToSpare = (): void => {
    stubChipGeometry({ chip: 40, spare: 10_000 });
  };

  it("renders every label as a chip in one cluster when they fit under the cap", async () => {
    stubViewportWidth(1440);
    roomToSpare();
    const { container } = renderBrowser([row({ labels: labels(3) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    expect(chipsOf(container)).toEqual(["label-0", "label-1", "label-2"]);
    expect(container.querySelector('[data-browse-part="labels-more"]')).toBeNull();
  });

  it("caps the chips per WIDTH TIER, collapsing the rest into one chip", async () => {
    // The cap has to move with the width or the collapse chip is pushed out
    // of the title cell — 3/2/1/0 chips at 1280/1024/800/640.
    for (const [width, expected, summary] of [
      [1280, ["label-0", "label-1", "label-2"], "+3"],
      [1024, ["label-0", "label-1"], "+4"],
      [800, ["label-0"], "+5"],
      [640, [], "6 labels"],
    ] as const) {
      stubViewportWidth(width);
      roomToSpare();
      const { container, unmount } = renderBrowser([row({ labels: labels(6) })]);
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

      expect(chipsOf(container), `chips at ${width}px`).toEqual([...expected]);
      // The collapse chip is never one of them — it is the cluster's sibling.
      expect(chipsOf(container), `at ${width}px`).not.toContain(summary);
      expect(
        container.querySelector('[data-browse-part="labels-more"]')?.textContent,
        `summary at ${width}px`,
      ).toBe(summary);
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the collapse chip OUTSIDE the box that clips, at every tier", async () => {
    // F1's structural fix: `[data-browse-part="labels-cluster"]` is the shrinking/clipping box
    // and the collapse chip is its SIBLING in the title line — so the title
    // cell's `overflow: hidden` can only ever cut chips, never the count of
    // what is hidden. jsdom cannot measure the clipping; what it CAN pin is
    // the containment relationship the clipping depends on.
    for (const width of [1280, 1024, 800, 640]) {
      stubViewportWidth(width);
      roomToSpare();
      const { container, unmount } = renderBrowser([row({ labels: labels(6) })]);
      await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

      const more = container.querySelector('[data-browse-part="labels-more"]');
      expect(more, `collapse chip at ${width}px`).not.toBeNull();
      // NOT inside the clipping cluster…
      expect(more!.closest('[data-browse-part="labels-cluster"]'), `at ${width}px`).toBeNull();
      // …but still on the title line, beside it.
      expect(more!.closest('[data-browse-part="title-inner"]'), `at ${width}px`).not.toBeNull();
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it("never truncates a chip's name in the DOM — that is the stylesheet's job", async () => {
    // F2: the old `min-width: 3ch` floor was measured against the BORDER box,
    // so 18px of padding+border left ~2px of text ("e.", "d."). The fix is
    // that chips do not shrink at all; this pins the other half of it — the
    // text a chip carries is always the label's FULL name, so whatever a
    // narrow viewport does visually, nothing is lost from the accessible
    // name or from a copy-paste.
    stubViewportWidth(1440);
    roomToSpare();
    const names = ["needs-triage", "area/web", "a-very-long-label-name-indeed"];
    const { container } = renderBrowser([
      row({ labels: names.map((name) => ({ name, color: "aabbcc" })) }),
    ]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(chipsOf(container)).toEqual(names);
  });

  it("names EVERY label from either affordance — the cluster and the collapse chip", async () => {
    // Not just the hidden tail: clipping can eat part of a chip that IS shown
    // (a real row rendered "need" for `needs-triage` at 800px), so both
    // affordances answer the same question — what are this row's labels.
    stubViewportWidth(1280);
    roomToSpare();
    const { container } = renderBrowser([row({ labels: labels(5) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    const all = "label-0, label-1, label-2, label-3, label-4";

    const cluster = container.querySelector('[data-browse-part="labels-cluster"]')!;
    fireEvent.mouseEnter(cluster);
    await waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(all));
    fireEvent.mouseLeave(cluster);
    await waitFor(() => expect(document.querySelector('[role="tooltip"]')).toBeNull());

    const more = container.querySelector('[data-browse-part="labels-more"]')!;
    fireEvent.mouseEnter(more);
    await waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(all));
  });

  it("collapses to ONE chip below 800px, with every name in its tooltip", async () => {
    // The only form narrow enough to be drawn in full inside the title cell at
    // 640px — and the row's only label affordance, so the whole list has to be
    // one hover away.
    stubViewportWidth(640);
    roomToSpare();
    const { container } = renderBrowser([row({ labels: labels(3) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    expect(container.querySelector('[data-browse-part="labels-cluster"]')).toBeNull();
    const more = container.querySelector('[data-browse-part="labels-more"]')!;
    expect(more.textContent).toBe("3 labels");
    fireEvent.mouseEnter(more);
    await waitFor(() => {
      const tip = document.querySelector('[role="tooltip"]');
      expect(tip?.textContent).toBe("label-0, label-1, label-2");
    });
  });

  it("renders no cluster at all for a row with no labels", async () => {
    stubViewportWidth(1440);
    roomToSpare();
    const { container } = renderBrowser([row()]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    expect(container.querySelector('[data-browse-part="labels-cluster"]')).toBeNull();
  });

  it("shows only the chips that FIT, and counts the rest — the tier is a bound", async () => {
    // The residual this replaces: the tier bound was rendered blind, so chips
    // were cut mid-glyph by the cluster (they are `flex: none`, so
    // `text-overflow` never fires) and "+N" counted the bound rather than what
    // was readable. 100px chips into 250px of room is two chips, not three.
    stubViewportWidth(1440); // tier bound 3
    // Three 100px chips measured, and the line 50px short of holding them.
    stubChipGeometry({ chip: 100, spare: -50 });
    const { container } = renderBrowser([row({ labels: labels(5) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    await waitFor(() => expect(chipsOf(container)).toEqual(["label-0", "label-1"]));
    expect(container.querySelector('[data-browse-part="labels-more"]')?.textContent).toBe("+3");
  });

  it("counts the line's SPARE width, not just the cluster's own box", async () => {
    // The off-by-one this replaces. The cluster is content-sized, so its box IS
    // the chips it holds: reading THAT as "available" ignores the line's spare
    // width entirely and `budget = available - 1` then rejects the last chip on
    // every row with room going spare — whatever that room is.
    stubViewportWidth(1440); // tier bound 3
    stubChipGeometry({ chip: 100, spare: 200 });
    const { container, unmount } = renderBrowser([row({ labels: labels(5) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    // 200px of room going spare: all three the tier allows must be drawn. The
    // old formula answered 2 here no matter how much room there was.
    await waitFor(() => expect(chipsOf(container)).toHaveLength(3));
    expect(container.querySelector('[data-browse-part="labels-more"]')?.textContent).toBe("+2");
    unmount();
    vi.restoreAllMocks();

    // A line that is exactly full is NOT room to spare: the whole-pixel margin
    // (`FIT_MARGIN_PX`, there so integer `scrollWidth`/`clientWidth` agree with
    // the fractional layout) declines the third chip rather than filling the
    // line to the last pixel.
    stubChipGeometry({ chip: 100, spare: 0 });
    const exact = renderBrowser([row({ labels: labels(5) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    await waitFor(() => expect(chipsOf(exact.container)).toHaveLength(2));
    expect(exact.container.querySelector('[data-browse-part="labels-more"]')?.textContent).toBe(
      "+3",
    );
  });

  it("draws a chip at the 800px tier, whose bound is exactly one", async () => {
    // The sharpest symptom of reading the cluster's own box: `available` was
    // that single chip's width, so `budget = available - 1` rejected it and the
    // tier could never show a label name.
    stubViewportWidth(900); // tier bound 1
    stubChipGeometry({ chip: 100, spare: 200 });
    const { container } = renderBrowser([row({ labels: labels(4) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    await waitFor(() => expect(chipsOf(container)).toEqual(["label-0"]));
    expect(container.querySelector('[data-browse-part="labels-more"]')?.textContent).toBe("+3");
  });

  it("degenerates to the 'N labels' chip when not even one chip fits", async () => {
    // Whatever the tier says — this is the 800px tier, whose bound is 1.
    stubViewportWidth(800);
    stubChipGeometry({ chip: 100, spare: -100 });
    const { container } = renderBrowser([row({ labels: labels(5) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    await waitFor(() =>
      expect(container.querySelector('[data-browse-part="labels-cluster"]')).toBeNull(),
    );
    expect(container.querySelector('[data-browse-part="labels-more"]')?.textContent).toBe(
      "5 labels",
    );
  });

  it("a single label that does not fit becomes '1 label', not a torn chip", async () => {
    stubViewportWidth(1440);
    stubChipGeometry({ chip: 100, spare: -100 });
    const { container } = renderBrowser([row({ labels: labels(1) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    await waitFor(() =>
      expect(container.querySelector('[data-browse-part="labels-more"]')?.textContent).toBe(
        "1 label",
      ),
    );
    expect(container.querySelector('[data-browse-part="labels-cluster"]')).toBeNull();
  });

  it("a row whose labels ALL fit gets no collapse chip", async () => {
    stubViewportWidth(1440);
    stubChipGeometry({ chip: 100, spare: 1000 });
    const { container } = renderBrowser([row({ labels: labels(3) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    await waitFor(() => expect(chipsOf(container)).toEqual(["label-0", "label-1", "label-2"]));
    expect(container.querySelector('[data-browse-part="labels-more"]')).toBeNull();
  });

  it("measures ONCE per layout change — a two-render protocol, not a loop", async () => {
    // The measurement reads the cluster's rect exactly once per pass, so
    // counting those reads counts passes. A settled row must sit at one, and a
    // change to the width available to it must cost exactly one more.
    stubViewportWidth(1440);
    const counter = stubChipGeometry({ chip: 100, spare: -50 });
    renderBrowser([row({ labels: labels(5) })], "octo/purr");
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    await waitFor(() => expect(counter.reads).toBeGreaterThan(0));

    // Settled: give any stray re-measure a chance to show up.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(counter.reads, "a settled row measures once").toBe(1);

    // Widening the scope adds the Repo column, which takes 168px off Title
    // WITHOUT any resize — the exact change a width-only key missed, leaving
    // three chips rendered into room for two.
    fireEvent.click(screen.getByRole("button", { name: /^Widen scope/ }));
    await waitFor(() => expect(counter.reads).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(counter.reads, "one column-set change, one re-measure").toBe(2);
  });

  it("re-fits when the OBSERVED WIDTH changes, and applies the new answer", async () => {
    // jsdom has no `ResizeObserver`, so the observed width is a constant unless
    // a test drives it — which meant dropping it from the staleness key passed
    // the whole suite. `stubResizeObserver` is what makes that mutation fail.
    stubViewportWidth(1440); // tier bound 3
    const observer = stubResizeObserver();
    const geometry = { chip: 100, spare: -50 };
    const counter = stubChipGeometry(geometry);
    const { container } = renderBrowser([row({ labels: labels(5) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    await waitFor(() => expect(chipsOf(container)).toHaveLength(2));
    expect(counter.reads).toBe(1);

    // The dashboard gets wider: the same chips now have room to spare.
    geometry.spare = 200;
    act(() => observer.resize(1400));
    await waitFor(() => expect(chipsOf(container)).toHaveLength(3));
    expect(counter.reads, "one width change, one re-measure").toBe(2);
    expect(container.querySelector('[data-browse-part="labels-more"]')?.textContent).toBe("+2");

    // And narrower again, the other direction.
    geometry.spare = -50;
    act(() => observer.resize(900));
    await waitFor(() => expect(chipsOf(container)).toHaveLength(2));
    expect(counter.reads).toBe(3);
  });

  it("re-fits when a refetch changes only the TITLE, in both directions", async () => {
    // The line's spare width is measured after the title has taken (or been
    // squeezed out of) its own room, so the title's length changes how much is
    // left for chips. A key without it left a long→short edit showing "1 label"
    // beside 172px of free space, and short→long overflowing.
    stubViewportWidth(1440); // tier bound 3
    const short = row({ labels: labels(5), title: "Short" });
    const long = row({ labels: labels(5), title: "A".repeat(133) });
    stubFetchByFilter({
      involves: { rows: [long], total: 1, remote: { status: "ok" } },
      author: { rows: [short], total: 1, remote: { status: "ok" } },
    });
    const geometry = { chip: 100, spare: -50 };
    const counter = stubChipGeometry(geometry);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedAuth(makeAuth());
    client.setQueryData(launchKey, launchAnswer());
    client.setQueryData(recentPrsKey(), heldRecents());
    const { container } = render(
      <QueryClientProvider client={client}>
        <PrBrowser />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText("A".repeat(133))).toBeDefined());
    await waitFor(() => expect(chipsOf(container)).toHaveLength(2));
    const readsAfterLong = counter.reads;

    // long → short: the title gives room back, so a chip comes back with it.
    geometry.spare = 200;
    fireEvent.click(screen.getByRole("button", { name: "Created" }));
    await waitFor(() => expect(screen.getByText("Short")).toBeDefined());
    await waitFor(() => expect(chipsOf(container)).toHaveLength(3));
    expect(counter.reads, "the title change re-measured").toBeGreaterThan(readsAfterLong);

    // short → long: and it goes again.
    geometry.spare = -50;
    fireEvent.click(screen.getByRole("button", { name: "Involved" }));
    await waitFor(() => expect(screen.getByText("A".repeat(133))).toBeDefined());
    await waitFor(() => expect(chipsOf(container)).toHaveLength(2));
  });

  it("does not reserve a collapse chip for a row that will not have one", async () => {
    // The fitted row shows every label, so it renders NO collapse chip — and
    // measuring it as though it had one throws away that chip's width for
    // nothing. Not a rounding error: the stand-in costs 35.25px of line, and at
    // 1180px it was every single-label row collapsing to "1 label" (10 of 10
    // measured) when the label's own name would have fitted the moment the chip
    // it was making room for went away.
    //
    // `spare: 0` is exactly that boundary here: 100px of room for a 100px chip
    // once the equally wide collapse stand-in is out of the line, and nothing
    // at all while it is in.
    stubViewportWidth(1440); // tier bound 3, so the row's own 1 label binds
    stubChipGeometry({ chip: 100, spare: 0 });
    const { container } = renderBrowser([row({ labels: labels(1) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    await waitFor(() => expect(chipsOf(container)).toEqual(["label-0"]));
    expect(container.querySelector('[data-browse-part="labels-more"]')).toBeNull();
  });

  it("still reserves one for a row that DOES have to hide something", async () => {
    // The unreserved budget is only tried where it can be honoured. Five labels
    // against a bound of three can never show them all, so the collapse chip is
    // real and its width has to be budgeted — otherwise it lands on a line that
    // was never measured for it, and the cell clips the very chip that says how
    // much is hidden.
    stubViewportWidth(1440); // tier bound 3
    stubChipGeometry({ chip: 100, spare: 0 });
    const { container } = renderBrowser([row({ labels: labels(5) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    // 300px of chips into a line with no spare width: the reserved budget is
    // what decides, and it drops the third.
    await waitFor(() => expect(chipsOf(container)).toHaveLength(2));
    expect(container.querySelector('[data-browse-part="labels-more"]')?.textContent).toBe("+3");
  });

  it("a single label that fits NEITHER way still collapses", async () => {
    // The unreserved budget is a wider budget, not an unconditional yes.
    stubViewportWidth(1440);
    stubChipGeometry({ chip: 100, spare: -150 });
    const { container } = renderBrowser([row({ labels: labels(1) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    await waitFor(() =>
      expect(container.querySelector('[data-browse-part="labels-more"]')?.textContent).toBe(
        "1 label",
      ),
    );
    expect(container.querySelector('[data-browse-part="labels-cluster"]')).toBeNull();
  });

  it("leaves no measuring marker on a settled row", async () => {
    // The measuring render is hidden by `[data-measuring]` (styles.css) as
    // belt-and-braces over `useLayoutEffect`'s pre-paint timing. Whatever
    // happens during it, nothing may carry the marker once the row has settled —
    // that would mean a permanently invisible label cluster.
    stubViewportWidth(1440);
    stubChipGeometry({ chip: 100, spare: 200 });
    const { container } = renderBrowser([row({ labels: labels(5) })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());
    await waitFor(() => expect(chipsOf(container)).toHaveLength(3));
    expect(container.querySelectorAll("[data-measuring]")).toHaveLength(0);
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

  it("open on GitHub: renders an icon button with no bare-key kbd hint, and FOCUS opens the tooltip", async () => {
    renderBrowser([row({ number: 42 })]);
    await waitFor(() => expect(screen.getByText("Fix the bug")).toBeDefined());

    const open = screen.getByRole("button", { name: "Open octo/purr#42 on GitHub" });
    expect(open.querySelector("kbd")).toBeNull();
    expect(open.querySelector("svg")).not.toBeNull();

    // Keyboard reachability matters at least as much as hover here: the
    // glyph is deliberately quiet until hover/focus, so focus MUST be able
    // to reveal what the button does.
    fireEvent.focus(open);
    const tip = await waitFor(() => {
      const found = document.querySelector('[role="tooltip"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(tip.textContent).toBe("Open on GitHub");
    expect(tip.querySelector("kbd")).toBeNull();
    expect(open.getAttribute("aria-label")).toBe("Open octo/purr#42 on GitHub");
  });
});
