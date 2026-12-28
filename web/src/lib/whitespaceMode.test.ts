import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  MarkBatchResponse,
  ReviewedBulkResult,
  ReviewedResult,
  UndoResult,
} from "@purr/api-types";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { batchSetMarks, bulkSetReviewed, setReviewed, undoLastReview } from "../actions.ts";
import { queryClient } from "../queryClient.ts";
import { diffQueryOptions, marksKey, sessionKey } from "../queries.ts";
import { sessionQuery } from "../queries/session.ts";
import { useUi } from "../store.ts";
import { fixtureRef, makeFile, makeSession, resetUi, seedSession } from "../test/fixtures.tsx";
import { handleWhitespaceModeChanged } from "./events.ts";
import {
  adoptMode,
  modeGen,
  modeOf,
  resetModeGenForTests,
  setHideWhitespace,
} from "./whitespaceMode.ts";

const okJson = (body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );

const errorJson = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

describe("adoptMode", () => {
  beforeEach(() => {
    resetUi();
  });

  it("sets the view from the server's mode", () => {
    useUi.setState({ hideWhitespace: false });
    adoptMode("hidden");
    expect(useUi.getState().hideWhitespace).toBe(true);

    adoptMode("shown");
    expect(useUi.getState().hideWhitespace).toBe(false);
  });

  it("adopting the mode a window already has changes nothing", () => {
    useUi.setState({ hideWhitespace: true });
    const before = useUi.getState();
    adoptMode("hidden");
    expect(useUi.getState()).toBe(before);

    useUi.setState({ hideWhitespace: false });
    const beforeShown = useUi.getState();
    adoptMode("shown");
    expect(useUi.getState()).toBe(beforeShown);
  });
});

describe("modeOf", () => {
  it("derives the server mode from client hideWhitespace state", () => {
    expect(modeOf({ hideWhitespace: true })).toBe("hidden");
    expect(modeOf({ hideWhitespace: false })).toBe("shown");
  });
});

describe("setHideWhitespace", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("PUTs to /api/whitespace-mode and adopts the answer mode", async () => {
    useUi.setState({ hideWhitespace: false });
    const recorded: { url: string; method?: string; body?: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        recorded.push({
          url,
          method: init?.method,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
        });
        return okJson({ mode: "hidden" });
      }),
    );

    await setHideWhitespace(true);

    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      url: "/api/whitespace-mode",
      method: "PUT",
      body: { mode: "hidden" },
    });
    expect(useUi.getState().hideWhitespace).toBe(true);
  });

  it("on failure leaves the view as it is and toasts failure", async () => {
    useUi.setState({ hideWhitespace: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => errorJson(500, { error: "server error" })),
    );

    await setHideWhitespace(true);

    // View is not changed
    expect(useUi.getState().hideWhitespace).toBe(false);
    expect(useUi.getState().toast?.message).toMatch(/Whitespace mode failed/);
  });

  it("an SSE whitespace-mode event arriving during the PUT is not overridden by the PUT answer", async () => {
    resetModeGenForTests();
    useUi.setState({ hideWhitespace: false });

    let resolvePut!: (val: Response) => void;
    const putPromise = new Promise<Response>((resolve) => {
      resolvePut = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url === "/api/whitespace-mode" && init?.method === "PUT") {
          return putPromise;
        }
        return okJson({});
      }),
    );

    // 1. Start toggle to hide whitespace (PUT in flight)
    const togglePromise = setHideWhitespace(true);

    // 2. An SSE whitespace-mode event arrives from another window flipping it to "shown"
    handleWhitespaceModeChanged(JSON.stringify({ mode: "shown" }));
    expect(useUi.getState().hideWhitespace).toBe(false);

    // 3. Now the PUT answers with { mode: "hidden" }
    resolvePut(
      new Response(JSON.stringify({ mode: "hidden" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await togglePromise;

    // View MUST still show the event's mode: "shown" (hideWhitespace is false)
    expect(useUi.getState().hideWhitespace).toBe(false);
  });
});

