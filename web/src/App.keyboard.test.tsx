import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { resetUi, fixtureRef } from "./test/fixtures.tsx";
import { bootApp } from "./test/appHarness.tsx";
import { useUi } from "./store.ts";
import { symbolsKey } from "./queries.ts";
import { findController, disposeFindController } from "./lib/findController.ts";

describe("App find keyboard bindings", () => {
  beforeEach(() => {
    disposeFindController("main");
    resetUi({ pr: null, booted: false, activeCommit: null });
  });

  it("⌘F opens the active panel's bar", async () => {
    await bootApp();
    const pid = useUi.getState().panels.active;
    expect(pid).toBeDefined();
    expect(findController(pid).getSnapshot().open).toBe(false);

    const ev = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    document.dispatchEvent(ev);

    expect(ev.defaultPrevented).toBe(true);
    expect(findController(pid).getSnapshot().open).toBe(true);
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "Find in pane" })).toBeDefined();
    });
  });

  it("⌘F with the search sheet open, with activeModal set, or in a commit tab: no bar opens, and defaultPrevented stays false", async () => {
    await bootApp();
    const pid = useUi.getState().panels.active;

    // 1. With search sheet open
    act(() => {
      useUi.setState({ searchPanelOpen: true });
    });
    const evSearch = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    document.dispatchEvent(evSearch);
    expect(evSearch.defaultPrevented).toBe(false);
    expect(findController(pid).getSnapshot().open).toBe(false);

    // Reset search panel
    act(() => {
      useUi.setState({ searchPanelOpen: false });
    });

    // 2. With activeModal set (e.g. selector)
    act(() => {
      useUi.setState({ activeModal: "selector" });
    });
    const evModal = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    document.dispatchEvent(evModal);
    expect(evModal.defaultPrevented).toBe(false);
    expect(findController(pid).getSnapshot().open).toBe(false);

    // Reset active modal
    act(() => {
      useUi.setState({ activeModal: null });
    });

    // 3. In a commit tab
    act(() => {
      useUi.setState({
        activeCommit: { owner: "octo", repo: "purr", oid: "c1oid0000000000", tab: "tab-1" },
      });
    });
    const evCommit = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    document.dispatchEvent(evCommit);
    expect(evCommit.defaultPrevented).toBe(false);
    expect(findController(pid).getSnapshot().open).toBe(false);

    // Reset commit tab
    act(() => {
      useUi.setState({ activeCommit: null });
    });
  });

  it("⌘G steps only while the bar is open", async () => {
    await bootApp();
    const pid = useUi.getState().panels.active;
    const c = findController(pid);
    const nextSpy = vi.spyOn(c, "next");
    const prevSpy = vi.spyOn(c, "prev");
    expect(c.getSnapshot().open).toBe(false);

    // With bar closed: ⌘G is ignored, defaultPrevented stays false, step is NOT called
    const evClosed = new KeyboardEvent("keydown", { key: "g", metaKey: true, cancelable: true });
    document.dispatchEvent(evClosed);
    expect(evClosed.defaultPrevented).toBe(false);
    expect(nextSpy).not.toHaveBeenCalled();

    // Open bar
    const evOpen = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    document.dispatchEvent(evOpen);
    expect(c.getSnapshot().open).toBe(true);

    // With bar open: ⌘G is handled, calls next(), defaultPrevented is true
    const evNext = new KeyboardEvent("keydown", { key: "g", metaKey: true, cancelable: true });
    document.dispatchEvent(evNext);
    expect(evNext.defaultPrevented).toBe(true);
    expect(nextSpy).toHaveBeenCalledTimes(1);

    // With bar open: ⌘⇧G (Shift+⌘G) is handled, calls prev(), defaultPrevented is true
    const evPrev = new KeyboardEvent("keydown", {
      key: "g",
      metaKey: true,
      shiftKey: true,
      cancelable: true,
    });
    document.dispatchEvent(evPrev);
    expect(evPrev.defaultPrevented).toBe(true);
    expect(prevSpy).toHaveBeenCalledTimes(1);
  });

  it("⌘F from inside the find input refocuses rather than toggling closed", async () => {
    await bootApp();
    const pid = useUi.getState().panels.active;
    const c = findController(pid);

    // Open the bar
    const evOpen = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    document.dispatchEvent(evOpen);
    expect(c.getSnapshot().open).toBe(true);

    const input = await screen.findByRole("textbox", { name: "Find in pane" });
    input.focus();
    expect(document.activeElement).toBe(input);

    const selectBefore = c.getSnapshot().selectSeq;

    // Fire ⌘F from inside the input
    fireEvent.keyDown(input, { key: "f", metaKey: true });

    // The bar remains open
    expect(c.getSnapshot().open).toBe(true);
    // selectSeq was incremented (refocused)
    expect(c.getSnapshot().selectSeq).toBe(selectBefore + 1);
    expect(document.activeElement).toBe(input);
  });

  it("⌘F with selection in diff code cell prefills the query", async () => {
    await bootApp();
    const pid = useUi.getState().panels.active;

    const diffRoot = document.querySelector(`[data-panel-id="${pid}"] [data-diff-root]`);
    expect(diffRoot).not.toBeNull();

    // Create a code cell inside diffRoot with selected text
    const table = document.createElement("table");
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.className = "code";
    td.setAttribute("data-code-cell", "");
    const textNode = document.createTextNode("selectedQueryText");
    td.appendChild(textNode);
    tr.appendChild(td);
    table.appendChild(tr);
    diffRoot?.appendChild(table);

    // Mock window.getSelection()
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- minimal Selection test double
    const mockSel = {
      anchorNode: textNode,
      focusNode: textNode,
      isCollapsed: false,
      toString: () => "selectedQueryText",
    } as unknown as Selection;
    const getSelectionSpy = vi.spyOn(window, "getSelection").mockReturnValue(mockSel);

    try {
      const ev = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
      document.dispatchEvent(ev);

      expect(ev.defaultPrevented).toBe(true);
      expect(findController(pid).getSnapshot().open).toBe(true);
      expect(findController(pid).getSnapshot().query).toBe("selectedQueryText");
    } finally {
      getSelectionSpy.mockRestore();
      table.remove();
    }
  });
});

