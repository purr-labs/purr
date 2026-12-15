// A change's network policy is TanStack's, registered by its locator: a change no account serves
// (a local change) reaches purr's own server whatever the browser's internet says, and its writes
// and refresh run while the browser is offline; a GitHub PR's wait for the browser, as TanStack's
// default does. The one exception is a PR's plain writes (`runPrWrite`), which post at once for
// every change: purr's own server answers them offline itself.

import { afterEach, describe, expect, it, vi } from "vitest";
import { onlineManager } from "@tanstack/react-query";

import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { makeSession, testRef } from "../test/fixtures.tsx";
import { runPrWrite } from "./acting.ts";
import { runDescriptionMutation, runSessionRefresh } from "./sessionMutations.ts";

afterEach(() => {
  onlineManager.setOnline(true);
  queryClient.clear();
  useUi.setState({ pr: null, tabs: [] });
});

type Ref = ReturnType<typeof testRef>;

/**
 * Whether `started` was called before the browser came back online. Each case names its own
 * change: a locator's policy, once registered, is its for the window's life.
 */
const ranWhileOffline = async (
  start: (ref: Ref, started: () => void) => Promise<unknown>,
  ref: Ref,
): Promise<boolean> => {
  useUi.setState({ pr: ref, tabs: [ref] });
  onlineManager.setOnline(false);
  let ran = false;
  const done = start(ref, () => {
    ran = true;
  });
  await new Promise((settle) => setTimeout(settle, 30));
  const offline = ran;
  onlineManager.setOnline(true);
  // What a mounted client does when the browser comes back online.
  await queryClient.resumePausedMutations();
  await done;
  return offline;
};

const local = (number: number): Ref => ({ ...testRef(number), needsAccount: false });

describe("a change's network policy", () => {
  it.each([
    ["a change no account serves", true, local(201)] as const,
    ["a GitHub PR", false, testRef(202)] as const,
  ])("a refresh of %s, while the browser is offline, runs: %s", async (_, runs, ref) => {
    const ran = await ranWhileOffline(
      (target, started) =>
        runSessionRefresh(queryClient, target, async () => {
          started();
          return makeSession();
        }),
      ref,
    );
    expect(ran).toBe(runs);
  });

  it.each([
    ["a change no account serves", true, local(203)] as const,
    ["a GitHub PR", false, testRef(204)] as const,
  ])("a write of %s, while the browser is offline, runs: %s", async (_, runs, ref) => {
    const ran = await ranWhileOffline(
      (target, started) =>
        runDescriptionMutation(queryClient, target, "body", async () => {
          started();
          return { body: "body" };
        }),
      ref,
    );
    expect(ran).toBe(runs);
  });

  it("a GitHub PR's read, while the browser is offline, waits for it", async () => {
    const ref = testRef(205);
    useUi.setState({ pr: ref, tabs: [ref] });
    onlineManager.setOnline(false);
    let ran = false;
    const read = queryClient.fetchQuery({
      queryKey: ["pr", ref.locator, "probe"],
      queryFn: () => {
        ran = true;
        return Promise.resolve(1);
      },
    });
    await new Promise((settle) => setTimeout(settle, 30));
    expect(ran).toBe(false);
    expect(queryClient.getQueryState(["pr", ref.locator, "probe"])?.fetchStatus).toBe("paused");
    await queryClient.cancelQueries({ queryKey: ["pr", ref.locator, "probe"] });
    await read.catch(() => undefined);
  });

  it("a GitHub PR's plain write, while the browser is offline, runs: the one exception", async () => {
    const ran = await ranWhileOffline(
      (target, started) =>
        runPrWrite(target, async () => {
          started();
          return 1;
        }),
      testRef(206),
    );
    expect(ran).toBe(true);
  });

  it("as the UI state's refs change, looks at and registers the refs it takes on alone", () => {
    const [a, b, c] = [local(207), local(208), local(209)];
    useUi.setState({ pr: a, tabs: [a, b] });
    const looked = vi.spyOn(queryClient, "getQueryDefaults");
    const registered = vi.spyOn(queryClient, "setQueryDefaults");
    try {
      useUi.setState({ tabs: [a, b, c] });
      expect(looked.mock.calls.map(([key]) => key[1])).toEqual([c.locator]);
      expect(registered.mock.calls.map(([key]) => key[1])).toEqual([c.locator]);
    } finally {
      looked.mockRestore();
      registered.mockRestore();
    }
  });

  it("a change whose policy is registered is not registered again for a new ref of it", () => {
    const a = local(210);
    useUi.setState({ pr: a, tabs: [a] });
    const registered = vi.spyOn(queryClient, "setQueryDefaults");
    try {
      const described = { ...a, title: "described" };
      useUi.setState({ pr: described, tabs: [described] });
      expect(registered).not.toHaveBeenCalled();
    } finally {
      registered.mockRestore();
    }
  });
});
