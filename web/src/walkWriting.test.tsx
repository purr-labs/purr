import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { SessionPayload, WalkPart, WalkStop, Walkthrough } from "@purr/api-types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { switchScope, toggleReviewed } from "./actions.ts";
import { activePanelStopRef, type StopRef } from "./lib/panels.ts";
import { currentNav } from "./navTransaction.ts";
import { goBack } from "./reviewNavigation.ts";
import { freshWalk } from "./lib/walkState.ts";
import { isArea, sessionKey } from "./queries/keys.ts";
import { walkthroughNow } from "./queries/walkthrough.ts";
import { queryClient } from "./queryClient.ts";
import { readPr } from "./lib/uiState.ts";
import { setFileFilterQuery, useUi, type UiState } from "./store.ts";
import { makeConversation, NOBODY, ONE_RUNS } from "./test/aiFixtures.ts";
import { fixtureRef, stubResizeObserver } from "./test/fixtures.tsx";
import { atStop, walkFile, walkPart, walkStop } from "./test/walkFixtures.ts";
import { NOT_IN_STOP } from "./shownStop.ts";
import { walkSettled, whereabouts } from "./test/walkWorld.tsx";
import {
  openWalkTab,
  showWritingPage,
  writingWorld,
  type WritingWorld,
} from "./test/walkWriting.tsx";
import { goToStep, goToStop } from "./walk.ts";

const FILES = {
  "src/a.ts": [" 3", "+2", " 10", "+3", " 3"],
  "src/b.ts": [" 3", "-1", "+1", " 3"],
  "src/c.ts": ["+4", " 3"],
  "bun.lock": ["+1", " 3"],
};

const ONE = walkStop("one", [walkFile("src/a.ts", [[4, 5]])]);
const TWO = walkStop("two", [walkFile("src/b.ts", [[4, 4]], [[4, 4]])]);
const THREE = walkStop("three", [walkFile("src/c.ts", [[1, 4]])]);
const unplaced = (...files: WalkStop["files"]): WalkStop[] =>
  files.length === 0
    ? []
    : [walkStop("unplaced", files, { kind: "unplaced", title: "Unplaced changes" })];
const REST = walkStop("rest", [walkFile("bun.lock", [[1, 1]])], {
  kind: "rest",
  title: "Lockfiles",
  rule: "Lockfiles are written by a tool.",
});
const restOfA = walkFile("src/a.ts", [[16, 18]]);

/** What is there after each stop of one part. */
const AFTER_ONE = {
  parts: [walkPart("p", [ONE])],
  last: [...unplaced(restOfA, ...TWO.files, ...THREE.files), REST],
};
const AFTER_TWO = {
  parts: [walkPart("p", [ONE, TWO])],
  last: [...unplaced(restOfA, ...THREE.files), REST],
};
const AFTER_THREE = {
  parts: [walkPart("p", [ONE, TWO]), walkPart("q", [THREE])],
  last: [...unplaced(restOfA), REST],
};

const button = (name: string | RegExp): HTMLElement => screen.getByRole("button", { name });
const has = (name: string | RegExp): boolean => screen.queryByRole("button", { name }) !== null;
const press = async (name: string | RegExp): Promise<void> => {
  fireEvent.click(button(name));
  await walkSettled();
};
const side = (): string => document.querySelector("[data-sidebar]")!.textContent;
const notice = (): string | null =>
  document.querySelector("[data-walk-notice]")?.textContent ?? null;
const pick = async (item: string): Promise<void> => {
  fireEvent.click(button("More about this walkthrough"));
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
  await walkSettled();
};
/** The titles of its rows; how many lines each has can grow. */
const titles = (): string[] =>
  [...screen.getByRole("navigation", { name: "Walkthrough" }).querySelectorAll("button")].map(
    ({ textContent }) => textContent.replace(/[\d,]+$/, ""),
  );
/** `r`, and what is marked read again, as purr says that it changed. */
const markHere = async (): Promise<void> => {
  act(() => toggleReviewed());
  await walkSettled();
  await act(() =>
    queryClient.invalidateQueries({ predicate: ({ queryKey }) => isArea(queryKey, "marks") }),
  );
};
/** The page as it opens at the first stop of one that was read before. */
const AT_ONE: Partial<UiState> = {
  walks: { head: { ...freshWalk("before"), mode: "walk" } },
  panels: {
    active: "main",
    panels: [{ id: "main", path: "src/a.ts", dir: "", stop: atStop("one") }],
  },
};
/** The session changes under the page. */
const change = async (over: Partial<SessionPayload>): Promise<void> => {
  act(() => {
    queryClient.setQueryData<SessionPayload>(
      sessionKey(fixtureRef),
      (session) => session && { ...session, ...over },
    );
  });
  await walkSettled();
};
const LOADING = { snapshotId: "snap-2", commitsLoading: true };
const BROKEN = { error: "It is broken." };
const closeNotice = (): void => {
  fireEvent.click(within(screen.getByLabelText("Your walkthrough")).getByLabelText("Close"));
};
/** The text of what has the focus; without that the whole page would, which has every text. */
const focused = (): string | null =>
  document.activeElement === document.body ? null : (document.activeElement?.textContent ?? null);
/** "Close" in the sidebar, of what is said there. */
const closeSaid = async (): Promise<void> => {
  const sidebar = within(document.querySelector<HTMLElement>("[data-sidebar]")!);
  fireEvent.click(sidebar.getByRole("button", { name: "Close" }));
  await walkSettled();
};
/** Refused, as too much runs already. */
const BUSY = "Four answers run already.";
const busy = (): Response => Response.json({ error: BUSY, code: "ai-busy" }, { status: 429 });
/** The reader asks a question about the same view, which is being answered. */
const asksBeside = async (world: WritingWorld): Promise<void> => {
  await fetch("/api/pr/x/ai/conversations", {
    method: "POST",
    body: JSON.stringify({ feature: "ask", subject: makeConversation().subject }),
  });
  await world.heard();
};
/** Whether "Delete" can be picked. */
const canDelete = async (): Promise<boolean> => {
  fireEvent.click(button("More about this walkthrough"));
  const item = await screen.findByRole("menuitem", { name: "Delete" });
  const isOff = item.getAttribute("aria-disabled") === "true";
  if (isOff) fireEvent.click(item);
  fireEvent.keyDown(item, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());
  return !isOff;
};
/** How many conversations this page began, and how many it went on with. */
const paid = ({ ai }: WritingWorld): [number, number] => [
  ai.of("POST", "conversations").length,
  ai.of("POST", "/turns").length,
];
const deleted = ({ ai }: WritingWorld): number =>
  ai.asked.filter(({ method }) => method === "DELETE").length;
const seen = ({ ai }: WritingWorld): string[] => ai.of("POST", "/seen").map(({ path }) => path);
/** Opened again, the page knows nothing of what it read or was told. */
const reload = async (over: Partial<UiState> = {}): Promise<void> => {
  cleanup();
  queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey.includes("walkthrough") });
  await showWritingPage("src/a.ts", over);
};
const broken = (): Response => Response.json({ error: "It is broken." }, { status: 400 });
const END = "[data-walk-end]";
const endPage = (): string | null => document.querySelector(END)?.textContent ?? null;

/** The page on the files, with the walkthrough's side of the sidebar open. */
const open = async (): Promise<WritingWorld> => {
  const world = writingWorld(FILES);
  await showWritingPage("src/a.ts");
  await openWalkTab();
  return world;
};

const start = async (...brought: Pick<Walkthrough, "parts" | "last">[]): Promise<WritingWorld> => {
  const world = await open();
  await press("Walk me through it");
  for (const one of brought) await world.brings(one);
  return world;
};

/** One that is written and gone through to its first stop. */
const startWritten = async (parts: WalkPart[] = AFTER_TWO.parts): Promise<WritingWorld> => {
  const world = await start({ parts, last: [REST] });
  await world.ends("done");
  await press("Go to stop 1");
  return world;
};

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("before there is one", () => {
  it("is one sentence and one button, and asks for the whole of what is on screen", async () => {
    const world = await open();
    expect(side()).toContain(
      "Read this pull request one small step at a time, in the order that makes sense.",
    );
    expect(has("More about this walkthrough")).toBe(false);
    await press("Walk me through it");
    const [asked] = world.ai.of("POST", "conversations");
    expect(asked?.body).toMatchObject({ feature: "walkthrough", subject: { about: "all" } });
    expect(asked?.body["scope"]).toBeUndefined();
    expect(whereabouts()).toBe("files src/a.ts");
  });

  it("leads to the settings while AI is not set up", async () => {
    const world = writingWorld(FILES);
    world.ai.provider = NOBODY;
    await showWritingPage("src/a.ts");
    await openWalkTab();
    expect(has("Walk me through it")).toBe(false);
    await press("Set up AI first");
    expect(useUi.getState().activeModal).toBe("settings");
  });

  it("is about the commit or the range that is on screen", async () => {
    const world = writingWorld(FILES);
    const scope = "c".repeat(40);
    world.ai.view = { snapshotId: "snap-1", resolution: "commit-identity", scope };
    await showWritingPage("src/a.ts", { scope });
    await openWalkTab();
    expect(side()).toContain("Read this commit one small step at a time");
    await press("Walk me through it");
    expect(world.ai.of("POST", "conversations")[0]?.body).toMatchObject({
      scope,
      resolution: "commit-identity",
    });
    expect(side()).toContain("is writing your walkthrough");
    // The whole pull request has none.
    act(() => useUi.setState({ scope: "head" }));
    await walkSettled();
    expect(side()).not.toContain("is writing your walkthrough");
  });

  it("says that there is nothing to walk through, and offers no second try", async () => {
    const world = await open();
    const nothing = "Nothing changed here, so there is nothing to walk through.";
    world.ai.next(
      "conversations",
      () => Response.json({ error: nothing }, { status: 400 }),
      "POST",
    );
    await press("Walk me through it");
    expect(side()).toContain(nothing);
    expect(has("Try again")).toBe(false);
    expect(has("Walk me through it")).toBe(false);
  });

  it("says why it was not begun, and tries again", async () => {
    const world = await open();
    world.ai.next("conversations", () =>
      Response.json({ error: "Four answers run already.", code: "ai-busy" }, { status: 429 }),
    );
    await press("Walk me through it");
    expect(side()).toContain("Four answers run already.");
    await press("Try again");
    expect(side()).toContain("is writing your walkthrough");
  });
});

describe("a start that is refused", () => {
  it("says why while a question about the same view is answered", async () => {
    const world = await open();
    await asksBeside(world);
    world.ai.next("conversations", busy, "POST");
    await press("Walk me through it");
    expect(side()).toContain(BUSY);
    await press("Try again");
    expect(side()).toContain("is writing your walkthrough");
  });

  it("says so beside one that is there too, in a sidebar that was closed", async () => {
    const world = await startWritten();
    await asksBeside(world);
    world.ai.next("conversations", busy, "POST");
    await pick("Write a new one");
    expect(side()).toContain(BUSY);
    expect(has("Try again")).toBe(true);
    await press("Close");
    expect(side()).not.toContain(BUSY);
  });

  it("is forgotten once another one that runs is on screen", async () => {
    const world = await startWritten();
    world.ai.next("conversations", busy, "POST");
    await pick("Write a new one");
    await world.beginsElsewhere();
    expect(side()).toContain("is writing a new walkthrough");
    expect(side()).not.toContain(BUSY);
    await world.ends("stopped");
    expect(side()).not.toContain(BUSY);
  });

  it("is said once of what is new, which the notice does not bring up again", async () => {
    const world = await startWritten();
    const last = [walkStop("new", THREE.files, { kind: "new" })];
    await world.becomes({ parts: AFTER_TWO.parts, last, push: { added: 4, gone: 0, old: 0 } });
    world.ai.next("conversations", busy, "POST");
    fireEvent.click(
      within(screen.getByLabelText("Your walkthrough")).getByText("Walk me through what's new"),
    );
    await walkSettled();
    expect(side()).toContain(BUSY);
    expect(notice()).toBeNull();
    expect(button("Try again").dataset["variant"]).toBe("primary");
  });

  it("is said also when it was to go on, under the reason of the end", async () => {
    const world = await start(AFTER_ONE);
    await press("Go to stop 1");
    await world.ends("limit");
    world.ai.next("conversations/c1/turns", busy, "POST");
    await press("Continue");
    expect(side()).toMatch(/It stopped early\..*Four answers run already\./);
    await press("Try again");
    expect(paid(world)).toEqual([1, 2]);
    expect(side()).toContain("is writing your walkthrough");
  });
});

