// The demo lives on this machine: opening it asks nothing of any server but purr's own. Its
// people are fictional, so a picture named after one of them on GitHub would tell GitHub who
// opened the demo, and show whoever holds that name there.

import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import type { DemoTourPayload } from "@purr/api-types";

import { bootApp } from "./test/appHarness.tsx";
import { capabilitiesWith, makeAuth, makeSession } from "./test/fixtures.tsx";
import { queryClient } from "./queryClient.ts";
import { authKey } from "./queries.ts";

const TOUR: DemoTourPayload = {
  pushed: false,
  merged: false,
  pushRefusal: null,
  targets: {
    movedSource: { path: "a.ts", line: 1 },
    movedTarget: { path: "b.ts", line: 1 },
    valueFlow: { path: "a.ts", line: 1, column: 1, symbol: "a" },
    inboxThreads: [],
  },
};

/** Whether `url` names this machine: a path on purr's own origin, or loopback. */
const isLoopback = (url: string): boolean => {
  const parsed = new URL(url, "http://127.0.0.1:7777/");
  return ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
};

describe("opening the demo", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("asks nothing of any server but purr's own: no request and no picture leaves this machine", async () => {
    const fetch = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetch);
    // The demo's change, as its provider serves it: its people are its own, with no pictures.
    // A GitHub account is signed in beside it, its host known.
    const session = makeSession({
      provider: { demo: TOUR },
      capabilities: capabilitiesWith("batchedReview", "reactions"),
    });
    await bootApp({ ...session, pr: { ...session.pr, author: "dana-whitfield" } }, (client) =>
      client.setQueryData(authKey(), makeAuth()),
    );
    await waitFor(() => expect(document.querySelector("[data-demo-tour]")).not.toBeNull());
    // The change's people are shown, by their initials.
    await waitFor(() =>
      expect(document.querySelectorAll("[data-avatar-fallback]").length).toBeGreaterThan(0),
    );
    const asked = [
      ...fetch.mock.calls.map(([url]) => url),
      ...[...document.querySelectorAll("img")].map((img) => img.getAttribute("src") ?? ""),
    ];
    expect(asked.filter((url) => !isLoopback(url))).toEqual([]);
  });
});
