import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffResponse, FileView, MarksPayload, PrRefPayload } from "@purr/api-types";

import { addPending, resetPendingReview } from "./lib/pendingReview.ts";
import { ack, currentNav, resetNav } from "./navTransaction.ts";
import { diffQueryOptions, marksQueryOptions, sessionKey } from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import { goBack, goForward, navigateUnreviewed } from "./reviewNavigation.ts";
import { jumpToBlameCommit, jumpToPendingComment } from "./actions.ts";
import { activePanelId, paneKey, registerPane } from "./navRegistry.ts";
import type { Place } from "./lib/visitList.ts";
import { useUi } from "./store.ts";
import { makeFile, makeSession, resetUi } from "./test/fixtures.tsx";

const pr: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };

/** A file's diff: `adds` new-side line numbers, each an added line. */
const diffOf = (path: string, adds: number[]): DiffResponse => ({
  revs: { left: "B", right: "H" },
  whitespaceOnly: false,
  files: [
    {
      path,
      oldPath: path,
      oldBlob: "o".repeat(40),
      newBlob: "n".repeat(40),
      status: "modified",
      binary: false,
      displayPath: path,
      additions: adds.length,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: adds.map((n) => ({
            type: "add" as const,
            oldNumber: null,
            newNumber: n,
            text: `l${n}`,
          })),
        },
      ],
    },
  ],
});
const fileView = (path: string, adds: number, over: Partial<FileView> = {}): FileView =>
  makeFile(path, { additions: adds, deletions: 0, ...over });

const setMarks = (coverage: Record<string, number[]>): void => {
  const payload: MarksPayload = {
    base: "B",
    head: "H",
    coverage: Object.fromEntries(
      Object.entries(coverage).map(([path, newLines]) => [path, { newLines, oldLines: [] }]),
    ),
    stamp: { epoch: 1, revision: 1 },
    identity: "m-id",
    complete: true,
    mode: "shown",
  };
  queryClient.setQueryData(marksQueryOptions(pr, "head").queryKey, payload);
};
const cacheDiff = (path: string, adds: number[]): void => {
  queryClient.setQueryData(
    diffQueryOptions(pr, "head", path, 3, false).queryKey,
    diffOf(path, adds),
  );
};

/** Stands in for the pane: acknowledges every landing as the real pane would. */
let autoAck = true;
let restoreOk = true;
let unsubscribe: (() => void) | null = null;
const startAutoAck = (): void => {
  unsubscribe = useUi.subscribe((state, prev) => {
    const intent = state.restoreIntent;
    if (autoAck && intent && intent !== prev.restoreIntent) {
      queueMicrotask(() =>
        ack(
          intent.token,
          { panelId: intent.panelId, path: intent.place.path, target: "RESTORE" },
          restoreOk,
        ),
      );
    }
    const request = state.revealRequest;
    if (!autoAck || !request || request === prev.revealRequest) return;
    // The landing sets the focused line right after its request: read it once the landing is done.
    queueMicrotask(() => {
      const target = request.scroll === "line" ? (useUi.getState().focusLine ?? "") : "FILE";
      ack(request.token, { panelId: request.panelId, path: request.path, target }, true);
    });
  });
};

/** Fetch routed by URL fragment; unrouted requests 404. */
const fetched: string[] = [];
const routes = new Map<string, () => Promise<unknown>>();
const fetchStub = vi.fn((url: string) => {
  fetched.push(url);
  for (const [fragment, answer] of routes) {
    if (url.includes(fragment)) {
      return answer().then((body) => ({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
      }));
    }
  }
  return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
});

const seed = (files: FileView[], path: string): void => {
  resetUi({ pr, tabs: [pr], scope: "head", path, booted: true, view: "unified" });
  queryClient.setQueryData(sessionKey(pr), makeSession({ headFiles: files }));
};

beforeEach(() => {
  queryClient.clear();
  resetPendingReview();
  resetNav();
  routes.clear();
  fetched.length = 0;
  autoAck = true;
  restoreOk = true;
  vi.stubGlobal("fetch", fetchStub);
  startAutoAck();
});
afterEach(() => {
  unsubscribe?.();
  vi.unstubAllGlobals();
  resetNav();
  queryClient.clear();
});

const toastText = (): string | null => useUi.getState().toast?.message ?? null;

