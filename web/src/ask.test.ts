import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { askAbout, runExplain } from "./ask.ts";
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

/** Puts the rows of a file's diff in a panel, as that of the versions `revs`. */
const showRows = (path: string, revs = OLD, panel = "main"): void => {
  const pane = document.createElement("div");
  pane.dataset.panelId = panel;
  const table = document.createElement("table");
  Object.assign(table.dataset, { path, revLeft: revs.left, revRight: revs.right });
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
  it("asks about the selected lines, whichever end was picked first", async () => {
    showRows("src/other.ts", { left: "a", right: "b" });
    showRows("src/widget.ts", { left: "c", right: "d" }, "beside");
    showRows("src/widget.ts");
    const lineSelection = { path: "src/widget.ts", side: "LEFT", anchor: 9, head: 4 } as const;
    const [asked] = await explain({ lineSelection, focusLine: "RIGHT:1" });
    expect(asked).toEqual({
      places: [{ path: "src/widget.ts", left: { from: 4, to: 9 }, revs: OLD }],
    });
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "ask" });
  });

  it("asks about the focused line when none are selected", async () => {
    showRows("src/widget.ts");
    const [asked] = await explain({ focusLine: "RIGHT:12" });
    expect(asked).toEqual({
      places: [{ path: "src/widget.ts", right: { from: 12, to: 12 }, revs: OLD }],
    });
  });

  it("does not take an excerpt's versions for those of the pane it is in", async () => {
    showRows("src/widget.ts", { left: "a", right: "b" });
    document.querySelector("table")!.dataset.diffSlice = "";
    showRows("src/widget.ts");
    const [asked] = await explain({ focusLine: "RIGHT:12" });
    expect(asked).toMatchObject({ places: [{ revs: OLD }] });
  });

  it("asks nothing about lines whose rows are not on screen: which ones they are is not known", async () => {
    showRows("src/other.ts");
    expect(await explain({ focusLine: "RIGHT:12" })).toEqual([]);
    expect(useUi.getState().toast).not.toBeNull();
    expect(useUi.getState().inspector.open).toBe(false);
  });

  it("asks nothing without a line", async () => {
    expect(await explain({ focusLine: null })).toEqual([]);
    expect(useUi.getState().toast).not.toBeNull();
  });

  it("asks nothing, and shows how to set it up, without AI", async () => {
    expect(await explain({ focusLine: "RIGHT:12" }, false)).toEqual([]);
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "ask" });
  });
});

describe("askAbout", () => {
  it("sends the question, and none when there is none", async () => {
    showRows("src/widget.ts");
    await explain({ focusLine: "RIGHT:12" });
    const places = [{ path: "src/widget.ts", left: { from: 1, to: 2 }, right: { from: 1, to: 3 } }];
    askAbout({ places }, "Why?");
    askAbout({ places: [] }, "What is risky here?");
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