const seedChangedSymbols = (c: QueryClient): void => {
  c.setQueryData(symbolsKey(fixtureRef, "unbound", "head", "a.ts", "shown"), {
    oldOutline: null,
    newOutline: {
      blob: "b1",
      language: "typescript",
      symbols: [
        {
          id: "1:function:run",
          kind: "function",
          name: "run",
          startLine: 1,
          endLine: 5,
          headerEndLine: 1,
          children: [],
        },
      ],
    },
    changed: [
      {
        path: [{ kind: "function", name: "run", side: "RIGHT", startLine: 1 }],
        status: "added",
        additions: 5,
        deletions: 0,
        changedOld: [],
        changedNew: [[1, 5]],
      },
    ],
    formattingOnlyRuns: [],
  });
};

describe("App changed-symbols shortcut (⇧⌘O)", () => {
  beforeEach(() => {
    resetUi({ pr: null, booted: false, activeCommit: null });
  });

  it("⇧⌘O opens the changed-symbols menu and closes it when pressed again from inside the filter input", async () => {
    await bootApp(undefined, seedChangedSymbols);
    expect(screen.queryByTestId("changed-symbols-menu")).toBeNull();

    const evOpen = new KeyboardEvent("keydown", {
      key: "O",
      metaKey: true,
      shiftKey: true,
      cancelable: true,
    });
    document.dispatchEvent(evOpen);
    expect(evOpen.defaultPrevented).toBe(true);
    expect(await screen.findByTestId("changed-symbols-menu")).toBeTruthy();

    const filterInput = screen.getByPlaceholderText("Filter symbols…");
    filterInput.focus();
    const evClose = new KeyboardEvent("keydown", {
      key: "O",
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    filterInput.dispatchEvent(evClose);
    expect(evClose.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(screen.queryByTestId("changed-symbols-menu")).toBeNull();
    });
  });

  it("⇧⌘O does not open when searchPanelOpen, activeModal, or an unrelated text input has focus", async () => {
    await bootApp(undefined, seedChangedSymbols);

    // 1. With searchPanelOpen
    act(() => {
      useUi.setState({ searchPanelOpen: true });
    });
    const evSearch = new KeyboardEvent("keydown", {
      key: "O",
      metaKey: true,
      shiftKey: true,
      cancelable: true,
    });
    document.dispatchEvent(evSearch);
    expect(evSearch.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("changed-symbols-menu")).toBeNull();

    act(() => {
      useUi.setState({ searchPanelOpen: false, activeModal: "selector" });
    });

    // 2. With activeModal set
    const evModal = new KeyboardEvent("keydown", {
      key: "O",
      metaKey: true,
      shiftKey: true,
      cancelable: true,
    });
    document.dispatchEvent(evModal);
    expect(evModal.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("changed-symbols-menu")).toBeNull();

    act(() => {
      useUi.setState({ activeModal: null });
    });

    // 3. When typing in an unrelated input (#file-filter)
    const fileFilter = document.getElementById("file-filter")!;
    fileFilter.focus();
    const evTyping = new KeyboardEvent("keydown", {
      key: "O",
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    fileFilter.dispatchEvent(evTyping);
    expect(evTyping.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("changed-symbols-menu")).toBeNull();
  });
});
