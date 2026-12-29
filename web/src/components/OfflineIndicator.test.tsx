import { queryClient } from "../queryClient.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ApiError } from "../api.ts";
import { enqueue, RECOVERING_TEXT } from "../lib/reviewQueue.ts";
import type { ConnectivityPayload, HostEntry } from "@purr/api-types";
import type { ReactElement, ReactNode } from "react";

import { makeConnectivity, resetUi, fixtureRef } from "../test/fixtures.tsx";
import {
  reviewQuery,
  notesQuery,
  statusQuery,
  checksQuery,
  checkAnnotationsQuery,
  activityQuery,
  prSearchQuery,
  browsePrsQuery,
  recentPrsQuery,
  sessionQuery,
  diffQuery,
  rangeViewQuery,
} from "../queries.ts";
import { useUi } from "../store.ts";
import { OfflineIndicator } from "./OfflineIndicator.tsx";
import {
  hostsAnswer,
  loadingHost,
  makeAuth,
  readyHost,
  seedAuth,
  seedConnectivity,
} from "../test/hosts.ts";
import { adoptHosts } from "../lib/hostRevisions.ts";

/** Renders the indicator with a seeded connectivity payload; returns a setter
 * that updates it in place (what a later poll observing a change does). */
const renderIndicator = (
  initial: ConnectivityPayload,
  variant: "pr" | "landing" = "pr",
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  }),
  servedWithoutConnection = false,
): { setConnectivity: (payload: ConnectivityPayload) => Promise<void> } => {
  seedAuth(makeAuth(), initial);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<OfflineIndicator variant={variant} servedWithoutConnection={servedWithoutConnection} />, {
    wrapper,
  });
  return {
    // Async: React Query batches observer notifications through a setTimeout
    // tick, so the re-render (and its transition effects) land only after a
    // macrotask flush inside act.
    setConnectivity: (payload) =>
      act(async () => {
        seedConnectivity(payload);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }),
  };
};

