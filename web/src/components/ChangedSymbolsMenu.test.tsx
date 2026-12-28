import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BlobOutline, FileSymbolsPayload, OutlineSymbol, SymbolKind } from "@purr/api-types";
import { formatSymbolKind } from "@purr/symbols";

import { queryClient } from "../queryClient.ts";
import { diffQuery, marksKey, nextEpoch, sessionQuery, symbolsKey } from "../queries.ts";
import { activePanelId, paneKey, registerPane } from "../navRegistry.ts";
import { ackRequest } from "../navTransaction.ts";
import { effectiveContext, useUi } from "../store.ts";
import { fixtureRef, makeFile, makeMarks, makeSession, resetUi } from "../test/fixtures.tsx";
import { movePointerOnto, slideUnderPointer } from "../test/pointer.ts";
import { toggleChangedSymbolsMenu } from "./ChangedSymbolsMenu.tsx";
import { JumpBar } from "./JumpBar.tsx";

const sym = (
  kind: OutlineSymbol["kind"],
  name: string,
  startLine: number,
  endLine: number,
  children: OutlineSymbol[] = [],
): OutlineSymbol => ({
  id: `${startLine}:${kind}:${name}`,
  kind,
  name,
  startLine,
  endLine,
  headerEndLine: startLine,
  children,
});

const makeOutline = (
  symbols: OutlineSymbol[],
  blob = "blob-1",
  language = "typescript",
): BlobOutline => ({
  blob,
  language,
  symbols,
});

const schedulerSymbolsPayload: FileSymbolsPayload = {
  oldOutline: makeOutline(
    [
      sym("interface", "SchedulerOptions", 1, 5),
      sym("class", "ReviewScheduler", 7, 85, [
        sym("method", "constructor", 8, 12),
        sym("method", "enqueue", 14, 18),
        sym("method", "pending", 20, 24),
        sym("method", "pump", 26, 35),
        sym("method", "run", 37, 57),
        sym("method", "backoff", 59, 64),
        sym("method", "prune", 66, 70),
        sym("method", "drain", 72, 75),
      ]),
    ],
    "old-blob",
  ),
  newOutline: makeOutline(
    [
      sym("interface", "SchedulerOptions", 1, 7),
      sym("class", "ReviewScheduler", 9, 95, [
        sym("method", "constructor", 10, 14),
        sym("method", "enqueue", 16, 20),
        sym("method", "pending", 22, 26),
        sym("method", "pump", 28, 41),
        sym("method", "nextRunnable", 43, 47),
        sym("method", "run", 49, 69),
        sym("method", "prune", 71, 75),
        sym("method", "drain", 77, 80),
      ]),
      sym("function", "isRetryable", 97, 99),
    ],
    "new-blob",
  ),
  changed: [
    {
      path: [{ kind: "interface", name: "SchedulerOptions", side: "RIGHT", startLine: 1 }],
      status: "modified",
      additions: 2,
      deletions: 0,
      changedOld: [],
      changedNew: [[5, 6]],
    },
    {
      path: [{ kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 9 }],
      status: "modified",
      additions: 16,
      deletions: 15,
      changedOld: [
        [28, 30],
        [50, 51],
        [59, 64],
        [70, 73],
      ],
      changedNew: [
        [15, 15],
        [30, 36],
        [43, 47],
        [63, 64],
        [75, 75],
      ],
    },
    {
      path: [
        { kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 9 },
        { kind: "method", name: "pump", side: "RIGHT", startLine: 28 },
      ],
      status: "modified",
      additions: 7,
      deletions: 3,
      changedOld: [[28, 30]],
      changedNew: [[30, 36]],
    },
    {
      path: [
        { kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 9 },
        { kind: "method", name: "nextRunnable", side: "RIGHT", startLine: 43 },
      ],
      status: "added",
      additions: 5,
      deletions: 0,
      changedOld: [],
      changedNew: [[43, 47]],
    },
    {
      path: [
        { kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 9 },
        { kind: "method", name: "run", side: "RIGHT", startLine: 49 },
      ],
      status: "modified",
      additions: 2,
      deletions: 2,
      changedOld: [[38, 39]],
      changedNew: [[63, 64]],
    },
    {
      path: [
        { kind: "class", name: "ReviewScheduler", side: "RIGHT", startLine: 9 },
        { kind: "method", name: "backoff", side: "LEFT", startLine: 59 },
      ],
      status: "movedAway",
      movedTo: { path: "src/review/retry.ts", line: 2 },
      additions: 0,
      deletions: 6,
      changedOld: [[59, 64]],
      changedNew: [],
    },
    {
      path: [{ kind: "function", name: "isRetryable", side: "RIGHT", startLine: 97 }],
      status: "added",
      additions: 3,
      deletions: 0,
      changedOld: [],
      changedNew: [[97, 99]],
    },
  ],
  formattingOnlyRuns: [],
};

