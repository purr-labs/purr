// The keys of the app in a walkthrough, pressed in the app itself: each has another owner outside
// of one, and what is open decides about Escape.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useUi } from "./store.ts";
import { makeWalkthrough, walkFile, walkPart, walkStop } from "./test/walkFixtures.ts";
import {
  bootWalkApp,
  walkSettled,
  whereabouts,
  WALK_REVS,
  type WalkWorld,
} from "./test/walkWorld.tsx";
import { setSidebarMode } from "./walk.ts";

const FILES = {
  "src/a.ts": [" 3", "+1", " 10", "+1", " 3"],
  "src/b.ts": [" 3", "-1", "+1", " 3"],
  "src/c.ts": ["+1", " 3"],
};
const WALK = makeWalkthrough(
  [
    walkPart("p", [
      walkStop("one", [walkFile("src/a.ts", [[4, 4]]), walkFile("src/b.ts", [[4, 4]], [[4, 4]])]),
      walkStop("two", [walkFile("src/a.ts", [[15, 15]])]),
    ]),
    walkPart("q", [walkStop("three", [walkFile("src/c.ts", [[1, 1]])])]),
  ],
  { revs: WALK_REVS },
);

const press = async (key: string, over: KeyboardEventInit = {}): Promise<void> => {
  fireEvent.keyDown(document.body, { key, ...over });
  await walkSettled();
};

const boot = async (): Promise<WalkWorld> => {
  const world = await bootWalkApp(WALK, FILES);
  await waitFor(() => expect(whereabouts()).toBe("one src/a.ts"));
  return world;
};

const open = async (name: RegExp): Promise<void> => {
  const list = screen.getByRole("navigation", { name: "Walkthrough" });
  fireEvent.click([...list.querySelectorAll("button")].find((one) => name.test(one.textContent))!);
  await walkSettled();
};

// Each key is waited for until all that it caused is over.
vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const bar = (): string => document.querySelector("[data-guide-bar]")?.textContent ?? "";
const focused = (): string => `${whereabouts()} ${useUi.getState().focusLine ?? ""}`;