describe("OfflineIndicator", () => {
  beforeEach(() => resetUi());

  it("renders nothing while online", () => {
    renderIndicator(makeConnectivity());
    expect(screen.queryByRole("status")).toBeNull();
    expect(useUi.getState().toast).toBeNull();
  });

  it("shows the cloud-off Offline chip when the server reports GitHub unreachable", () => {
    renderIndicator(makeConnectivity({ online: false }));
    const chip = screen.getByRole("status");
    expect(chip.textContent).toContain("Offline");
    expect(chip.querySelector("svg[data-cloud-off-icon]")).toBeTruthy();
  });

  it("on a tab no connection reaches, GitHub's outage shows no chip and its toasts name GitHub", async () => {
    resetUi({ pr: fixtureRef, routeSettled: true });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const { setConnectivity } = renderIndicator(makeConnectivity(), "pr", client, true);
    await setConnectivity(makeConnectivity({ online: false }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(useUi.getState().toast?.message).toBe(
      "GitHub is unreachable — comments on its PRs will be saved locally and synced later",
    );
    await setConnectivity(makeConnectivity());
    expect(useUi.getState().toast?.message).toBe("GitHub is reachable again");
  });

  it("counts queued outbox comments on the chip", () => {
    renderIndicator(makeConnectivity({ online: false, outboxCount: 3 }));
    expect(screen.getByRole("status").textContent).toContain("3 pending");
  });

  it("toasts on the online→offline transition (but not on first observation)", async () => {
    const { setConnectivity } = renderIndicator(makeConnectivity());
    expect(useUi.getState().toast).toBeNull();
    await setConnectivity(makeConnectivity({ online: false }));
    expect(useUi.getState().toast?.message).toContain("You're offline");
  });

  it("does not toast when the page loads already offline — that's a state, not a transition", () => {
    renderIndicator(makeConnectivity({ online: false }));
    expect(useUi.getState().toast).toBeNull();
  });

  it("toasts 'Back online — syncing…' on reconnect with comments queued", async () => {
    const { setConnectivity } = renderIndicator(
      makeConnectivity({ online: false, outboxCount: 2 }),
    );
    await setConnectivity(makeConnectivity({ online: true, outboxCount: 2 }));
    expect(useUi.getState().toast?.message).toBe("Back online — syncing…");
  });

  it("toasts a plain 'Back online' when nothing is queued", async () => {
    const { setConnectivity } = renderIndicator(makeConnectivity({ online: false }));
    await setConnectivity(makeConnectivity({ online: true }));
    expect(useUi.getState().toast?.message).toBe("Back online");
  });

  it("toasts the replay outcome when a NEW lastSync lands", async () => {
    const { setConnectivity } = renderIndicator(makeConnectivity());
    await setConnectivity(
      makeConnectivity({
        lastSync: { synced: 2, failed: 0, at: "2026-09-01T00:01:00Z" },
      }),
    );
    expect(useUi.getState().toast?.message).toBe("Synced 2 pending comments");
  });

  it("singularizes a one-comment sync", async () => {
    const { setConnectivity } = renderIndicator(makeConnectivity());
    await setConnectivity(
      makeConnectivity({ lastSync: { synced: 1, failed: 0, at: "2026-09-01T00:01:00Z" } }),
    );
    expect(useUi.getState().toast?.message).toBe("Synced 1 pending comment");
  });

  it("reports kept-locally failures from a partial replay", async () => {
    const { setConnectivity } = renderIndicator(makeConnectivity());
    await setConnectivity(
      makeConnectivity({
        outboxCount: 2,
        lastSync: { synced: 1, failed: 2, at: "2026-09-01T00:01:00Z" },
      }),
    );
    expect(useUi.getState().toast?.message).toBe(
      "Couldn't sync 2 comments — kept locally (1 synced)",
    );
  });

  it("never toasts a lastSync that predates this page load", () => {
    renderIndicator(
      makeConnectivity({ lastSync: { synced: 5, failed: 0, at: "2026-08-31T00:00:00Z" } }),
    );
    expect(useUi.getState().toast).toBeNull();
  });
});

/**
 * Reconnect used to invalidate `["review"]` alone, so `pr-search` and `pr-browse`
 * kept their offline answers for a full 60s `staleTime` — the landing went on
 * saying "Offline — showing what purr already has" long after purr was back, with
 * nothing to click.
 */
describe("OfflineIndicator reconnect refresh", () => {
  beforeEach(() => resetUi());

  it("invalidates every connectivity-dependent family when purr comes back", async () => {
    let capturedPredicate: ((q: any) => boolean) | undefined;
    const spy = vi
      .spyOn(queryClient, "invalidateQueries")
      // oxlint-disable-next-line typescript/no-explicit-any
      .mockImplementation((filters?: any) => {
        if (filters?.predicate) capturedPredicate = filters.predicate;
        return Promise.resolve();
      });
    try {
      // Offline first: the refresh fires on the TRANSITION, not the first reading.
      const { setConnectivity } = renderIndicator(makeConnectivity({ online: false }));
      capturedPredicate = undefined;
      await setConnectivity(makeConnectivity({ online: true }));

      expect(capturedPredicate).toBeDefined();
      expect(capturedPredicate!(reviewQuery(fixtureRef))).toBe(true);
      expect(capturedPredicate!(notesQuery(fixtureRef, "snap"))).toBe(true);
      expect(capturedPredicate!(statusQuery(fixtureRef))).toBe(true);
      expect(capturedPredicate!(checksQuery(fixtureRef))).toBe(true);
      expect(capturedPredicate!(checkAnnotationsQuery(fixtureRef, "snap"))).toBe(true);
      expect(capturedPredicate!(activityQuery([fixtureRef]))).toBe(true);
      expect(capturedPredicate!(prSearchQuery("scope", "q"))).toBe(true);
      expect(
        capturedPredicate!(
          browsePrsQuery({
            scope: "s",
            filter: "involves",
            state: "open",
            sort: "updated-desc",
            recentlyClosed: false,
            unresolvedThreads: false,
          }),
        ),
      ).toBe(true);
      expect(capturedPredicate!(recentPrsQuery())).toBe(true);

      // Non-connectivity queries are spared
      expect(capturedPredicate!(sessionQuery(fixtureRef))).toBe(false);
      expect(capturedPredicate!(diffQuery(fixtureRef, "snap", "scope", "path.ts", 3, false))).toBe(
        false,
      );
      expect(capturedPredicate!(rangeViewQuery(fixtureRef, "snap", "head", "shown"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("re-asks nothing while the server that was out of reach loads again, until it is reached", async () => {
    const spy = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
    try {
      renderIndicator(makeConnectivity({ online: false }));
      spy.mockClear();
      const adopt = (entry: HostEntry): Promise<void> =>
        act(async () => {
          await adoptHosts(hostsAnswer(entry));
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      await adopt(loadingHost());
      expect(screen.getByRole("status").textContent).toContain("Offline");
      expect(spy).not.toHaveBeenCalled();
      await adopt(readyHost(makeAuth(), makeConnectivity({ online: true })));
      expect(screen.queryByRole("status")).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("re-asks nothing while it stays offline", async () => {
    const spy = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
    try {
      const { setConnectivity } = renderIndicator(makeConnectivity({ online: false }));
      spy.mockClear();
      await setConnectivity(makeConnectivity({ online: false, outboxCount: 2 }));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("shows an offline chip on the landing, which had none", () => {
    renderIndicator(makeConnectivity({ online: false }), "landing");
    expect(screen.getByRole("status").textContent).toContain("Offline");
  });

  it("while the PR's writes are held for recovery it says so and offers Recover now", async () => {
    const posts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts.push(url);
        const body = url.endsWith("/recover")
          ? { stamp: { epoch: 9, revision: 1 } }
          : { status: "committed", receipt: { committed: 1 } };
        return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
      }),
    );
    renderIndicator(makeConnectivity());
    const held = enqueue(fixtureRef, {
      intent: {
        scope: "head",
        revs: { base: "b", head: "h" },
        headRevs: { base: "b", head: "h" },
        change: { kind: "check", verdicts: new Map([["a.ts", true]]) },
        seq: 1,
      },
      send: () => Promise.reject(new ApiError("needs recovery", 503, "change_needs_recovery")),
      landed: () => {},
    });

    await waitFor(() => expect(screen.getByRole("status").textContent).toContain(RECOVERING_TEXT));
    fireEvent.click(screen.getByRole("button", { name: "Recover now" }));

    await expect(held).resolves.toMatchObject({ kind: "committed" });
    expect(posts).toEqual(["/api/pr/L1/recover"]);
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    vi.unstubAllGlobals();
  });
});