describe("while it is written", () => {
  it("says who writes and what it looks at, then how far it is, and stops", async () => {
    const world = await start();
    expect(side()).toContain("Claude Code is writing your walkthrough");
    act(() =>
      world.ai.send({
        kind: "activity",
        id: "1",
        tool: "read_file",
        label: "src/a.ts",
        state: "running",
      }),
    );
    await walkSettled();
    expect(side()).toContain("Read src/a.ts");
    await world.brings(AFTER_TWO);
    // 4 of the 11 lines that have to be placed: the lockfile is not one of them.
    expect(side()).toContain("2 stops so far, 36% of the change");
    await press("Stop");
    expect(world.ai.of("POST", "/stop")).toHaveLength(1);
    expect(side()).toContain("Stopping…");
    await world.ends("stopped");
    // They know why it ended.
    expect(side()).toContain("64% of the change has no stop yet.");
    expect(has("Close")).toBe(false);
    await press("Continue");
    expect(world.ai.of("POST", "/turns")[0]?.body).toMatchObject({ goOn: "t1" });
    expect(side()).toContain("is writing your walkthrough");
  });

  it("offers its first stop, and moves nobody", async () => {
    const world = await start();
    expect(side()).toContain("purr tells you when the first stop is ready");
    expect(notice()).toBeNull();
    await world.brings(AFTER_ONE);
    expect(whereabouts()).toBe("files src/a.ts");
    expect(notice()).toContain("Stop 1 is ready");
    // `r` is still about the file on screen, not the walkthrough's.
    expect(document.querySelector("[data-guide-bar]")).toBeNull();
    await press("Go to stop 1");
    expect(whereabouts()).toBe("one src/a.ts");
    expect(notice()).toBeNull();
    await world.brings(AFTER_TWO);
    expect(notice()).toBeNull();
  });

  it("offers nothing to a reader whose page opens at the first stop", async () => {
    const world = await start(AFTER_ONE);
    cleanup();
    await showWritingPage("src/a.ts", AT_ONE);
    expect(whereabouts()).toBe("one src/a.ts");
    expect(notice()).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await world.brings(AFTER_TWO);
    expect(notice()).toBeNull();
  });

  it("does not take a page that opens at a stop of a deleted one to a new one", async () => {
    const world = writingWorld(FILES);
    await showWritingPage("src/a.ts", AT_ONE);
    expect(whereabouts()).toBe("files src/a.ts");
    expect(useUi.getState().dir).toBeNull();
    await openWalkTab();
    await press("Walk me through it");
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await world.brings(AFTER_ONE);
    expect(whereabouts()).toMatch(/^files/);
    expect(screen.getByRole("radio", { name: "Files" }).ariaChecked).toBe("true");
    expect(notice()).toContain("Stop 1 is ready");
  });

  it("offers it to a reader of the files too, and closes for good", async () => {
    const world = await start();
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await walkSettled();
    await world.brings(AFTER_ONE);
    expect(notice()).toContain("Stop 1 is ready");
    fireEvent.click(within(screen.getByLabelText("Your walkthrough")).getByLabelText("Close"));
    await world.brings(AFTER_TWO);
    await world.ends("done");
    expect(notice()).toBeNull();
    expect(world.ai.of("POST", "/seen").length).toBe(1);
  });

  it("puts later stops under those there are, and says what is next", async () => {
    const world = await start(AFTER_ONE);
    await press("Go to stop 1");
    const before = titles();
    const bar = (): string => document.querySelector("[data-guide-bar]")!.textContent;
    expect(bar()).toContain("1 of 1 so far");
    expect(bar()).toContain("Next: the stop that is being written");
    await world.brings(AFTER_TWO);
    expect(titles().slice(0, before.length)).toEqual(before);
    expect(bar()).toContain("1 of 2 so far");
    expect(bar()).toContain("Next: Stop two");
    // A second part comes under the first, whose title was there from the start.
    await world.brings(AFTER_THREE);
    expect(titles()).toEqual(["Part p", "Stop one", "Stop two", "Part q"]);
    await world.ends("done");
    expect(titles()).toEqual([
      "Part p",
      "Stop one",
      "Stop two",
      "Part q",
      "Unplaced changes",
      "Lockfiles",
    ]);
    expect(document.querySelector("[data-walk-header]")!.textContent).not.toContain(
      "separate things",
    );
  });

  it("waits with a reader who is through all there is, and leaves it to them to go on", async () => {
    const world = await start(AFTER_ONE);
    await press("Go to stop 1");
    await markHere();
    expect(endPage()).toContain("You are through what is written so far");
    await world.brings(AFTER_TWO);
    expect(endPage()).toContain("The next stop is ready");
    expect(endPage()).toContain("Stop two");
    await markHere();
    expect(whereabouts()).toBe("two src/b.ts");
    await markHere();
    await world.ends("done");
    expect(endPage()).toContain("There is more to review");
    await press(/^Go on/);
    expect(whereabouts()).toBe("unplaced src/a.ts");
  });

  it("does not come back to what was skipped before all is written", async () => {
    const world = await start(AFTER_ONE);
    await press("Go to stop 1");
    await press("Skip for now");
    expect(endPage()).toContain("You are through what is written so far");
    await world.brings({ parts: AFTER_ONE.parts, last: [] });
    await world.ends("done");
    expect(endPage()).toContain("Stop one");
  });
});

describe("what comes next while more is written", () => {
  /** At stop two, with stop one put off. */
  const atTwo = async (): Promise<WritingWorld> => {
    const world = await start(AFTER_ONE, AFTER_TWO);
    await press("Go to stop 1");
    await press("Skip for now");
    expect(whereabouts()).toBe("two src/b.ts");
    const bar = document.querySelector("[data-guide-bar]")!.textContent;
    expect(bar).toContain("Next: the stop that is being written");
    return world;
  };

  it.each([
    ["r", markHere],
    ["skipping", () => press("Skip for now")],
  ])("is what the guide says, by %s, and what was skipped once all is written", async (_, go) => {
    const world = await atTwo();
    await go();
    expect(whereabouts()).toBe("two src/b.ts");
    expect(endPage()).toContain("You are through what is written so far");
    await world.brings({ parts: AFTER_TWO.parts, last: [] });
    await world.ends("done");
    expect(endPage()).toContain("Stop one");
    await press(/^Go on/);
    expect(whereabouts()).toBe("one src/a.ts");
  });
});

describe("how much is reviewed", () => {
  it("is counted of what the filter shows, in stops and in what is yet to be placed", async () => {
    const world = await start(AFTER_ONE);
    await press("Go to stop 1");
    expect(side()).toContain("0 of 12 changed lines reviewed");
    act(() => setFileFilterQuery("a.ts"));
    await walkSettled();
    expect(side()).toContain("0 of 5 changed lines reviewed");
    await world.brings({ parts: AFTER_ONE.parts, last: unplaced(restOfA) });
    await world.ends("done");
    expect(side()).toContain("0 of 5 changed lines reviewed");
    act(() => setFileFilterQuery("none of them"));
    await walkSettled();
    expect(side()).not.toContain("changed lines reviewed");
    expect(side()).toContain("No file matches the filter");
  });
});

describe("a first stop that cannot be gone to", () => {
  it("is not left for while the filter hides it, which can be cleared", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    act(() => setFileFilterQuery("a.ts"));
    await world.brings({ parts: [walkPart("n", [THREE])], last: [] });
    const words = "Stop 1 of the new walkthrough is ready, but your filter hides all of it";
    expect(notice()).toContain(words);
    expect(side()).toContain("Your filter hides all of it.");
    expect(has("Go to stop 1")).toBe(false);
    expect(has("Show the new one")).toBe(false);
    fireEvent.click(
      within(screen.getByLabelText("Your walkthrough")).getByRole("button", {
        name: "Show all files",
      }),
    );
    await walkSettled();
    expect(useUi.getState().filter.query).toBe("");
    expect(whereabouts()).toBe("one src/a.ts");
    await press("Go to stop 1");
    expect(whereabouts()).toBe("three src/c.ts");
  });

  it("is not called ready while this view shows no line of it", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    // As of one whose first stop is only whitespace, which is hidden.
    await world.brings({ parts: [], last: [] });
    expect(notice()).toBeNull();
    expect(has("Show the new one")).toBe(false);
    expect(side()).toContain("is writing a new walkthrough");
    await world.ends("done");
    expect(notice()).toBeNull();
    expect(side()).toContain(
      "The new walkthrough is written, but this view shows none of its lines",
    );
    expect(whereabouts()).toBe("one src/a.ts");
    await world.becomes({ parts: [walkPart("n", [THREE])], last: [] });
    expect(notice()).toContain("The new walkthrough is ready");
  });
});

