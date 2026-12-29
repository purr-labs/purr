// What the landing offers is asked for again by whoever follows a replaced demo change, and by the
// page as it is told of the same replacement: whichever read is overtaken, no one is answered with
// what was offered before.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { LaunchPayload, LocalChangeOfferPayload } from "@purr/api-types";

import { handleHostsChanged, handleStatusChanged } from "./lib/events.ts";
import { launchKey } from "./queries/keys.ts";
import { useLaunch } from "./queries/launch.ts";
import { queryClient } from "./queryClient.ts";
import { fixtureRef } from "./test/fixtures.tsx";
import { launchAnswer, resetAccountRevisionForTests } from "./test/hosts.ts";
import { currentTourChange } from "./tourChange.ts";

const offer = (locator: string): LocalChangeOfferPayload => ({
  ref: { ...fixtureRef, locator },
  title: "Demo",
  tour: true,
  scenario: { id: "typescript", language: "TypeScript" },
});
const OLD = offer("demo:local:sandbox#1");
const NEW = offer("demo:local:sandbox#2");

/** The reads the server has been asked for, each answered when the test says. */
let reads: ((offers: LocalChangeOfferPayload[]) => void)[] = [];

const offersOf = (answer: LaunchPayload): LocalChangeOfferPayload[] => answer.localChanges;

beforeEach(() => {
  reads = [];
  queryClient.clear();
  resetAccountRevisionForTests();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          reads.push((localChanges) =>
            resolve(new Response(JSON.stringify(launchAnswer({ localChanges })))),
          );
        }),
    ),
  );
});
afterEach(() => {
  queryClient.clear();
  resetAccountRevisionForTests();
  vi.unstubAllGlobals();
});

/** The page, which reads the launch as long as it is open. */
const openPage = () =>
  renderHook(() => useLaunch(offersOf), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });

/** Answers the last read asked for, once the first was asked for again. */
const answerLast = async (offers: LocalChangeOfferPayload[]): Promise<void> => {
  await waitFor(() => expect(reads.length).toBeGreaterThan(1));
  await act(async () => reads.at(-1)!(offers));
};

const TOLD = [
  ["the change moved", () => handleStatusChanged(JSON.stringify({ locator: OLD.ref.locator }))],
  ["the servers changed", () => handleHostsChanged()],
] as const;

describe("the change offered now in place of a replaced one", () => {
  it.each(TOLD)("is the new one when the page is told that %s as it is read", async (_, tell) => {
    queryClient.setQueryData(launchKey, launchAnswer({ localChanges: [OLD] }));
    openPage();
    const next = currentTourChange("typescript", OLD.ref.locator);
    await waitFor(() => expect(reads).toHaveLength(1));
    act(() => void tell());
    await answerLast([NEW]);
    expect((await next)?.locator).toBe(NEW.ref.locator);
  });

  it("is the new one when the page is told several times in a row", async () => {
    queryClient.setQueryData(launchKey, launchAnswer({ localChanges: [OLD] }));
    openPage();
    const next = currentTourChange("typescript", OLD.ref.locator);
    act(() => {
      for (const [, tell] of TOLD) tell();
      handleHostsChanged();
    });
    await answerLast([NEW]);
    expect((await next)?.locator).toBe(NEW.ref.locator);
  });

  it("is the new one when the page's first read is given up, however often", async () => {
    const page = openPage();
    await waitFor(() => expect(reads).toHaveLength(1));
    const next = currentTourChange("typescript", OLD.ref.locator);
    act(() => {
      handleHostsChanged();
      handleHostsChanged();
    });
    await answerLast([NEW]);
    expect((await next)?.locator).toBe(NEW.ref.locator);
    await waitFor(() => expect(page.result.current.data).toEqual([NEW]));
    expect(queryClient.isFetching({ queryKey: launchKey })).toBe(0);
  });

  it("is what its own read says when nothing on the page would ask again", async () => {
    const next = currentTourChange("typescript", OLD.ref.locator);
    await waitFor(() => expect(reads).toHaveLength(1));
    handleHostsChanged();
    reads[0]!([NEW]);
    expect((await next)?.locator).toBe(NEW.ref.locator);
  });
});
