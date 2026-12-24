import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import { act, configure, fireEvent, screen, waitFor } from "@testing-library/react";
import { resetUi, fixtureRef, makeComment, makeReview, makeThread } from "./test/fixtures.tsx";
import { bootApp } from "./test/appHarness.tsx";
import { COMMIT_MAIN_PANEL_ID, registerFindSurface } from "./lib/findSources.ts";
import {
  buildShortcutGateSnapshot,
  closeSearch,
  openSearch,
  setInspectorTab,
  useUi,
} from "./store.ts";
import { selectSearchOpen } from "./lib/searchTabs.ts";
import { reviewKey, symbolsKey } from "./queries.ts";
import { findController, disposeFindController } from "./lib/findController.ts";
import { PALETTE_COMMANDS } from "./lib/commandPalette.ts";
import { conversationFind } from "./lib/conversationFind.ts";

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

  it("⌘F with the search sheet open, with activeModal set, no bar opens; commit tabs open their own bar", async () => {
    await bootApp();
    const pid = useUi.getState().panels.active;

    // 1. With search sheet open
    act(() => {
      openSearch();
    });
    const evSearch = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    document.dispatchEvent(evSearch);
    expect(evSearch.defaultPrevented).toBe(false);
    expect(findController(pid).getSnapshot().open).toBe(false);

    // Reset search panel
    act(() => {
      closeSearch();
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
        activeCommit: { repoPath: "octo/purr", oid: "c1oid0000000000", tab: "tab-1" },
      });
    });
    const evCommit = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    document.dispatchEvent(evCommit);
    expect(evCommit.defaultPrevented).toBe(true);
    expect(findController(COMMIT_MAIN_PANEL_ID).getSnapshot().open).toBe(true);
    const c = findController(COMMIT_MAIN_PANEL_ID);
    const next = vi.spyOn(c, "next");
    const prev = vi.spyOn(c, "prev");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "g", metaKey: true }));
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "g", metaKey: true, shiftKey: true }),
    );
    expect(next).toHaveBeenCalledOnce();
    expect(prev).toHaveBeenCalledOnce();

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

  it.each(["blob", "commit"] as const)(
    "⌘F prefills from a %s surface and routes next/previous",
    async (kind) => {
      await bootApp();
      const pid = kind === "commit" ? COMMIT_MAIN_PANEL_ID : useUi.getState().panels.active;
      if (kind === "commit") {
        act(() =>
          useUi.setState({
            activeCommit: { repoPath: "octo/purr", oid: "abc", tab: "commit" },
          }),
        );
      } else {
        act(() =>
          useUi.setState({
            panels: {
              ...useUi.getState().panels,
              panels: useUi
                .getState()
                .panels.panels.map((p) => (p.id === pid ? { ...p, kind: "blob", rev: "abc" } : p)),
            },
          }),
        );
      }
      const off = registerFindSurface(pid, {
        docId: () => kind,
        activePath: () => "file.ts",
        readSources: () => ({ view: "unified", files: [] }),
      });
      const root = document.createElement("div");
      root.setAttribute("data-find-root", "");
      root.setAttribute("data-panel-id", pid);
      root.innerHTML =
        "<table><tbody><tr><td data-code-cell>selectedNeedle</td></tr></tbody></table>";
      document.body.prepend(root);
      const text = root.querySelector("td")!.firstChild!;
      const range = document.createRange();
      range.selectNodeContents(text);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      try {
        const ev = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
        document.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(true);
        const controller = findController(pid);
        expect(controller.getSnapshot().query).toBe("selectedNeedle");
        const next = vi.spyOn(controller, "next");
        const prev = vi.spyOn(controller, "prev");
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "g", metaKey: true }));
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "g", metaKey: true, shiftKey: true }),
        );
        expect(next).toHaveBeenCalledOnce();
        expect(prev).toHaveBeenCalledOnce();
      } finally {
        window.getSelection()!.removeAllRanges();
        root.remove();
        off();
      }
    },
  );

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