describe("a read that fails", () => {
  const begun = (world: WritingWorld): number => world.ai.of("POST", "conversations").length;

  it("of what there is offers to read again, not to write one", async () => {
    const world = writingWorld(FILES);
    world.ai.next("conversations", broken, "GET");
    await showWritingPage("src/a.ts");
    // It is asked for again as the tab is opened.
    world.ai.next("conversations", broken, "GET");
    await openWalkTab();
    expect(side()).toContain("It is broken.");
    expect(has("Walk me through it")).toBe(false);
    await press("Try again");
    expect(has("Walk me through it")).toBe(true);
  });

  it("of a list that had none begins no other than the one that came since", async () => {
    const world = await open();
    expect(has("Walk me through it")).toBe(true);
    world.unreadable(BROKEN);
    for (let nth = 0; nth < 2; nth++) world.ai.next("conversations", broken, "GET");
    await world.beginsElsewhere(AFTER_TWO);
    expect(side()).toContain("could not be read. It is broken.");
    expect(has("Walk me through it")).toBe(false);
    // One is read, and the other still not.
    await press("Try again");
    expect(has("Walk me through it")).toBe(false);
    world.unreadable(null);
    await press("Try again");
    expect(titles()).toContain("Stop one");
    expect(begun(world)).toBe(1);
  });

  it("of a list that had none begins no other either while the one that came since has no stop", async () => {
    const world = await open();
    world.ai.next("conversations", broken, "GET");
    await world.beginsElsewhere();
    expect(side()).toContain("could not be read. It is broken.");
    expect(has("Walk me through it")).toBe(false);
    await press("Try again");
    expect(side()).toContain("is writing your walkthrough");
  });

  it("of theirs goes before another try at a new one", async () => {
    const world = await startWritten();
    const error = "Four answers run already.";
    world.ai.next(
      "conversations",
      () => Response.json({ error, code: "ai-busy" }, { status: 429 }),
      "POST",
    );
    await pick("Write a new one");
    expect(side()).toContain(error);
    world.unreadable(BROKEN);
    await world.heard();
    expect(side()).toContain("It is broken.");
    expect(side()).not.toContain(error);
    expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
    world.unreadable(null);
    await press("Try again");
    expect(side()).toContain(error);
    expect(begun(world)).toBe(2);
  });

  it("is not taken for none while the list has none", async () => {
    const world = writingWorld(FILES);
    world.unreadable(BROKEN);
    await showWritingPage("src/a.ts");
    await openWalkTab();
    expect(side()).toContain("The walkthrough could not be read. It is broken.");
    expect(has("Walk me through it")).toBe(false);
    world.unreadable(null);
    await press("Try again");
    expect(has("Walk me through it")).toBe(true);
  });

  it("leaves the way to the settings while AI is not set up", async () => {
    const world = writingWorld(FILES);
    world.ai.provider = { provider: null, hasSaved: true };
    world.unreadable(BROKEN);
    await showWritingPage("src/a.ts");
    await openWalkTab();
    expect(has("Try again")).toBe(true);
    await press("Set up AI");
    expect(useUi.getState().activeModal).toBe("settings");
  });

  it("is still to come, and nothing is begun, while the commits are loading", async () => {
    const world = await open();
    await change(LOADING);
    expect(side()).toContain("The change is still loading…");
    expect(button("Walk me through it").matches(":disabled")).toBe(true);
    fireEvent.click(button("Walk me through it"));
    await walkSettled();
    expect(begun(world)).toBe(0);
    await change({ commitsLoading: false });
    await press("Walk me through it");
    expect(begun(world)).toBe(1);
  });

  it("of a list with one that came to nothing offers no other until it is read", async () => {
    const world = writingWorld(FILES);
    await world.beginsElsewhere();
    await world.ends("failed", { kind: "error", message: "It broke." });
    await showWritingPage("src/a.ts");
    await openWalkTab();
    expect(has("Try again")).toBe(true);
    world.ai.next("conversations", broken, "GET");
    await world.heard();
    expect(side()).toContain("could not be read. It is broken.");
    expect(side()).not.toContain("It broke.");
    await press("Try again");
    expect(side()).toContain("It broke.");
    expect(begun(world)).toBe(1);
  });

  it("of one with stops, beside one that came to nothing, can be tried again", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    await world.brings({ parts: [walkPart("n", [THREE])], last: [] });
    await world.ends("limit");
    closeNotice();
    await pick("Write a new one");
    await world.ends("failed", { kind: "error", message: "It broke." });
    await press("Keep the old one");
    expect(has("Show the new one")).toBe(true);
    world.unreadable(BROKEN, "c2");
    await change({ snapshotId: "snap-2" });
    expect(has("Show the new one")).toBe(false);
    expect(side()).toContain("The walkthrough could not be read. It is broken.");
    world.unreadable(null);
    await press("Try again");
    await press("Show the new one");
    expect(whereabouts()).toBe("three src/c.ts");
    expect(begun(world)).toBe(3);
  });

  it("just after one was begun keeps that one, and begins no other", async () => {
    const world = await open();
    world.ai.next("conversations", broken, "GET");
    await press("Walk me through it");
    expect(side()).toContain("The walkthrough could not be read. It is broken.");
    expect(side()).toContain("Your walkthrough is being written");
    expect(has("Walk me through it")).toBe(false);
    expect(has("Stop")).toBe(true);
    await press("Try again");
    expect(side()).toContain("Claude Code is writing your walkthrough");
    expect(side()).not.toContain("could not be read");
    expect(begun(world)).toBe(1);
    await world.ends("stopped");
    expect(has("Walk me through it")).toBe(true);
  });

  it("of why it ended offers to read that again", async () => {
    const world = await start(AFTER_ONE);
    world.ai.next("conversations/c1", broken, "GET");
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    expect(side()).toContain("why could not be read. It is broken.");
    await press("Try again");
    expect(side()).toContain("There is no credit left.");
    expect(world.ai.of("POST", "/turns")).toHaveLength(0);
    expect(begun(world)).toBe(1);
  });

  it.each(["now", "before the page is opened again"])(
    "of how it goes on keeps the way on for who closed why it ended, %s",
    async (closed) => {
      const world = await start(AFTER_ONE);
      await press("Go to stop 1");
      if (closed === "now") world.ai.next("conversations/c1", broken, "GET");
      await world.ends("limit");
      if (closed !== "now") {
        await closeSaid();
        cleanup();
        queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey.includes("c1") });
        // A page that opens asks as its first part is drawn, and once more with the rest of it.
        for (let reads = 0; reads < 2; reads++) world.ai.next("conversations/c1", broken, "GET");
        await reload({ ...AT_ONE, walkKnown: readPr(fixtureRef.locator).walkKnown ?? [] });
        await openWalkTab();
      } else {
        expect(side()).toContain("why could not be read. It is broken.");
        await closeSaid();
      }
      const quiet = "82% of the change has no stop yet.";
      expect(side()).toContain(`${quiet} How it can go on could not be read. It is broken.`);
      expect(side()).not.toContain("stopped early");
      expect(has("Close")).toBe(false);
      expect(button("Try again").dataset["variant"]).toBe("default");
      expect(notice()).toBeNull();

      const reads = world.ai.of("GET", "conversations/c1").length;
      await press("Try again");
      expect(world.ai.of("GET", "conversations/c1")).toHaveLength(reads + 1);
      expect(paid(world)).toEqual([1, 0]);
      expect(side()).toContain(quiet);
      expect(side()).not.toMatch(/stopped early|could not be read/);
      expect(has("Try again")).toBe(false);
      await press("Continue");
      expect(paid(world)).toEqual([1, 1]);
      expect(side()).toContain("is writing your walkthrough");
    },
  );

  it.each(["failed", "stopped"] as const)(
    "of what one has that ended early asks for nothing new: %s",
    async (outcome) => {
      const world = await start(AFTER_ONE);
      await world.ends(outcome, { kind: "error", message: "There is no credit left." });
      world.unreadable(BROKEN);
      await reload();
      await openWalkTab();
      expect(side()).toContain("It is broken.");
      expect(has("Walk me through it")).toBe(false);
      expect(has("Continue")).toBe(false);
      await press("Try again");
      expect(side()).toContain("It is broken.");
      expect(paid(world)).toEqual([1, 0]);
      world.unreadable(null);
      await press("Try again");
      expect(paid(world)).toEqual([1, 0]);
      expect(titles()).toContain("Stop one");
      await press(outcome === "failed" ? "Try again" : "Continue");
      expect(paid(world)).toEqual([1, 1]);
    },
  );

  it.each([
    ["on the page of a stop", 1],
    ["in the sidebar", 0],
  ])("because purr stopped reading the commits offers to refresh, %s", async (_, nth) => {
    const world = await start(AFTER_ONE);
    await world.ends("done");
    world.unreadable({ error: "Not all commits could be read.", code: "ai-commits-unread" });
    await reload(AT_ONE);
    await openWalkTab();
    const again = screen.getAllByRole("button", { name: "Refresh" });
    expect(again).toHaveLength(2);
    expect(side()).toContain("Not all commits could be read.");
    expect(has("Try again")).toBe(false);
    vi.mocked(fetch).mockClear();
    fireEvent.click(again[nth]!);
    await walkSettled();
    const asked = vi.mocked(fetch).mock.calls.map(([url]) => url);
    expect(asked.filter((url) => typeof url === "string" && url.endsWith("/refresh"))).toHaveLength(
      1,
    );
  });

  it("of a new version leaves a ready stop to be gone to once that is there", async () => {
    const world = await start(AFTER_ONE);
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await walkSettled();
    expect(has("Go to stop 1")).toBe(true);
    await change(LOADING);
    expect(notice()).toContain("Stop 1 is ready. The change is still loading…");
    expect(has("Go to stop 1")).toBe(false);
    await change({ commitsLoading: false });
    await press("Go to stop 1");
    expect(whereabouts()).toBe("one src/a.ts");
    expect(world.written()).toHaveLength(1);
  });

  it("of a new version leaves the new one beside theirs to be shown once that is there", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    await world.brings({ parts: [walkPart("n", [THREE])], last: [] });
    await world.ends("done");
    closeNotice();
    expect(has("Show the new one")).toBe(true);
    await change(LOADING);
    expect(has("Show the new one")).toBe(false);
    expect(side()).toContain("The new walkthrough is written. The change is still loading…");
    await change({ commitsLoading: false });
    await press("Show the new one");
    expect(whereabouts()).toBe("three src/c.ts");
  });

  it("waits, with the stop on screen, for the commits of a new version", async () => {
    const world = await startWritten();
    const reads = (): number =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => typeof url === "string" && url.includes("/ai/walkthrough"))
        .length;
    const before = reads();
    act(() => useUi.setState({ hideWhitespace: false }));
    await change(LOADING);
    expect(whereabouts()).toBe("one src/a.ts");
    expect(titles()).toContain("Stop one");
    expect(reads()).toBe(before);
    expect(document.querySelector("[data-guide-bar]")!.textContent).toContain(
      "The change is still loading",
    );
    await change({ commitsLoading: false });
    expect(reads()).toBeGreaterThan(before);
    expect(document.querySelector("[data-guide-bar]")!.textContent).not.toContain("still loading");
    expect(world.written()).toHaveLength(1);
  });

  it("says that one that is there cannot be shown, and offers another", async () => {
    const world = await start();
    await world.ends("done");
    expect(side()).toContain("cannot be shown for this version any more");
    expect(has("Write a new one")).toBe(true);
  });
});

describe("when it ends early", () => {
  it("says why it cannot go on, and offers a new one beside what there is", async () => {
    const world = await start(AFTER_ONE);
    await world.ends("failed", { kind: "error", message: "The model is gone." });
    Object.assign(world.written()[0]!, { canGoOn: false, over: "Its versions are gone." });
    await world.heard();
    expect(side()).toContain("The model is gone. Its versions are gone.");
    expect(titles()).toContain("Stop one");
    expect(has("Try again")).toBe(false);
    expect(has("Continue")).toBe(false);
    await press("Write a new one");
    expect(world.ai.of("POST", "conversations")).toHaveLength(2);
    expect(titles()).toContain("Stop one");
  });

  it("says why nothing was written, and begins anew", async () => {
    const world = await start();
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    expect(side()).toContain("The walkthrough could not be written");
    expect(side()).toContain("There is no credit left.");
    // Said there too, since it is easy to miss; asked why, it leads to the reason.
    expect(notice()).toContain("The walkthrough could not be written");
    await press("See why");
    expect(notice()).toBeNull();
    expect(focused()).toContain("There is no credit left.");
    // They have read why once they close that.
    expect(seen(world)).toEqual([]);
    await press("Try again");
    expect(world.ai.of("POST", "conversations")).toHaveLength(2);
    expect(side()).toContain("is writing your walkthrough");
  });

  it("tells a reader of the files, and shows them why without moving the page", async () => {
    const world = await start();
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await walkSettled();
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    expect(notice()).toContain("The walkthrough could not be written");
    await press("See why");
    expect(side()).toContain("There is no credit left.");
    expect(whereabouts()).toBe("files src/a.ts");
  });

  it("goes on from the stops it has, after a failure too", async () => {
    const world = await start(AFTER_ONE);
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    expect(side()).toContain("It stopped early");
    expect(side()).toContain("There is no credit left.");
    await press("Try again");
    expect(world.ai.of("POST", "/turns")).toHaveLength(1);
    expect(world.written()).toHaveLength(1);
  });

  it.each([
    ["limit", "It stopped early."],
    ["cut", "It stopped early, since purr was closed."],
  ] as const)("continues after %s", async (outcome, words) => {
    const world = await start(AFTER_ONE);
    await world.ends(outcome);
    expect(side()).toContain(`${words} 82% of the change has no stop yet.`);
    await press("Continue");
    expect(world.ai.of("POST", "/turns")).toHaveLength(1);
  });

  it("takes a reader of what had no stop to where the next one comes", async () => {
    const world = await start(AFTER_ONE);
    await press("Go to stop 1");
    await world.ends("limit");
    await markHere();
    expect(whereabouts()).toBe("unplaced src/a.ts");
    await press("Continue");
    expect(endPage()).toContain("You are through what is written so far");
  });

  it("leaves no trace of one that was stopped before its first stop", async () => {
    const world = await start();
    await press("Stop");
    await world.ends("stopped");
    expect(has("Walk me through it")).toBe(true);
    expect(notice()).toBeNull();
  });

  it("follows a turn again whose connection was lost", async () => {
    const world = await start();
    // Followed again by itself, purr has an answer that is no turn.
    world.ai.next("conversations/c1/turns/t1/stream", () =>
      Response.json({ error: "Something broke." }, { status: 400 }),
    );
    await act(async () => world.ai.cut());
    await waitFor(() => expect(side()).toContain("Something broke."), { timeout: 4000 });
    await press("Try again");
    expect(side()).toContain("is writing your walkthrough");
    await world.brings(AFTER_ONE);
    expect(side()).toContain("1 stop so far");
  });
});

