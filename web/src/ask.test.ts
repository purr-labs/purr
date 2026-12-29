import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { askAbout, runExplain } from "./ask.ts";
import { filterPaletteCommands } from "./lib/commandPalette.ts";
import { aiProviderKey } from "./queries/keys.ts";
import { queryClient } from "./queryClient.ts";
import { useUi, type UiState } from "./store.ts";
import { CLAUDE, fakeAiServer, openedByPurr, type FakeAiServer } from "./test/aiFixtures.ts";
import { fixtureRef, makeSession, resetUi, seedSession } from "./test/fixtures.tsx";

let server: FakeAiServer;

beforeEach(() => {
  queryClient.clear();
  openedByPurr();
  server = fakeAiServer();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  localStorage.clear();
  queryClient.clear();
});

const OLD = { left: "old-base", right: "old-head" };

/** Puts the row of `line` of a file in a panel, in the diff of the versions `revs`. */
const showRows = (
  path: string,
  revs = OLD,
  { panel = "main", line = "RIGHT:12", excerpt = false } = {},
): void => {
  const pane = document.createElement("div");
  pane.dataset.panelId = panel;
  if (excerpt) pane.dataset.diffSlice = "";
  const table = document.createElement("table");
  Object.assign(table.dataset, { path, revLeft: revs.left, revRight: revs.right });
  table.insertRow().dataset[line.startsWith("LEFT") ? "leftKey" : "rightKey"] = line;
  pane.append(table);
  document.body.append(pane);
};

const explain = async (ui: Partial<UiState>, ready = true): Promise<unknown[]> => {
  const panels = { panels: [{ id: "main", path: "src/widget.ts", dir: null }], active: "main" };
  resetUi({ pr: fixtureRef, scope: "head", path: "src/widget.ts", panels, ...ui });
  seedSession(queryClient, fixtureRef, makeSession({ snapshotId: "snap-1" }));
  if (ready) queryClient.setQueryData(aiProviderKey(), CLAUDE);
  runExplain();
  await vi.waitFor(() => Promise.resolve());
  return server.of("POST", "conversations").map(({ body }) => body.subject);
};

describe("runExplain", () => {
  const LINES = { path: "src/widget.ts", side: "LEFT", anchor: 9, head: 4 } as const;

  it("asks about the selected lines, whichever end was picked first, in their own versions", async () => {
    // What is shown by now is another one.
    showRows("src/widget.ts", { left: "new-base", right: "new-head" });
    const [asked] = await explain({ lineSelection: { ...LINES, revs: OLD }, focusLine: "RIGHT:1" });
    expect(asked).toEqual({
      places: [{ path: "src/widget.ts", left: { from: 4, to: 9 }, revs: OLD }],
    });
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "ask" });
  });

  it("asks nothing about selected lines whose versions are not known", async () => {
    showRows("src/widget.ts");
    expect(await explain({ lineSelection: LINES, focusLine: "RIGHT:12" })).toEqual([]);
    expect(useUi.getState().toast).not.toBeNull();
    expect(useUi.getState().inspector.open).toBe(false);
  });

  it("asks about the focused line when none are selected, as it is on screen", async () => {
    showRows("src/other.ts", { left: "a", right: "b" });
    showRows("src/widget.ts", { left: "c", right: "d" }, { panel: "beside" });
    showRows("src/widget.ts", { left: "e", right: "f" }, { line: "RIGHT:13" });
    showRows("src/widget.ts", { left: "g", right: "h" }, { excerpt: true });
    showRows("src/widget.ts");
    const [asked] = await explain({ focusLine: "RIGHT:12" });
    expect(asked).toEqual({
      places: [{ path: "src/widget.ts", right: { from: 12, to: 12 }, revs: OLD }],
    });
  });

  it("asks nothing about a focused line that is not on screen", async () => {
    showRows("src/widget.ts", OLD, { line: "LEFT:12" });
    expect(await explain({ focusLine: "RIGHT:12" })).toEqual([]);
    expect(useUi.getState().toast).not.toBeNull();
    expect(useUi.getState().inspector.open).toBe(false);
  });

  it("asks nothing without a line", async () => {
    expect(await explain({ focusLine: null })).toEqual([]);
    expect(useUi.getState().toast).not.toBeNull();
  });

  it("asks nothing, and says what to do first, without AI", async () => {
    expect(await explain({ focusLine: "RIGHT:12" }, false)).toEqual([]);
    expect(useUi.getState().toast).toMatchObject({ message: "Set AI up in Settings first" });
    expect(useUi.getState().inspector.open).toBe(false);
  });
});

describe("the palette's command", () => {
  const GATE = {
    activeModal: null,
    drawerOpen: false,
    lightboxOpen: false,
    prReady: true,
    hasPr: true,
    inCommitTab: false,
    activePanelKind: undefined,
  };
  const found = () => filterPaletteCommands("explain", GATE).find(({ id }) => id === "ai.explain");

  it("is there once AI is set up, and asks", async () => {
    showRows("src/widget.ts");
    await explain({ focusLine: "RIGHT:12" }, false);
    expect(found()).toBeUndefined();
    queryClient.setQueryData(aiProviderKey(), CLAUDE);
    expect(found()?.title).toBe("Explain selected lines with AI");
    expect(found()?.chordsText()).toEqual([]);
    void found()?.run();
    await vi.waitFor(() => expect(server.of("POST", "conversations")).toHaveLength(1));
    useUi.setState({ focusLine: null });
    void found()?.run();
    expect(useUi.getState().toast?.message).toBe("Click a line first");
  });
});

describe("askAbout", () => {
  it("sends the question, and none when there is none", async () => {
    showRows("src/widget.ts");
    await explain({ focusLine: "RIGHT:12" });
    const places = [{ path: "src/widget.ts", left: { from: 1, to: 2 }, right: { from: 1, to: 3 } }];
    await askAbout({ places }, "Why?");
    await askAbout({ places: [] }, "What is risky here?");
    await vi.waitFor(() => expect(server.of("POST", "conversations")).toHaveLength(3));
    expect(
      server.of("POST", "conversations").map(({ body }) => [body.subject, body.question]),
    ).toEqual([
      [expect.anything(), undefined],
      [{ places }, "Why?"],
      [{ places: [] }, "What is risky here?"],
    ]);
  });
});