describe("session payload mode adoption", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a session payload tagged 'hidden' arriving in a window that shows whitespace adopts 'hidden' and does not refetch again", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    useUi.setState({ hideWhitespace: false, pr: fixtureRef, booted: true });

    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        calls.push(url);
        if (url.endsWith("/session")) {
          return okJson(makeSession({ mode: "hidden" }));
        }
        if (url.includes("/diff")) {
          return okJson({
            files: [makeFile("src/widget.ts")],
            revs: { left: "base", right: "head" },
            whitespaceOnly: false,
          });
        }
        return okJson({});
      }),
    );

    // Mount an observer for the hideWhitespace-keyed diff query
    const observer = new QueryObserver(client, {
      ...diffQueryOptions(
        fixtureRef,
        "unbound",
        "head",
        "src/widget.ts",
        3,
        useUi.getState().hideWhitespace,
      ),
    });
    const unsubscribe = observer.subscribe(() => {});
    const unsubUi = useUi.subscribe((state) => {
      observer.setOptions(
        diffQueryOptions(fixtureRef, "unbound", "head", "src/widget.ts", 3, state.hideWhitespace),
      );
    });

    const session = await client.fetchQuery({ ...sessionQuery(fixtureRef), staleTime: 0 });
    expect(session.mode).toBe("hidden");
    expect(useUi.getState().hideWhitespace).toBe(true);

    // Allow any microtasks / async effects to settle
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Must be exactly one fetch call for session (no infinite loop)
    const sessionCalls = calls.filter((url) => url.endsWith("/session"));
    expect(sessionCalls).toHaveLength(1);

    // Diff query was re-keyed to ws=hide
    const diffHideCalls = calls.filter((url) => url.includes("/diff") && url.includes("ws=hide"));
    expect(diffHideCalls).toHaveLength(1);

    unsubscribe();
    unsubUi();
  });
});

describe("mode generation fencing", () => {
  beforeEach(() => {
    resetModeGenForTests();
    resetUi({ pr: fixtureRef, hideWhitespace: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a read in flight before a toggle does not revert the view, while a read started after does", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    useUi.setState({ hideWhitespace: false });

    let resolveFirstSession!: (val: unknown) => void;
    const firstSessionPromise = new Promise((resolve) => {
      resolveFirstSession = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url === "/api/whitespace-mode" && init?.method === "PUT") {
          return okJson({ mode: "hidden" });
        }
        if (url.endsWith("/session")) {
          // If called before toggle (gen 0), return firstSessionPromise
          if (modeGen() === 0) {
            return firstSessionPromise;
          }
          // Called after toggle
          return okJson(makeSession({ mode: "shown" }));
        }
        return okJson({});
      }),
    );

    // 1. Start a session read under gen 0
    const inFlightRead = client.fetchQuery({ ...sessionQuery(fixtureRef), staleTime: 0 });

    // 2. Toggle: PUT answers hidden, bumps modeGen
    await setHideWhitespace(true);
    expect(useUi.getState().hideWhitespace).toBe(true);

    // 3. Old read lands with mode "shown" (from before toggle)
    resolveFirstSession(
      new Response(JSON.stringify(makeSession({ mode: "shown" })), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const firstResult = await inFlightRead;
    expect(firstResult.mode).toBe("shown");
    // View MUST stay hidden: old read fenced out!
    expect(useUi.getState().hideWhitespace).toBe(true);

    // 4. A read started AFTER the toggle that answers "shown" IS adopted
    const laterRead = await client.fetchQuery({ ...sessionQuery(fixtureRef), staleTime: 0 });
    expect(laterRead.mode).toBe("shown");
    expect(useUi.getState().hideWhitespace).toBe(false);
  });
});

describe("stale mode write refusal", () => {
  let stopReader: (() => void) | undefined;
  beforeEach(() => {
    resetUi({ pr: fixtureRef, scope: "head", path: "src/widget.ts", hideWhitespace: false });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ mode: "shown" }));
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), {
      base: "base-sha",
      head: "head-sha",
      coverage: { "src/widget.ts": { newLines: [1], oldLines: [] } },
      mode: "shown",
      stamp: { epoch: 1, revision: 1 },
      complete: true,
      identity: "",
    });
  });

  afterEach(() => {
    stopReader?.();
    stopReader = undefined;
    vi.unstubAllGlobals();
  });

  it("a write refused for a stale mode is not resent; the rows re-read", async () => {
    const writeCalls: string[] = [];
    const readCalls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, _init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          writeCalls.push(url);
          return errorJson(400, {
            error: "stale mode: wrote in shown, now hidden",
            code: "stale_mode",
          });
        }
        if (url.includes("/marks") || url.includes("/session")) {
          readCalls.push(url);
          if (url.includes("/session")) {
            return okJson(makeSession({ mode: "hidden" }));
          }
          return okJson({
            base: "base-sha",
            head: "head-sha",
            coverage: {},
            mode: "hidden",
            stamp: { epoch: 2, revision: 1 },
            complete: true,
            identity: "",
          });
        }
        return okJson({});
      }),
    );

    stopReader = new QueryObserver(queryClient, sessionQuery(fixtureRef)).subscribe(() => {});
    await expect(
      batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 2, end: 2, on: true }]),
    ).rejects.toThrow(/stale mode/);

    // Exactly one call to write route: not resent!
    expect(writeCalls).toHaveLength(1);

    // Rows were re-read: marks / session was re-fetched
    await vi.waitFor(
      () => {
        expect(readCalls.length).toBeGreaterThan(0);
      },
      { timeout: 3000 },
    );
  });

  it("a write refused for stale revisions is not resent; the rows re-read", async () => {
    const writeCalls: string[] = [];
    const readCalls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, _init?: RequestInit) => {
        if (url.includes("/marks/batch")) {
          writeCalls.push(url);
          return errorJson(400, {
            error: "stale revisions: head moved",
            code: "stale_revisions",
          });
        }
        if (url.includes("/marks") || url.includes("/session")) {
          readCalls.push(url);
          if (url.includes("/session")) {
            return okJson(makeSession({ mode: "shown" }));
          }
          return okJson({
            base: "base-sha",
            head: "head-sha",
            coverage: {},
            mode: "shown",
            stamp: { epoch: 2, revision: 1 },
            complete: true,
            identity: "",
          });
        }
        return okJson({});
      }),
    );

    stopReader = new QueryObserver(queryClient, sessionQuery(fixtureRef)).subscribe(() => {});
    await expect(
      batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 2, end: 2, on: true }]),
    ).rejects.toThrow(/stale revisions/);

    expect(writeCalls).toHaveLength(1);
    await vi.waitFor(
      () => {
        expect(readCalls.length).toBeGreaterThan(0);
      },
      { timeout: 3000 },
    );
  });
});