describe("one that is written", () => {
  it("is there when the page is opened again, at the next open step", async () => {
    const world = await startWritten();
    await markHere();
    expect(whereabouts()).toBe("two src/b.ts");
    cleanup();
    await showWritingPage("src/a.ts");
    expect(notice()).toBeNull();
    await openWalkTab();
    expect(whereabouts()).toBe("two src/b.ts");
    expect(world.ai.of("POST", "conversations")).toHaveLength(1);
  });

  it("stays while a new one is written, until the reader goes to that", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    expect(whereabouts()).toBe("one src/a.ts");
    expect(side()).toContain("is writing a new walkthrough");
    const old = titles();
    await world.brings({ parts: [walkPart("n", [THREE])], last: [] });
    expect(whereabouts()).toBe("one src/a.ts");
    expect(titles()).toEqual(old);
    await press("Go to stop 1");
    expect(whereabouts()).toBe("three src/c.ts");
    expect(titles()[0]).toContain("Part n");
  });

  it.each(["writing", "failed", "done"] as const)(
    "leads to the new one under its list, once the notice is closed: %s",
    async (then) => {
      const world = await startWritten();
      await pick("Write a new one");
      await world.brings({ parts: [walkPart("n", [THREE])], last: [] });
      expect(notice()).toContain("Stop 1 of the new walkthrough is ready");
      fireEvent.click(within(screen.getByLabelText("Your walkthrough")).getByLabelText("Close"));
      if (then !== "writing") await world.ends(then);
      expect(whereabouts()).toBe("one src/a.ts");
      expect(side()).toContain("new walkthrough");
      expect(has("Try again")).toBe(false);
      await press("Show the new one");
      expect(whereabouts()).toBe("three src/c.ts");
      expect(has("Show the new one")).toBe(false);
      expect(has("Try again")).toBe(then === "failed");
    },
  );

  it("stays when the new one fails, which can then be let go", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    expect(whereabouts()).toBe("one src/a.ts");
    expect(side()).toContain("There is no credit left.");
    await press("Keep the old one");
    expect(deleted(world)).toBe(0);
    expect(world.written()).toHaveLength(2);
    expect(seen(world)).toContain("conversations/c2/seen");
    expect(side()).not.toContain("There is no credit left.");
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("is back after one choice, however many new ones came to nothing", async () => {
    const world = await startWritten();
    for (const message of ["The first broke.", "The second broke."]) {
      await pick("Write a new one");
      await world.ends("failed", { kind: "error", message });
    }
    expect(side()).toContain("The second broke.");
    await press("Keep the old one");
    expect(side()).not.toContain("broke");
    expect(has("Keep the old one")).toBe(false);
    expect(deleted(world)).toBe(0);
    expect(whereabouts()).toBe("one src/a.ts");
    // Purr knows that they know: it is not brought up in another page either.
    await reload(AT_ONE);
    await openWalkTab();
    expect(whereabouts()).toBe("one src/a.ts");
    expect(side()).not.toContain("broke");
    expect(notice()).toBeNull();
  });

  it("is kept beside one that has stops, which stays there to go to", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    await world.brings({ parts: [walkPart("n", [THREE])], last: [] });
    await world.ends("limit");
    closeNotice();
    await pick("Write a new one");
    await world.ends("failed", { kind: "error", message: "It broke." });
    expect(side()).toContain("It broke.");
    await press("Keep the old one");
    expect(deleted(world)).toBe(0);
    expect(world.written().map(({ id }) => id)).toEqual(["c1", "c2", "c3"]);
    expect(side()).not.toContain("It broke.");
    expect(side()).toContain("The new walkthrough stopped early.");
    expect(has("Keep the old one")).toBe(false);
    await press("Show the new one");
    expect(whereabouts()).toBe("three src/c.ts");
    await press("Continue");
    expect(world.ai.of("POST", "conversations/c2/turns")).toHaveLength(1);
  });

  it("is told of one other at a time: the newest there is something to know of", async () => {
    const world = await startWritten();
    await world.beginsElsewhere({ parts: [walkPart("n", [THREE])], last: [] });
    await world.ends("limit");
    await world.beginsElsewhere({ parts: [walkPart("m", [TWO])], last: [] });
    // One that runs goes before one that ended, and there is no other then.
    expect(side()).toContain("is writing a new walkthrough");
    expect(side()).not.toContain("stopped early");
    await world.ends("done");
    // Whoever asked for that one gave up the one before it.
    expect(side()).toContain("The new walkthrough is ready.");
    expect(side()).not.toContain("stopped early");
    await press("Show the new one");
    expect(whereabouts()).toBe("two src/b.ts");
  });

  it("has the Stop of one that runs, whichever was used last", async () => {
    const world = await startWritten();
    await world.beginsElsewhere({ parts: [walkPart("n", [THREE])], last: [] });
    await world.ends("limit");
    const running = await world.beginsElsewhere();
    const [own, ended, last] = world.written();
    world.ai.conversations = [{ ...last!, usedAt: 0 }, own!, { ...ended!, usedAt: 99 }];
    await world.heard();
    expect(side()).toContain("is writing a new walkthrough");
    await press("Stop");
    expect(world.ai.of("POST", "/stop").map(({ path }) => path)).toEqual([
      `conversations/${running}/turns/t1/stop`,
    ]);
  });

  it("shows the one that runs in the place of one that was refused for it", async () => {
    const world = await startWritten();
    // This page has not heard of it.
    world.ai.next(
      "conversations",
      () => {
        void fetch("/api/pr/x/ai/conversations", {
          method: "POST",
          body: JSON.stringify({ feature: "walkthrough", subject: { about: "all" } }),
        });
        return Response.json({ error: ONE_RUNS, code: "ai-turn-running" }, { status: 409 });
      },
      "POST",
    );
    await pick("Write a new one");
    await walkSettled();
    expect(side()).toContain("is writing a new walkthrough");
    expect(side()).not.toContain(ONE_RUNS);
    expect(has("Try again")).toBe(false);
    fireEvent.click(button("More about this walkthrough"));
    const item = await screen.findByRole("menuitem", { name: "Write a new one" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(item, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());
    await world.ends("stopped");
    expect(side()).not.toContain(ONE_RUNS);
  });

  it("closes the reason with its button, and leaves what can be done", async () => {
    const world = await start(AFTER_ONE);
    await press("Go to stop 1");
    await world.ends("limit");
    await world.beginsElsewhere({ parts: [walkPart("n", [THREE])], last: [] });
    await world.ends("done");
    expect(side()).toContain("It stopped early.");
    await closeSaid();
    expect(side()).not.toContain("It stopped early.");
    // That of the other one is still there.
    closeNotice();
    await walkSettled();
    expect(has("Close")).toBe(false);
    expect(side()).toContain("82% of the change has no stop yet.");
    expect(button("Show the new one").dataset["variant"]).toBe("primary");
    expect(button("Continue").dataset["variant"]).toBe("default");
    await reload({ ...AT_ONE, walkKnown: readPr(fixtureRef.locator).walkKnown ?? [] });
    await openWalkTab();
    expect(side()).not.toContain("It stopped early.");
  });

  it.each(["the list", "theirs"])(
    "is left for no other, and not deleted, while %s cannot be read",
    async (what) => {
      const world = await startWritten();
      await world.beginsElsewhere({ parts: [walkPart("n", [THREE])], last: [] });
      await world.ends("done");
      expect(notice()).toContain("The new walkthrough is ready");
      const before = seen(world);
      if (what === "the list") world.ai.next("conversations", broken, "GET");
      else world.unreadable(BROKEN, "c1");
      await world.heard();
      expect(side()).toContain("The walkthrough could not be read. It is broken.");
      expect(has("Go to stop 1")).toBe(false);
      expect(has("Show the new one")).toBe(false);
      expect(await canDelete()).toBe(false);
      expect(deleted(world)).toBe(0);
      expect(seen(world)).toEqual(before);
      world.unreadable(null);
      await press("Try again");
      expect(await canDelete()).toBe(true);
      await press("Go to stop 1");
      expect(whereabouts()).toBe("three src/c.ts");
    },
  );

  it.each(["theirs", "a new one", "another one"])(
    "stays as it is while the list cannot tell of %s",
    async (which) => {
      const world = await startWritten();
      await world.beginsElsewhere({ parts: [walkPart("n", [THREE])], last: [] });
      await world.ends("done");
      if (which === "another one") {
        await world.beginsElsewhere();
        await world.ends("failed", { kind: "error", message: "It broke." });
      }
      const before = seen(world);
      world.ai.unread = new Set([{ theirs: "c1", "a new one": "c2" }[which] ?? "c3"]);
      // Then purr says nothing of any of this view.
      world.unreadable(BROKEN);
      await world.heard();
      expect(whereabouts()).toBe("one src/a.ts");
      expect(titles()).toContain("Stop two");
      expect(side()).toContain("The walkthrough could not be read. It is broken.");
      expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
      for (const name of ["Go to stop 1", "Show the new one", "Write a new one", "Close"]) {
        expect(has(name)).toBe(false);
      }
      expect(await canDelete()).toBe(false);
      expect(seen(world)).toEqual(before);
      world.ai.unread = new Set();
      world.unreadable(null);
      await press("Try again");
      expect(side()).not.toContain("could not be read");
      expect(side()).toContain(
        which === "another one" ? "It broke." : "The new walkthrough is ready.",
      );
      expect(await canDelete()).toBe(true);
    },
  );

  it.each([
    ["the only one, and begins none", null, false],
    ["one of another view", "c".repeat(40), true],
  ])("goes by what the list cannot tell of %s", async (_, scope, canStart) => {
    const world = await open();
    world.ai.conversations.push(makeConversation({ id: "c9", feature: "walkthrough", scope }));
    world.ai.unread = new Set(["c9"]);
    await world.heard();
    expect(has("Walk me through it")).toBe(canStart);
    expect(side().includes("could not be read")).toBe(!canStart);
  });

  it("is not deleted with one that began elsewhere, which the page could not read of", async () => {
    const world = await startWritten();
    world.ai.next("conversations", broken, "GET");
    await world.beginsElsewhere();
    expect(await canDelete()).toBe(false);
    expect(deleted(world)).toBe(0);
    expect(world.written()).toHaveLength(2);
    await press("Try again");
    expect(side()).toContain("is writing a new walkthrough");
    expect(await canDelete()).toBe(true);
  });

  /** The page as it opens at its first stop, with what is saved of the change. */
  const openAgain = async (): Promise<void> => {
    await reload({ ...AT_ONE, walkKnown: readPr(fixtureRef.locator).walkKnown ?? [] });
    await openWalkTab();
  };

  it("is told once that a new one failed, when they only closed the notice", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await walkSettled();
    await world.ends("failed", { kind: "error", message: "It broke." });
    expect(notice()).toContain("The new walkthrough could not be written");
    closeNotice();
    await walkSettled();
    expect(seen(world).filter((path) => path.includes("c2"))).toEqual(["conversations/c2/seen"]);
    await openAgain();
    expect(side()).not.toContain("It broke.");
    expect(has("Keep the old one")).toBe(false);
    expect(notice()).toBeNull();
    expect(deleted(world)).toBe(0);
  });

  it("says at the next load that they let go of a new one, when purr did not hear it", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    await world.ends("failed", { kind: "error", message: "It broke." });
    world.ai.next("conversations/c2/seen", broken);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await press("Keep the old one");
    const told = (): number => seen(world).filter((path) => path.includes("c2")).length;
    // It is not sent again by itself: by then another account can be the one that asks.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    vi.useRealTimers();
    expect(told()).toBe(1);
    expect(side()).not.toContain("broke");
    expect(world.written().at(-1)?.isNew).toBe(true);
    await openAgain();
    expect(side()).not.toContain("It broke.");
    expect(notice()).toBeNull();
    expect(told()).toBe(2);
    expect(world.written().at(-1)?.isNew).toBe(false);
    expect(paid(world)).toEqual([2, 0]);
  });

  it("names the end that was closed, and no later one that nobody saw", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await world.ends("failed", { kind: "error", message: "It broke." });
    // Another window had it go on, and this page has not heard of that.
    const last = world.written().at(-1)!;
    last.turns = [...last.turns, { ...last.turns[0]!, id: "t2" }];
    await queryClient.invalidateQueries({ predicate: ({ queryKey }) => queryKey.includes("c2") });
    await walkSettled();
    closeNotice();
    await walkSettled();
    const sent = world.ai.of("POST", "conversations/c2/seen").map(({ body }) => body["turn"]);
    expect(sent).toEqual(["t1"]);
  });

  it("offers a start once the only one there was, which came to nothing, is closed", async () => {
    const world = await start();
    await world.ends("failed", { kind: "error", message: "It broke." });
    expect(side()).toContain("It broke.");
    expect(has("Walk me through it")).toBe(false);
    closeNotice();
    await walkSettled();
    expect(seen(world)).toEqual(["conversations/c1/seen"]);
    expect(side()).not.toContain("It broke.");
    expect(has("Walk me through it")).toBe(true);
    await reload({ walkKnown: readPr(fixtureRef.locator).walkKnown ?? [] });
    await openWalkTab();
    expect(has("Walk me through it")).toBe(true);
  });

  it("is kept beside one that failed until the reader lets go of that, also asked why", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    await world.ends("failed", { kind: "error", message: "It broke." });
    // The list is open, and what is at its end is easy to miss.
    expect(notice()).toContain("The new walkthrough could not be written");
    await press("See why");
    expect(notice()).toBeNull();
    expect(focused()).toContain("It broke.");
    expect(seen(world)).not.toContain("conversations/c2/seen");
    await press("Keep the old one");
    expect(seen(world)).toContain("conversations/c2/seen");
    expect(side()).not.toContain("It broke.");
  });

  it.each([
    ["Continue", "limit"],
    ["Try again", "failed"],
  ] as const)("offers no %s while the list of them cannot be read", async (label, outcome) => {
    const world = await start(...(label === "Continue" ? [AFTER_ONE] : []));
    if (label === "Continue") await press("Go to stop 1");
    await world.ends(outcome);
    expect(has(label)).toBe(true);
    const before = paid(world);
    for (let nth = 0; nth < 2; nth++) world.ai.next("conversations", broken, "GET");
    await world.heard();
    expect(side()).toContain("The walkthrough could not be read. It is broken.");
    expect(has("Continue")).toBe(false);
    if (label === "Continue") expect(whereabouts()).toBe("one src/a.ts");
    // What is offered is to read it, and that is all it does.
    await press("Try again");
    expect(paid(world)).toEqual(before);
    await press("Try again");
    expect(side()).not.toContain("It is broken.");
    expect(has(label)).toBe(true);
  });

  it("has the Stop of the one that runs while the list of them cannot be read", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    world.ai.next("conversations", broken, "GET");
    await world.heard();
    expect(side()).toContain("The walkthrough could not be read. It is broken.");
    await press("Stop");
    expect(world.ai.of("POST", "/stop")).toHaveLength(1);
  });

  it("is deleted with one request, also what this page had not heard of, and nothing else", async () => {
    const world = await startWritten();
    const commit = "c".repeat(40);
    // Begun elsewhere since the list was read; one of a commit is another view's.
    const all = world.ai.conversations;
    world.ai.conversations = [
      ...all,
      { ...all[0]!, id: "late" },
      { ...all[0]!, id: "of-commit", scope: commit },
      { ...all[0]!, id: "question", feature: "ask" },
    ];
    await pick("Delete");
    expect(world.ai.asked.filter(({ method }) => method === "DELETE")).toHaveLength(1);
    expect(world.ai.conversations.map(({ id }) => id)).toEqual(["of-commit", "question"]);
    expect(has("Walk me through it")).toBe(true);
    expect(notice()).toBeNull();
  });

  it("stays when it could not be deleted, which is said", async () => {
    const world = await startWritten();
    world.ai.next("conversations", broken, "DELETE");
    await pick("Delete");
    expect(useUi.getState().toast?.message).toContain("Couldn't delete the walkthrough");
    expect(world.written()).toHaveLength(1);
    await openWalkTab();
    expect(whereabouts()).toBe("one src/a.ts");
    // Deleted by another window after that, it is news.
    await world.deletedElsewhere("c1");
    expect(notice()).toContain("The walkthrough you were in was deleted");
  });

  it("is deleted with all that were written before it, at the line the reader is at", async () => {
    const world = await startWritten();
    await pick("Write a new one");
    await world.brings({ parts: [walkPart("n", [THREE])], last: [] });
    await world.ends("done");
    await press("Go to stop 1");
    await pick("Delete");
    expect(world.written()).toEqual([]);
    expect(whereabouts()).toBe("files src/c.ts");
    expect(has("Walk me through it")).toBe(true);
    expect(has("More about this walkthrough")).toBe(false);
  });
});

