// The keys of the app in a walkthrough, pressed in the app itself: each has another owner outside
// of one, and what is open decides about Escape.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { SessionPayload } from "@purr/api-types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { incarnationOf } from "./api.ts";
import { sessionKey } from "./queries.ts";
import { aiWalkthroughKey, isAiWalkthroughKeyOf } from "./queries/keys.ts";
import { queryClient } from "./queryClient.ts";
import { dismissToast, setFileFilterQuery, useUi } from "./store.ts";
import { fixtureRef, makeSession } from "./test/fixtures.tsx";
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

describe("the page around a walkthrough", () => {
  it("reads it in few places, however many parts of the page ask for it", async () => {
    await boot();
    /** By all of its keys: the reader's own, and that of the one the server picks. */
    const readers = (): number =>
      queryClient
        .getQueryCache()
        .findAll({ predicate: ({ queryKey }) => isAiWalkthroughKeyOf(fixtureRef, queryKey) })
        .reduce((sum, query) => sum + query.getObserversCount(), 0);
    const inStop = readers();
    act(() => setSidebarMode("files"));
    await walkSettled();
    await press("j");
    expect(whereabouts()).toBe("files src/b.ts");
    const inFiles = readers();
    // One for the page, one for what is said of it, and few more: not one for each part that asks.
    expect(Math.min(inStop, inFiles)).toBeGreaterThan(0);
    expect(inStop).toBeLessThanOrEqual(6);
    expect(inFiles).toBeLessThanOrEqual(4);
  });
});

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

describe("n and p with a group of the same edit", () => {
  const swap = (path: string) => walkFile(path, [[4, 4]], [[4, 4]]);
  const EDIT = [" 3", "-1", "+1", " 3"];
  const files = {
    "src/a.ts": [" 3", "+1", " 3"],
    "src/b.ts": EDIT,
    "src/c.ts": EDIT,
    "src/d.ts": ["+1", " 3"],
  };
  const GROUP = walkStop("same", [swap("src/b.ts"), swap("src/c.ts")], {
    kind: "same",
    title: "Every caller",
    places: 2,
    swaps: [{ from: "getUser", to: "fetchUser" }],
  });
  const before = walkStop("before", [walkFile("src/a.ts", [[4, 4]])]);
  const after = walkStop("after", [walkFile("src/d.ts", [[1, 1]])]);
  const said = (): string | undefined => useUi.getState().toast?.message;

  it("goes to the group while some of it is left, and says so, not that all is reviewed", async () => {
    const walk = makeWalkthrough([walkPart("p", [before, GROUP])], { revs: WALK_REVS });
    const world = await bootWalkApp(walk, files);
    act(() => world.checkElsewhere(["src/b.ts"], true));
    await press("n");
    expect(focused()).toBe("before src/a.ts RIGHT:4");
    await press("n");
    // Its example is reviewed, so there is no line to go to.
    expect(whereabouts()).toBe("same src/b.ts");
    expect(bar()).toContain("Mark all 2 places reviewed");
    act(() => world.checkElsewhere(["src/a.ts"], true));
    await walkSettled();
    for (const key of ["n", "p", "n"]) {
      await press(key);
      expect(whereabouts()).toBe("same src/b.ts");
      expect(said()).toBe("What is left of this group is not shown");
    }
    await press("r");
    await press("n");
    expect(said()).toBe("Everything in this view is reviewed");
    expect(document.querySelector("[data-walk-end]")?.textContent).toContain(
      "Everything is reviewed",
    );
  });

  it("goes through its files from their last when it comes from behind", async () => {
    const walk = makeWalkthrough([walkPart("p", [before, GROUP, after])], { revs: WALK_REVS });
    await bootWalkApp(walk, files);
    await press("j");
    fireEvent.click(await screen.findByRole("button", { name: "Show the other 1" }));
    await press("j");
    await press("n");
    expect(focused()).toBe("after src/d.ts RIGHT:1");
    const been: string[] = [];
    for (let turn = 0; turn < 5; turn++) {
      await press("p");
      been.push(focused());
    }
    expect(been).toEqual([
      "same src/c.ts RIGHT:4",
      "same src/c.ts LEFT:4",
      "same src/b.ts RIGHT:4",
      "same src/b.ts LEFT:4",
      "before src/a.ts RIGHT:4",
    ]);
  });
});

