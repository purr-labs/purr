import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { plainQuery } from "@purr/search-query";
import type { DiffResponse } from "@purr/api-types";
import type { QueryClient } from "@tanstack/react-query";

import * as changedSymbols from "./components/ChangedSymbolsMenu.tsx";
import { disposeFindController, findController } from "./lib/findController.ts";
import { selectSearch, selectSearchOpen } from "./lib/searchTabs.ts";
import type { Place } from "./lib/visitList.ts";
import { queryClient } from "./queryClient.ts";
import { goBack, navigateUnreviewed } from "./reviewNavigation.ts";
import { diffKey, searchKey } from "./queries/keys.ts";
import {
  closeSearch,
  openRabbitHole,
  openSearch,
  openTab,
  openTabBackground,
  updateSearch,
  useUi,
} from "./store.ts";
import { bootApp } from "./test/appHarness.tsx";
import {
  fixtureRef,
  makeSearchResponse,
  makeSearchResult,
  resetUi,
  testRef,
} from "./test/fixtures.tsx";

const seedResults = (client: QueryClient): void => {
  client.setQueryData(
    searchKey(fixtureRef, "unbound", {
      query: plainQuery("needle"),
      mode: "diff",
      ctx: 3,
      scope: "head",
      include: "",
      exclude: "",
      hideWhitespace: false,
    }),
    makeSearchResponse([makeSearchResult({ path: "a.ts", line: 1, text: "needle one" })]),
  );
};

/** The diff of a file that only adds `texts`. */
const addedLines = (path: string, texts: readonly string[]): DiffResponse => ({
  revs: { left: "base", right: "head" },
  whitespaceOnly: false,
  files: [
    {
      path,
      displayPath: path,
      oldPath: path,
      oldBlob: "b",
      newBlob: "h",
      status: "modified",
      binary: false,
      additions: texts.length,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: texts.map((text, i) => ({
            type: "add",
            text,
            oldNumber: null,
            newNumber: i + 1,
          })),
        },
      ],
    },
  ],
});

/** Loads the shown diff of a.ts for the find bar, whose pane never shows it: a reveal stays due. */
const loadDiff = (): void => {
  const { scope, context, hideWhitespace } = useUi.getState();
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", scope, "a.ts", context, hideWhitespace),
    addedLines("a.ts", ["needle one", "other"]),
  );
};

const input = (): HTMLInputElement => screen.getByPlaceholderText("Search…");
const modeButton = (): HTMLElement => screen.getByRole("radio", { name: "+ Context" });
const result = (): HTMLElement => document.querySelector<HTMLElement>("[data-search-result-text]")!;
const resultButton = (): HTMLElement => result().closest("button")!;
const codeFind = (): ReturnType<typeof findController> =>
  findController(useUi.getState().panels.active);
const searchOpen = (): boolean => selectSearchOpen(useUi.getState());

/** Presses a key with `target` focused; false when something handled it. */
const press = (target: HTMLElement, key: string, init: KeyboardEventInit = {}): boolean => {
  act(() => target.focus());
  return fireEvent.keyDown(target, { key, ...init });
};
const onDiff = (key: string, init?: KeyboardEventInit): boolean => press(document.body, key, init);

const bootWithResults = async (): Promise<void> => {
  await bootApp(undefined, seedResults);
  act(() => {
    useUi.setState({ path: "a.ts", focusLine: "RIGHT:1", searchMode: "diff" });
    openSearch();
    updateSearch({ query: "needle", include: "" });
  });
  await waitFor(() => expect(result()).not.toBeNull());
};

beforeEach(() => {
  disposeFindController("main");
  resetUi({ pr: null, booted: false, activeCommit: null });
});

