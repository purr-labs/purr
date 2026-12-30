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

const FILES = {
  "src/a.ts": [" 3", "+2", " 10", "+3", " 3"],
  "src/b.ts": [" 3", "-1", "+1", " 3"],
  "src/c.ts": ["+4", " 3"],
};
const WALK = makeWalkthrough(
  [
    walkPart("p", [
      walkStop("one", [walkFile("src/a.ts", [[4, 5]]), walkFile("src/b.ts", [[4, 4]], [[4, 4]])]),
      walkStop("two", [walkFile("src/a.ts", [[16, 18]])]),
    ]),
    walkPart("q", [walkStop("three", [walkFile("src/c.ts", [[1, 4]])])]),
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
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
