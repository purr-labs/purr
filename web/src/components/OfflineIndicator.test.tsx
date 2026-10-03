import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import type { ConnectivityPayload } from "@purr/api-types";
import type { ReactElement, ReactNode } from "react";

import { makeConnectivity, resetUi } from "../test/fixtures.tsx";
import { connectivityKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { OfflineIndicator } from "./OfflineIndicator.tsx";

/** Renders the indicator with a seeded connectivity payload; returns a setter
 * that updates it in place (what a later poll observing a change does). */
const renderIndicator = (
  initial: ConnectivityPayload,
  variant: "pr" | "landing" = "pr",
): { setConnectivity: (payload: ConnectivityPayload) => Promise<void> } => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(connectivityKey, initial);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<OfflineIndicator variant={variant} />, { wrapper });
  return {
    // Async: React Query batches observer notifications through a setTimeout
    // tick, so the re-render (and its transition effects) land only after a
    // macrotask flush inside act.
    setConnectivity: (payload) =>
      act(async () => {
        client.setQueryData(connectivityKey, payload);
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
    expect(chip.querySelector("svg.cloud-off-icon")).toBeTruthy();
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
    const invalidated: unknown[] = [];
    const spy = vi
      .spyOn(queryClient, "invalidateQueries")
      .mockImplementation((filters?: { queryKey?: unknown }) => {
        invalidated.push(filters?.queryKey);
        return Promise.resolve();
      });
    try {
      // Offline first: the refresh fires on the TRANSITION, not the first reading.
      const { setConnectivity } = renderIndicator(makeConnectivity({ online: false }));
      invalidated.length = 0;
      await setConnectivity(makeConnectivity({ online: true }));

      const families = invalidated.map((key) => (Array.isArray(key) ? key[0] : key));
      for (const family of [
        "review",
        "notes",
        "pr-status",
        "pr-checks",
        "check-annotations",
        "activity",
        "pr-search",
        "pr-browse",
        "recent-prs",
      ]) {
        expect(families, `${family} must be re-asked on reconnect`).toContain(family);
      }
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
});