describe("the keyboard with search docked", () => {
  it("leaves the diff its shortcuts", async () => {
    await bootWithResults();
    onDiff("c");
    expect(useUi.getState().composer).toMatchObject({ path: "a.ts", side: "RIGHT", line: 1 });
    act(() => useUi.setState({ composer: null }));
    onDiff("f", { metaKey: true });
    expect(codeFind().getSnapshot().open).toBe(true);
    onDiff("j");
    await waitFor(() => expect(useUi.getState().path).toBe("b.ts"));
    expect(searchOpen()).toBe(true);
  });

  it.each([
    ["a result", resultButton],
    ["a mode button", modeButton],
  ])("gives %s no review shortcut", async (_name, target) => {
    await bootWithResults();
    const symbols = vi.spyOn(changedSymbols, "toggleChangedSymbolsMenu").mockReturnValue(true);
    for (const key of ["j", "c", "n", "b", "m", "i", "x"]) {
      expect([key, press(target(), key)]).toEqual([key, true]);
    }
    press(target(), "Enter", { metaKey: true });
    press(target(), "O", { metaKey: true, shiftKey: true });
    expect(symbols).not.toHaveBeenCalled();
    onDiff("O", { metaKey: true, shiftKey: true });
    expect(symbols).toHaveBeenCalledTimes(1);
    symbols.mockRestore();
    const ui = useUi.getState();
    expect(ui.path).toBe("a.ts");
    expect(ui.composer).toBeNull();
    expect(ui.drawerOpen).toBe(false);
  });

  it.each([
    ["the diff", () => document.body],
    ["a result", resultButton],
  ])("opens the palette and Help from %s", async (_name, target) => {
    await bootWithResults();
    press(target(), "k", { metaKey: true });
    expect(useUi.getState().activeModal).toBe("selector");
    act(() => useUi.setState({ activeModal: null }));
    press(target(), "?", { shiftKey: true });
    expect(useUi.getState().activeModal).toBe("help");
  });

  it("goes back to the input on s, from a result and from the diff", async () => {
    await bootWithResults();
    press(resultButton(), "s");
    expect(document.activeElement).toBe(input());
    act(() => input().blur());
    onDiff("s");
    expect(document.activeElement).toBe(input());
    expect(searchOpen()).toBe(true);
  });
});

describe("Escape with search docked", () => {
  it.each([
    ["the input", input],
    ["a mode button", modeButton],
    ["a result", resultButton],
  ])("closes only search from %s", async (_name, target) => {
    await bootWithResults();
    act(() => {
      useUi.setState({
        inspector: { open: true, tab: "inbox" },
        lineSelection: { path: "a.ts", side: "RIGHT", anchor: 1, head: 1 },
      });
      codeFind().open();
    });
    press(target(), "Escape");
    const ui = useUi.getState();
    expect(selectSearch(ui)).toMatchObject({ open: false, query: "needle" });
    expect(ui.lineSelection).not.toBeNull();
    expect(ui.inspector.tab).toBe("inbox");
    expect(codeFind().getSnapshot().open).toBe(true);
  });

  it("from the diff closes the selection, then the find bar, then search", async () => {
    await bootWithResults();
    act(() => {
      useUi.setState({
        inspector: { open: true, tab: "inbox" },
        lineSelection: { path: "a.ts", side: "RIGHT", anchor: 1, head: 1 },
      });
      codeFind().open();
    });
    const layers = (): [boolean, boolean, boolean] => [
      useUi.getState().lineSelection !== null,
      codeFind().getSnapshot().open,
      searchOpen(),
    ];
    act(() => input().blur());
    onDiff("Escape");
    expect(layers()).toEqual([false, true, true]);
    onDiff("Escape");
    expect(layers()).toEqual([false, false, true]);
    onDiff("Escape");
    expect(layers()).toEqual([false, false, false]);
    expect(useUi.getState().inspector.tab).toBe("inbox");
  });

  it("closes a menu of the panel first", async () => {
    await bootWithResults();
    fireEvent.click(screen.getByRole("button", { name: /^Search revision/ }));
    await screen.findByRole("menu");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(searchOpen()).toBe(true);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(searchOpen()).toBe(false);
  });

  it("closes search before the trace it covers, and before the Inspector's tab", async () => {
    await bootWithResults();
    act(() => {
      openRabbitHole({
        commit: "head-oid",
        scope: "head",
        path: "a.ts",
        line: 1,
        column: 0,
        side: "RIGHT",
        surface: "diff",
      });
      openSearch();
      useUi.setState({
        inspector: { open: true, tab: "inbox" },
        noteForm: { side: "RIGHT", line: 1, path: "a.ts", panelId: "rabbit-hole" },
      });
    });
    onDiff("Escape");
    expect(searchOpen()).toBe(false);
    expect(useUi.getState().rabbitHole).not.toBeNull();
    expect(useUi.getState().noteForm).not.toBeNull();
    onDiff("Escape");
    expect(useUi.getState().noteForm).toBeNull();
    onDiff("Escape");
    expect(useUi.getState().rabbitHole).toBeNull();
    expect(useUi.getState().inspector.tab).toBe("inbox");
  });

  it("in a commit tab closes search before the pinned snapshot", async () => {
    await bootApp();
    const blob = { id: "blob-1", kind: "blob" as const, path: "a.ts", dir: null, rev: "c1" };
    act(() => {
      useUi.setState({
        activeCommit: { repoPath: "octo/purr", oid: "c1oid0000000000", tab: "tab-1", blob },
        commitBlobPanelId: blob.id,
      });
      openSearch();
    });
    onDiff("Escape");
    expect(searchOpen()).toBe(false);
    expect(useUi.getState().activeCommit?.blob).toEqual(blob);
    onDiff("Escape");
    expect(useUi.getState().activeCommit?.blob ?? null).toBeNull();
  });
});