describe("write bodies carry mode", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, scope: "head", path: "src/widget.ts", hideWhitespace: true });
    seedSession(queryClient, fixtureRef, makeSession({ mode: "hidden" }));
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "hidden"), {
      base: "base-sha",
      head: "head-sha",
      coverage: {},
      mode: "hidden",
      stamp: { epoch: 1, revision: 1 },
      complete: true,
      identity: "",
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("every write body (marks/batch, reviewed, reviewed/bulk, review/undo) carries mode", async () => {
    const bodies: Record<string, unknown> = {};

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const parsed = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        if (url.includes("/marks/batch")) {
          bodies["marks/batch"] = parsed;
          return okJson({
            base: "base-sha",
            head: "head-sha",
            coverage: {},
            files: [],
            summary: { ...makeSession().summary, mode: "hidden" },
            views: [],
            transactionId: "t1",
            blocked: [],
            removedLines: 0,
            restoredLines: 0,
            movedLines: 0,
            committed: 1,
            at: 1,
            epoch: 1,
            undoTop: null,
            identities: {},
            mode: "hidden",
          } satisfies MarkBatchResponse);
        }
        if (url.split("?")[0]!.endsWith("/reviewed")) {
          bodies["reviewed"] = parsed;
          return okJson({
            path: "src/widget.ts",
            reviewed: true,
            headChanged: false,
            summary: { ...makeSession().summary, mode: "hidden" },
            views: [],
            transactionId: "t2",
            blocked: [],
            removedLines: 0,
            restoredLines: 0,
            movedLines: 0,
            committed: 1,
            at: 1,
            epoch: 1,
            undoTop: null,
            identities: {},
            mode: "hidden",
          } satisfies ReviewedResult);
        }
        if (url.includes("/reviewed/bulk")) {
          bodies["reviewed/bulk"] = parsed;
          return okJson({
            summary: { ...makeSession().summary, mode: "hidden" },
            syncPaths: [],
            views: [],
            transactionId: "t3",
            blocked: [],
            removedLines: 0,
            restoredLines: 0,
            movedLines: 0,
            committed: 1,
            at: 1,
            epoch: 1,
            undoTop: null,
            identities: {},
            mode: "hidden",
          } satisfies ReviewedBulkResult);
        }
        if (url.includes("/review/undo")) {
          bodies["review/undo"] = parsed;
          return okJson({
            undone: true,
            summary: { ...makeSession().summary, mode: "hidden" },
            remaining: 0,
            views: [],
            committed: 1,
            at: 1,
            epoch: 1,
            undoTop: null,
            identities: {},
            mode: "hidden",
          } satisfies UndoResult);
        }
        if (url.includes("/sync-status")) {
          return okJson({ pending: [], failed: [], staleSkipped: false });
        }
        return okJson({});
      }),
    );

    // 1. batchSetMarks -> POST /marks/batch
    await batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true }]);
    expect(bodies["marks/batch"]).toMatchObject({ mode: "hidden" });

    // 2. setReviewed -> POST /reviewed
    await setReviewed("src/widget.ts", true);
    expect(bodies["reviewed"]).toMatchObject({ mode: "hidden" });

    // 3. bulkSetReviewed -> POST /reviewed/bulk
    await bulkSetReviewed(["src/widget.ts"], true);
    expect(bodies["reviewed/bulk"]).toMatchObject({ mode: "hidden" });

    // 4. undoLastReview -> POST /review/undo
    await undoLastReview();
    expect(bodies["review/undo"]).toMatchObject({ mode: "hidden" });
  });
});
