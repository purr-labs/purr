// What names a file All changes no longer has: the path it had, never the key it goes by.

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangedSinceReviewEntry, RemovalItem, SessionPayload } from "@purr/api-types";

import * as actions from "../actions.ts";
import { fileFilter } from "../lib/files.ts";
import { goneKey } from "../lib/gonePath.ts";
import { selectSearch } from "../lib/searchTabs.ts";
import { queryClient } from "../queryClient.ts";
import {
  openFileComposer,
  openNoteForm,
  openSearch,
  openSearchSheet,
  openSinceNotice,
  useUi,
} from "../store.ts";
import {
  fixtureRef,
  makeFile,
  makeSession,
  renderWithData,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { ChangedSinceNotice } from "./ChangedSinceNotice.tsx";
import { CopyFileMenu } from "./CopyFileMenu.tsx";
import { openComposer } from "./DiffPane.tsx";
import { FilePane } from "./FilePane.tsx";
import { FindBar } from "./FindBar.tsx";
import { FolderDiff } from "./FolderDiff.tsx";
import { JumpBar } from "./JumpBar.tsx";
import { SinceMarker } from "./SinceMarker.tsx";

const PATH = "src/legacy.ts";

const item = (id: string): RemovalItem => ({
  id,
  version: `${id}-v`,
  kind: "removed",
  count: 2,
  left: 2,
  done: [],
  firstLine: id,
  placements: [
    {
      key: "RIGHT:1",
      above: null,
      headLine: 1,
      owner: null,
      look: [],
      onChanged: false,
      done: [],
      left: 2,
    },
  ],
});

const gone = (fileId: string): ChangedSinceReviewEntry => ({
  fileId,
  path: PATH,
  headPath: null,
  status: "removed",
  lines: 2,
  groups: [],
  items: [item(`in ${fileId}`)],
});

/** Two files that had one path, one after the other: both are gone. */
const FIRST = gone("base:src/legacy.ts");
const SECOND = gone("added:src/legacy.ts@c1");
const KEY = goneKey(FIRST);

const sessionWith = (...entries: ChangedSinceReviewEntry[]): SessionPayload => {
  const base = makeSession();
  return makeSession({
    headFiles: [makeFile("src/a.ts"), makeFile("README.md")],
    summary: { ...base.summary, changedSinceReview: entries },
  });
};

/** All that is said on the page: its text, and what is read out or shown on hover. */
const said = (): string =>
  [
    document.body.textContent,
    ...[...document.querySelectorAll("[aria-label], [title]")].map(
      (element) => `${element.getAttribute("aria-label")} ${element.getAttribute("title")}`,
    ),
  ].join("\n");

const tooltipOf = (element: Element): string | null => {
  fireEvent.focus(element);
  const text = screen.getByRole("tooltip").textContent;
  fireEvent.blur(element);
  return text;
};

beforeEach(() => {
  resetUi({ scope: "head", path: "src/a.ts" });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
});
afterEach(() => {
  expect(said()).not.toContain("gone/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  queryClient.clear();
});

describe("a file All changes no longer has", () => {
  it.each([
    ["the tree", { treeView: true }, "legacy.ts"],
    ["folders", { treeView: false, groupByDirectory: true }, "legacy.ts"],
    ["a flat list", { treeView: false, groupByDirectory: false }, PATH],
  ])("is listed by the name it had in %s", (_, ui, name) => {
    resetUi({ scope: "head", path: "src/a.ts", ...ui });
    renderWithData(<FilePane />, { session: sessionWith(FIRST) });
    const row = [...document.querySelectorAll("[data-file-row]")].find((each) =>
      each.textContent.includes("legacy.ts"),
    )!;
    expect(row.querySelector("[data-file-name]")!.textContent).toBe(name);
    expect(tooltipOf(row)).toBe(
      `${PATH} — All changes no longer has this file; lines you reviewed in it are gone`,
    );
    fireEvent.contextMenu(row);
    const menu = screen.getByRole("menu", { name: `Actions for ${PATH}` });
    // There is no review of it to reset, only what is left to look at.
    expect(within(menu).getByRole("menuitem").getAttribute("aria-disabled")).toBe("true");
  });

  it("is found by that name, which the list marks", () => {
    resetUi({ scope: "head", path: "src/a.ts", filter: fileFilter("legacy") });
    renderWithData(<FilePane />, { session: sessionWith(FIRST) });
    expect(document.querySelectorAll("[data-file-row]")).toHaveLength(1);
    expect(document.querySelector("[data-file-row] mark")?.textContent).toBe("legacy");
  });

  it("is not found by the key it goes by", () => {
    resetUi({ scope: "head", path: "src/a.ts", filter: fileFilter("gone") });
    renderWithData(<FilePane />, { session: sessionWith(FIRST) });
    expect(document.querySelectorAll("[data-file-row]")).toHaveLength(0);
    expect(said()).toContain("no files match");
  });

  it("is named by the bar above it, which reviews it and offers no comment", async () => {
    resetUi({ scope: "head", path: KEY });
    const check = vi.spyOn(actions, "setReviewed").mockResolvedValue(undefined);
    renderWithData(<JumpBar />, { session: sessionWith(FIRST) });
    expect(document.querySelector("[data-folder-label]")!.textContent).toBe("src");
    const file = screen.getByRole("button", { name: "File" });
    expect(file.textContent).toBe("legacy.ts");
    expect(file.getAttribute("title")).toBe(PATH);
    expect(screen.queryByRole("button", { name: "Add file comment" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Reviewed" }));
    expect(check).toHaveBeenCalledWith(KEY, true, { advance: true });
    fireEvent.click(file);
    const listed = await screen.findAllByRole("menuitem");
    expect(listed.map(({ textContent }) => textContent)).toContain(`legacy.ts${PATH}`);
  });

  it("heads its section by that name, with no comment button", () => {
    const session = sessionWith(FIRST);
    resetUi({ scope: "head", dir: "src", path: "src/a.ts" });
    seedSession(queryClient, fixtureRef, session);
    renderWithData(<FolderDiff dir="src" active />, { session, client: queryClient });
    const titles = [...document.querySelectorAll("[data-section-path-title]")];
    expect(titles.map(({ textContent }) => textContent)).toEqual(["src/a.ts", PATH]);
    const head = titles[1]!.closest("header")!;
    expect(within(head).getByRole("button", { name: `Collapse ${PATH}` })).toBeTruthy();
    expect(within(head).queryByRole("button", { name: /comment/ })).toBeNull();
    expect(within(head).getByRole("checkbox", { name: "Reviewed" })).toBeTruthy();
  });

  it.each([
    ["comment", () => openComposer("RIGHT", 1, KEY)],
    ["file comment", () => openFileComposer(KEY)],
    ["note", () => openNoteForm("RIGHT", 1, KEY)],
    ["note on the open file", () => openNoteForm("RIGHT", 1)],
  ])("takes no %s, and says so", (_, write) => {
    resetUi({ scope: "head", path: KEY });
    act(write);
    expect(useUi.getState()).toMatchObject({ composer: null, noteForm: null });
    expect(useUi.getState().toast?.message).toBe(
      "Comments and notes can't go here: All changes no longer has this file",
    );
  });

  it("offers its path to copy, and no version of it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "navigator",
      Object.assign(Object.create(navigator), { clipboard: { writeText } }),
    );
    const file = makeFile(KEY, { status: "removed" });
    renderWithData(<CopyFileMenu file={file} path={KEY} />, { session: sessionWith(FIRST) });
    fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map(({ textContent }) => textContent)).toEqual(["Copy path"]);
    fireEvent.click(items[0]!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PATH));
  });

  it("offers no history: its path can be another file's now", () => {
    resetUi({ scope: "head", path: KEY });
    renderWithData(<JumpBar />, { session: sessionWith(FIRST) });
    expect(screen.queryByRole("button", { name: "History" })).toBeNull();
    expect(screen.getByRole("button", { name: "File" })).toBeTruthy();
  });

  it.each([
    ["hidden", { showRemoved: false }, [FIRST]],
    ["reviewed", {}, []],
  ])("offers no check once its lines are %s", async (_, ui, entries) => {
    resetUi({ scope: "head", path: KEY });
    useUi.setState(ui);
    renderWithData(<JumpBar />, { session: sessionWith(...entries) });
    expect(screen.queryByRole("checkbox", { name: "Reviewed" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    await screen.findByRole("menuitemcheckbox", { name: "Wrap long lines" });
    expect(screen.queryByRole("menuitemcheckbox", { name: "Reviewed" })).toBeNull();
  });

  describe("in the folder it was in", () => {
    beforeEach(() => {
      seedSession(queryClient, fixtureRef, sessionWith(FIRST));
      resetUi({ scope: "head", path: KEY });
    });

    it("opens that folder's view", () => {
      actions.toggleFolderView();
      expect(useUi.getState()).toMatchObject({ dir: "src", path: KEY });
    });

    it("is picked without leaving it", () => {
      actions.openFolderView("src");
      actions.selectFile("src/a.ts");
      actions.selectFile(KEY);
      expect(useUi.getState()).toMatchObject({ dir: "src", path: KEY });
      actions.selectFile("src/a.ts");
      actions.pickFile(KEY);
      expect(useUi.getState().dir).toBe("src");
    });
  });

  it("is no place to search in", () => {
    seedSession(queryClient, fixtureRef, sessionWith(FIRST));
    resetUi({ scope: "head", path: KEY });
    openSearch();
    expect(selectSearch(useUi.getState())?.include).toBe("");
    openSearchSheet({ query: "x", path: KEY });
    expect(selectSearch(useUi.getState())?.include).toBe("");
  });

  it("has no whole file to search", async () => {
    resetUi({ scope: "head", path: KEY });
    const panels = (path: string) => ({
      path,
      panels: { active: "main", panels: [{ id: "main", path, dir: null }] },
    });
    useUi.setState(panels("src/a.ts"));
    renderWithData(<FindBar panelId="main" />, { session: sessionWith(FIRST) });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    await screen.findByRole("button", { name: "Search whole file…" });
    act(() => useUi.setState(panels(KEY)));
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("x");
    expect(screen.queryByRole("button", { name: "Search whole file…" })).toBeNull();
  });

  it("is told apart from the file that has its path now", () => {
    const now = { ...SECOND, headPath: PATH, status: "changed" as const, lines: 5 };
    const session = sessionWith(FIRST, now);
    renderWithData(<SinceMarker path={PATH} outstanding={5} />, { session });
    renderWithData(<SinceMarker path={KEY} outstanding={2} />, { session });
    const names = screen.getAllByRole("button").map((each) => each.getAttribute("aria-label"));
    expect(names).toEqual([
      "5 reviewed lines changed since your review",
      "2 reviewed lines changed since your review",
    ]);
  });

  it("is an entry of its own in the panel, which leads to its lines", async () => {
    const open = vi.spyOn(actions, "openTakenLines").mockImplementation(() => {});
    renderWithData(<ChangedSinceNotice />, { session: sessionWith(FIRST, SECOND) });
    fireEvent.click(screen.getByRole("button", { name: "2 changed since review" }));
    const entries = await screen.findAllByRole("listitem");
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(entry.textContent).toContain(`${PATH}removed at head`);
    fireEvent.click(within(entries[1]!).getByRole("button", { name: "Show in diff" }));
    expect(open).toHaveBeenCalledWith(SECOND);
  });

  it("is what its marker opens the panel at", async () => {
    renderWithData(<ChangedSinceNotice />, { session: sessionWith(FIRST, SECOND) });
    act(() => openSinceNotice([KEY]));
    expect(await screen.findAllByRole("listitem")).toHaveLength(1);
    expect(useUi.getState().sinceNotice?.only).toEqual([KEY]);
    fireEvent.click(screen.getByRole("button", { name: "Show all 2" }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
  });
});