describe("n / p", () => {
  it("steps through a file's unreviewed lines, then into the next file's", async () => {
    seed([fileView("a.ts", 2), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1, 2]);
    cacheDiff("b.ts", [5]);
    setMarks({});
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: "RIGHT:1" });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: "RIGHT:2" });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "b.ts", focusLine: "RIGHT:5" });
    await navigateUnreviewed(-1);
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: "RIGHT:2" });
  });

  it("fetches a candidate's diff without opening it, then passes it when nothing in it is shown", async () => {
    seed(
      [fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 1), fileView("c.ts", 1)],
      "a.ts",
    );
    cacheDiff("a.ts", [1]);
    cacheDiff("c.ts", [9]);
    setMarks({ "a.ts": [1] });
    // Hide-whitespace hid every change b.ts has.
    routes.set("path=b.ts", () =>
      Promise.resolve({ revs: { left: "B", right: "H" }, whitespaceOnly: true, files: [] }),
    );
    const paths: (string | null)[] = [];
    const stop = useUi.subscribe((s) => paths.push(s.path));
    await navigateUnreviewed(1);
    stop();
    expect(fetched.filter((u) => u.includes("/diff"))).toHaveLength(1);
    expect(useUi.getState()).toMatchObject({ path: "c.ts", focusLine: "RIGHT:9" });
    expect(paths.filter((p) => p === "b.ts")).toHaveLength(0);
  });

  it("lands on the start of a file whose rows are all covered but whose verdict says otherwise", async () => {
    seed([fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    cacheDiff("b.ts", [4]);
    setMarks({ "a.ts": [1], "b.ts": [4] });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "b.ts", focusLine: null });
    expect(useUi.getState().navCursor?.target).toEqual({ kind: "file" });
  });

  it("skips a nothingToReview file entirely and lands on the next unreviewed file", async () => {
    seed(
      [
        fileView("a.ts", 1, { reviewed: true }),
        fileView("ws.ts", 0, { nothingToReview: true }),
        fileView("b.ts", 1),
      ],
      "a.ts",
    );
    cacheDiff("a.ts", [1]);
    cacheDiff("b.ts", [5]);
    setMarks({ "a.ts": [1] });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "b.ts", focusLine: "RIGHT:5" });
  });

  it("standing on a nothingToReview file, n moves to the next file after it, not back to the top", async () => {
    seed(
      [fileView("a.ts", 1), fileView("ws.ts", 0, { nothingToReview: true }), fileView("b.ts", 1)],
      "ws.ts",
    );
    cacheDiff("a.ts", [1]);
    cacheDiff("ws.ts", []);
    cacheDiff("b.ts", [5]);
    setMarks({});
    const unregister = registerPane(paneKey(activePanelId())!, {
      capture: () => ({
        focusLine: "RIGHT:1",
        focusedOffsetTop: 0,
        focusedSectionPath: "ws.ts",
        focusedInView: true,
        anchors: [{ key: "RIGHT:1", sectionPath: "ws.ts", offsetTop: 0 }],
      }),
    });
    try {
      await navigateUnreviewed(1);
      expect(useUi.getState()).toMatchObject({ path: "b.ts", focusLine: "RIGHT:5" });
    } finally {
      unregister();
    }
  });

  it("treats a lineless file as a file stop from server flag even with non-zero churn", async () => {
    seed(
      [fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 10, { lineless: true })],
      "a.ts",
    );
    cacheDiff("a.ts", [1]);
    setMarks({ "a.ts": [1] });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "b.ts", focusLine: null });
    expect(useUi.getState().navCursor?.target).toEqual({ kind: "file" });
  });

  it("finds a line a pending write unmarked in a file the server still calls reviewed", async () => {
    seed([fileView("a.ts", 2, { reviewed: true })], "a.ts");
    cacheDiff("a.ts", [1, 2]);
    setMarks({ "a.ts": [1, 2] });
    addPending(pr, {
      scope: "head",
      revs: { base: "B", head: "H" },
      headRevs: { base: "B", head: "H" },
      change: {
        kind: "lines",
        changes: [{ path: "a.ts", side: "RIGHT", start: 2, end: 2, on: false }],
        marks: { base: "B", head: "H", mode: "shown" },
      },
    });
    await navigateUnreviewed(1);
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: "RIGHT:2" });
  });

  it("says when everything in the view is reviewed, and moves nothing", async () => {
    seed([fileView("a.ts", 1, { reviewed: true })], "a.ts");
    cacheDiff("a.ts", [1]);
    setMarks({ "a.ts": [1] });
    await navigateUnreviewed(1);
    expect(toastText()).toBe("Everything in this view is reviewed");
    expect(useUi.getState().focusLine).toBeNull();
  });

  it("wraps once, and says so", async () => {
    seed([fileView("a.ts", 2)], "a.ts");
    cacheDiff("a.ts", [1, 2]);
    setMarks({});
    await navigateUnreviewed(1);
    await navigateUnreviewed(1);
    await navigateUnreviewed(1);
    expect(useUi.getState().focusLine).toBe("RIGHT:1");
    expect(toastText()).toBe("Wrapped to the first unreviewed change");
  });

  it("queues one press behind a running step and runs it after the step lands", async () => {
    seed(
      [fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 1), fileView("c.ts", 1)],
      "a.ts",
    );
    cacheDiff("a.ts", [1]);
    cacheDiff("c.ts", [7]);
    setMarks({ "a.ts": [1] });
    let release!: () => void;
    routes.set(
      "path=b.ts",
      () => new Promise((resolve) => (release = () => resolve(diffOf("b.ts", [2])))),
    );
    const first = navigateUnreviewed(1);
    await vi.waitFor(() => expect(fetched.some((u) => u.includes("path=b.ts"))).toBe(true));
    void navigateUnreviewed(1);
    void navigateUnreviewed(1); // the queue holds one: this one drops
    void navigateUnreviewed(1, { repeat: true });
    release();
    await first;
    await vi.waitFor(() => expect(useUi.getState().path).toBe("c.ts"));
    expect(useUi.getState().focusLine).toBe("RIGHT:7");
  });

  it("is cancelled by a scope switch while it waits, and lands nowhere", async () => {
    seed([fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    setMarks({ "a.ts": [1] });
    let release!: () => void;
    routes.set(
      "path=b.ts",
      () => new Promise((resolve) => (release = () => resolve(diffOf("b.ts", [2])))),
    );
    const step = navigateUnreviewed(1);
    await vi.waitFor(() => expect(fetched.some((u) => u.includes("path=b.ts"))).toBe(true));
    useUi.setState({ scope: "c1oid" });
    release();
    await step;
    expect(useUi.getState().focusLine).toBeNull();
    expect(currentNav()).toBeNull();
  });

  it("records a landed step, and a failed landing records nothing nor runs its queue", async () => {
    seed([fileView("a.ts", 2)], "a.ts");
    cacheDiff("a.ts", [1, 2]);
    setMarks({});
    await navigateUnreviewed(1);
    expect(useUi.getState().visits.stack.length).toBeGreaterThan(0);
    const before = useUi.getState().visits;

    autoAck = false;
    const step = navigateUnreviewed(1);
    await vi.waitFor(() => expect(useUi.getState().revealRequest).not.toBeNull());
    void navigateUnreviewed(1); // queued
    const request = useUi.getState().revealRequest!;
    ack(request.token, { panelId: request.panelId, path: request.path, target: "RIGHT:2" }, false);
    await step;
    expect(useUi.getState().visits).toBe(before);
    expect(currentNav()).toBeNull();
  });
});