describe("Find in the conversation, beside the code's", () => {
  const command = PALETTE_COMMANDS.find(({ id }) => id === "conversation.find")!;
  const input = (): HTMLElement => screen.getByRole("textbox", { name: "Find in conversation" });
  const codeFindOpen = (): boolean =>
    findController(useUi.getState().panels.active).getSnapshot().open;

  beforeEach(() => {
    disposeFindController("main");
    resetUi({ pr: null, booted: false, activeCommit: null });
  });

  it.each([false, true])(
    "its command shows the Conversation tab, then the bar with the focus (StrictMode: %s)",
    async (strict) => {
      configure({ reactStrictMode: strict });
      try {
        await bootApp();
        act(() => setInspectorTab("inbox"));
        expect(document.querySelector("[data-conversation-pane]")).toBeNull();
        expect(command.title).toBe("Find in conversation");
        act(() => void command.run());
        expect(useUi.getState().inspector).toEqual({ open: true, tab: "convo" });
        expect(document.activeElement).toBe(input());
      } finally {
        configure({ reactStrictMode: false });
      }
    },
  );

  it("its command opens a closed Inspector", async () => {
    await bootApp();
    act(() =>
      useUi.setState({ inspector: { open: false, tab: "convo" }, conversationOpen: false }),
    );
    expect(document.querySelector("[data-conversation-pane]")).toBeNull();
    act(() => void command.run());
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "convo" });
    expect(document.activeElement).toBe(input());
  });

  it("its button sits beside the Inspector's tabs while the Conversation is shown", async () => {
    await bootApp();
    act(() => setInspectorTab("inbox"));
    expect(screen.queryByRole("button", { name: "Find in conversation" })).toBeNull();
    act(() => setInspectorTab("convo"));
    const button = screen.getByRole("button", { name: "Find in conversation" });
    fireEvent.mouseEnter(button);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Find in conversation");
    fireEvent.click(button);
    expect(document.activeElement).toBe(input());
    act(() => setInspectorTab("notes"));
    expect(conversationFind.getSnapshot().open).toBe(false);
  });

  it("its command needs a PR on screen", async () => {
    await bootApp();
    const gate = buildShortcutGateSnapshot(useUi.getState(), { prReady: true, signedOut: false });
    expect(command.available(gate)).toBe(true);
    expect(command.available({ ...gate, inCommitTab: true })).toBe(false);
  });

  it("⌘F finds in the code, from the conversation and from its find bar too", async () => {
    await bootApp();
    act(() => setInspectorTab("convo"));
    const pane = document.querySelector<HTMLElement>("[data-conversation-pane]")!;
    act(() => pane.focus());
    fireEvent.keyDown(pane, { key: "f", metaKey: true });
    expect(codeFindOpen()).toBe(true);
    expect(conversationFind.getSnapshot().open).toBe(false);

    act(() => findController(useUi.getState().panels.active).close());
    act(() => void command.run());
    fireEvent.keyDown(input(), { key: "f", metaKey: true });
    expect(codeFindOpen()).toBe(true);
    // Only opening: the code's next match is not this bar's.
    const next = vi.spyOn(findController(useUi.getState().panels.active), "next");
    fireEvent.keyDown(input(), { key: "g", metaKey: true });
    expect(next).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Find in pane" }));
  });

  it("Escape in its bar leaves the Inspector and the code find bar open", async () => {
    await bootApp();
    act(() => void command.run());
    fireEvent.keyDown(document.body, { key: "f", metaKey: true });
    expect(codeFindOpen()).toBe(true);
    act(() => input().focus());
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(conversationFind.getSnapshot().open).toBe(false);
    expect(codeFindOpen()).toBe(true);
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "convo" });
  });
});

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

  it("⇧⌘O does not open when search, activeModal, or an unrelated text input has focus", async () => {
    await bootApp(undefined, seedChangedSymbols);

    // 1. With search open
    act(() => {
      openSearch();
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
      closeSearch();
      useUi.setState({ activeModal: "selector" });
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

  it("commit tab handles s/v while blocking PR-only shortcuts like ⇧⌘O", async () => {
    await bootApp(undefined, seedChangedSymbols);
    act(() => {
      useUi.setState({
        activeCommit: {
          repoPath: "octo/purr",
          oid: "abcdef1234567890abcdef1234567890abcdef12",
          tab: "commit-1",
        },
      });
    });

    // ⇧⌘O does not open PR changed-symbols menu while in a commit tab
    const evSymbols = new KeyboardEvent("keydown", {
      key: "O",
      metaKey: true,
      shiftKey: true,
      cancelable: true,
    });
    document.dispatchEvent(evSymbols);
    expect(evSymbols.defaultPrevented).toBe(false);

    // `s` opens SearchPanel in commit tab even when pr is null
    act(() => {
      useUi.setState({ pr: null });
    });
    const evS = new KeyboardEvent("keydown", { key: "s", cancelable: true });
    document.dispatchEvent(evS);
    expect(evS.defaultPrevented).toBe(true);
    expect(selectSearchOpen(useUi.getState())).toBe(true);

    // Close SearchPanel, open commit FindBar via ⌘F, then peel FindBar via Escape
    act(() => {
      closeSearch();
    });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true }));
    expect(findController(COMMIT_MAIN_PANEL_ID).getSnapshot().open).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(findController(COMMIT_MAIN_PANEL_ID).getSnapshot().open).toBe(false);
  });
});