describe("the walkthrough the reader is in", () => {
  /** Another one, with stops of the same names over other lines. */
  const OTHER = {
    parts: [walkPart("p", [walkStop("one", THREE.files, { title: "Other one" })])],
    last: [],
  };
  const written = async (): Promise<WritingWorld> => {
    const world = writingWorld(FILES);
    await world.beginsElsewhere(AFTER_TWO);
    await world.ends("done");
    return world;
  };

  it.each([
    [
      "with the notice",
      async () => {
        await showWritingPage("src/a.ts");
        await press("Go to stop 1");
      },
    ],
    [
      "by the sidebar",
      async () => {
        await showWritingPage("src/a.ts");
        await openWalkTab();
      },
    ],
    ["by a link", () => showWritingPage("src/a.ts", AT_ONE)],
    [
      "by the way back",
      async () => {
        await showWritingPage("src/a.ts", AT_ONE);
        fireEvent.click(screen.getByRole("radio", { name: "Files" }));
        await walkSettled();
        await openWalkTab();
      },
    ],
  ])("stays, once they came to it %s, whatever another window writes", async (_, enter) => {
    const world = await written();
    await enter();
    expect(whereabouts()).toBe("one src/a.ts");
    const before = titles();
    await world.beginsElsewhere(OTHER);
    expect(whereabouts()).toBe("one src/a.ts");
    expect(titles()).toEqual(before);
    expect(notice()).toContain("Stop 1 of the new walkthrough is ready");
    await press("Go to stop 1");
    expect(whereabouts()).toBe("one src/c.ts");
    expect(side()).toContain("Other one");
  });

  it("leaves no stop of its own open beside another one, whose stops have the same names", async () => {
    const world = await startWritten();
    act(() =>
      useUi.setState(({ panels }) => ({
        path: "src/b.ts",
        panels: {
          active: "side",
          panels: [...panels.panels, { id: "side", path: "src/b.ts", dir: null }],
        },
      })),
    );
    await world.beginsElsewhere(OTHER);
    await press("Go to stop 1");
    expect(whereabouts()).toBe("one src/c.ts");
    const [main, beside] = useUi.getState().panels.panels;
    expect([main?.path, main?.stop, main?.dir]).toEqual(["src/a.ts", undefined, null]);
    expect(beside?.stop).toEqual(atStop("one", "c2"));
  });

  it("is that of a stop in any panel, whichever the reader is in", async () => {
    const world = await written();
    await showWritingPage("src/a.ts", {
      ...AT_ONE,
      path: "src/b.ts",
      panels: {
        active: "side",
        panels: [...AT_ONE.panels!.panels, { id: "side", path: "src/b.ts", dir: null }],
      },
    });
    await world.beginsElsewhere(OTHER);
    expect(walkthroughNow()?.id).toBe("c1");
  });

  const at = (stop: StopRef): Partial<UiState> => ({
    ...AT_ONE,
    panels: { active: "main", panels: [{ id: "main", path: "src/a.ts", dir: "", stop }] },
  });
  it.each([
    ["is of another walkthrough", atStop("one", "gone")],
    ["is not in it any more", atStop("four")],
  ])("shows the file of a panel that was saved at a stop that %s", async (_, stop) => {
    await written();
    await showWritingPage("src/a.ts", at(stop));
    expect(whereabouts()).toBe("files src/a.ts");
    expect(useUi.getState()).toMatchObject({ dir: null, path: "src/a.ts" });
    expect(useUi.getState().walkAsks["head"]?.held ?? null).toBeNull();
    cleanup();
    await showWritingPage("src/a.ts", at(atStop("one")));
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it.each([
    ["gone", "files src/a.ts", null],
    ["c1", "one src/a.ts", ""],
  ])("comes back to a scope left at a stop of %s as %s", async (walk, there, dir) => {
    await written();
    const panels = { main: { path: "src/a.ts", dir: "", stop: atStop("one", walk) } };
    await showWritingPage("src/a.ts", { locations: { head: { active: "main", panels } } });
    act(() => switchScope("c1oid0000000000"));
    await walkSettled();
    act(() => useUi.setState({ locations: { head: { active: "main", panels } } }));
    act(() => switchScope("head"));
    await walkSettled();
    expect(whereabouts()).toBe(there);
    expect(useUi.getState().dir).toBe(dir);
    expect(useUi.getState().toast?.message).toBe(dir === null ? NOT_IN_STOP : undefined);
  });

  /** The page is opened again, with what it kept of the walkthrough its reader was in. */
  const back = async (stop: StopRef): Promise<void> => {
    const { walks, walkAsks } = useUi.getState();
    await reload({ ...at(stop), walks, walkAsks });
  };

  it.each([
    ["whose file went to another stop", [walkStop("one", THREE.files), TWO]],
    ["that is gone", [TWO]],
  ])("shows the file of a panel that comes back at a stop of it %s", async (_, stops) => {
    const world = await startWritten();
    cleanup();
    await world.becomes({ parts: [walkPart("p", stops)], last: [REST] });
    await back(atStop("one"));
    expect(whereabouts()).toBe("files src/a.ts");
    expect(useUi.getState().toast?.message).toBe(NOT_IN_STOP);
    expect(useUi.getState().walkAsks["head"]?.held).toBe("c1");
  });

  it.each([
    ["whose file went to another stop", [walkStop("one", THREE.files), TWO]],
    ["that is gone", [TWO]],
  ])("shows the file of a tab that comes back at a stop of it %s", async (_, stops) => {
    const world = await startWritten();
    const { walks, walkAsks } = useUi.getState();
    // What was read of it is still there, and is from before.
    cleanup();
    await world.becomes({ parts: [walkPart("p", stops)], last: [REST] });
    await showWritingPage("src/a.ts", { ...at(atStop("one")), walks, walkAsks });
    expect(whereabouts()).toBe("files src/a.ts");
    expect(useUi.getState().toast?.message).toBe(NOT_IN_STOP);
    expect(useUi.getState().walkAsks["head"]?.held).toBe("c1");
  });

  it("leaves a reader at a stop whose file went out of it, and not at one that is gone", async () => {
    const world = await startWritten();
    const parts = [walkPart("p", [walkStop("one", THREE.files), TWO])];
    const { resize } = stubResizeObserver();
    await world.becomes({ parts, last: [REST] });
    act(() => resize(800));
    // The page, the bar and the keys are all of the file that is there now.
    expect(whereabouts()).toBe("one src/c.ts");
    const bar = screen.getByRole("group", { name: "Walkthrough" });
    expect(bar.textContent).toContain("Mark c.ts reviewed");
    expect(useUi.getState().toast).toBeNull();
    await world.becomes({ parts: [walkPart("p", [TWO])], last: [REST] });
    expect(whereabouts()).toMatch(/^files /);
    expect(useUi.getState().toast?.message).toBe(NOT_IN_STOP);
  });

  it("only goes to the file that is there now for who presses r before the page is drawn", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
        takeRecords(): IntersectionObserverEntry[] {
          return [];
        }
      },
    );
    const world = await startWritten();
    const parts = [walkPart("p", [walkStop("one", THREE.files), TWO])];
    await world.becomes({ parts, last: [REST] });
    // Nothing is measured here, so the page does not say yet what is on it.
    const bar = screen.getByRole("group", { name: "Walkthrough" });
    expect(bar.textContent).toContain("This file is not in this stop any more");
    // They were told of no other file yet, so the press is not for it.
    await markHere();
    expect(world.marked()).toEqual({});
    expect(whereabouts()).toBe("one src/c.ts");
    expect(bar.textContent).toContain("Mark c.ts reviewed");
    await markHere();
    expect(Object.keys(world.marked())).toEqual(["src/c.ts"]);
  });

  it("leaves a reader at their file where the filter hides all that the stop has left", async () => {
    const world = await startWritten();
    act(() => setFileFilterQuery("a.ts"));
    await walkSettled();
    const parts = [walkPart("p", [walkStop("one", THREE.files), TWO])];
    await world.becomes({ parts, last: [REST] });
    expect(whereabouts()).toBe("files src/a.ts");
    expect(useUi.getState().toast?.message).toBe(NOT_IN_STOP);
  });

  it("goes back to the file of a stop that was another one's", async () => {
    const world = await startWritten();
    act(() => goToStop(1));
    await walkSettled();
    await world.beginsElsewhere(OTHER);
    await press("Go to stop 1");
    expect(whereabouts()).toBe("one src/c.ts");
    const visits = useUi.getState().visits;
    expect(visits.stack.map((one) => one.kind !== "blob" && one.stop)).toContainEqual(
      atStop("one"),
    );
    const been: string[] = [];
    for (let step = 0; step < 3; step++) {
      act(() => void goBack());
      await waitFor(() => expect(currentNav()).toBeNull());
      been.push(whereabouts());
      const stop = activePanelStopRef(useUi.getState().panels);
      expect(stop === undefined || stop.walk === "c2").toBe(true);
    }
    expect(been).toContain("files src/b.ts");
    expect(useUi.getState().dir).toBeNull();
  });

  it("has the other one's Stop, also when what that was began from was used last", async () => {
    const world = await startWritten();
    const other = await world.beginsElsewhere(OTHER);
    await world.ends("done");
    await world.beginsElsewhere(undefined, { about: "new", after: other });
    const [own, first, next] = world.written();
    // Its first start is asked for again, as by a page whose answer was lost.
    world.ai.conversations = [own!, next!, { ...first!, usedAt: 99 }];
    await world.heard();
    expect(side()).toContain("Claude Code is writing a new walkthrough");
    expect(has("Stop")).toBe(true);
    expect(side()).not.toContain("The new walkthrough is ready");
  });

  it("is left for no other when that one cannot be shown, which is said", async () => {
    const world = await startWritten();
    const other = await world.beginsElsewhere(OTHER);
    await world.ends("done");
    // It has stops in the versions it was written for.
    world.ai.hasContent = () => true;
    await world.becomes(null, other);
    expect(whereabouts()).toBe("one src/a.ts");
    expect(side()).toContain("cannot be shown for this version any more");
    expect(side()).not.toContain("Loading");
    expect(has("Write a new one")).toBe(true);
    await press("Keep the old one");
    expect(side()).not.toContain("cannot be shown");
    expect(world.written()).toHaveLength(2);
  });

  it("is left for the files once it was deleted elsewhere, before another one is offered", async () => {
    const world = await startWritten();
    await world.beginsElsewhere(OTHER);
    await world.ends("done");
    await world.deletedElsewhere("c1");
    expect(whereabouts()).toBe("files src/a.ts");
    expect(notice()).toContain("The walkthrough you were in was deleted. There is another one");
    await press("Go to its first stop");
    expect(whereabouts()).toBe("one src/c.ts");
    expect(notice()).toBeNull();
  });

  it("is never taken for the one the server answers in its place", async () => {
    const world = await startWritten();
    await world.beginsElsewhere(OTHER);
    // Nothing is there to take the reader out of it yet.
    cleanup();
    await world.deletedElsewhere("c1");
    await queryClient.refetchQueries({
      predicate: ({ queryKey }) => queryKey[4] === "walkthrough",
    });
    expect(walkthroughNow()).toBeNull();
  });

  it("is left for the files when nothing is in its place", async () => {
    const world = await startWritten();
    await world.deletedElsewhere("c1");
    expect(whereabouts()).toBe("files src/a.ts");
    expect(notice()).toContain("The walkthrough you were in was deleted");
    fireEvent.click(within(screen.getByLabelText("Your walkthrough")).getByLabelText("Close"));
    expect(notice()).toBeNull();
    await openWalkTab();
    expect(has("Walk me through it")).toBe(true);
  });

  it("is not called deleted when it is there and cannot be shown", async () => {
    const world = await startWritten();
    await world.beginsElsewhere(OTHER);
    await world.becomes(null, "c1");
    expect(notice()).toContain("The walkthrough you were in cannot be shown any more");
  });

  it("offers no start of its own while another one is written", async () => {
    const world = await start(AFTER_ONE);
    await press("Go to stop 1");
    await world.ends("limit");
    expect(has("Continue")).toBe(true);
    await world.beginsElsewhere(OTHER);
    expect(has("Continue")).toBe(false);
    expect(side()).toContain("1 stop so far, 100% of the change");
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
  });
});