const fileStart = (path: string, scope = "head"): Place => ({
  kind: "file-start",
  scope,
  panelId: "main",
  dir: null,
  path,
});
const anchored = (path: string, right = "H"): Place => ({
  kind: "anchored",
  scope: "head",
  panelId: "main",
  dir: null,
  path,
  revs: { left: "B", right },
  context: {
    focusLine: "RIGHT:1",
    focusedOffsetTop: 40,
    focusedInView: true,
    focusedSectionPath: null,
    anchors: [],
  },
  anchor: { kind: "focus", sectionPath: null, key: "RIGHT:1", offsetTop: 40 },
});

describe("Back / Forward", () => {
  it("records a jump, then goes back to where it left from and forward again", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    cacheDiff("b.ts", [1]);
    setMarks({});
    jumpToPendingComment("b.ts", "RIGHT", 1);
    await vi.waitFor(() => expect(useUi.getState().visits.stack.length).toBe(2));
    expect(useUi.getState().path).toBe("b.ts");
    await goBack();
    expect(useUi.getState().path).toBe("a.ts");
    expect(useUi.getState().visits.at).toBe(0);
    await goForward();
    expect(useUi.getState().path).toBe("b.ts");
    expect(useUi.getState().visits.at).toBe(1);
  });

  it("does nothing at either end", async () => {
    seed([fileView("a.ts", 1)], "a.ts");
    await goBack();
    await goForward();
    expect(useUi.getState().visits.stack).toHaveLength(0);
    expect(toastText()).toBeNull();
  });

  it("drops a place whose view is gone, says so, and goes on to the next one", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "b.ts");
    useUi.setState({
      visits: {
        stack: [fileStart("a.ts"), fileStart("a.ts", "f".repeat(40)), fileStart("b.ts")],
        at: 2,
      },
    });
    await goBack();
    expect(toastText()).toBe("That view is no longer in this PR");
    expect(useUi.getState().visits.stack).toHaveLength(2);
    expect(useUi.getState().path).toBe("a.ts");
  });

  it("restores a file start without fetching its diff", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "b.ts");
    useUi.setState({ visits: { stack: [fileStart("a.ts"), fileStart("b.ts")], at: 1 } });
    await goBack();
    expect(useUi.getState().path).toBe("a.ts");
    expect(fetched.filter((u) => u.includes("/diff"))).toHaveLength(0);
  });

  it("lands on the file start when the file changed since, and says so", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "b.ts");
    cacheDiff("a.ts", [1]);
    setMarks({});
    useUi.setState({ visits: { stack: [anchored("a.ts", "OLD"), fileStart("b.ts")], at: 1 } });
    await goBack();
    expect(toastText()).toBe("The file changed since — showing its start");
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: null });
  });

  it("restores a reading position through the pane, and falls back to the file start if it can't", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "b.ts");
    cacheDiff("a.ts", [1]);
    setMarks({});
    useUi.setState({ visits: { stack: [anchored("a.ts"), fileStart("b.ts")], at: 1 } });
    await goBack();
    expect(useUi.getState()).toMatchObject({ path: "a.ts", focusLine: "RIGHT:1" });
    expect(toastText()).toBeNull();

    restoreOk = false;
    useUi.setState({
      visits: { stack: [anchored("a.ts"), fileStart("b.ts")], at: 1 },
      path: "b.ts",
    });
    await goBack();
    expect(toastText()).toBe("Couldn't restore the exact spot");
    expect(useUi.getState().path).toBe("a.ts");
  });

  it("a cancelled Back changes nothing more: no fallback, no history change", async () => {
    seed([fileView("a.ts", 1), fileView("b.ts", 1)], "b.ts");
    cacheDiff("a.ts", [1]);
    setMarks({});
    autoAck = false;
    const visits = { stack: [anchored("a.ts"), fileStart("b.ts")], at: 1 };
    useUi.setState({ visits });
    const back = goBack();
    await vi.waitFor(() => expect(useUi.getState().restoreIntent).not.toBeNull());
    useUi.setState({ filter: "something" }); // the reader moves on
    await back;
    expect(useUi.getState().visits).toEqual(visits);
    expect(useUi.getState().restoreIntent).toBeNull();
    expect(toastText()).toBeNull();
  });

  it("Back during a pending n cancels the n", async () => {
    seed([fileView("a.ts", 1, { reviewed: true }), fileView("b.ts", 1)], "a.ts");
    cacheDiff("a.ts", [1]);
    setMarks({ "a.ts": [1] });
    let release!: () => void;
    routes.set(
      "path=b.ts",
      () => new Promise((resolve) => (release = () => resolve(diffOf("b.ts", [2])))),
    );
    const step = navigateUnreviewed(1);
    await vi.waitFor(() => expect(fetched.some((u) => u.includes("path=b.ts"))).toBe(true));
    useUi.setState({ visits: { stack: [fileStart("a.ts"), fileStart("a.ts")], at: 1 } });
    void goBack();
    release();
    await step;
    expect(useUi.getState().focusLine).toBeNull();
  });

  it("does not record a jump that only switches the view", () => {
    seed([fileView("a.ts", 1)], "a.ts");
    jumpToBlameCommit("c1oid");
    expect(useUi.getState().visits.stack).toHaveLength(0);
  });
});