describe("search and the app around it", () => {
  it("closes from the toolbar button that opened it", async () => {
    await bootApp();
    const button = within(screen.getByRole("banner")).getByRole("button", { name: "Search" });
    fireEvent.click(button);
    expect(searchOpen()).toBe(true);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    expect(searchOpen()).toBe(false);
  });

  it("opens a result past the code find bar, which stays open and can't move the diff off it", async () => {
    await bootWithResults();
    loadDiff();
    act(() => codeFind().open("missing"));
    act(() => codeFind().typed("other"));
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useUi.getState().focusLine).toBe("RIGHT:1");
    await waitFor(() => expect(codeFind().getSnapshot().current?.line).toBe(2));
    expect(codeFind().getSnapshot().open).toBe(true);
    expect(codeFind().getSnapshot().reveal).toBeNull();
    expect(useUi.getState().focusLine).toBe("RIGHT:1");
  });

  it.each([
    ["the next unreviewed change", (): void => void navigateUnreviewed(1)],
    ["Back", (): void => void goBack()],
  ])("%s ends a reveal the code find bar still owes; its own step doesn't", async (_name, go) => {
    await bootWithResults();
    loadDiff();
    // Back within the same file: only the command itself can end the reveal.
    const start: Place = {
      kind: "file-start",
      scope: "head",
      panelId: "main",
      dir: null,
      path: "a.ts",
    };
    act(() => useUi.setState({ visits: { stack: [start, start], at: 1 } }));
    act(() => codeFind().open("other"));
    act(() => codeFind().next());
    const { id, docId } = codeFind().getSnapshot().reveal!;
    expect(codeFind().isPending(id, docId)).toBe(true);
    act(go);
    expect(codeFind().isPending(id, docId)).toBe(false);
  });

  it("stays open in its tab while the reader visits another", async () => {
    await bootWithResults();
    act(() => {
      openTabBackground(testRef(2));
      useUi.setState({ sessionsMenuOpen: true });
    });
    const rows = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[data-sessions-part="row-main"]')];
      expect(found).toHaveLength(2);
      return found;
    });
    fireEvent.click(rows[1]!);
    await waitFor(() => expect(useUi.getState().pr?.number).toBe(2));
    expect(document.querySelector("[data-search-panel]")).toBeNull();
    act(() => openTab(fixtureRef));
    expect(selectSearch(useUi.getState())).toMatchObject({ open: true, query: "needle" });
    expect(input().value).toBe("needle");
    expect(document.activeElement).not.toBe(input());
    act(() => closeSearch());
  });
});