describe("Keyboard gating, Escape peeling, and Inbox Undo", () => {
  beforeEach(() => {
    resetUi({ pr: null, booted: false, activeCommit: null });
  });

  it("while search is open, j and ⌘K are blocked, and the palette command keeps it open", async () => {
    await bootApp();
    const runSearchCommand = (): void =>
      act(() => void PALETTE_COMMANDS.find((command) => command.id === "pr.search")!.run());
    runSearchCommand();
    runSearchCommand();
    expect(selectSearchOpen(useUi.getState())).toBe(true);

    const path = useUi.getState().path;
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(useUi.getState().path).toBe(path);
    expect(useUi.getState().activeModal).toBeNull();

    act(() => closeSearch());
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");
  });

  it("blocks single-key workspace bindings when Settings, Help, ReviewBar, Search, Lightbox, or CommitViewer is active", async () => {
    await bootApp();
    useUi.setState({ scope: "head", path: "a.ts" });

    for (const overlay of [
      { activeModal: "settings" as const },
      { activeModal: "help" as const },
      { drawerOpen: true },
      "search" as const,
      { sessionsMenuOpen: true },
      { lightboxImage: { url: "https://example.com/a.png" } },
    ]) {
      act(() => {
        useUi.setState({
          activeModal: null,
          drawerOpen: false,
          sessionsMenuOpen: false,
          lightboxImage: null,
          ...(overlay === "search" ? {} : overlay),
        });
        if (overlay === "search") openSearch();
        else closeSearch();
      });
      expect(selectSearchOpen(useUi.getState())).toBe(overlay === "search");
      const beforePath = useUi.getState().path;
      const beforeBlame = useUi.getState().blameGutterOpen;
      const evMove = new KeyboardEvent("keydown", { key: "j", cancelable: true });
      const evBlame = new KeyboardEvent("keydown", { key: "b", cancelable: true });
      document.dispatchEvent(evMove);
      document.dispatchEvent(evBlame);
      expect(evMove.defaultPrevented).toBe(false);
      expect(evBlame.defaultPrevented).toBe(false);
      expect(useUi.getState().path).toBe(beforePath);
      expect(useUi.getState().blameGutterOpen).toBe(beforeBlame);
    }

    // In a CommitViewer tab (`activeCommit !== null`), `v` and `j` operate on the
    // commit view without mutating the hidden PR's `path`, while PR-only review
    // shortcuts (`r`, `i`) are blocked.
    act(() => {
      useUi.setState({
        activeModal: null,
        drawerOpen: false,
        sessionsMenuOpen: false,
        lightboxImage: null,
        activeCommit: {
          repoPath: "octo/purr",
          oid: "deadbeef1234567890",
          tab: "commit-1",
        },
      });
    });
    const evCommitMove = new KeyboardEvent("keydown", { key: "j", cancelable: true });
    document.dispatchEvent(evCommitMove);
    expect(evCommitMove.defaultPrevented).toBe(true);
    expect(useUi.getState().path).toBe("a.ts");

    const evCommitReview = new KeyboardEvent("keydown", { key: "r", cancelable: true });
    const evCommitInbox = new KeyboardEvent("keydown", { key: "i", cancelable: true });
    document.dispatchEvent(evCommitReview);
    document.dispatchEvent(evCommitInbox);
    expect(evCommitReview.defaultPrevented).toBe(false);
    expect(evCommitInbox.defaultPrevented).toBe(false);

    const beforeView = useUi.getState().view;
    const evCommitView = new KeyboardEvent("keydown", { key: "v", cancelable: true });
    document.dispatchEvent(evCommitView);
    expect(evCommitView.defaultPrevented).toBe(true);
    expect(useUi.getState().view).not.toBe(beforeView);
  });

  it("peels diff lineSelection on Escape before switching the Inspector off Inbox", async () => {
    await bootApp();
    act(() => {
      useUi.setState({
        inspector: { open: true, tab: "inbox" },
        inboxOpen: true,
        lineSelection: { path: "a.ts", side: "RIGHT", anchor: 1, head: 3 },
      });
    });

    // 1st Escape clears lineSelection while keeping the Inbox tab open
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(useUi.getState().lineSelection).toBeNull();
    expect(useUi.getState().inspector.tab).toBe("inbox");
    expect(useUi.getState().inboxOpen).toBe(true);

    // 2nd Escape returns the Inspector from Inbox to Conversation
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(useUi.getState().inspector.tab).toBe("convo");
    expect(useUi.getState().inboxOpen).toBe(false);
  });

  it("clicks the header Keyboard shortcuts (?) button to open Help", async () => {
    await bootApp();
    const helpBtn = screen.getByRole("button", { name: "Keyboard shortcuts" });
    helpBtn.click();
    await waitFor(() => {
      expect(useUi.getState().activeModal).toBe("help");
    });
  });

  it("pressing `e` in Inbox shows 'Thread resolved' immediately, and pressing `u` undoes it", async () => {
    const thread1 = makeThread({
      id: "T_1",
      path: "a.ts",
      line: 1,
      originalLine: 1,
      comments: [makeComment({ id: "C_1", author: "alice", body: "nit one" })],
    });
    const thread2 = makeThread({
      id: "T_2",
      path: "a.ts",
      line: 2,
      originalLine: 2,
      comments: [makeComment({ id: "C_2", author: "bob", body: "nit two" })],
    });

    let releaseResolve!: () => void;
    const resolveHeld = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const seenUrls: string[] = [];

    await bootApp(undefined, (client) => {
      client.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [thread1, thread2] }));
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review/resolve")) {
          seenUrls.push(url);
          return resolveHeld.then(
            () =>
              new Response(
                JSON.stringify(
                  makeReview({ threads: [{ ...thread1, isResolved: true }, thread2] }),
                ),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
          );
        }
        if (url.includes("/review/unresolve")) {
          seenUrls.push(url);
          return Promise.resolve(
            new Response(JSON.stringify(makeReview({ threads: [thread1, thread2] })), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (url.includes("/diff")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ revs: { left: "b", right: "h" }, whitespaceOnly: false, files: [] }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }
        if (url.includes("/linemap") || url.includes("/line-map")) {
          return Promise.resolve(
            new Response(JSON.stringify({ status: "same" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (url.includes("/review")) {
          return Promise.resolve(
            new Response(JSON.stringify(makeReview({ threads: [thread1, thread2] })), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({}), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );

    try {
      // Open Inbox via `i`
      fireEvent.keyDown(document.body, { key: "i" });
      const panel = await waitFor(() => {
        const el = document.querySelector<HTMLElement>("[data-inbox-panel]");
        expect(el).not.toBeNull();
        return el!;
      });
      act(() => {
        useUi.setState({ inboxCursor: "T_1" });
      });

      // Press `e` to resolve T_1 while /review/resolve is held open
      fireEvent.keyDown(panel, { key: "e" });

      // 1. "Thread resolved" snackbar appears synchronously (0ms) before /review/resolve finishes!
      expect(useUi.getState().toast?.message).toBe("Thread resolved");
      expect(useUi.getState().toast?.action?.label).toBe("Undo");
      expect(useUi.getState().inboxCursor).toBe("T_2");

      // 2. Press `u` right inside the Inbox panel while /review/resolve is still in flight!
      fireEvent.keyDown(panel, { key: "u" });
      expect(useUi.getState().inboxCursor).toBe("T_1");

      // 3. Release /review/resolve -> /review/unresolve chains right after it, NEVER hitting /review/undo
      releaseResolve();
      await waitFor(() => {
        expect(seenUrls.some((u) => u.includes("/review/unresolve"))).toBe(true);
      });
      expect(seenUrls.some((u) => u.includes("/review/undo"))).toBe(false);
      await waitFor(() => {
        expect(useUi.getState().toast?.message).toBe("Undone: thread resolved");
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