describe("a group that shows none of its files", () => {
  const REST = walkStop("rest", [walkFile("bun.lock", [[1, 1]]), walkFile("go.sum", [[1, 1]])], {
    kind: "rest",
    title: "Lockfiles",
    rule: "Lockfiles are written by a tool.",
  });
  const start = async (): Promise<WalkWorld> => {
    const world = await bootWalkApp(
      { ...WALK, last: [REST] },
      { ...FILES, "bun.lock": ["+1", " 3"], "go.sum": ["+1", " 3"] },
    );
    for (let turn = 0; turn < 3; turn++) await press("j");
    expectClosed();
    return world;
  };
  const expectClosed = (): void => {
    expect(whereabouts()).toBe("rest bun.lock");
    expect(document.querySelector("[data-section-path]")).toBeNull();
    expect(bar()).toContain("Mark 2 files reviewed");
  };

  it("is there again by Escape", async () => {
    await start();
    await open(/^Part q/);
    await press("Escape");
    expectClosed();
    expect(bar()).not.toContain("You left the path");
  });

  it("is there again when something else was marked off the path", async () => {
    const world = await start();
    await open(/^Part q/);
    await press("r");
    expect(world.writes()).toEqual([{ on: ["src/c.ts"], off: [] }]);
    expectClosed();
    expect(bar()).not.toContain("You left the path");
    await press("r");
    expect(world.writes().at(-1)).toEqual({ on: ["bun.lock", "go.sum"], off: [] });
  });

  it("is there again by g and shift g", async () => {
    await start();
    await press("k");
    expect(whereabouts()).toBe("three src/c.ts");
    const { at } = useUi.getState().visits;
    // Going there is over once the list of places says so.
    const go = async (key: string, to: number): Promise<void> => {
      await press(key, { shiftKey: key === "G" });
      await waitFor(() => expect(useUi.getState().visits.at).toBe(to));
    };
    await go("g", at - 1);
    expectClosed();
    await go("g", at - 2);
    expect(whereabouts()).toBe("three src/c.ts");
    await go("G", at - 1);
    expectClosed();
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

  it("keeps a place that the filter hides, and shows it when asked", async () => {
    await boot();
    await press("n");
    expect(focused()).toBe("one src/a.ts RIGHT:4");
    await open(/^Part q/);
    act(() => setFileFilterQuery("!a.ts"));
    await press("Escape");
    expect(whereabouts()).toBe("three src/c.ts");
    const { toast } = useUi.getState();
    expect(toast?.message).toBe("a.ts is hidden by your filter");
    expect(bar()).toContain("Back to your place");
    // It is not lost when the reader does not want it now.
    act(() => dismissToast());
    act(() => setFileFilterQuery(""));
    await press("Escape");
    expect(focused()).toBe("one src/a.ts RIGHT:4");

    await open(/^Part q/);
    act(() => setFileFilterQuery("!a.ts"));
    await press("Escape");
    // The list offers to show it as well.
    fireEvent.click(screen.getAllByRole("button", { name: "Show it" }).at(-1)!);
    await walkSettled();
    expect(useUi.getState().filter.query).toBe("");
    expect(focused()).toBe("one src/a.ts RIGHT:4");
  });

  describe("to a place that the filter hides", () => {
    const offer = async (): Promise<() => void> => {
      await boot();
      await press("n");
      await open(/^Part q/);
      act(() => setFileFilterQuery("!a.ts"));
      await press("Escape");
      const { action } = useUi.getState().toast!;
      expect(action?.label).toBe("Show it");
      return action!.run;
    };
    const walks = () => useUi.getState().walks;
    const newer = { ...WALK, conversation: "c2", id: "c2" };
    const write = (walkthrough: typeof WALK): void => {
      const session = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      const key = aiWalkthroughKey(
        fixtureRef,
        incarnationOf(session),
        "snap-1",
        "head",
        "shown",
        WALK.id,
      );
      queryClient.setQueryData(key, { revs: walkthrough.revs, walkthrough });
    };

    it.each<[string, () => unknown]>([
      ["the reader goes on along the path", () => press("k")],
      [
        "another pull request is opened",
        () =>
          act(() =>
            useUi.setState({ pr: { ...fixtureRef, number: 99, locator: "other#99" }, walks: {} }),
          ),
      ],
      ["another scope is shown", () => act(() => useUi.setState({ scope: "abc123def" }))],
      ["another walkthrough is in its place", () => act(() => write(newer))],
      [
        "another place is kept",
        () =>
          act(() =>
            useUi.setState({
              walks: Object.fromEntries(
                Object.entries(walks()).map(([scope, one]) => [
                  scope,
                  { ...one, place: one.place && { ...one.place } },
                ]),
              ),
            }),
          ),
      ],
    ])("does not offer it any more once %s", async (_, leave) => {
      const run = await offer();
      await leave();
      await walkSettled();
      expect(useUi.getState().toast?.action?.label).not.toBe("Show it");
      // Also not to one who was faster than that.
      act(() => setFileFilterQuery("!unrelated"));
      const before = whereabouts();
      act(run);
      await walkSettled();
      expect(useUi.getState().filter.query).toBe("!unrelated");
      expect(whereabouts()).toBe(before);
    });

    describe("from a commit", () => {
      const withoutFile = (id: string, path: string): typeof WALK => ({
        ...WALK,
        parts: WALK.parts.map((part) => ({
          ...part,
          stops: part.stops.map((stop) =>
            stop.id === id
              ? { ...stop, files: stop.files.filter((file) => file.path !== path) }
              : stop,
          ),
        })),
      });
      const message = (): string | undefined => useUi.getState().toast?.message;
      // As the app has it: a scope that is no commit of the pull request goes back to all changes.
      const commit = makeSession().commits[0]!.oid;
      const offerThere = async (): Promise<() => void> => {
        await offer();
        act(() => useUi.setState({ scope: commit }));
        await walkSettled();
        act(() => setFileFilterQuery("!a.ts"));
        await press("Escape");
        expect(message()).toBe("a.ts is hidden by your filter");
        return useUi.getState().toast!.action!.run;
      };

      it.each([
        ["walkthrough", newer],
        ["stop", { ...WALK, parts: WALK.parts.slice(1) }],
        ["file, in a stop that stays,", withoutFile("one", "src/a.ts")],
      ])("does not offer it any more once its %s is not there", async (_, now) => {
        const run = await offerThere();
        act(() => write(now));
        expect(message()).toBeUndefined();
        act(run);
        await walkSettled();
        expect(useUi.getState()).toMatchObject({
          filter: { query: "!a.ts" },
          scope: commit,
        });
        // The key leads to that line in the file alone, and says so.
        await press("Escape");
        expect(message()).toBe("a.ts is hidden by your filter");
        act(useUi.getState().toast!.action!.run);
        await walkSettled();
        const gone = "The stop you left is not in the walkthrough any more. This is its file";
        await waitFor(() => expect(message()).toBe(gone));
        expect(focused()).toBe("files src/a.ts RIGHT:4");
        expect(useUi.getState()).toMatchObject({ scope: "head", dir: null });
        expect(walks()["head"]?.place ?? null).toBeNull();
      });
    });

    it("goes to that place, and to no other", async () => {
      const run = await offer();
      act(run);
      await walkSettled();
      expect(useUi.getState().filter.query).toBe("");
      expect(focused()).toBe("one src/a.ts RIGHT:4");
    });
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
