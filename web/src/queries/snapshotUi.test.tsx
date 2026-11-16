import { configure as configureTestingLibrary } from "@testing-library/react";
import { runSessionRefresh } from "./sessionMutations.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { SnapshotChangedError } from "../api.ts";
import {
  authKey,
  blobKey,
  bootKey,
  commitDetailKey,
  connectivityKey,
  diffKey,
  historyKey,
  lineHistoryPageKey,
  moveComparisonKey,
  notesKey,
  recentPrsKey,
  repoFileBlameKey,
  reviewKey,
  sessionKey,
  statusKey,
} from "../queries.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeSession,
  makeStatus,
  onlineConnectivity,
  resetUi,
  unchangedStatus,
} from "../test/fixtures.tsx";
import { Toolbar } from "../components/Toolbar.tsx";
import { DiffPane } from "../components/DiffPane.tsx";
import { App } from "../App.tsx";
import { BlobPane } from "../components/BlobPane.tsx";
import { CommitViewer } from "../components/CommitViewer.tsx";
import { HistorySection, LineBlame } from "../components/BlamePanel.tsx";
import { NotesPanel } from "../components/NotesPanel.tsx";
import { SearchStatusLine } from "../components/SearchPanel.tsx";
import { MoveComparison } from "../components/MoveComparison.tsx";
import { MoveIndexStatusBanner } from "../components/MoveMarkers.tsx";
import { usePurrEvents } from "../lib/events.ts";
import {
  clearElsewhere,
  elsewhere,
  markElsewhere,
  onSnapshotConflict,
  pinned,
} from "./snapshot.ts";
import { diffQuery, diffShapeQuery } from "./diff.ts";
import { sessionQuery } from "./session.ts";
import { SNAPSHOT_CHANGED_NOTICE } from "../components/SnapshotChangedNotice.tsx";
import { queryClient } from "../queryClient.ts";
import { checkAnnotationsQuery } from "./checkAnnotations.ts";
import { commitChecksQuery } from "./commitChecks.ts";
import { dependencyChangesQuery } from "./dependencies.ts";
import { fileBlameQuery } from "./blame.ts";
import { historyQuery } from "./history.ts";
import { lineMapQuery } from "./linemap.ts";
import { blobLinesQuery } from "./lines.ts";
import {
  moveComparisonQuery,
  movedSinceReviewComparisonQuery,
  movedSinceReviewQuery,
  movesQuery,
} from "./moves.ts";
import { commitDetailQuery, nextCommitQuery, commitDiffQuery } from "./commits.ts";
import { prBlobQuery } from "./blob.ts";
import { rangeViewQuery } from "./range.ts";
import { marksQuery } from "./marks.ts";
import { notesQuery } from "./notes.ts";
import { searchQuery } from "./search.ts";

// Minimal EventSource mock for SSE events
class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  listeners: Record<string, EventListener[]> = {};
  readyState: number = 0;
  close = vi.fn(() => {
    this.readyState = 2;
  });

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    if (this.listeners[type]) {
      this.listeners[type] = this.listeners[type].filter((l) => l !== listener);
    }
  }

  emit(type: string, data?: unknown): void {
    const event = new MessageEvent(type, {
      data: typeof data === "string" ? data : JSON.stringify(data),
    });
    for (const listener of this.listeners[type] ?? []) {
      listener(event);
    }
  }
}

const tooltipTextOf = (trigger: HTMLElement): string | null => {
  fireEvent.focus(trigger);
  const text = screen.getByRole("tooltip").textContent;
  fireEvent.blur(trigger);
  return text;
};

const makeDiffData = (text: string, path = "src/widget.ts") => ({
  files: [
    {
      path,
      displayPath: path,
      oldPath: null,
      oldBlob: "b1",
      newBlob: "b2",
      status: "modified" as const,
      binary: false,
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: [
            {
              type: "add" as const,
              oldNumber: null,
              newNumber: 1,
              text,
            },
          ],
        },
      ],
      additions: 1,
      deletions: 0,
    },
  ],
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
});