describe("the keys that go along a walkthrough", () => {
  it("j and k go to the next stop and the one before, across parts, reviewed or not", async () => {
    await boot();
    await press("j");
    expect(whereabouts()).toBe("two src/a.ts");
    await press("j");
    expect(whereabouts()).toBe("three src/c.ts");
    await press("j");
    expect(whereabouts()).toBe("three src/c.ts");
    expect(bar()).not.toContain("You left the path");
    await press("k");
    await press("k");
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("n and p go to the next unreviewed change and the one before, across stops", async () => {
    await boot();
    // The last stop but one is reviewed: nothing of it is on the way.
    await press("j");
    await press("r");
    await press("k");
    await press("k");
    const been: string[] = [];
    for (let turn = 0; turn < 5; turn++) {
      await press("n");
      been.push(focused());
    }
    expect(been).toEqual([
      "one src/a.ts RIGHT:4",
      "one src/b.ts LEFT:4",
      "one src/b.ts RIGHT:4",
      "three src/c.ts RIGHT:1",
      "one src/a.ts RIGHT:4",
    ]);
    expect(useUi.getState().toast?.message).toBe("Wrapped to the first unreviewed change");
    expect(bar()).toContain("1 of 4");
    expect(bar()).not.toContain("You left the path");
    await press("p");
    expect(focused()).toBe("three src/c.ts RIGHT:1");
    expect(useUi.getState().toast?.message).toBe("Wrapped to the last unreviewed change");
    await press("p");
    expect(whereabouts()).toBe("one src/b.ts");
  });

  it("n stops at a row of what was put aside, and goes on past it closed", async () => {
    const rest = walkStop("rest", [walkFile("bun.lock", [[1, 1]])], {
      kind: "rest",
      title: "Lockfiles",
      rule: "Lockfiles are written by a tool.",
    });
    await bootWalkApp({ ...WALK, last: [rest] }, { ...FILES, "bun.lock": ["+1", " 3"] });
    await press("j");
    await press("j");
    await press("n");
    await press("n");
    expect(focused()).toBe("rest bun.lock ");
    await press("n");
    expect(focused()).toBe("one src/a.ts RIGHT:4");
    expect(useUi.getState().toast?.message).toBe("Wrapped to the first unreviewed change");
  });

  it("n says when everything is reviewed", async () => {
    await boot();
    for (let turn = 0; turn < 3; turn++) await press("r");
    await press("k");
    await press("n");
    expect(focused()).toBe("three src/c.ts RIGHT:1");
    await press("r");
    await press("k");
    await press("n");
    expect(useUi.getState().toast?.message).toBe("Everything in this view is reviewed");
  });

  it("g and shift g go back and forward between stops", async () => {
    await boot();
    await press("j");
    await press("j");
    expect(whereabouts()).toBe("three src/c.ts");
    // Going back is over once the lines are where they were.
    const go = async (key: string, at: number): Promise<void> => {
      await press(key, { shiftKey: key === "G" });
      await waitFor(() => expect(useUi.getState().visits.at).toBe(at));
    };
    await go("g", 2);
    expect(whereabouts()).toBe("two src/a.ts");
    await go("g", 1);
    expect(whereabouts()).toBe("one src/a.ts");
    await go("G", 2);
    await go("G", 3);
    expect(whereabouts()).toBe("three src/c.ts");
  });

  it("shift r marks the lines of the hunk that are the stop's, and stays", async () => {
    const world = await boot();
    await press("R", { shiftKey: true });
    expect(world.marked()).toEqual({ "src/a.ts": { oldLines: [], newLines: [4] } });
    expect(whereabouts()).toBe("one src/a.ts");
    await press("u");
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("f is off on a stop, that is a page of files already, and says so", async () => {
    await boot();
    await press("f");
    expect(whereabouts()).toBe("one src/a.ts");
    expect(useUi.getState().toast?.message).toBe("A stop already shows its files on one page");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Folder view" }).disabled).toBe(
      true,
    );
  });
});

describe("the bar of keys", () => {
  it("has those of a walkthrough while the reader is in one", async () => {
    await boot();
    const label = (): string => document.querySelector("[data-keybar-context]")?.textContent ?? "";
    expect(label()).toBe("Walkthrough");
    expect(screen.getByLabelText("Keyboard shortcut hints").textContent).toContain("Next stop");
    act(() => setSidebarMode("files"));
    await walkSettled();
    expect(label()).toBe("Diff");
  });
});

describe("the same keys in Files", () => {
  it("do what they do without a walkthrough", async () => {
    const world = await boot();
    act(() => setSidebarMode("files"));
    await walkSettled();
    await press("j");
    expect(whereabouts()).toBe("files src/b.ts");
    await press("k");
    expect(whereabouts()).toBe("files src/a.ts");
    await press("f");
    expect(useUi.getState().panels.panels[0]!.dir).toBeNull();
    await press("n");
    await press("n");
    // Lines of the next stop come right after those of this one.
    expect(focused()).toBe("files src/a.ts RIGHT:15");
    await press("r");
    expect(world.marked()["src/a.ts"]).toEqual({ oldLines: [], newLines: [4, 15] });
    expect(whereabouts()).toBe("files src/b.ts");
    await press("Escape");
    expect(whereabouts()).toBe("files src/b.ts");
  });
});

describe("Escape off the path of a walkthrough", () => {
  it("goes back to the place, and does nothing on the path", async () => {
    await boot();
    await press("Escape");
    expect(whereabouts()).toBe("one src/a.ts");
    await open(/^Part q/);
    expect(whereabouts()).toBe("three src/c.ts");
    await press("Escape");
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("closes a comment or a reply that is open first", async () => {
    await boot();
    await open(/^Part q/);
    act(() =>
      useUi.setState({
        composer: { path: "src/c.ts", side: "RIGHT", line: 2, panelId: "main" },
      }),
    );
    await walkSettled();
    await press("Escape");
    expect(useUi.getState().composer).toBeNull();
    expect(whereabouts()).toBe("three src/c.ts");
    act(() => useUi.setState({ replyTo: "T1" }));
    await press("Escape");
    expect(useUi.getState().replyTo).toBeNull();
    expect(whereabouts()).toBe("three src/c.ts");
    await press("Escape");
    expect(whereabouts()).toBe("one src/a.ts");
  });

  it("closes the review and the inbox first", async () => {
    await boot();
    await open(/^Part q/);
    act(() => useUi.setState({ drawerOpen: true }));
    await press("Escape");
    expect(useUi.getState().drawerOpen).toBe(false);
    expect(whereabouts()).toBe("three src/c.ts");
    act(() => useUi.setState({ inspector: { open: true, tab: "inbox" } }));
    await press("Escape");
    expect(whereabouts()).toBe("three src/c.ts");
    await press("Escape");
    expect(whereabouts()).toBe("one src/a.ts");
  });
});