describe("after a push", () => {
  const TELL = "Walk me through what's new";
  const NEW = walkStop("new", THREE.files, { kind: "new", title: "New since this walkthrough" });
  const PUSHED = {
    parts: AFTER_TWO.parts,
    last: [NEW],
    push: { added: 4, gone: 1, old: 2 },
  };
  const asked = (world: WritingWorld): unknown[] =>
    world.ai.of("POST", "conversations").map(({ body }) => body.subject);
  const about = (after: string) => ({ about: "new", after });
  const bar = (): string => document.querySelector("[data-guide-bar]")!.textContent;
  const pushed = async (): Promise<WritingWorld> => {
    const world = await startWritten();
    await world.becomes(PUSHED);
    return world;
  };
  /** Opens it by its row in the list. */
  const openRow = async (title: string): Promise<void> => {
    const list = within(screen.getByRole("navigation", { name: "Walkthrough" }));
    fireEvent.click(list.getByRole("button", { name: new RegExp(`^${title}`) }));
    await walkSettled();
  };
  const tell = async (): Promise<void> => {
    fireEvent.click(screen.getAllByRole("button", { name: TELL })[0]!);
    await walkSettled();
  };

  it("says once what it did, and moves nobody", async () => {
    const world = await pushed();
    expect(whereabouts()).toBe("one src/a.ts");
    expect(notice()).toContain(
      "The change was updated: 4 lines are new, 2 explanations are from before that, 1 explanation is gone",
    );
    closeNotice();
    await world.heard();
    expect(notice()).toBeNull();
    expect(side()).toContain("4 lines are new since this was written.");
    expect(has(TELL)).toBe(true);
  });

  it("offers nothing to tell when it brought no line", async () => {
    const world = await startWritten();
    await world.becomes({ parts: AFTER_TWO.parts, last: [], push: { added: 0, gone: 0, old: 1 } });
    expect(notice()).toContain("The change was updated: 1 explanation is from before that");
    expect(has(TELL)).toBe(false);
  });

  it("has what is new told after all there was, with the reader where they are", async () => {
    const world = await startWritten();
    await press("Skip for now");
    expect(whereabouts()).toBe("two src/b.ts");
    await world.becomes(PUSHED);
    await tell();
    expect(asked(world)).toEqual([{ about: "all" }, about("c1")]);
    expect(whereabouts()).toBe("two src/b.ts");
    expect(notice()).toBeNull();
    expect(side()).toContain("Claude Code is telling you what is new");
    const before = titles();
    expect(side()).toContain("skipped");
    await world.brings({
      parts: [...AFTER_TWO.parts, walkPart("q", [THREE])],
      last: [],
      push: null,
    });
    expect(titles().slice(0, before.length)).toEqual(before);
    expect(titles().at(-1)).toBe("Part q");
    expect(bar()).toContain("Next: part 2: Part q");
    expect(side()).toContain("skipped");
    await world.ends("done");
    closeNotice();
    await markHere();
    expect(whereabouts()).toBe("three src/c.ts");
  });

  const [FIRST, SECOND] = [
    walkStop("first", [walkFile("src/c.ts", [[1, 2]])]),
    walkStop("second", [walkFile("src/c.ts", [[3, 4]])]),
  ];
  const TOLD = {
    parts: [...AFTER_TWO.parts, walkPart("q", [FIRST, SECOND])],
    last: [],
    push: null,
  };

  it("says once that what is new can be gone to, and leads back to where they were", async () => {
    const world = await pushed();
    await tell();
    expect(notice()).toBeNull();
    await world.brings({ ...TOLD, parts: [...AFTER_TWO.parts, walkPart("q", [FIRST])] });
    expect(notice()).toContain("What is new is ready");
    expect(whereabouts()).toBe("one src/a.ts");
    await world.brings(TOLD);
    await press("Go to it");
    expect(whereabouts()).toBe("first src/c.ts");
    expect(notice()).toBeNull();
    // On through what is new first, and from its last stop back.
    expect(bar()).toContain("then on to Stop second");
    await markHere();
    expect(whereabouts()).toBe("second src/c.ts");
    await world.ends("done");
    expect(bar()).toContain("then back to a.ts");
    expect(has(/^Back to your place/)).toBe(true);
    expect(notice()).toBeNull();
    await press(/^Back to your place/);
    expect(whereabouts()).toBe("one src/a.ts");
    expect(notice()).toBeNull();
  });

  it("says nothing of that to who is at a new stop already", async () => {
    const world = await pushed();
    await tell();
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await walkSettled();
    await world.brings(TOLD);
    expect(notice()).toContain("What is new is ready");
    act(() => goToStep("first\0src/c.ts"));
    await walkSettled();
    expect(notice()).toBeNull();
    act(() => goToStep("one\0src/a.ts"));
    await walkSettled();
    await world.ends("done");
    expect(notice()).toBeNull();
  });

  it("says when the filter hides all that is new, and shows it", async () => {
    const world = await pushed();
    await tell();
    act(() => setFileFilterQuery("a.ts"));
    await world.brings(TOLD);
    expect(notice()).toContain("What is new is ready, but your filter hides all of it");
    expect(has("Go to it")).toBe(false);
    const panel = within(screen.getByLabelText("Your walkthrough"));
    fireEvent.click(panel.getByRole("button", { name: "Show all files" }));
    await walkSettled();
    await press("Go to it");
    expect(whereabouts()).toBe("first src/c.ts");
  });

  it("says that what is new could not be told, and shows why", async () => {
    const world = await pushed();
    await tell();
    fireEvent.click(screen.getByRole("radio", { name: "Files" }));
    await walkSettled();
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    expect(notice()).toContain("What is new could not be told");
    await press("See why");
    expect(side()).toContain("There is no credit left.");
    expect(notice()).toBeNull();
  });

  it("says so with the list open too, and leads to the reason in it", async () => {
    const world = await pushed();
    await tell();
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    expect(notice()).toContain("What is new could not be told");
    await press("See why");
    expect(notice()).toBeNull();
    expect(focused()).toContain("There is no credit left.");
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("says why it could not be told also when another push waits, until that is closed", async () => {
    const world = await pushed();
    await tell();
    await world.becomes({ ...PUSHED, push: { added: 3, gone: 0, old: 0 } });
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    await press("See why");
    expect(focused()).toContain("There is no credit left.");
    // It is over what is offered next, which is one thing.
    expect(side()).toMatch(/There is no credit left\..*3 lines are new since/);
    expect(has("Try again")).toBe(false);
    expect(seen(world)).not.toContain("conversations/c2/seen");
    fireEvent.click(
      within(document.querySelector<HTMLElement>("[data-walk-said=end]")!).getByText("Close"),
    );
    await walkSettled();
    expect(seen(world)).toContain("conversations/c2/seen");
    expect(side()).not.toContain("There is no credit left.");
    expect(side()).toContain(TELL);
  });

  it("opens the sidebar for who asks why while it is closed", async () => {
    const world = await pushed();
    await tell();
    act(() => useUi.setState({ sidebarOpen: false }));
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    await press("See why");
    expect(useUi.getState().sidebarOpen).toBe(true);
  });

  it("keeps a stop that is open beside, since it is of the same walkthrough", async () => {
    const world = await pushed();
    act(() =>
      useUi.setState(({ panels }) => ({
        path: "src/b.ts",
        panels: {
          active: "side",
          panels: [...panels.panels, { id: "side", path: "src/b.ts", dir: null }],
        },
      })),
    );
    await tell();
    await world.brings(TOLD);
    await press("Go to it");
    expect(useUi.getState().panels.panels.map(({ stop }) => stop?.id)).toEqual(["one", "first"]);
  });

  it("offers no start from before what was told while that cannot be read", async () => {
    const world = await pushed();
    world.unreadable(BROKEN);
    await tell();
    const isWithheld = (): void => {
      expect(side()).toContain("It is broken.");
      expect(side()).not.toContain("are new since");
      expect(has(TELL)).toBe(false);
      expect(titles()).toContain("Stop one");
    };
    isWithheld();
    expect(has("Stop")).toBe(true);
    await world.ends("done");
    isWithheld();
    fireEvent.click(button("More about this walkthrough"));
    const item = await screen.findByRole("menuitem", { name: "Write a new one" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(item, { key: "Escape" });
    world.unreadable(null);
    await press("Try again");
    expect(side()).not.toContain("It is broken.");
    expect(paid(world)).toEqual([2, 0]);
  });

  const page = (): string | null => document.querySelector("[data-walk-gone]")?.textContent ?? null;
  /** At the new lines, having asked to be told of them. */
  const askedAtNew = async (): Promise<WritingWorld> => {
    const world = await pushed();
    act(() => goToStep("new-c1\0src/c.ts"));
    await walkSettled();
    expect(whereabouts()).toBe("new-c1 src/c.ts");
    await tell();
    expect(world.written()).toHaveLength(2);
    return world;
  };

  it("has a reader of the new lines wait for their stop, with the way back", async () => {
    const world = await askedAtNew();
    expect(page()).toBe("What is new is being put into stops…");
    // It is no filter that hides them.
    expect(document.querySelector("[data-guide-bar]")).toBeNull();
    await world.brings(TOLD);
    expect(page()).toBe("What is new has its stops now");
    expect(notice()).toBeNull();
    await press(/^Go to it/);
    expect(whereabouts()).toBe("first src/c.ts");
    await press("Back");
    await world.ends("done");
    expect(notice()).toBeNull();
  });

  it("leads from there and back to where they came from, by the key as by the button", async () => {
    const world = await pushed();
    // By the list: a jump, that keeps the place it left.
    await openRow("New since this walkthrough");
    expect(whereabouts()).toBe("new-c1 src/c.ts");
    await tell();
    expect(page()).toBe("What is new is being put into stops…");
    expect(has("Back to the walkthrough")).toBe(false);
    expect(has(/^Back to your place/)).toBe(true);
    await markHere();
    expect(whereabouts()).toBe("new-c1 src/c.ts");
    await world.brings(TOLD);
    expect(has("Back to the walkthrough")).toBe(false);
    await markHere();
    expect(whereabouts()).toBe("first src/c.ts");
    await press(/^Back to your place/);
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("offers nothing there while the change is still loading", async () => {
    const world = await askedAtNew();
    await world.brings(TOLD);
    expect(has(/^Go to it/)).toBe(true);
    await change(LOADING);
    expect(page()).toBe("The change is still loading…");
    expect(has(/^Go to it/)).toBe(false);
    expect(has("Back to the walkthrough")).toBe(false);
    await change({ commitsLoading: false });
    await press(/^Go to it/);
    expect(whereabouts()).toBe("first src/c.ts");
  });

  it("leads to what was told of theirs, and never to what a later push brought", async () => {
    const world = await askedAtNew();
    await world.brings(TOLD);
    await world.ends("done");
    const added = walkStop("new", [restOfA], { kind: "new", title: "New since this walkthrough" });
    await world.becomes({ ...TOLD, last: [added], push: { added: 3, gone: 0, old: 0 } });
    expect(titles()).toContain("New since this walkthrough");
    expect(page()).toBe("What is new has its stops now");
    expect(whereabouts()).toBe("new-c1 src/c.ts");
    await markHere();
    expect(whereabouts()).toBe("first src/c.ts");
  });

  it("says there that the filter hides their stops, and shows them", async () => {
    const world = await askedAtNew();
    act(() => setFileFilterQuery("a.ts"));
    await world.brings(TOLD);
    await world.ends("done");
    expect(page()).toBe("What is new has its stops now, but your filter hides all of them");
    await press(/^Show all files/);
    await press(/^Go to it/);
    expect(whereabouts()).toBe("first src/c.ts");
  });

  it("leads back to the stop that a page opened at", async () => {
    const world = await pushed();
    await tell();
    await world.brings(TOLD);
    await world.ends("done");
    await reload(AT_ONE);
    expect(whereabouts()).toBe("one src/a.ts");
    expect(notice()).toContain("What is new is ready");
    await press("Go to it");
    expect(whereabouts()).toBe("first src/c.ts");
    await press(/^Back to your place/);
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("has a reader at the last new stop wait for the next one, and says when it is there", async () => {
    const world = await pushed();
    await tell();
    const last = unplaced(...SECOND.files);
    await world.brings({ ...TOLD, last, parts: [...AFTER_TWO.parts, walkPart("q", [FIRST])] });
    await press("Go to it");
    expect(bar()).toContain("then on to the stop that is being written");
    await markHere();
    expect(endPage()).toContain("You are through what is new so far");
    expect(has(/^Back to your place/)).toBe(true);
    expect(document.querySelector("[data-guide-bar]")).toBeNull();
    await markHere();
    expect(endPage()).toContain("You are through what is new so far");
    await world.brings(TOLD);
    expect(endPage()).toContain("The next stop is readyStop second");
    expect(notice()).toBeNull();
    await markHere();
    expect(whereabouts()).toBe("second src/c.ts");
    await markHere();
    expect(endPage()).toContain("You are through what is new so far");
    await world.ends("done");
    expect(endPage()).toContain("You are through what is newGo back to your place");
    await markHere();
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("says to who waits past the last new stop that the rest does not come", async () => {
    const world = await pushed();
    await tell();
    const last = unplaced(...SECOND.files);
    await world.brings({ ...TOLD, last, parts: [...AFTER_TWO.parts, walkPart("q", [FIRST])] });
    await press("Go to it");
    await markHere();
    expect(endPage()).toContain("You are through what is new so far");
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    expect(endPage()).toContain("Not all that is new could be told");
    // Another push does not take the reason from who asks for it.
    const added = walkStop("new", [restOfA], { kind: "new", title: "New since this walkthrough" });
    const parts = [...AFTER_TWO.parts, walkPart("q", [FIRST])];
    await world.becomes({ parts, last: [added], push: { added: 3, gone: 0, old: 0 } });
    await press("See why");
    expect(focused()).toContain("There is no credit left.");
    await press(/^Back to your place/);
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("leads back from there to a stop that is open", async () => {
    await askedAtNew();
    await press("Back to the walkthrough");
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("offers no way back while no other step is shown, and goes on once theirs is", async () => {
    const world = await askedAtNew();
    act(() => setFileFilterQuery("c/c.ts"));
    await walkSettled();
    expect(page()).toBe("What is new is being put into stops…");
    expect(has("Back to the walkthrough")).toBe(false);
    await world.brings(TOLD);
    await world.ends("done");
    await markHere();
    expect(whereabouts()).toBe("first src/c.ts");
  });

  it.each([false, true])(
    "says that theirs got no stops, and why, with another push waiting: %s",
    async (isPushed) => {
      const world = await askedAtNew();
      if (isPushed) {
        const added = { ...NEW, files: [restOfA] };
        await world.becomes({ ...PUSHED, last: [added], push: { added: 3, gone: 0, old: 0 } });
      }
      await world.ends("failed", { kind: "error", message: "There is no credit left." });
      expect(page()).toBe("What is new got no stops");
      fireEvent.click(
        within(document.querySelector("[data-walk-gone]")!.parentElement!).getByRole("button", {
          name: "See why",
        }),
      );
      await walkSettled();
      expect(focused()).toContain("There is no credit left.");
      expect(whereabouts()).toBe("new-c1 src/c.ts");
      await markHere();
      expect(whereabouts()).toBe("one src/a.ts");
    },
  );

  it("shows the file of a tab that comes back at new lines that were told meanwhile", async () => {
    const world = await askedAtNew();
    const { walks, walkAsks } = useUi.getState();
    // As the tab was left, before that was asked for.
    queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey[4] === "walkthrough" });
    cleanup();
    const told = world.ai.conversations.splice(1);
    const panels = {
      active: "main",
      panels: [{ id: "main", path: "src/c.ts", dir: "", stop: atStop("new-c1") }],
    };
    await showWritingPage("src/c.ts", { panels, walks, walkAsks });
    expect(whereabouts()).toBe("new-c1 src/c.ts");
    cleanup();
    world.ai.conversations.push(...told);
    await world.ends("done");
    await world.becomes(TOLD, "c2");
    await showWritingPage("src/c.ts", { panels, walks, walkAsks });
    expect(page()).toBeNull();
    expect(whereabouts()).toBe("files src/c.ts");
    expect(useUi.getState().toast?.message).toBe(NOT_IN_STOP);
  });

  it("has the way back on the page of the end of what is new, whatever the filter shows", async () => {
    const world = await pushed();
    await tell();
    const last = unplaced(...SECOND.files);
    await world.brings({ ...TOLD, last, parts: [...AFTER_TWO.parts, walkPart("q", [FIRST])] });
    await press("Go to it");
    await markHere();
    act(() => setFileFilterQuery("nothing"));
    await walkSettled();
    expect(endPage()).toContain("You are through what is new so far");
    expect(screen.getAllByRole("button", { name: /^Back to your place/ })).toHaveLength(1);
    await world.brings({ ...TOLD, parts: [...AFTER_TWO.parts, walkPart("q", [FIRST])] });
    await world.ends("done");
    expect(endPage()).toContain("You are through what is new");
    expect(document.querySelector("[data-guide-bar]")).toBeNull();
    await change(LOADING);
    expect(button(/^Back to your place/).matches(":disabled")).toBe(true);
    await change({ commitsLoading: false });
    // Their place is one of what is hidden.
    await press(/^Back to your place/);
    expect(useUi.getState().toast?.message).toBe("a.ts is hidden by your filter");
    act(() => useUi.getState().toast?.action?.run());
    await walkSettled();
    expect(whereabouts()).toBe("one src/a.ts");
  });

  /** What was new failed before it had a stop, while the reader waits for that. */
  const failedAtNew = async (): Promise<WritingWorld> => {
    const world = await askedAtNew();
    const added = { ...NEW, files: [restOfA] };
    await world.becomes({ ...PUSHED, last: [added], push: { added: 3, gone: 0, old: 0 } });
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    return world;
  };
  const onPage = (name: string): HTMLElement | null =>
    within(document.querySelector("[data-walk-gone]")!.parentElement!).queryByRole("button", {
      name,
    });

  it("closes the reason why what is new was not told, and leaves the way to try again", async () => {
    const world = await askedAtNew();
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    expect(notice()).toContain("What is new could not be told");
    await closeSaid();
    expect(side()).not.toContain("There is no credit left.");
    expect(notice()).toBeNull();
    expect(has("Close")).toBe(false);
    // There is no reason to see any more.
    expect(onPage("See why")).toBeNull();
    expect(side()).toMatch(/\d+% of the change has no stop yet\.Try again/);
    expect(button("Try again").dataset["variant"]).toBe("default");
    await press("Try again");
    expect(asked(world).at(-1)).toEqual(about("c2"));
  });

  it("keeps the reason over the progress of one that runs, and leads to it from there", async () => {
    const world = await failedAtNew();
    await world.beginsElsewhere();
    expect(side()).toMatch(/There is no credit left\..*is writing a new walkthrough/);
    expect(has("Try again")).toBe(false);
    expect(has("Stop")).toBe(true);
    expect(notice()).toContain("What is new could not be told");
    fireEvent.click(onPage("See why")!);
    await walkSettled();
    expect(focused()).toContain("There is no credit left.");
    expect(notice()).not.toContain("could not be");
    await closeSaid();
    expect(side()).not.toContain("There is no credit left.");
    expect(side()).toContain("is writing a new walkthrough");
  });

  it("offers the read that the reason needs first, and leads to it once that is there", async () => {
    const world = await failedAtNew();
    for (let nth = 0; nth < 2; nth++) world.ai.next("conversations", broken, "GET");
    await world.heard();
    expect(has("See why")).toBe(false);
    expect(side()).toContain("The walkthrough could not be read. It is broken.");
    const before = paid(world);
    fireEvent.click(onPage("Try again")!);
    await walkSettled();
    // It failed again: what they asked for is not forgotten.
    expect(side()).toContain("The walkthrough could not be read. It is broken.");
    fireEvent.click(onPage("Try again")!);
    await walkSettled();
    expect(focused()).toContain("There is no credit left.");
    expect(notice()).not.toContain("could not be");
    expect(paid(world)).toEqual(before);
  });

  it("has the way back to their place there, whatever the filter shows", async () => {
    await pushed();
    await openRow("New since this walkthrough");
    await tell();
    act(() => setFileFilterQuery("nothing"));
    await walkSettled();
    expect(page()).toBe("What is new is being put into stops…");
    expect(has(/^Back to your place/)).toBe(true);
    expect(document.querySelector("[data-guide-bar]")).toBeNull();
    await change(LOADING);
    expect(page()).toBe("The change is still loading…");
    expect(has(/^Back to/)).toBe(false);
    await change({ commitsLoading: false });
    act(() => setFileFilterQuery(""));
    await press(/^Back to your place/);
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("leads to the first of theirs that is not reviewed yet", async () => {
    const world = await pushed();
    await markHere();
    act(() => goToStep("new-c1\0src/c.ts"));
    await walkSettled();
    await tell();
    const again = walkStop("again", ONE.files);
    const parts = [walkPart("p", [TWO]), walkPart("q", [again, SECOND])];
    await world.brings({ parts, last: [], push: null });
    await press(/^Go to it/);
    expect(whereabouts()).toBe("second src/c.ts");
  });

  it("says of one that comes while what is new is told, and tells that after it", async () => {
    const world = await pushed();
    await tell();
    const parts = [...AFTER_TWO.parts, walkPart("q", [THREE])];
    await world.becomes({ parts, last: [NEW], push: { added: 2, gone: 0, old: 3 } });
    // One thing at a time.
    expect(notice()).toContain("What is new is ready");
    closeNotice();
    expect(notice()).toContain("2 lines are new");
    // One at a time: it is offered once this one is done.
    expect(has(TELL)).toBe(false);
    expect(side()).toContain("is telling you what is new");
    await world.ends("done");
    await tell();
    expect(asked(world).at(-1)).toEqual(about("c2"));
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("tries again after what it came to, when nothing new was told", async () => {
    const world = await pushed();
    await tell();
    await world.ends("failed", { kind: "error", message: "There is no credit left." });
    expect(side()).toContain("What is new could not be told");
    expect(side()).toContain("There is no credit left.");
    expect(titles()).toContain("Stop one");
    await press("Try again");
    expect(asked(world).at(-1)).toEqual(about("c2"));
    expect(world.ai.of("POST", "/turns")).toHaveLength(0);
  });

  it("continues where a limit stopped it", async () => {
    const world = await pushed();
    await tell();
    await world.ends("limit");
    expect(side()).toContain("It stopped early. There was no new stop yet.");
    await press("Continue");
    expect(world.ai.of("POST", "conversations/c2/turns")).toHaveLength(1);
    expect(asked(world)).toHaveLength(2);
  });

  it("shows what another window began, and begins nothing more", async () => {
    const world = await pushed();
    world.ai.next(
      "conversations",
      () => {
        world.ai.conversations = [
          ...world.ai.conversations,
          {
            ...world.ai.conversations[0]!,
            id: "theirs",
            subject: { ...about("c1"), line: ["c1"] },
            usedAt: 99,
            last: "done",
          },
        ];
        return Response.json({ error: "It moved on.", code: "ai-view-changed" }, { status: 409 });
      },
      "POST",
    );
    await tell();
    await walkSettled();
    expect(side()).not.toContain("nothing was asked");
    expect(has("Refresh")).toBe(false);
    expect(world.written().map(({ id }) => id)).toEqual(["c1", "theirs"]);
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it.each([
    [409, "ai-turn-running", "Wait for the answer that is being written."],
    [400, undefined, "Every changed line is in a stop already, so nothing is new."],
  ])("says why it was refused: %s", async (status, code, error) => {
    const world = await pushed();
    world.ai.next("conversations", () => Response.json({ error, code }, { status }), "POST");
    await tell();
    expect(side()).toContain(error);
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("reads what there is again before it offers what was refused once more", async () => {
    const world = await pushed();
    const error = "Wait for the answer that is being written.";
    world.ai.next(
      "conversations",
      () => Response.json({ error, code: "ai-turn-running" }, { status: 409 }),
      "POST",
    );
    await tell();
    expect(side()).toContain(error);
    world.unreadable(BROKEN);
    await world.heard();
    expect(side()).toContain("The walkthrough could not be read. It is broken.");
    expect(side()).not.toContain(error);
    await press("Try again");
    expect(asked(world)).toHaveLength(2);
    world.unreadable(null);
    await press("Try again");
    expect(side()).toContain(error);
    expect(asked(world)).toHaveLength(2);
    await press("Try again");
    expect(asked(world).at(-1)).toEqual(about("c1"));
    expect(side()).toContain("is telling you what is new");
  });

  it("says that the rest of one cannot be shown, and offers only a new one", async () => {
    const world = await startWritten();
    await world.becomes({ ...PUSHED, isOlder: true });
    expect(side()).toContain("the rest of it cannot be shown here");
    expect(has(TELL)).toBe(false);
    expect(has("Continue")).toBe(false);
    await press("Write a new one");
    expect(asked(world).at(-1)).toEqual({ about: "all" });
  });

  it("counts what is new as not told", async () => {
    const world = await pushed();
    await tell();
    await world.becomes({
      parts: AFTER_TWO.parts,
      last: [NEW],
      push: { added: 4, gone: 0, old: 0 },
    });
    // 4 of the 8 lines.
    expect(side()).toContain("2 stops so far, 50% of the change");
  });
});

describe("what is offered under the list", () => {
  const KINDS = [
    "none",
    "running",
    "at a limit with stops",
    "failed empty",
    "failed empty and closed",
  ] as const;
  type Other = (typeof KINDS)[number];
  const TELL = "Walk me through what's new";
  const NEW = walkStop("new", THREE.files, { kind: "new", title: "New since this walkthrough" });
  const PUSHED = { parts: AFTER_TWO.parts, last: [NEW], push: { added: 4, gone: 0, old: 0 } };
  const OTHERS: Record<Other, (world: WritingWorld) => Promise<void>> = {
    none: async () => {},
    running: async (world) => void (await world.beginsElsewhere()),
    "at a limit with stops": async (world) => {
      await world.beginsElsewhere(AFTER_TWO);
      await world.ends("limit");
    },
    "failed empty": async (world) => {
      await world.beginsElsewhere();
      await world.ends("failed", { kind: "error", message: "It broke." });
    },
    "failed empty and closed": async (world) => {
      await world.beginsElsewhere();
      await world.ends("failed", { kind: "error", message: "It broke." });
      closeNotice();
      await walkSettled();
    },
  };

  /** What can be pressed there; the main one with a star. */
  const offered = (): string[] =>
    [...document.querySelectorAll<HTMLButtonElement>("[data-walk-next] button:enabled")].map(
      (one) => `${one.textContent}${one.dataset["variant"] === "primary" ? "*" : ""}`,
    );

  /** With no walkthrough and with one that is done; for each without a push, and with one. */
  const OFFERS: Record<Other, { nothing: [string[], string[]]; done: [string[], string[]] }> = {
    none: {
      nothing: [["Walk me through it*"], ["Walk me through it*"]],
      // The notice has the same, as the first thing to do.
      done: [[], [TELL]],
    },
    running: { nothing: [["Stop"], ["Stop"]], done: [["Stop"], ["Stop"]] },
    // Without another one, it is the one on screen.
    "at a limit with stops": {
      nothing: [
        ["Continue*", "Close"],
        ["Close", `${TELL}*`],
      ],
      done: [
        ["Show the new one", "Close"],
        [TELL, "Show the new one", "Close"],
      ],
    },
    "failed empty": {
      nothing: [
        ["Try again*", "Close"],
        ["Try again*", "Close"],
      ],
      done: [
        ["Try again*", "Keep the old one"],
        ["Keep the old one", `${TELL}*`],
      ],
    },
    "failed empty and closed": {
      nothing: [["Walk me through it*"], ["Walk me through it*"]],
      done: [[], [TELL]],
    },
  };

  const CASES = (["nothing", "done"] as const).flatMap((own) =>
    KINDS.flatMap((other) =>
      [false, true].flatMap((isPushed) =>
        [false, true].map((isFailed) => ({ own, other, isPushed, isFailed })),
      ),
    ),
  );

  it.each(CASES)(
    "own $own, another $other, a push waiting $isPushed, the list failed $isFailed",
    async ({ own, other, isPushed, isFailed }) => {
      const world = own === "done" ? await startWritten() : await open();
      await OTHERS[other](world);
      const shown = own === "done" || other === "at a limit with stops";
      if (isPushed && shown) await world.becomes(PUSHED, "c1");
      if (isFailed) {
        world.ai.next("conversations", broken, "GET");
        await world.heard();
      }
      const isRunning = other === "running";
      const expected = isFailed
        ? ["Try again*", ...(isRunning ? ["Stop"] : [])]
        : OFFERS[other][own][isPushed ? 1 : 0];
      expect(offered()).toEqual(expected);
      // One thing to do first at most, in each of the places that offer something.
      for (const place of ["[data-walk-next]", "[data-guide-bar]", "[data-walk-notice]"]) {
        const mains = document.querySelectorAll(`${place} [data-variant=primary]`);
        expect(mains.length).toBeLessThanOrEqual(1);
      }
      expect(offered().includes("Stop")).toBe(isRunning);
      if (!isFailed) return;
      const before = paid(world);
      expect(notice() ?? "").not.toContain(TELL);
      await press("Try again");
      expect(paid(world)).toEqual(before);
    },
  );
});