// Transient failures settle after the production quick-retry window.
configureTestingLibrary({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

describe("snapshot changes across windows (UI)", () => {
  let client: QueryClient;

  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    client = queryClient;
    client.clear();

    clearElsewhere(fixtureRef);
    resetUi({
      pr: fixtureRef,
      tabs: [fixtureRef],
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: false,
      booted: true,
      routeSettled: true,
      panels: {
        panels: [{ id: "p1", path: "src/widget.ts", rev: "head-sha", dir: null }],
        active: "p1",
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearElsewhere(fixtureRef);
    client.clear();
  });

  const setupPrData = (snapshotId = "A", diffText = "line_from_snapshot_A") => {
    const session = makeSession({ snapshotId, head: "head-sha", base: "base-sha" });
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(bootKey(), {
      state: "signed-in",
      initialPr: fixtureRef,
      currentRepo: `${fixtureRef.owner}/${fixtureRef.repo}`,
      viewer: "octocat",
      historyPolicy: "eager",
    });
    client.setQueryData(authKey(), { state: "signed-in", user: "octocat" });
    client.setQueryData(recentPrsKey(), { prs: [] });
    client.setQueryData(connectivityKey, onlineConnectivity);
    client.setQueryData(statusKey(fixtureRef), makeStatus({ changed: false }));
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, snapshotId), emptyNotes);
    client.setQueryData(
      diffKey(fixtureRef, snapshotId, "head", "src/widget.ts", 3, false),
      makeDiffData(diffText),
    );
    client.setQueryData(
      diffKey(fixtureRef, snapshotId, "head", "src/widget.ts", 3, true),
      makeDiffData(diffText),
    );
  };

  const renderAppHarness = (ui: ReactElement) => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return render(ui, { wrapper });
  };

  it("two-window simulation: another window refreshes A→B, and this window stays on A, shows the notice, and keeps its rendered data", async () => {
    setupPrData("A", "code_rendered_on_snapshot_A");

    // Component rendering Toolbar, DiffPane, and events subscriber with client
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const TwoWindowView = () => {
      usePurrEvents();
      return (
        <div>
          <Toolbar />
          <DiffPane />
        </div>
      );
    };

    renderAppHarness(<TwoWindowView />);

    // Initially: diff is rendered with snapshot A data
    expect(screen.getByText("code_rendered_on_snapshot_A")).toBeTruthy();
    const preservedRow = screen.getByText("code_rendered_on_snapshot_A");
    preservedRow.parentElement!.scrollTop = 123;
    const observedQuery = client.getQueryCache().find({
      queryKey: diffKey(fixtureRef, "A", "head", "src/widget.ts", 3, false),
      exact: true,
    })!;
    const observersBefore = observedQuery.getObserversCount();

    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeNull();
    expect(tooltipTextOf(refreshButton)).toBe("Re-fetch the PR");
    expect(pinned(fixtureRef)).toBe("A");

    // Simulate another window refreshing A→B by emitting snapshot-changed SSE event
    expect(MockEventSource.instances.length).toBe(1);
    const sse = MockEventSource.instances[0]!;

    act(() => {
      sse.emit("snapshot-changed", {
        owner: fixtureRef.owner,
        repo: fixtureRef.repo,
        number: fixtureRef.number,
        snapshotId: "B",
      });
    });

    // This window stays on A
    expect(pinned(fixtureRef)).toBe("A");

    // Shows the notice: refresh dot is visible, tooltip says exactly "Refreshed in another window"
    await waitFor(() => {
      expect(refreshButton.querySelector("[data-refresh-dot]")).toBeTruthy();
    });
    expect(tooltipTextOf(refreshButton)).toBe(SNAPSHOT_CHANGED_NOTICE);

    // Rendered data is preserved with exact DOM identity and scroll
    expect(screen.getByText("code_rendered_on_snapshot_A")).toBe(preservedRow);
    expect(preservedRow.parentElement!.scrollTop).toBe(123);
    expect(observedQuery.getObserversCount()).toBe(observersBefore);

    // No query for snapshot B exists in cache
    expect(
      client.getQueryData(diffKey(fixtureRef, "B", "head", "src/widget.ts", 3, false)),
    ).toBeUndefined();
  });

  it("A-request → own Refresh B → a late 409 for A changes nothing (no notice, no reset)", async () => {
    setupPrData("A", "code_A");

    // Window performs own Refresh to snapshot B
    const sessionB = makeSession({ snapshotId: "B" });
    await runSessionRefresh(client, fixtureRef, async () => sessionB);

    expect(pinned(fixtureRef)).toBe("B");
    expect(elsewhere(fixtureRef)).toBeNull();

    // Now a late 409 arrives for snapshot A request
    act(() => {
      onSnapshotConflict(new SnapshotChangedError("A", "B"), fixtureRef);
    });

    // Notice is not set, pin is untouched
    expect(elsewhere(fixtureRef)).toBeNull();
    expect(pinned(fixtureRef)).toBe("B");

    // Toolbar shows no refresh dot or "Refreshed in another window"
    renderAppHarness(<Toolbar />);
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeNull();
    expect(tooltipTextOf(refreshButton)).toBe("Re-fetch the PR");
  });

  it("design §8 test 8's client side: 409 on diff request marks elsewhere, keeps cached view, shows notice in Toolbar", async () => {
    setupPrData("A", "retargeted_code_still_displayed");

    renderAppHarness(
      <div>
        <Toolbar />
        <DiffPane />
      </div>,
    );

    const renderedRow = screen.getByText("retargeted_code_still_displayed");
    expect(renderedRow).toBeTruthy();
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeNull();

    // A real transport 409 that puts the diff query into error state
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: "snapshot-changed", snapshotId: "B" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    await act(async () => {
      await client
        .fetchQuery({
          ...diffQuery(fixtureRef, "A", "head", "src/widget.ts", 3, false),
          staleTime: 0,
        })
        .catch(() => {});
    });

    // Window keeps its view and exact DOM row identity
    expect(screen.getByText("retargeted_code_still_displayed")).toBe(renderedRow);
    expect(pinned(fixtureRef)).toBe("A");

    // Shows "Refreshed in another window" on the PR-updated affordance
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeTruthy();
    expect(tooltipTextOf(refreshButton)).toBe(SNAPSHOT_CHANGED_NOTICE);
  });

  it("another window's Refresh keeps this window's diff, shows the notice, stops pinned reads, and own Refresh adopts", async () => {
    vi.useFakeTimers();
    try {
      setupPrData("A", "code_rendered_on_snapshot_A");

      let sessionGetCount = 0;
      const sessionB = makeSession({ snapshotId: "B", head: "head-sha-b", base: "base-sha" });

      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = init?.method ?? "GET";

          if (method === "GET" && url.includes("/session") && !url.includes("snapshot=A")) {
            return Promise.resolve(
              new Response(JSON.stringify(sessionB), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (url.includes("/session") && url.includes("snapshot=A") && method === "GET") {
            sessionGetCount++;
            return Promise.resolve(
              new Response(JSON.stringify({ code: "snapshot-changed", snapshotId: "B" }), {
                status: 409,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (url.includes("/refresh") && method === "POST") {
            return Promise.resolve(
              new Response(JSON.stringify(sessionB), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (url.includes("/diff") && url.includes("snapshot=B")) {
            return Promise.resolve(
              new Response(JSON.stringify(makeDiffData("code_rendered_on_snapshot_B")), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          return Promise.resolve(
            new Response(JSON.stringify({}), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      );

      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const CompositionView = () => {
        usePurrEvents();
        return (
          <div>
            <Toolbar />
            <DiffPane />
          </div>
        );
      };

      const { unmount } = renderAppHarness(<CompositionView />);

      // Initially: diff rows are rendered
      expect(screen.getByText("code_rendered_on_snapshot_A")).toBeTruthy();
      expect(screen.queryByText(SNAPSHOT_CHANGED_NOTICE)).toBeNull();
      expect(pinned(fixtureRef)).toBe("A");

      // The events that window A really receives when another window refreshes
      expect(MockEventSource.instances.length).toBe(1);
      const sse = MockEventSource.instances[0]!;

      act(() => {
        sse.emit("review-published", {
          owner: fixtureRef.owner,
          repo: fixtureRef.repo,
          number: fixtureRef.number,
          stamp: { epoch: 1, revision: 10 },
        });
        sse.emit("snapshot-changed", {
          owner: fixtureRef.owner,
          repo: fixtureRef.repo,
          number: fixtureRef.number,
          snapshotId: "B",
        });
      });

      // Advance timers to trigger reviewReads controller execution
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });

      // 1. Assert: diff rows still render
      expect(screen.getByText("code_rendered_on_snapshot_A")).toBeTruthy();

      // 2. Assert: the PR-updated affordance says "Refreshed in another window"
      const refreshButton = screen.getByRole("button", { name: "Refresh" });
      expect(refreshButton.querySelector("[data-refresh-dot]")).toBeTruthy();
      expect(tooltipTextOf(refreshButton)).toBe(SNAPSHOT_CHANGED_NOTICE);

      // Record count after the event/attempt
      const initialSessionGets = sessionGetCount;

      // 3. Assert: no further session GETs over (fake-timer) minutes
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000); // 10 minutes
      });
      expect(sessionGetCount).toBe(initialSessionGets);

      // 4. Assert: this window's own Refresh adopts and clears
      await act(async () => {
        refreshButton.click();
        await vi.advanceTimersByTimeAsync(100);
      });

      // Notice is cleared
      expect(elsewhere(fixtureRef)).toBeNull();
      const finalButton = screen.getByRole("button", { name: "Refresh" });
      expect(finalButton.querySelector("[data-refresh-dot]")).toBeNull();
      expect(tooltipTextOf(finalButton)).toBe("Re-fetch the PR");
      // Snapshot is adopted to B
      expect(pinned(fixtureRef)).toBe("B");

      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a 409 alone (no snapshot-changed event) keeps the diff, shows the notice, and stops pinned reads", async () => {
    vi.useFakeTimers();
    try {
      setupPrData("A", "code_rendered_on_snapshot_A");

      let sessionGetCount = 0;
      const sessionB = makeSession({ snapshotId: "B", head: "head-sha-b", base: "base-sha" });

      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = init?.method ?? "GET";

          if (method === "GET" && url.includes("/session") && !url.includes("snapshot=A")) {
            return Promise.resolve(
              new Response(JSON.stringify(sessionB), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (method === "GET" && url.includes("snapshot=A")) {
            sessionGetCount++;
            return Promise.resolve(
              new Response(JSON.stringify({ code: "snapshot-changed", snapshotId: "B" }), {
                status: 409,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (url.includes("/refresh") && method === "POST") {
            return Promise.resolve(
              new Response(JSON.stringify(sessionB), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (url.includes("/diff") && url.includes("snapshot=B")) {
            return Promise.resolve(
              new Response(JSON.stringify(makeDiffData("code_rendered_on_snapshot_B")), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          return Promise.resolve(
            new Response(JSON.stringify({}), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      );

      // oxlint-disable-next-line unicorn/consistent-function-scoping
      const CompositionView = () => {
        usePurrEvents();
        return (
          <div>
            <Toolbar />
            <DiffPane />
          </div>
        );
      };

      const { unmount } = renderAppHarness(<CompositionView />);

      // Initially: diff rows are rendered
      expect(screen.getByText("code_rendered_on_snapshot_A")).toBeTruthy();
      expect(screen.queryByText(SNAPSHOT_CHANGED_NOTICE)).toBeNull();
      expect(pinned(fixtureRef)).toBe("A");

      // Only the publication arrives; the snapshot-changed event is lost or late
      expect(MockEventSource.instances.length).toBe(1);
      const sse = MockEventSource.instances[0]!;

      act(() => {
        sse.emit("review-published", {
          owner: fixtureRef.owner,
          repo: fixtureRef.repo,
          number: fixtureRef.number,
          stamp: { epoch: 1, revision: 10 },
        });
      });

      // Advance timers to trigger reviewReads controller execution
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });

      // 1. Assert: diff rows still render
      expect(screen.getByText("code_rendered_on_snapshot_A")).toBeTruthy();

      // 2. Assert: the PR-updated affordance says "Refreshed in another window"
      const refreshButton = screen.getByRole("button", { name: "Refresh" });
      expect(refreshButton.querySelector("[data-refresh-dot]")).toBeTruthy();
      expect(tooltipTextOf(refreshButton)).toBe(SNAPSHOT_CHANGED_NOTICE);

      // Record count after the event/attempt; the conflict was really answered
      const initialSessionGets = sessionGetCount;
      expect(initialSessionGets).toBeGreaterThan(0);

      // 3. Assert: no further pinned GETs (session, marks, ...) over (fake-timer) minutes
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000); // 10 minutes
      });
      expect(sessionGetCount).toBe(initialSessionGets);

      // 4. Assert: this window's own Refresh adopts and clears
      await act(async () => {
        refreshButton.click();
        await vi.advanceTimersByTimeAsync(100);
      });

      // Notice is cleared
      expect(elsewhere(fixtureRef)).toBeNull();
      const finalButton = screen.getByRole("button", { name: "Refresh" });
      expect(finalButton.querySelector("[data-refresh-dot]")).toBeNull();
      expect(tooltipTextOf(finalButton)).toBe("Re-fetch the PR");
      // Snapshot is adopted to B
      expect(pinned(fixtureRef)).toBe("B");

      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a session read answered 409 keeps the cached session and the pane", async () => {
    setupPrData("A", "session_conflict_code_still_displayed");
    renderAppHarness(
      <div>
        <Toolbar />
        <DiffPane />
      </div>,
    );
    const renderedRow = screen.getByText("session_conflict_code_still_displayed");

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: "snapshot-changed", snapshotId: "B" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    await act(async () => {
      await client.fetchQuery({ ...sessionQuery(fixtureRef), staleTime: 0 }).catch(() => {});
    });

    expect(client.getQueryState(sessionQuery(fixtureRef).queryKey)?.status).toBe("success");
    expect(screen.getByText("session_conflict_code_still_displayed")).toBe(renderedRow);
    expect(pinned(fixtureRef)).toBe("A");
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeTruthy();
    expect(tooltipTextOf(refreshButton)).toBe(SNAPSHOT_CHANGED_NOTICE);
  });

  it("clicking the notice performs exactly one own Refresh and clears the notice", async () => {
    setupPrData("A", "code_before_own_refresh");

    // Put window in elsewhere notice state
    markElsewhere(fixtureRef, "A");
    expect(elsewhere(fixtureRef)).not.toBeNull();

    renderAppHarness(<Toolbar />);
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton.querySelector("[data-refresh-dot]")).toBeTruthy();
    expect(tooltipTextOf(refreshButton)).toBe(SNAPSHOT_CHANGED_NOTICE);

    // Stub fetch for /refresh, /status, /review, etc.
    const sessionB = makeSession({ snapshotId: "B" });
    const fetchSpy = vi.fn((url: string) => {
      const data = url.includes("/refresh")
        ? sessionB
        : url.includes("/status")
          ? unchangedStatus
          : url.includes("/review")
            ? emptyReview
            : url.includes("/notes")
              ? emptyNotes
              : {};
      return Promise.resolve(
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchSpy);

    // Clicking the notice
    await act(async () => {
      fireEvent.click(refreshButton);
    });

    // Exactly one refresh call
    const refreshCalls = fetchSpy.mock.calls.filter(([url]) => url.includes("/refresh"));
    expect(refreshCalls).toHaveLength(1);

    // The notice is cleared
    await waitFor(() => {
      const btn = screen.getByRole("button", { name: "Refresh" });
      expect(elsewhere(fixtureRef)).toBeNull();
      expect(btn.querySelector("[data-refresh-dot]")).toBeNull();
    });
    const finalButton = screen.getByRole("button", { name: "Refresh" });
    expect(tooltipTextOf(finalButton)).toBe("Re-fetch the PR");
    expect(pinned(fixtureRef)).toBe("B");
  });

  it("the empty-view terminal state renders in place for DiffPane and App", async () => {
    // 1. DiffPane with no data yet and terminal 409 snapshot-changed from real fetch
    const session = makeSession({ snapshotId: "A" });
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(statusKey(fixtureRef), unchangedStatus);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "A"), emptyNotes);

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/diff")) {
          return Promise.resolve(
            new Response(JSON.stringify({ code: "snapshot-changed", snapshotId: "B" }), {
              status: 409,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({}), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );

    const { unmount } = renderAppHarness(<DiffPane />);

    // Renders "Refreshed in another window" in place inside the Notice
    await waitFor(() => {
      expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
    });
    // Has Refresh action button
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    unmount();

    // 2. App session loading with no data yet and terminal 409 snapshot-changed
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            code: "snapshot-changed",
            message: "snapshot changed",
            requested: "A",
            current: "B",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const errorClient = queryClient;
    errorClient.clear();
    errorClient.setQueryData(bootKey(), {
      state: "signed-in",
      initialPr: fixtureRef,
      currentRepo: `${fixtureRef.owner}/${fixtureRef.repo}`,
      viewer: "octocat",
      historyPolicy: "eager",
    });
    errorClient.setQueryData(authKey(), { state: "signed-in", user: "octocat" });
    errorClient.setQueryData(recentPrsKey(), { prs: [] });
    errorClient.setQueryData(connectivityKey, onlineConnectivity);
    errorClient.setQueryData(statusKey(fixtureRef), unchangedStatus);
    errorClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    errorClient.setQueryData(notesKey(fixtureRef, "A"), emptyNotes);
    errorClient.removeQueries({ queryKey: sessionKey(fixtureRef) });
    errorClient
      .getQueryCache()
      .build(errorClient, { queryKey: sessionKey(fixtureRef) })
      .setState({
        status: "error",
        error: new SnapshotChangedError("A", "B"),
        data: undefined,
        fetchStatus: "idle",
        errorUpdatedAt: Date.now(),
      });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={errorClient}>{children}</QueryClientProvider>
    );
    const { unmount: uApp } = render(<App />, { wrapper });

    // Renders "Refreshed in another window" in place inside main.pr-loading
    await waitFor(() => {
      expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
    });
    const alertMain = screen.getByRole("alert");
    expect(alertMain.querySelector("[data-pr-loading-hint]")?.textContent).toBe(
      SNAPSHOT_CHANGED_NOTICE,
    );
    const appRefreshBtn = alertMain.querySelector("button");
    expect(appRefreshBtn).toBeTruthy();
    expect(appRefreshBtn?.textContent).toBe("Refresh");
    uApp();
    fetchSpy.mockRestore();
  });

  /* ------------------- snapshot conflict and notice DOM preservation ------------------- */

  it("real 409 keeps the rendered diff rows and DOM identity", async () => {
    setupPrData("A", "keep_this_row");
    renderAppHarness(
      <>
        <Toolbar />
        <DiffPane />
      </>,
    );
    const before = screen.getByText("keep_this_row");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: "snapshot-changed", snapshotId: "B" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    await act(async () => {
      await client
        .fetchQuery({
          ...diffQuery(fixtureRef, "A", "head", "src/widget.ts", 3, false),
          staleTime: 0,
        })
        .catch(() => {});
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(
      client.getQueryData(diffKey(fixtureRef, "A", "head", "src/widget.ts", 3, false)),
    ).toBeTruthy();
    expect(screen.queryByText("keep_this_row")).toBe(before);
  });

  it("moves generic message containing snapshot text stays a generic error", () => {
    renderAppHarness(
      <MoveIndexStatusBanner
        isLoading={false}
        isError={true}
        limited={false}
        errorMessage="Server log mentions snapshot-changed but this is a 500 failure"
        onRetry={() => {}}
      />,
    );
    expect(screen.getByText(/Moved code detection unavailable/)).toBeTruthy();
  });

  it("status polling cannot clear the notice and notice takes precedence", () => {
    setupPrData("A");
    markElsewhere(fixtureRef, "A");
    renderAppHarness(<Toolbar />);
    act(() => {
      client.setQueryData(
        statusKey(fixtureRef),
        makeStatus({ changed: true, headMoved: true, baseMoved: true }),
      );
    });
    expect(tooltipTextOf(screen.getByRole("button", { name: "Refresh" }))).toBe(
      SNAPSHOT_CHANGED_NOTICE,
    );
    act(() => {
      client.setQueryData(statusKey(fixtureRef), unchangedStatus);
    });
    expect(tooltipTextOf(screen.getByRole("button", { name: "Refresh" }))).toBe(
      SNAPSHOT_CHANGED_NOTICE,
    );
  });

  it("real in-flight A response after Refresh B cannot restore the notice", async () => {
    setupPrData("A");
    let finish!: (value: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      ),
    );
    const pending = client
      .fetchQuery({
        ...diffQuery(fixtureRef, "A", "head", "src/widget.ts", 3, false),
        staleTime: 0,
      })
      .catch(() => {});
    await runSessionRefresh(client, fixtureRef, async () => makeSession({ snapshotId: "B" }));
    finish(
      new Response(JSON.stringify({ code: "snapshot-changed", snapshotId: "B" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );
    await pending;
    expect(pinned(fixtureRef)).toBe("B");
    expect(elsewhere(fixtureRef)).toBeNull();
  });

  it.each([
    "session",
    "notes",
    "blob",
    "diff",
    "diffShape",
    "commitChecks",
    "moves",
    "moveComparison",
    "movedSinceReview",
    "movedSinceReviewComparison",
    "range",
    "marks",
    "fileBlame",
    "lineMap",
    "lines",
    "history",
    "commitDetail",
    "nextCommit",
    "commitDiff",
    "search",
    "checkAnnotations",
    "dependencies",
  ] as const)("%s 409 marks elsewhere for the pinned snapshot", async (family) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ code: "snapshot-changed", snapshotId: "C" }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    client.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "B" }));
    clearElsewhere(fixtureRef);

    const def =
      family === "session"
        ? sessionQuery(fixtureRef)
        : family === "notes"
          ? notesQuery(fixtureRef, "B")
          : family === "blob"
            ? prBlobQuery(fixtureRef, "B", "src/file.ts", "head-sha")
            : family === "diff"
              ? diffQuery(fixtureRef, "B", "head", "src/file.ts", 3, false)
              : family === "diffShape"
                ? diffShapeQuery(fixtureRef, "B", "head", "head-sha", false)
                : family === "commitChecks"
                  ? commitChecksQuery(fixtureRef, "B")
                  : family === "moves"
                    ? movesQuery(fixtureRef, "B", "head")
                    : family === "moveComparison"
                      ? moveComparisonQuery(fixtureRef, "B", "m1", "head", "base-sha", "head-sha")
                      : family === "movedSinceReview"
                        ? movedSinceReviewQuery(fixtureRef, "B")
                        : family === "movedSinceReviewComparison"
                          ? movedSinceReviewComparisonQuery(fixtureRef, "B", "m1")
                          : family === "range"
                            ? rangeViewQuery(
                                fixtureRef,
                                "B",
                                "since:0123456789abcdef0123456789abcdef01234567",
                              )
                            : family === "marks"
                              ? marksQuery(fixtureRef, "B", "head")
                              : family === "fileBlame"
                                ? fileBlameQuery(fixtureRef, "B", "src/file.ts", "head-sha")
                                : family === "lineMap"
                                  ? lineMapQuery(
                                      fixtureRef,
                                      "B",
                                      { rev: "a", path: "a" },
                                      { rev: "b", path: "b" },
                                    )
                                  : family === "lines"
                                    ? blobLinesQuery(
                                        fixtureRef,
                                        "B",
                                        "head-sha",
                                        "src/file.ts",
                                        1,
                                        10,
                                      )
                                    : family === "history"
                                      ? historyQuery(fixtureRef, "B", "src/file.ts", "head-sha")
                                      : family === "commitDetail"
                                        ? commitDetailQuery(fixtureRef, "B", "c1", "first")
                                        : family === "nextCommit"
                                          ? nextCommitQuery(fixtureRef, "B", "c1")
                                          : family === "commitDiff"
                                            ? commitDiffQuery(
                                                fixtureRef,
                                                "B",
                                                "c1",
                                                "src/file.ts",
                                                false,
                                              )
                                            : family === "search"
                                              ? searchQuery(fixtureRef, "B", {
                                                  q: "foo",
                                                  mode: "context",
                                                  ctx: 3,
                                                  scope: "head",
                                                  path: null,
                                                  hideWhitespace: false,
                                                })
                                              : family === "checkAnnotations"
                                                ? checkAnnotationsQuery(fixtureRef, "B", "head")
                                                : dependencyChangesQuery(
                                                    fixtureRef,
                                                    "B",
                                                    "head",
                                                    "base-sha",
                                                    "head-sha",
                                                  );

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    await client.fetchQuery({ ...(def as any), staleTime: 0 }).catch(() => {});
    expect(elsewhere(fixtureRef)).not.toBeNull();
  });

  /* ------------------- Paired table tests over 9 views ------------------- */

  describe("Paired table test across views: snapshot error (no data vs retained) vs generic error", () => {
    it("1. App: session empty snapshot error shows notice + Refresh; retained session stays; generic error shows Try again", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "snapshot-changed",
              message: "snapshot changed",
              requested: "A",
              current: "B",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
        ),
      );

      // a. Snapshot error with no data
      const noDataClient = queryClient;
      noDataClient.clear();
      noDataClient.setQueryData(bootKey(), {
        state: "signed-in",
        initialPr: fixtureRef,
        currentRepo: `${fixtureRef.owner}/${fixtureRef.repo}`,
        viewer: "octocat",
        historyPolicy: "eager",
      });
      noDataClient.setQueryData(authKey(), { state: "signed-in", user: "octocat" });
      noDataClient.setQueryData(recentPrsKey(), { prs: [] });
      noDataClient.setQueryData(connectivityKey, onlineConnectivity);
      noDataClient.setQueryData(statusKey(fixtureRef), unchangedStatus);
      noDataClient.setQueryData(reviewKey(fixtureRef), emptyReview);
      noDataClient.setQueryData(notesKey(fixtureRef, "A"), emptyNotes);
      noDataClient.removeQueries({ queryKey: sessionKey(fixtureRef) });
      noDataClient
        .getQueryCache()
        .build(noDataClient, { queryKey: sessionKey(fixtureRef) })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u1 } = render(
        <QueryClientProvider client={noDataClient}>
          <App />
        </QueryClientProvider>,
      );
      await waitFor(() => {
        expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      });
      expect(screen.getByRole("alert").querySelector("button")?.textContent).toBe("Refresh");
      u1();

      // b. Snapshot error with retained data keeps session on screen
      const retainedClient = queryClient;
      retainedClient.clear();
      retainedClient.setQueryData(bootKey(), {
        state: "signed-in",
        initialPr: fixtureRef,
        currentRepo: `${fixtureRef.owner}/${fixtureRef.repo}`,
        viewer: "octocat",
        historyPolicy: "eager",
      });
      retainedClient.setQueryData(authKey(), { state: "signed-in", user: "octocat" });
      retainedClient.setQueryData(recentPrsKey(), { prs: [] });
      retainedClient.setQueryData(connectivityKey, onlineConnectivity);
      retainedClient.setQueryData(statusKey(fixtureRef), unchangedStatus);
      retainedClient.setQueryData(reviewKey(fixtureRef), emptyReview);
      retainedClient.setQueryData(notesKey(fixtureRef, "A"), emptyNotes);
      retainedClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "A" }));
      retainedClient
        .getQueryCache()
        .build(retainedClient, { queryKey: sessionKey(fixtureRef) })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u2 } = render(
        <QueryClientProvider client={retainedClient}>
          <App />
        </QueryClientProvider>,
      );
      expect(screen.getByText("Add widgets")).toBeTruthy();
      expect(screen.queryByText(SNAPSHOT_CHANGED_NOTICE)).toBeNull();
      u2();

      // c. Generic error shows original message and Try again
      const genericClient = queryClient;
      genericClient.clear();
      genericClient.setQueryData(bootKey(), {
        state: "signed-in",
        initialPr: fixtureRef,
        currentRepo: `${fixtureRef.owner}/${fixtureRef.repo}`,
        viewer: "octocat",
        historyPolicy: "eager",
      });
      genericClient.setQueryData(authKey(), { state: "signed-in", user: "octocat" });
      genericClient.setQueryData(recentPrsKey(), { prs: [] });
      genericClient.setQueryData(connectivityKey, onlineConnectivity);
      genericClient.setQueryData(statusKey(fixtureRef), unchangedStatus);
      genericClient.setQueryData(reviewKey(fixtureRef), emptyReview);
      genericClient.setQueryData(notesKey(fixtureRef, "A"), emptyNotes);
      fetchSpy.mockImplementation(() => Promise.reject(new Error("Server exploded")));
      genericClient.removeQueries({ queryKey: sessionKey(fixtureRef) });
      genericClient
        .getQueryCache()
        .build(genericClient, { queryKey: sessionKey(fixtureRef) })
        .setState({
          status: "error",
          error: new Error("Server exploded"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u3 } = render(
        <QueryClientProvider client={genericClient}>
          <App />
        </QueryClientProvider>,
      );
      await waitFor(() => {
        expect(screen.getByText(/Could not open/)).toBeTruthy();
      });
      expect(screen.getByRole("alert").querySelector("button")?.textContent).toBe("Try again");
      u3();
      fetchSpy.mockRestore();
    });

    it("2. DiffPane: empty snapshot error shows notice + Refresh; retained data stays; generic error shows Retry", async () => {
      setupPrData("A", "table_row_data");

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "snapshot-changed",
              message: "snapshot changed",
              requested: "A",
              current: "B",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
        ),
      );

      // a. Snapshot error with no data
      const diffQueryKey = diffKey(fixtureRef, "A", "head", "src/widget.ts", 3, false);
      client.removeQueries({ queryKey: ["pr", "octo/purr#7", "diff"] });
      client
        .getQueryCache()
        .build(client, { queryKey: diffQueryKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u1 } = renderAppHarness(<DiffPane />);
      await waitFor(() => {
        expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      });
      expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
      u1();

      // b. Snapshot error with retained data keeps data
      client.setQueryData(diffQueryKey, makeDiffData("table_row_data"));
      client
        .getQueryCache()
        .build(client, { queryKey: diffQueryKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u2 } = renderAppHarness(<DiffPane />);
      expect(screen.getByText("table_row_data")).toBeTruthy();
      u2();

      // c. Generic error shows original message and Retry
      fetchSpy.mockImplementation(() => Promise.reject(new Error("git diff crashed")));
      client.removeQueries({ queryKey: ["pr", "octo/purr#7", "diff"] });
      client
        .getQueryCache()
        .build(client, { queryKey: diffQueryKey })
        .setState({
          status: "error",
          error: new Error("git diff crashed"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u3 } = renderAppHarness(<DiffPane />);
      await waitFor(() => {
        expect(screen.getByText(/Couldn't load this diff/)).toBeTruthy();
      });
      expect(screen.getAllByRole("button", { name: "Retry" }).length).toBeGreaterThanOrEqual(1);
      u3();
      fetchSpy.mockRestore();
    });

    it("3. BlobPane: blame empty snapshot error shows notice + Refresh; historical file empty shows notice", async () => {
      setupPrData("A");
      const bKey = blobKey(fixtureRef, "A", "src/widget.ts", "head-sha");
      const dummyBlob = {
        owner: "octo",
        repo: "purr",
        rev: "head-sha",
        oid: "oid1",
        path: "src/widget.ts",
        content: "line 1\n",
        lines: ["line 1"],
        totalLines: 1,
        binary: false,
        size: 7,
      };
      client.setQueryData(bKey, dummyBlob);
      const blameQueryKey = repoFileBlameKey("octo", "purr", "head-sha", "src/widget.ts");

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "snapshot-changed",
              message: "snapshot changed",
              requested: "A",
              current: "B",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
        ),
      );

      // a. Blame snapshot error with no data
      client.removeQueries({ queryKey: blameQueryKey });
      client
        .getQueryCache()
        .build(client, { queryKey: blameQueryKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      resetUi({
        pr: fixtureRef,
        path: "src/widget.ts",
        panels: {
          panels: [{ id: "p1", path: "src/widget.ts", rev: "head-sha", dir: null }],
          active: "p1",
        },
      });
      const { unmount: u1 } = renderAppHarness(<BlobPane panelId="p1" />);
      fireEvent.click(screen.getByRole("button", { name: "Blame" }));
      await waitFor(() => {
        expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      });
      expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
      u1();

      // b. Historical file query snapshot error with no data shows text only
      client.removeQueries({ queryKey: bKey });
      client
        .getQueryCache()
        .build(client, { queryKey: bKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u2 } = renderAppHarness(<BlobPane panelId="p1" />);
      await waitFor(() => {
        expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      });
      u2();

      // c. Generic error on blame shows Retry
      fetchSpy.mockImplementation(() => Promise.reject(new Error("git blame failed")));
      client.setQueryData(bKey, dummyBlob);
      client.removeQueries({ queryKey: blameQueryKey });
      client
        .getQueryCache()
        .build(client, { queryKey: blameQueryKey })
        .setState({
          status: "error",
          error: new Error("git blame failed"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u3 } = renderAppHarness(<BlobPane panelId="p1" />);
      fireEvent.click(screen.getByRole("button", { name: "Blame" }));
      await waitFor(() => {
        expect(screen.getByText(/Couldn't load blame/)).toBeTruthy();
      });
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      u3();

      // d. Generic error on blame with retained blame data still shows error notice + Retry
      client.setQueryData(bKey, dummyBlob);
      client.setQueryData(blameQueryKey, {
        entries: [],
        lines: [],
        ignoredRevs: 0,
        ignoredUnavailable: 0,
      });
      client
        .getQueryCache()
        .build(client, { queryKey: blameQueryKey })
        .setState({
          status: "error",
          error: new Error("git blame failed with cached data"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u4 } = renderAppHarness(<BlobPane panelId="p1" />);
      fireEvent.click(screen.getByRole("button", { name: "Blame" }));
      await waitFor(() => {
        expect(screen.getByText(/Couldn't load blame/)).toBeTruthy();
      });
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      u4();

      fetchSpy.mockRestore();
    });

    it("4. CommitViewer: detail and diff empty snapshot error shows notice text-only; retained stays; generic shows error", async () => {
      setupPrData("A");
      const commit = { owner: fixtureRef.owner, repo: fixtureRef.repo, oid: "c1", parent: "first" };
      const detailKey = commitDetailKey(fixtureRef, "A", commit.oid, "first");

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "snapshot-changed",
              message: "snapshot changed",
              requested: "A",
              current: "B",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
        ),
      );

      // a. Snapshot error with no data
      client.removeQueries({ queryKey: detailKey });
      client
        .getQueryCache()
        .build(client, { queryKey: detailKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u1 } = renderAppHarness(<CommitViewer commit={commit} />);
      await waitFor(() => {
        expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      });
      u1();

      // b. Snapshot error with retained data keeps commit detail
      const dummyDetail = {
        oid: commit.oid,
        subject: "Add widgets commit",
        body: "",
        author: "octocat",
        committer: "octocat",
        authoredAt: "2026-08-30T00:00:00Z",
        committedAt: "2026-08-30T00:00:00Z",
        parents: [],
        files: [
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          {
            path: "src/widget.ts",
            oldPath: "src/widget.ts",
            hunks: [],
            status: "modified",
            additions: 1,
            deletions: 0,
            binary: false,
          } as any,
        ],
        churn: {
          handwritten: { additions: 1, deletions: 0 },
          generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
          suffixes: [],
        },
      };
      client.setQueryData(detailKey, dummyDetail);
      client
        .getQueryCache()
        .build(client, { queryKey: detailKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u2 } = renderAppHarness(<CommitViewer commit={commit} />);
      expect(screen.getByText("Files Changed (1)")).toBeTruthy();
      u2();

      // c. Generic error shows original message
      fetchSpy.mockImplementation(() => Promise.reject(new Error("git log commit missing")));
      client.removeQueries({ queryKey: detailKey });
      client
        .getQueryCache()
        .build(client, { queryKey: detailKey })
        .setState({
          status: "error",
          error: new Error("git log commit missing"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u3 } = renderAppHarness(<CommitViewer commit={commit} />);
      await waitFor(() => {
        expect(screen.getByText(/Failed to load commit c1: purr is not responding/)).toBeTruthy();
      });
      u3();

      // d. Generic error with retained commit detail still shows original error message
      client.setQueryData(detailKey, dummyDetail);
      client
        .getQueryCache()
        .build(client, { queryKey: detailKey })
        .setState({
          status: "error",
          error: new Error("git log commit missing"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u4 } = renderAppHarness(<CommitViewer commit={commit} />);
      expect(screen.getByText(/Failed to load commit c1: git log commit missing/)).toBeTruthy();
      u4();

      fetchSpy.mockRestore();
    });

    it("5. BlamePanel: line blame shows notice + Refresh; history shows notice text-only; generic shows Retry", async () => {
      setupPrData("A");
      const lineKey = lineHistoryPageKey(
        fixtureRef,
        "A",
        { rev: "head-sha", path: "src/widget.ts", line: 1, side: "RIGHT" },
        { deep: false, ws: "show", ignored: "collapse" },
        0,
        null,
      );

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "snapshot-changed",
              message: "snapshot changed",
              requested: "A",
              current: "B",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
        ),
      );

      // a. Snapshot error with no data shows notice + Refresh
      client.removeQueries({ queryKey: lineKey });
      client
        .getQueryCache()
        .build(client, { queryKey: lineKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u1 } = renderAppHarness(
        <LineBlame path="src/widget.ts" side="RIGHT" line={1} repo="octo/purr" />,
      );
      await waitFor(() => {
        expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      });
      expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
      u1();

      // b. History snapshot error with no data shows text only
      const histKey = historyKey(fixtureRef, "A", "src/widget.ts", "head-sha");
      client.removeQueries({ queryKey: histKey });
      client
        .getQueryCache()
        .build(client, { queryKey: histKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u2 } = renderAppHarness(
        <HistorySection path="src/widget.ts" repo="octo/purr" prCommitOids={new Set()} />,
      );
      await waitFor(() => {
        expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      });
      u2();

      // c. Generic error on line blame shows Retry
      fetchSpy.mockImplementation(() => Promise.reject(new Error("git blame timeout")));
      client.removeQueries({ queryKey: lineKey });
      client
        .getQueryCache()
        .build(client, { queryKey: lineKey })
        .setState({
          status: "error",
          error: new Error("git blame timeout"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u3 } = renderAppHarness(
        <LineBlame path="src/widget.ts" side="RIGHT" line={1} repo="octo/purr" />,
      );
      await waitFor(() => {
        expect(screen.getByText(/Couldn't load blame/)).toBeTruthy();
      });
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      u3();

      // d. Generic error on history with retained history data still shows error
      client.setQueryData(histKey, {
        commits: [
          { oid: "c1", subject: "Commit 1", author: "octocat", date: "2026-08-30T00:00:00Z" },
        ],
        history: "full",
      });
      client
        .getQueryCache()
        .build(client, { queryKey: histKey })
        .setState({
          status: "error",
          error: new Error("history backend failed"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u4 } = renderAppHarness(
        <HistorySection path="src/widget.ts" repo="octo/purr" prCommitOids={new Set()} />,
      );
      expect(screen.getByText(/Couldn't load file history — history backend failed/)).toBeTruthy();
      u4();

      fetchSpy.mockRestore();
    });

    it("6. NotesPanel: empty snapshot error shows notice text-only; retained notes stay; generic shows error", async () => {
      setupPrData("A");
      const nKey = notesKey(fixtureRef, "A");

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "snapshot-changed",
              message: "snapshot changed",
              requested: "A",
              current: "B",
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
        ),
      );

      // a. Snapshot error with no data
      client.removeQueries({ queryKey: nKey });
      client
        .getQueryCache()
        .build(client, { queryKey: nKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u1 } = renderAppHarness(<NotesPanel open />);
      await waitFor(() => {
        expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      });
      u1();

      // b. Snapshot error with retained data keeps notes list
      client.setQueryData(nKey, {
        notes: [
          {
            id: "n1",
            path: "src/widget.ts",
            line: 1,
            side: "RIGHT",
            name: "Note 1",
            body: "body",
            createdAt: "2026-08-30T00:00:00Z",
          },
        ],
      });
      client
        .getQueryCache()
        .build(client, { queryKey: nKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u2 } = renderAppHarness(<NotesPanel open />);
      expect(screen.getByText(/Note 1/)).toBeTruthy();
      u2();

      // c. Generic error shows Could not load notes
      fetchSpy.mockImplementation(() => Promise.reject(new Error("Failed to read notes")));
      client.removeQueries({ queryKey: nKey });
      client
        .getQueryCache()
        .build(client, { queryKey: nKey })
        .setState({
          status: "error",
          error: new Error("Failed to read notes"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u3 } = renderAppHarness(<NotesPanel open />);
      await waitFor(() => {
        expect(screen.getByText("Could not load notes")).toBeTruthy();
      });
      u3();

      // d. Generic error with retained notes still shows Could not load notes
      client.setQueryData(nKey, {
        notes: [
          {
            id: "n1",
            path: "src/widget.ts",
            line: 1,
            side: "RIGHT",
            name: "Note 1",
            body: "body",
            createdAt: "2026-08-30T00:00:00Z",
          },
        ],
      });
      client
        .getQueryCache()
        .build(client, { queryKey: nKey })
        .setState({
          status: "error",
          error: new Error("Failed to read notes"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u4 } = renderAppHarness(<NotesPanel open />);
      expect(screen.getByText("Could not load notes")).toBeTruthy();
      u4();

      fetchSpy.mockRestore();
    });

    it("7. SearchPanel: SearchStatusLine empty snapshot error shows notice text-only; retained results stay; generic shows Search failed", () => {
      // a. Snapshot error with no data
      const { unmount: u1 } = renderAppHarness(
        <SearchStatusLine
          status="failed"
          error={new SnapshotChangedError("A", "B")}
          hasResults={false}
          axes="All changes"
          summary="No matches"
          canWidenScope={false}
          canWidenPath={false}
          onWidenScope={() => {}}
          onWidenPath={() => {}}
        />,
      );
      expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      u1();

      // b. Snapshot error with retained data keeps summary/results
      const { unmount: u2 } = renderAppHarness(
        <SearchStatusLine
          status="failed"
          error={new SnapshotChangedError("A", "B")}
          hasResults={true}
          axes="All changes"
          summary="2 matches · changed lines"
          canWidenScope={false}
          canWidenPath={false}
          onWidenScope={() => {}}
          onWidenPath={() => {}}
        />,
      );
      expect(screen.getByText("2 matches · changed lines")).toBeTruthy();
      expect(screen.queryByText(SNAPSHOT_CHANGED_NOTICE)).toBeNull();
      u2();

      // c. Generic error shows Search failed
      const { unmount: u3 } = renderAppHarness(
        <SearchStatusLine
          status="failed"
          error={new Error("grep exited 2")}
          hasResults={false}
          axes="All changes"
          summary=""
          canWidenScope={false}
          canWidenPath={false}
          onWidenScope={() => {}}
          onWidenPath={() => {}}
        />,
      );
      expect(screen.getByText("Search failed")).toBeTruthy();
      u3();
    });

    it("8. MoveComparison: empty snapshot error shows notice text-only; retained comparison stays; generic shows stale", () => {
      setupPrData("A");
      const move = {
        id: "m1",
        kind: "exact" as const,
        source: { path: "src/a.ts", startLine: 1, endLine: 2 },
        target: { path: "src/b.ts", startLine: 1, endLine: 2 },
        similarity: 100,
        status: "moved" as const,
      };
      const compKey = moveComparisonKey(fixtureRef, "A", "m1", "head", "base-sha", "head-sha");

      // a. Snapshot error with no data shows notice text-only
      client.setQueryData(compKey, undefined);
      client.setQueryDefaults(compKey, {
        queryFn: () => Promise.reject(new SnapshotChangedError("A", "B")),
        retry: false,
      });
      client
        .getQueryCache()
        .build(client, { queryKey: compKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u1 } = renderAppHarness(
        <MoveComparison
          move={move}
          expectedBase="base-sha"
          expectedHead="head-sha"
          onClose={() => {}}
        />,
      );
      expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      u1();

      // b. Snapshot error with retained data keeps comparison table
      client.setQueryData(compKey, {
        sourceLines: ["del line"],
        targetLines: ["add line"],
        source: {
          path: "src/a.ts",
          lines: [{ type: "del" as const, text: "del line", oldNumber: 1, newNumber: null }],
        },
        target: {
          path: "src/b.ts",
          lines: [{ type: "add" as const, text: "add line", oldNumber: null, newNumber: 1 }],
        },
        pairs: [
          {
            left: { type: "del" as const, oldNumber: 1, newNumber: null, text: "del line" },
            right: { type: "add" as const, oldNumber: null, newNumber: 1, text: "add line" },
          },
        ],
      });
      client.setQueryData(
        [
          "pr",
          `${fixtureRef.owner}/${fixtureRef.repo}#${fixtureRef.number}`,
          "lines",
          "A",
          "base-sha",
          "src/a.ts",
          1,
          2,
        ],
        { lines: ["line 1", "line 2"] },
      );
      client.setQueryData(
        [
          "pr",
          `${fixtureRef.owner}/${fixtureRef.repo}#${fixtureRef.number}`,
          "lines",
          "A",
          "head-sha",
          "src/b.ts",
          1,
          2,
        ],
        { lines: ["line 1", "line 2"] },
      );
      client
        .getQueryCache()
        .build(client, { queryKey: compKey })
        .setState({
          status: "error",
          error: new SnapshotChangedError("A", "B"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u2 } = renderAppHarness(
        <MoveComparison
          move={move}
          expectedBase="base-sha"
          expectedHead="head-sha"
          onClose={() => {}}
        />,
      );
      expect(screen.getByText("del")).toBeTruthy();
      u2();

      // c. Generic error shows stale/unavailable message
      client.removeQueries({ queryKey: compKey });
      client.setQueryDefaults(compKey, {
        queryFn: () => Promise.reject(new Error("diff crashed")),
        retry: false,
      });
      client
        .getQueryCache()
        .build(client, { queryKey: compKey })
        .setState({
          status: "error",
          error: new Error("diff crashed"),
          data: undefined,
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u3 } = renderAppHarness(
        <MoveComparison
          move={move}
          expectedBase="base-sha"
          expectedHead="head-sha"
          onClose={() => {}}
        />,
      );
      expect(screen.getByText(/Comparison is stale/)).toBeTruthy();
      u3();

      // d. Generic error with retained comparison data still shows stale/unavailable message
      client.setQueryData(compKey, {
        sourceLines: ["del line"],
        targetLines: ["add line"],
        source: {
          path: "src/a.ts",
          lines: [{ type: "del" as const, text: "del line", oldNumber: 1, newNumber: null }],
        },
        target: {
          path: "src/b.ts",
          lines: [{ type: "add" as const, text: "add line", oldNumber: null, newNumber: 1 }],
        },
        pairs: [
          {
            left: { type: "del" as const, oldNumber: 1, newNumber: null, text: "del line" },
            right: { type: "add" as const, oldNumber: null, newNumber: 1, text: "add line" },
          },
        ],
      });
      client
        .getQueryCache()
        .build(client, { queryKey: compKey })
        .setState({
          status: "error",
          error: new Error("diff crashed with retained data"),
          fetchStatus: "idle",
          errorUpdatedAt: Date.now(),
        });
      const { unmount: u4 } = renderAppHarness(
        <MoveComparison
          move={move}
          expectedBase="base-sha"
          expectedHead="head-sha"
          onClose={() => {}}
        />,
      );
      expect(screen.getByText(/Comparison is stale/)).toBeTruthy();
      u4();
    });

    it("9. MoveMarkers: MoveIndexStatusBanner snapshot error shows notice + Refresh; generic shows error + Retry", () => {
      // a. Snapshot error shows notice + Refresh
      const { unmount: u1 } = renderAppHarness(
        <MoveIndexStatusBanner
          isLoading={false}
          isError={true}
          error={new SnapshotChangedError("A", "B")}
          onRetry={() => {}}
        />,
      );
      expect(screen.getByText(SNAPSHOT_CHANGED_NOTICE)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
      u1();

      // b. Generic error shows error message + Retry
      const { unmount: u2 } = renderAppHarness(
        <MoveIndexStatusBanner
          isLoading={false}
          isError={true}
          error={new Error("network failure")}
          errorMessage="network failure"
          onRetry={() => {}}
        />,
      );
      expect(screen.getByText("Moved code detection unavailable: network failure")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      u2();
    });
  });
});