describe("ChangedSymbolsMenu breadcrumb segment and menu (§2)", () => {
  const path = "src/review/scheduler.ts";

  beforeEach(() => {
    nextEpoch();
    queryClient.clear();
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path,
      dir: null,
      booted: true,
      hideWhitespace: false,
    });
    vi.restoreAllMocks();
  });

  const seedSessionAndSymbols = (
    payload: FileSymbolsPayload | null = schedulerSymbolsPayload,
    fileOverrides: Partial<ReturnType<typeof makeFile>> = {},
  ): void => {
    const session = makeSession({
      headFiles: [makeFile(path, { additions: 22, deletions: 15, ...fileOverrides })],
    });
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, session);
    if (payload) {
      queryClient.setQueryData(
        symbolsKey(fixtureRef, session.snapshotId ?? "unbound", "head", path, "shown"),
        payload,
      );
    }
  };

  it("degrades cleanly by rendering no 4th breadcrumb segment when symbols are loading, empty, or file is generated", () => {
    // 1. Loading (no symbols data seeded)
    seedSessionAndSymbols(null);
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("changed-symbols-trigger")).toBeNull();
    unmount();

    // 2. Generated file
    seedSessionAndSymbols(schedulerSymbolsPayload, { generated: true });
    const { unmount: unmountGen } = render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("changed-symbols-trigger")).toBeNull();
    unmountGen();

    // 3. Empty changed array
    seedSessionAndSymbols({
      oldOutline: null,
      newOutline: null,
      changed: [],
      formattingOnlyRuns: [],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("changed-symbols-trigger")).toBeNull();
  });

  it.each<["shown" | "hidden", string | undefined]>([
    ["shown", undefined],
    ["hidden", "10 left"],
  ])("a file checked with whitespace %s has %s with it shown", async (mode, left) => {
    seedSessionAndSymbols(schedulerSymbolsPayload, { reviewed: true });
    const session = { ...queryClient.getQueryData(sessionQuery(fixtureRef).queryKey)!, mode };
    queryClient.setQueryData(sessionQuery(fixtureRef).queryKey, session);
    queryClient.setQueryData(
      marksKey(fixtureRef, session.snapshotId ?? "unbound", "head", "shown"),
      makeMarks({}, { base: session.base, head: session.head }),
    );
    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
    await screen.findByTestId("changed-symbols-menu");
    const pump = screen
      .getAllByRole("option")
      .find((el) => el.getAttribute("data-symbol-name") === "pump")!;
    expect(pump.querySelector('[data-testid="symbol-left-count"]')?.textContent).toBe(left);
  });

  it("renders '7 changed' breadcrumb segment and opens menu with nested indent, statuses, 'N left' from reviewProgress, churn, moved-away destination, and folded '5 unchanged'", async () => {
    seedSessionAndSymbols();
    const session = queryClient.getQueryData(sessionQuery(fixtureRef).queryKey)!;
    // Mark 3 of pump's 10 changed lines (oldLine 28, newLines 30, 31) as reviewed
    queryClient.setQueryData(
      marksKey(fixtureRef, session.snapshotId ?? "unbound", "head", "shown"),
      makeMarks(
        {
          [path]: {
            oldLines: [28],
            newLines: [30, 31],
          },
        },
        {
          base: session.base,
          head: session.head,
        },
      ),
    );

    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );

    const trigger = screen.getByTestId("changed-symbols-trigger");
    // 7 entries in changed (including container ReviewScheduler) -> 6 changed leaf symbols
    expect(trigger.textContent).toContain("6 changed");

    fireEvent.click(trigger);

    const menu = await screen.findByTestId("changed-symbols-menu");
    expect(menu.textContent).toContain(`Changed in ${path}`);

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(8);

    // Top-level vs nested indent depths
    expect(options[0]?.getAttribute("data-symbol-name")).toBe("SchedulerOptions");
    expect(options[0]?.getAttribute("data-symbol-depth")).toBe("0");
    expect(options[1]?.getAttribute("data-symbol-name")).toBe("ReviewScheduler");
    expect(options[1]?.getAttribute("data-symbol-depth")).toBe("0");
    expect(options[2]?.getAttribute("data-symbol-name")).toBe("pump");
    expect(options[2]?.getAttribute("data-symbol-depth")).toBe("1");

    // Status badges: M, A, movedAway
    expect(
      options[2]
        ?.querySelector("[data-symbol-status-badge]")
        ?.getAttribute("data-symbol-status-badge"),
    ).toBe("M");
    expect(
      options[3]
        ?.querySelector("[data-symbol-status-badge]")
        ?.getAttribute("data-symbol-status-badge"),
    ).toBe("A");
    expect(
      options[5]
        ?.querySelector("[data-symbol-status-badge]")
        ?.getAttribute("data-symbol-status-badge"),
    ).toBe("movedAway");

    // pump had 10 changed lines (3 old + 7 new), 3 marked -> 7 left
    expect(options[2]?.querySelector('[data-testid="symbol-left-count"]')?.textContent).toBe(
      "7 left",
    );
    // nextRunnable has 5 additions, 0 marked -> 5 left
    expect(options[3]?.querySelector('[data-testid="symbol-left-count"]')?.textContent).toBe(
      "5 left",
    );

    // Moved-away row shows full destination path and title attribute
    const movedToNote = options[5]?.querySelector('[data-testid="symbol-moved-to"]');
    expect(movedToNote?.textContent).toBe("→ src/review/retry.ts:2");
    expect(movedToNote?.getAttribute("title")).toBe("src/review/retry.ts:2");

    // Folded "5 unchanged" row
    const unchangedToggle = screen.getByTestId("unchanged-symbols-toggle");
    expect(unchangedToggle.textContent).toContain("5 unchanged");
    expect(unchangedToggle.textContent).toContain("constructor, enqueue, pending, prune, drain");
    expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);

    // Clicking the folded unchanged row expands the 5 unchanged symbols
    fireEvent.click(unchangedToggle);
    const unchangedRows = screen.getAllByTestId("unchanged-symbol-row");
    expect(unchangedRows).toHaveLength(5);
    expect(unchangedRows[0]?.textContent).toContain("constructor");
    expect(unchangedRows[0]?.textContent).toContain(":10");
  });

  it("filters changed symbols, navigates with ArrowDown/ArrowUp/Enter, and jumps via visitList/reviewNavigation", async () => {
    seedSessionAndSymbols();
    const session = queryClient.getQueryData(sessionQuery(fixtureRef).queryKey)!;
    queryClient.setQueryData(
      diffQuery(
        fixtureRef,
        session.snapshotId ?? "unbound",
        "head",
        path,
        effectiveContext(useUi.getState()),
        false,
      ).queryKey,
      {
        revs: { left: session.base, right: session.head },
        whitespaceOnly: false,
        files: [],
      },
    );
    let currentFocusedKey = "RIGHT:1";
    const unregisterPane = registerPane(paneKey(activePanelId())!, {
      capture: () => ({
        anchors: [{ sectionPath: null, key: currentFocusedKey, offsetTop: 0 }],
        focusLine: currentFocusedKey,
        focusedSectionPath: null,
        focusedInView: true,
        focusedOffsetTop: 0,
      }),
    });

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <JumpBar />
        </QueryClientProvider>,
      );

      // Open menu via trigger click
      fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
      const menu = await screen.findByTestId("changed-symbols-menu");
      expect(menu).toBeTruthy();

      const filterInput = screen.getByPlaceholderText("Filter symbols…");
      // Filter for "backoff"
      fireEvent.change(filterInput, { target: { value: "backoff" } });
      let options = screen.getAllByRole("option");
      expect(options).toHaveLength(1);
      expect(options[0]?.getAttribute("data-symbol-name")).toBe("backoff");

      // Clear filter, arrow down to index 2 ("pump"), and press Enter
      fireEvent.change(filterInput, { target: { value: "" } });
      options = screen.getAllByRole("option");
      expect(options).toHaveLength(8);

      fireEvent.keyDown(filterInput, { key: "ArrowDown" }); // index 1 (ReviewScheduler)
      fireEvent.keyDown(filterInput, { key: "ArrowDown" }); // index 2 (pump)
      expect(screen.getAllByRole("option")[2]?.getAttribute("aria-selected")).toBe("true");

      fireEvent.keyDown(filterInput, { key: "Enter" });

      // Menu closes and jump lands on pump's first changed line (RIGHT:30)
      expect(screen.queryByTestId("changed-symbols-menu")).toBeNull();
      expect(useUi.getState().focusLine).toBe("RIGHT:30");
      expect(useUi.getState().flashLine).toBe("RIGHT:30");
      const req = useUi.getState().revealRequest;
      expect(req?.target).toBe("RIGHT:30");

      currentFocusedKey = "RIGHT:30";
      if (req) {
        await act(async () => {
          ackRequest(req.id, true);
        });
      }
      expect(useUi.getState().visits.stack).toHaveLength(2);
      expect(useUi.getState().visits.at).toBe(1);

      // B1: Reopen and click "run" (old 37..57, new 49..69; del at 38 [offset +1] < add at 63 [offset +14]) -> lands on LEFT:38
      fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
      await screen.findByTestId("changed-symbols-menu");
      const runRow = screen
        .getAllByRole("option")
        .find((el) => el.getAttribute("data-symbol-name") === "run")!;
      fireEvent.click(runRow);
      expect(useUi.getState().focusLine).toBe("LEFT:38");

      // Reopen, unfold unchanged symbols, and click constructor (:10) -> widens context and jumps to RIGHT:10
      fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
      fireEvent.click(await screen.findByTestId("unchanged-symbols-toggle"));
      const unchangedRows = screen.getAllByTestId("unchanged-symbol-row");
      fireEvent.click(unchangedRows[0]!);
      expect(useUi.getState().contextOverride).toBe(100000);
      expect(useUi.getState().focusLine).toBe("RIGHT:10");

      // Reopen and close with Escape
      fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
      const reopenedInput = await screen.findByPlaceholderText("Filter symbols…");
      fireEvent.keyDown(reopenedInput, { key: "Escape" });
      expect(screen.queryByTestId("changed-symbols-menu")).toBeNull();
    } finally {
      unregisterPane();
    }
  });

  it("ignores stale marks whose base/head revisions do not match the current scope (S2)", async () => {
    seedSessionAndSymbols();
    const session = queryClient.getQueryData(sessionQuery(fixtureRef).queryKey)!;
    // Seed marks at STALE revisions covering all of pump's lines
    queryClient.setQueryData(
      marksKey(fixtureRef, session.snapshotId ?? "unbound", "head", "shown"),
      makeMarks(
        {
          [path]: {
            oldLines: [28, 29, 30],
            newLines: [30, 31, 32, 33, 34, 35, 36],
          },
        },
        {
          base: "stale-base-rev",
          head: "stale-head-rev",
        },
      ),
    );

    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
    await screen.findByTestId("changed-symbols-menu");
    const pumpRow = screen
      .getAllByRole("option")
      .find((el) => el.getAttribute("data-symbol-name") === "pump")!;
    expect(pumpRow.querySelector('[data-testid="symbol-left-count"]')?.textContent).toBe("10 left");
  });

  it("a resting pointer never takes the selection from the keyboard; moving it does", async () => {
    seedSessionAndSymbols();
    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
    await screen.findByTestId("changed-symbols-menu");
    fireEvent.click(screen.getByTestId("unchanged-symbols-toggle"));

    const filterInput = screen.getByPlaceholderText("Filter symbols…");
    const rows = screen.getAllByRole("option");
    const last = rows.length - 1;
    const toggle = rows.indexOf(screen.getByTestId("unchanged-symbols-toggle"));
    const selected = (): number =>
      rows.findIndex((row) => row.getAttribute("aria-selected") === "true");

    expect(selected()).toBe(toggle);
    // One row of each kind: changed, the unchanged toggle, unchanged.
    for (const index of [0, toggle, last]) {
      const before = selected();
      fireEvent.keyDown(filterInput, { key: "ArrowDown" });
      const next = (before + 1) % rows.length;
      slideUnderPointer(rows[index]!);
      expect(selected()).toBe(next);
      movePointerOnto(rows[index]!);
      expect(selected()).toBe(index);
    }
  });

  it("starts each new filter at the top of the list", async () => {
    seedSessionAndSymbols();
    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
    await screen.findByTestId("changed-symbols-menu");
    const filterInput = screen.getByPlaceholderText("Filter symbols…");
    const list = screen.getByRole("listbox", { name: "Changed symbols" });

    list.scrollTop = 120;
    fireEvent.keyDown(filterInput, { key: "ArrowDown" });
    expect(list.scrollTop).toBe(120);
    fireEvent.change(filterInput, { target: { value: "b" } });
    expect(list.scrollTop).toBe(0);
  });

  it("allows Tab inside the menu, syncs activeIndex on row focus, lets Enter on focused rows/toggle act natively, and searches unchanged symbols even when collapsed (S5)", async () => {
    seedSessionAndSymbols();
    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
    await screen.findByTestId("changed-symbols-menu");

    const filterInput = screen.getByPlaceholderText("Filter symbols…");
    // 1. Tab inside the menu must NOT close the menu
    const tabEv = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    filterInput.dispatchEvent(tabEv);
    expect(tabEv.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("changed-symbols-menu")).not.toBeNull();

    // 2. Focusing a row updates activeIndex (aria-selected), and Enter on a focused row is not intercepted by the filter input handler
    const nextRunnableRow = screen
      .getAllByRole("option")
      .find((el) => el.getAttribute("data-symbol-name") === "nextRunnable")!;
    fireEvent.focus(nextRunnableRow);
    expect(nextRunnableRow.getAttribute("aria-selected")).toBe("true");
    const enterOnRow = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    nextRunnableRow.dispatchEvent(enterOnRow);
    expect(enterOnRow.defaultPrevented).toBe(false);

    // 3. Focus the "5 unchanged" toggle and press Enter: must NOT jump to highlighted symbol or close menu
    const unchangedToggle = screen.getByTestId("unchanged-symbols-toggle");
    unchangedToggle.focus();
    const enterOnToggle = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    unchangedToggle.dispatchEvent(enterOnToggle);
    expect(enterOnToggle.defaultPrevented).toBe(false);
    expect(useUi.getState().focusLine).toBeNull();
    expect(screen.queryByTestId("changed-symbols-menu")).not.toBeNull();

    // 4. Typing in the filter input while unchanged is still COLLAPSED searches unchanged symbols, shows matching rows, and updates the toggle count
    expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);
    fireEvent.change(filterInput, { target: { value: "prune" } });
    expect(unchangedToggle.textContent).toContain("1 unchanged");
    const filteredUnchangedRows = screen.getAllByTestId("unchanged-symbol-row");
    expect(filteredUnchangedRows).toHaveLength(1);
    expect(filteredUnchangedRows[0]?.textContent).toContain("prune");
  });

  it("supports continuous arrow navigation across changed and unchanged rows, expanding/collapsing with ←/→, jumping on Enter, and wrapping at the ends", async () => {
    seedSessionAndSymbols();
    const session = queryClient.getQueryData(sessionQuery(fixtureRef).queryKey)!;
    queryClient.setQueryData(
      diffQuery(
        fixtureRef,
        session.snapshotId ?? "unbound",
        "head",
        path,
        effectiveContext(useUi.getState()),
        false,
      ).queryKey,
      {
        revs: { left: session.base, right: session.head },
        whitespaceOnly: false,
        files: [],
      },
    );
    let currentFocusedKey = "RIGHT:1";
    const unregisterPane = registerPane(paneKey(activePanelId())!, {
      capture: () => ({
        anchors: [{ sectionPath: null, key: currentFocusedKey, offsetTop: 0 }],
        focusLine: currentFocusedKey,
        focusedSectionPath: null,
        focusedInView: true,
        focusedOffsetTop: 0,
      }),
    });

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <JumpBar />
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
      await screen.findByTestId("changed-symbols-menu");
      const filterInput = screen.getByPlaceholderText("Filter symbols…");

      // Initially active on row 0 (SchedulerOptions), unchanged section folded (5 unchanged)
      expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");
      const unchangedToggle = screen.getByTestId("unchanged-symbols-toggle");
      expect(unchangedToggle.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);

      // 1. Arrow from the last changed row reaches the toggle row
      // 7 changed rows (indices 0..6): arrow down 6 times reaches index 6 (isRetryable)
      for (let i = 0; i < 6; i++) {
        fireEvent.keyDown(filterInput, { key: "ArrowDown" });
      }
      expect(screen.getAllByRole("option")[6]?.getAttribute("aria-selected")).toBe("true");
      expect(screen.getAllByRole("option")[6]?.getAttribute("data-symbol-name")).toBe(
        "isRetryable",
      );

      // Arrow down once more: reaches the "5 unchanged" toggle row
      fireEvent.keyDown(filterInput, { key: "ArrowDown" });
      expect(unchangedToggle.getAttribute("aria-selected")).toBe("true");
      expect(unchangedToggle.hasAttribute("data-highlighted")).toBe(true);
      expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);

      // 2. Enter on toggle row expands and ↓ continues into unchanged rows
      fireEvent.keyDown(filterInput, { key: "Enter" });
      expect(unchangedToggle.getAttribute("aria-expanded")).toBe("true");
      let unchangedRows = screen.getAllByTestId("unchanged-symbol-row");
      expect(unchangedRows).toHaveLength(5);
      // Toggle row is still the active row
      expect(unchangedToggle.getAttribute("aria-selected")).toBe("true");

      // ↓ continues into unchanged rows: first unchanged row is constructor (:10)
      fireEvent.keyDown(filterInput, { key: "ArrowDown" });
      unchangedRows = screen.getAllByTestId("unchanged-symbol-row");
      expect(unchangedRows[0]?.getAttribute("aria-selected")).toBe("true");
      expect(unchangedRows[0]?.hasAttribute("data-highlighted")).toBe(true);
      expect(unchangedRows[0]?.textContent).toContain("constructor");

      // ↓ continues to next unchanged row (enqueue)
      fireEvent.keyDown(filterInput, { key: "ArrowDown" });
      expect(unchangedRows[1]?.getAttribute("aria-selected")).toBe("true");
      expect(unchangedRows[1]?.textContent).toContain("enqueue");

      // 3. Focusing list row: ← on an unchanged row collapses and lands on the toggle
      unchangedRows[1]?.focus();
      fireEvent.keyDown(unchangedRows[1]!, { key: "ArrowLeft" });
      expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);
      expect(unchangedToggle.getAttribute("aria-expanded")).toBe("false");
      expect(unchangedToggle.getAttribute("aria-selected")).toBe("true");
      expect(unchangedToggle.hasAttribute("data-highlighted")).toBe(true);
      expect(document.activeElement).toBe(unchangedToggle);

      // On focused toggle: → expands, ← collapses
      fireEvent.keyDown(unchangedToggle, { key: "ArrowRight" });
      expect(unchangedToggle.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getAllByTestId("unchanged-symbol-row")).toHaveLength(5);

      fireEvent.keyDown(unchangedToggle, { key: "ArrowLeft" });
      expect(unchangedToggle.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);

      // 4. Enter on an unchanged row jumps
      // Expand again with Enter from filterInput, arrow down to constructor (:10), and press Enter
      filterInput.focus();
      fireEvent.keyDown(filterInput, { key: "Enter" });
      unchangedRows = screen.getAllByTestId("unchanged-symbol-row");
      expect(unchangedRows).toHaveLength(5);
      fireEvent.keyDown(filterInput, { key: "ArrowDown" }); // row constructor
      expect(unchangedRows[0]?.getAttribute("aria-selected")).toBe("true");

      fireEvent.keyDown(filterInput, { key: "Enter" });
      // Menu closes, context widened, jump lands on constructor (:10)
      expect(screen.queryByTestId("changed-symbols-menu")).toBeNull();
      expect(useUi.getState().focusLine).toBe("RIGHT:10");
      expect(useUi.getState().flashLine).toBe("RIGHT:10");
      expect(useUi.getState().contextOverride).toBe(100000);

      // 5. Wrap-around (both collapsed and expanded)
      // Re-open menu
      fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
      const reopenedInput = await screen.findByPlaceholderText("Filter symbols…");
      const reopenedToggle = screen.getByTestId("unchanged-symbols-toggle");

      // While collapsed (7 changed + 1 toggle = 8 rows):
      // Row 0 is active. ArrowUp wraps to toggle (index 7).
      expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");
      fireEvent.keyDown(reopenedInput, { key: "ArrowUp" });
      expect(reopenedToggle.getAttribute("aria-selected")).toBe("true");

      // From toggle (index 7), ArrowDown wraps to row 0.
      fireEvent.keyDown(reopenedInput, { key: "ArrowDown" });
      expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");

      // While expanded (7 changed + 1 toggle + 5 unchanged = 13 rows):
      // Arrow up to toggle, press Enter to expand
      fireEvent.keyDown(reopenedInput, { key: "ArrowUp" });
      fireEvent.keyDown(reopenedInput, { key: "Enter" });
      const expandedUnchanged = screen.getAllByTestId("unchanged-symbol-row");
      expect(expandedUnchanged).toHaveLength(5);

      // Move back to row 0 (wrap from toggle or arrow down from toggle)
      fireEvent.keyDown(reopenedInput, { key: "ArrowUp" }); // index 6 (isRetryable)
      // Arrow up 6 times to reach row 0
      for (let i = 0; i < 6; i++) {
        fireEvent.keyDown(reopenedInput, { key: "ArrowUp" });
      }
      expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");

      // From row 0, ArrowUp wraps around to last unchanged row (index 12, drain)
      fireEvent.keyDown(reopenedInput, { key: "ArrowUp" });
      const lastUnchanged = screen.getAllByTestId("unchanged-symbol-row")[4];
      expect(lastUnchanged?.getAttribute("aria-selected")).toBe("true");
      expect(lastUnchanged?.textContent).toContain("drain");

      // From last unchanged row, ArrowDown wraps around to row 0
      fireEvent.keyDown(reopenedInput, { key: "ArrowDown" });
      expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");

      // Focusing an unchanged row and pressing ← collapses and lands on toggle
      lastUnchanged?.focus();
      fireEvent.keyDown(lastUnchanged!, { key: "ArrowLeft" });
      expect(reopenedToggle.getAttribute("aria-selected")).toBe("true");
      expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);

      reopenedInput.focus();
      fireEvent.keyDown(reopenedInput, { key: "Enter" }); // Enter on toggle expands
      expect(screen.getAllByTestId("unchanged-symbol-row")).toHaveLength(5);

      fireEvent.keyDown(reopenedInput, { key: "Enter" }); // Enter on toggle collapses
      expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);
    } finally {
      unregisterPane();
    }
  });

  it("expands and collapses the unchanged section with ←/→ while focus stays in the filter input, and keeps caret keys working on changed rows", async () => {
    seedSessionAndSymbols();
    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
    await screen.findByTestId("changed-symbols-menu");
    const filterInput = screen.getByPlaceholderText<HTMLInputElement>("Filter symbols…");
    expect(document.activeElement).toBe(filterInput);

    // 1. When active row is a changed row, ←/→ and Shift+← are NOT intercepted (caret keys work)
    fireEvent.change(filterInput, { target: { value: "pump" } });
    const changedOption = screen.getAllByRole("option")[0]!;
    expect(changedOption.getAttribute("data-symbol-name")).toBe("pump");
    expect(changedOption.getAttribute("aria-selected")).toBe("true");

    filterInput.setSelectionRange(2, 2);

    const leftOnChanged = new KeyboardEvent("keydown", {
      key: "ArrowLeft",
      bubbles: true,
      cancelable: true,
    });
    filterInput.dispatchEvent(leftOnChanged);
    expect(leftOnChanged.defaultPrevented).toBe(false);

    const rightOnChanged = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    filterInput.dispatchEvent(rightOnChanged);
    expect(rightOnChanged.defaultPrevented).toBe(false);

    const shiftLeftEv = new KeyboardEvent("keydown", {
      key: "ArrowLeft",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    filterInput.dispatchEvent(shiftLeftEv);
    expect(shiftLeftEv.defaultPrevented).toBe(false);

    // 2. Clear filter, ArrowDown to the unchanged toggle while focus stays in the filter input
    fireEvent.change(filterInput, { target: { value: "" } });
    const unchangedToggle = screen.getByTestId("unchanged-symbols-toggle");
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);

    // 7 changed rows (0..6) -> 7 ArrowDown presses reach the toggle at index 7
    for (let i = 0; i < 7; i++) {
      fireEvent.keyDown(filterInput, { key: "ArrowDown" });
    }
    expect(document.activeElement).toBe(filterInput);
    expect(unchangedToggle.getAttribute("aria-selected")).toBe("true");
    expect(filterInput.getAttribute("aria-activedescendant")).toBe(unchangedToggle.id);

    // 3. ArrowRight from filter input when toggle is active expands the unchanged section
    const rightOnToggle = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      filterInput.dispatchEvent(rightOnToggle);
    });
    expect(rightOnToggle.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(filterInput);
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByTestId("unchanged-symbol-row")).toHaveLength(5);

    // 4. ArrowLeft from filter input when toggle is active collapses the unchanged section
    const leftOnToggle = new KeyboardEvent("keydown", {
      key: "ArrowLeft",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      filterInput.dispatchEvent(leftOnToggle);
    });
    expect(leftOnToggle.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(filterInput);
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);

    // 5. Re-expand with ArrowRight, ArrowDown to an unchanged row, then ArrowLeft collapses and moves active row to toggle (focus stays in input)
    fireEvent.keyDown(filterInput, { key: "ArrowRight" });
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(filterInput, { key: "ArrowDown" });
    const unchangedRows = screen.getAllByTestId("unchanged-symbol-row");
    expect(unchangedRows[0]?.getAttribute("aria-selected")).toBe("true");
    expect(filterInput.getAttribute("aria-activedescendant")).toBe(unchangedRows[0]?.id);
    expect(document.activeElement).toBe(filterInput);

    const leftOnUnchanged = new KeyboardEvent("keydown", {
      key: "ArrowLeft",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      filterInput.dispatchEvent(leftOnUnchanged);
    });
    expect(leftOnUnchanged.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(filterInput);
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);
    expect(unchangedToggle.getAttribute("aria-selected")).toBe("true");
    expect(filterInput.getAttribute("aria-activedescendant")).toBe(unchangedToggle.id);
  });

  it("collapses a filter-expanded section with ← on list rows, and resets to auto when filter changes", async () => {
    seedSessionAndSymbols();
    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
    await screen.findByTestId("changed-symbols-menu");
    const filterInput = screen.getByPlaceholderText("Filter symbols…");

    // Typing "prune" automatically expands the unchanged results
    fireEvent.change(filterInput, { target: { value: "prune" } });
    const unchangedToggle = screen.getByTestId("unchanged-symbols-toggle");
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("true");
    const pruneRow = screen.getByTestId("unchanged-symbol-row");
    expect(pruneRow.textContent).toContain("prune");

    // Focus unchanged row and press ← -> collapses the filter-expanded section and lands on toggle
    pruneRow.focus();
    fireEvent.keyDown(pruneRow, { key: "ArrowLeft" });
    expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(unchangedToggle.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(unchangedToggle);

    // Pressing → on the focused toggle re-expands
    fireEvent.keyDown(unchangedToggle, { key: "ArrowRight" });
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByTestId("unchanged-symbol-row")).toHaveLength(1);

    // Pressing ← on the focused toggle collapses
    fireEvent.keyDown(unchangedToggle, { key: "ArrowLeft" });
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryAllByTestId("unchanged-symbol-row")).toHaveLength(0);

    // Typing a new filter character resets the expansion tri-state to auto
    fireEvent.change(filterInput, { target: { value: "p" } });
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByTestId("unchanged-symbol-row").length).toBeGreaterThan(0);
  });

  it("manages accessible combobox selection where aria-activedescendant points to active option", async () => {
    seedSessionAndSymbols();
    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
    await screen.findByTestId("changed-symbols-menu");
    const filterInput = screen.getByPlaceholderText("Filter symbols…");
    const listbox = screen.getByRole("listbox");

    expect(filterInput.getAttribute("role")).toBe("combobox");
    expect(filterInput.getAttribute("aria-controls")).toBe(listbox.id);
    expect(listbox.id).toBeTruthy();

    const initialOptions = screen.getAllByRole("option");
    expect(initialOptions).toHaveLength(8); // 7 changed + 1 toggle

    // Initially active on first changed symbol
    expect(filterInput.getAttribute("aria-activedescendant")).toBe(initialOptions[0]?.id);
    expect(initialOptions[0]?.getAttribute("aria-selected")).toBe("true");

    // Arrow down steps active option and aria-activedescendant
    fireEvent.keyDown(filterInput, { key: "ArrowDown" });
    expect(filterInput.getAttribute("aria-activedescendant")).toBe(initialOptions[1]?.id);
    expect(initialOptions[1]?.getAttribute("aria-selected")).toBe("true");

    // Arrow down to toggle row (index 7)
    for (let i = 0; i < 6; i++) {
      fireEvent.keyDown(filterInput, { key: "ArrowDown" });
    }
    const unchangedToggle = screen.getByTestId("unchanged-symbols-toggle");
    expect(unchangedToggle.getAttribute("role")).toBe("option");
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(filterInput.getAttribute("aria-activedescendant")).toBe(unchangedToggle.id);
    expect(unchangedToggle.getAttribute("aria-selected")).toBe("true");

    // Expand via Enter from filter input
    fireEvent.keyDown(filterInput, { key: "Enter" });
    expect(unchangedToggle.getAttribute("aria-expanded")).toBe("true");

    // Arrow down into first unchanged row
    fireEvent.keyDown(filterInput, { key: "ArrowDown" });
    const unchangedRows = screen.getAllByTestId("unchanged-symbol-row");
    expect(unchangedRows[0]?.getAttribute("role")).toBe("option");
    expect(filterInput.getAttribute("aria-activedescendant")).toBe(unchangedRows[0]?.id);
    expect(unchangedRows[0]?.getAttribute("aria-selected")).toBe("true");
  });

  it("renders a muted kind label after the symbol name on every changed and unchanged row, maps all known kinds, and matches kind words in the filter", async () => {
    const expectedKinds: ReadonlyArray<[SymbolKind, string]> = [
      ["function", "function"],
      ["method", "method"],
      ["class", "class"],
      ["interface", "interface"],
      ["type", "type"],
      ["enum", "enum"],
      ["enumMember", "enum member"],
      ["constant", "constant"],
      ["field", "field"],
      ["property", "property"],
      ["namespace", "namespace"],
      ["module", "module"],
      ["test", "test"],
      ["heading", "heading"],
      ["key", "key"],
      ["section", "section"],
      ["selector", "selector"],
      ["target", "target"],
      ["stage", "stage"],
      ["element", "element"],
    ];
    for (const [kind, word] of expectedKinds) {
      expect(formatSymbolKind(kind)).toBe(word);
    }
    expect(formatSymbolKind("customKind")).toBe("customKind");

    seedSessionAndSymbols();
    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("changed-symbols-trigger"));
    await screen.findByTestId("changed-symbols-menu");

    const options = screen.getAllByRole("option");
    expect(options[0]?.querySelector('[data-testid="symbol-kind"]')?.textContent).toBe("interface");
    expect(options[1]?.querySelector('[data-testid="symbol-kind"]')?.textContent).toBe("class");
    expect(options[2]?.querySelector('[data-testid="symbol-kind"]')?.textContent).toBe("method");
    expect(options[6]?.querySelector('[data-testid="symbol-kind"]')?.textContent).toBe("function");

    // On a moved-away row, the kind label sits right after the name and before the movedTo note
    const movedMainChildren = Array.from(options[5]!.firstElementChild!.children);
    expect(movedMainChildren[0]?.getAttribute("data-symbol-status-badge")).toBe("movedAway");
    expect(movedMainChildren[1]?.textContent).toBe("backoff");
    expect(movedMainChildren[2]?.getAttribute("data-testid")).toBe("symbol-kind");
    expect(movedMainChildren[2]?.textContent).toBe("method");
    expect(movedMainChildren[3]?.getAttribute("data-testid")).toBe("symbol-moved-to");

    // Expand unchanged rows and verify each has a kind label and no status badge
    fireEvent.click(screen.getByTestId("unchanged-symbols-toggle"));
    const unchangedRows = screen.getAllByTestId("unchanged-symbol-row");
    expect(unchangedRows).toHaveLength(5);
    for (const row of unchangedRows) {
      expect(row.querySelector("[data-symbol-status-badge]")).toBeNull();
      expect(row.querySelector('[data-testid="symbol-kind"]')?.textContent).toBe("method");
    }

    // Filtering by kind word ("class") lists matching symbols
    const filterInput = screen.getByPlaceholderText("Filter symbols…");
    fireEvent.change(filterInput, { target: { value: "class" } });
    const filteredOptions = screen.getAllByRole("option");
    expect(filteredOptions).toHaveLength(1);
    expect(filteredOptions[0]?.getAttribute("data-symbol-name")).toBe("ReviewScheduler");
  });

  it("anchors the popover to the visible File breadcrumb when the changed-symbols trigger is hidden (narrow jumpbar)", async () => {
    seedSessionAndSymbols();
    render(
      <QueryClientProvider client={queryClient}>
        <JumpBar />
      </QueryClientProvider>,
    );

    const symTrigger = screen.getByTestId("changed-symbols-trigger");
    const fileTrigger = screen.getByRole("button", { name: "File" });

    // Simulate `@container jumpbar (max-width: 760px)` hiding the `x changed` button
    // (0x0 rect, empty client rects) while the File breadcrumb button stays visible.
    const emptyRect = new DOMRect(0, 0, 0, 0);
    const fileRect = new DOMRect(120, 40, 160, 24);
    vi.spyOn(symTrigger, "getClientRects").mockReturnValue(Object.assign([], { item: () => null }));
    vi.spyOn(symTrigger, "getBoundingClientRect").mockReturnValue(emptyRect);
    vi.spyOn(fileTrigger, "getClientRects").mockReturnValue(
      Object.assign([fileRect], { item: (index: number) => (index === 0 ? fileRect : null) }),
    );
    vi.spyOn(fileTrigger, "getBoundingClientRect").mockReturnValue(fileRect);

    act(() => {
      toggleChangedSymbolsMenu();
    });

    const menu = await screen.findByTestId("changed-symbols-menu");
    const positioner = menu.parentElement;
    expect(positioner).not.toBeNull();

    // Base UI Positioner positions via Floating UI using the resolved anchor rect.
    // Wait a tick for Floating UI's async positioning pass to commit inline styles.
    await waitFor(() => {
      const transform = positioner!.style.transform;
      // Anchored under fileTrigger (left=120, bottom=64 + sideOffset=4 => 68), never (0, 0).
      expect(transform).not.toBe("");
      expect(transform).not.toBe("translate3d(0px, 0px, 0px)");
      expect(transform).not.toBe("translate(0px, 0px)");
      expect(transform).toContain("120px");
    });
  });
});
