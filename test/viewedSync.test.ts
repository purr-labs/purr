import { test, type TestContext } from "node:test";
import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import assert from "node:assert/strict";

import {
  createViewedSync,
  keepsLocalDecision,
  needsReconcile,
  pushViewedChanges,
  queueViewedChanges,
  reconcileAfterRefresh,
  resetForTests,
  syncStatus,
} from "../src/viewedSync.ts";
import type { ViewedPusher } from "../src/viewedSync.ts";
import type { SyncStatusPayload } from "@purr/api-types";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import type { GitHub } from "../src/github.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { eventually } from "./helpers/multiAccountServer.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { AccountChangedError } from "../src/account/account.ts";
import type { ViewedSync } from "../src/viewedSync.ts";
import type { StoredIdentity } from "../src/account/settings.ts";
import { importViewedStates, syncViewed, type Session } from "../src/review.ts";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyReviewWrite } from "../src/reviewWrites.ts";
import { fileReviewedAt, scopeCoverage } from "../src/coverage.ts";
import { setup, signalOf } from "./helpers/sinceReview.ts";
import * as store from "../src/state.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtIdentityKey } from "./helpers/builtKeys.ts";
import { withLedger } from "./helpers/ledger.ts";

/** Records every call; a set of `path`s configured to reject simulates gh failures. */
const recordingPusher = (
  failing: Set<string> = new Set(),
): { pusher: ViewedPusher; calls: [string, string, boolean][] } => {
  const calls: [string, string, boolean][] = [];
  const pusher: ViewedPusher = async (target, path, viewed) => {
    calls.push([target.change.id, path, viewed]);
    if (failing.has(path)) throw new Error(`gh rejected ${path}`);
  };
  return { pusher, calls };
};

void test("pushes exactly the given changes and reports none pending or failed on success", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  await pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    pusher,
  );
  assert.deepEqual(calls, [["PR_id", "a.ts", true]]);
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

void test("a failed push is recorded in `failed` and left out of `pending` once settled", async (t) => {
  t.after(resetForTests);
  const { pusher } = recordingPusher(new Set(["a.ts"]));
  await pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    pusher,
  );
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: ["a.ts"],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

void test("a failed path is retried on the PR's next call, alongside the new change", async (t) => {
  t.after(resetForTests);
  const failing = new Set(["a.ts"]);
  const { pusher, calls } = recordingPusher(failing);
  await pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    pusher,
  );
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: ["a.ts"],
    staleSkipped: false,
    staleEpoch: 0,
  });

  // a.ts now succeeds; b.ts is the new change from a second reviewed toggle.
  failing.delete("a.ts");
  await pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "b.ts", reviewed: false }],
    pusher,
  );
  assert.deepEqual(
    calls.slice(1),
    [
      ["PR_id", "a.ts", true],
      ["PR_id", "b.ts", false],
    ],
    "the retried failure and the fresh change both went out",
  );
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

void test("a newer change for the same path overrides a stale failed retry", async (t) => {
  t.after(resetForTests);
  const { pusher } = recordingPusher(new Set(["a.ts"]));
  await pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    pusher,
  );
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: ["a.ts"],
    staleSkipped: false,
    staleEpoch: 0,
  });

  // The user unmarked it before the retry ever fired — the unmark is what should be pushed.
  const { pusher: secondPusher, calls } = recordingPusher();
  await pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: false }],
    secondPusher,
  );
  assert.deepEqual(calls, [["PR_id", "a.ts", false]]);
});

void test("different PRs track failures independently", async (t) => {
  t.after(resetForTests);
  const { pusher } = recordingPusher(new Set(["a.ts"]));
  await pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id_1"),
    [{ path: "a.ts", reviewed: true }],
    pusher,
  );
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: ["a.ts"],
    staleSkipped: false,
    staleEpoch: 0,
  });
  assert.deepEqual(syncStatus("o/r#2"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

void test("a bulk mark's several flipped paths are all pushed", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  await pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [
      { path: "a.ts", reviewed: true },
      { path: "b.ts", reviewed: true },
      { path: "c.ts", reviewed: true },
    ],
    pusher,
  );
  assert.deepEqual(
    calls.map(([, path]) => path),
    ["a.ts", "b.ts", "c.ts"],
  );
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

void test("an unknown PR key reports empty status rather than throwing", () => {
  assert.deepEqual(syncStatus("never/seen#99"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

/* --------------------------------------- per-path ordering under overlap */

/** One in-flight call, held open until the test resolves or rejects it. */
interface HeldCall {
  path: string;
  reviewed: boolean;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** A pusher whose promises the test controls, so it can force overlapping calls. */
const controllablePusher = (): { pusher: ViewedPusher; calls: HeldCall[] } => {
  const calls: HeldCall[] = [];
  const pusher: ViewedPusher = (_target, path, reviewed) =>
    new Promise<void>((resolve, reject) => {
      calls.push({ path, reviewed, resolve, reject });
    });
  return { pusher, calls };
};

/** Drains the microtask queue — enough for any pending `await`s in the drive loop to run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

void test("mark then unmark before the first push lands never dispatches two overlapping pushes, and the final intent wins", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = controllablePusher();

  const first = pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    pusher,
  );
  await flush();
  assert.equal(calls.length, 1, "the mark dispatches immediately");
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: ["a.ts"],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });

  const second = pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: false }],
    pusher,
  );
  await flush();
  assert.equal(calls.length, 1, "the unmark must not dispatch a second, overlapping push");

  calls[0]!.resolve(); // the stale mark lands late
  await flush();
  assert.equal(calls.length, 2, "the chain now dispatches the superseding unmark");
  assert.equal(calls[1]!.path, "a.ts");
  assert.equal(calls[1]!.reviewed, false, "the last-dispatched push carries the final intent");

  calls[1]!.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(
    syncStatus("o/r#1"),
    { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 },
    "settles clean on the final intent",
  );
});

void test("a stale in-flight push that fails after being superseded never resurrects into `failed`", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = controllablePusher();

  const first = pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    pusher,
  );
  await flush();
  const second = pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: false }],
    pusher,
  );
  await flush();
  assert.equal(calls.length, 1);

  // The stale mark fails only after being superseded — its failure must be discarded outright,
  // not recorded as the path's current state (which would re-push the wrong intent next time).
  calls[0]!.reject(new Error("gh rejected the stale mark"));
  await flush();
  assert.deepEqual(
    syncStatus("o/r#1"),
    { pending: ["a.ts"], failed: [], staleSkipped: false, staleEpoch: 0 },
    "the stale failure is discarded, not recorded",
  );
  assert.equal(calls.length, 2, "the superseding unmark dispatched instead");

  calls[1]!.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

void test("a genuine failure — not superseded by anything newer — is recorded in `failed`", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = controllablePusher();
  const call = pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    pusher,
  );
  await flush();
  calls[0]!.reject(new Error("gh rejected"));
  await call;
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: ["a.ts"],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

void test("pending reflects one live chain through both the in-flight push and its superseding redispatch", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = controllablePusher();
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });

  const first = pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    pusher,
  );
  await flush();
  assert.deepEqual(syncStatus("o/r#1").pending, ["a.ts"]);

  const second = pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: false }],
    pusher,
  );
  await flush();
  assert.deepEqual(syncStatus("o/r#1").pending, ["a.ts"], "still one live chain, not settled yet");

  calls[0]!.resolve();
  await flush();
  assert.deepEqual(syncStatus("o/r#1").pending, ["a.ts"], "the redispatched push is now in flight");

  calls[1]!.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(syncStatus("o/r#1").pending, []);
});

/* -------------------------------------------- debounce + stale-head guard */

/** A GitHub-current-head source: reads a mutable oid (or throws), counting calls. */
const headSource = (
  initial: string | Error,
): { fetch: () => Promise<string>; calls: () => number; set: (oid: string | Error) => void } => {
  let current = initial;
  let calls = 0;
  return {
    fetch: async () => {
      calls++;
      if (current instanceof Error) throw current;
      return current;
    },
    calls: () => calls,
    set: (oid) => {
      current = oid;
    },
  };
};

const SESSION_HEAD = "aaaa111";

void test("a head-matched batch dispatches after the debounce window, verified exactly once", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  const head = headSource(SESSION_HEAD);
  await queueViewedChanges("o/r#1", viewedTarget("PR_id"), [{ path: "a.ts", reviewed: true }], {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid: head.fetch,
    push: pusher,
    debounceMs: 5,
  });
  assert.deepEqual(calls, [["PR_id", "a.ts", true]]);
  assert.equal(head.calls(), 1, "one verification for the batch, not one per path");
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

void test("rapid marks inside the window coalesce into one verification and one batch", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  const head = headSource(SESSION_HEAD);
  const options = {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid: head.fetch,
    push: pusher,
    debounceMs: 25,
  };
  const first = queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    options,
  );
  const second = queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "b.ts", reviewed: true }],
    options,
  );
  assert.equal(first, second, "marks in the same window share one batch settle");
  assert.deepEqual(
    syncStatus("o/r#1").pending.toSorted(),
    ["a.ts", "b.ts"],
    "debounced-but-not-dispatched paths count as pending",
  );

  await first;
  assert.deepEqual(
    calls.map(([, path]) => path).toSorted(),
    ["a.ts", "b.ts"],
    "both marks dispatched",
  );
  assert.equal(head.calls(), 1, "the coalesced batch verified the head once");
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

void test("a newer intent for the same path within the window replaces the older", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  const head = headSource(SESSION_HEAD);
  const options = {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid: head.fetch,
    push: pusher,
    debounceMs: 25,
  };
  const first = queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    options,
  );
  await queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: false }],
    options,
  );
  await first;
  assert.deepEqual(calls, [["PR_id", "a.ts", false]], "one push, carrying the final intent");
});

void test("a moved head drops the whole batch: nothing pushed, nothing retried, staleSkipped set", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  const head = headSource("bbbb222"); // the PR gained commits upstream
  const options = {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid: head.fetch,
    push: pusher,
    debounceMs: 5,
  };
  await queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [
      { path: "a.ts", reviewed: true },
      { path: "b.ts", reviewed: true },
    ],
    options,
  );
  assert.deepEqual(calls, [], "stale verdicts must never reach GitHub");
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: true,
    staleEpoch: 1,
  });
  assert.equal(needsReconcile("o/r#1"), true);

  // A later batch (heads matching again would need a refresh — but even if
  // verification passes, e.g. the upstream commits were force-pushed away)
  // pushes only ITS changes: the dropped verdicts are gone, not queued.
  head.set(SESSION_HEAD);
  await queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "c.ts", reviewed: true }],
    options,
  );
  assert.deepEqual(calls, [["PR_id", "c.ts", true]], "dropped paths were not retried");
  assert.equal(syncStatus("o/r#1").staleSkipped, true, "only a reconciliation clears the flag");
});

void test("a stale skip also drops failed-retry paths — their verdicts are just as stale", async (t) => {
  t.after(resetForTests);
  const { pusher } = recordingPusher(new Set(["a.ts"]));
  await pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    pusher,
  );
  assert.deepEqual(syncStatus("o/r#1").failed, ["a.ts"]);

  const { pusher: nextPusher, calls } = recordingPusher();
  const head = headSource("bbbb222");
  await queueViewedChanges("o/r#1", viewedTarget("PR_id"), [{ path: "b.ts", reviewed: true }], {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid: head.fetch,
    push: nextPusher,
    debounceMs: 5,
  });
  assert.deepEqual(calls, [], "neither the batch nor the failed retry went out");
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: true,
    staleEpoch: 1,
  });
});

void test("an unverifiable head (gh offline) pushes anyway — the guard is best-effort", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  const head = headSource(new Error("gh: rate limited"));
  await queueViewedChanges("o/r#1", viewedTarget("PR_id"), [{ path: "a.ts", reviewed: true }], {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid: head.fetch,
    push: pusher,
    debounceMs: 5,
  });
  assert.deepEqual(calls, [["PR_id", "a.ts", true]]);
  assert.deepEqual(syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
});

/* ------------------------------------------- post-refresh reconciliation */

/** Drives one stale-skipped batch so the PR owes a reconciliation. */
const causeStaleSkip = async (key: string): Promise<void> => {
  const { pusher } = recordingPusher();
  const head = headSource("moved00");
  await queueViewedChanges(key, viewedTarget("PR_id"), [{ path: "a.ts", reviewed: true }], {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid: head.fetch,
    push: pusher,
    debounceMs: 5,
  });
};

void test("reconcileAfterRefresh runs once after a stale skip and clears the flag", async (t) => {
  t.after(resetForTests);
  await causeStaleSkip("o/r#1");
  let runs = 0;
  const reconcile = async (): Promise<void> => {
    runs++;
  };
  await reconcileAfterRefresh("o/r#1", reconcile);
  assert.equal(runs, 1);
  assert.equal(needsReconcile("o/r#1"), false);
  assert.equal(syncStatus("o/r#1").staleSkipped, false);

  // The next refresh owes nothing.
  await reconcileAfterRefresh("o/r#1", reconcile);
  assert.equal(runs, 1, "a cleared flag never re-fires the reconciliation");
});

void test("reconcileAfterRefresh is a no-op when nothing was stale-skipped", async (t) => {
  t.after(resetForTests);
  let runs = 0;
  await reconcileAfterRefresh("o/r#1", async () => {
    runs++;
  });
  assert.equal(runs, 0, "an ordinary refresh must not run a full syncViewed");
});

void test("a failed reconciliation keeps the flag, so the next refresh retries it", async (t) => {
  t.after(resetForTests);
  await causeStaleSkip("o/r#1");
  let runs = 0;
  await reconcileAfterRefresh("o/r#1", async () => {
    runs++;
    throw new Error("gh: down");
  });
  assert.equal(runs, 1);
  assert.equal(needsReconcile("o/r#1"), true, "the failure leaves the reconciliation owed");

  await reconcileAfterRefresh("o/r#1", async () => {
    runs++;
  });
  assert.equal(runs, 2, "the next refresh retried");
  assert.equal(needsReconcile("o/r#1"), false);
});

void test("overlapping refreshes never double-fire the reconciliation", async (t) => {
  t.after(resetForTests);
  await causeStaleSkip("o/r#1");
  let starts = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = reconcileAfterRefresh("o/r#1", () => {
    starts++;
    return held;
  });
  const second = reconcileAfterRefresh("o/r#1", () => {
    starts++;
    return held;
  });
  release();
  await Promise.all([first, second]);
  assert.equal(starts, 1, "the in-flight guard absorbed the second refresh");
  assert.equal(needsReconcile("o/r#1"), false);
});

void test("a batch straddling a refresh is verified against ITS OWN session head, not the new one", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  // GitHub's current head is B throughout: the PR moved, the user refreshed.
  const head = headSource("bbbb222");
  // An old-session mark, still waiting out a long window when the refresh lands.
  const oldBatch = queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "old.ts", reviewed: true }],
    {
      admit: () => () => {},
      sessionHeadOid: SESSION_HEAD,
      fetchHeadOid: head.fetch,
      push: pusher,
      debounceMs: 1000,
    },
  );
  // The first mark on the REBUILT session (head B) arrives mid-window. It
  // must not adopt the old buffer: verifying old.ts against head B would
  // "match" and push a verdict computed against head A.
  const newBatch = queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "new.ts", reviewed: true }],
    {
      admit: () => () => {},
      sessionHeadOid: "bbbb222",
      fetchHeadOid: head.fetch,
      push: pusher,
      debounceMs: 5,
    },
  );
  await Promise.all([oldBatch, newBatch]);
  assert.deepEqual(calls, [["PR_id", "new.ts", true]], "only the new-session verdict went out");
  assert.equal(needsReconcile("o/r#1"), true, "the flushed old batch was stale-dropped");
});

void test("an in-flight push that fails AFTER a stale drop never resurrects into failed", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = controllablePusher();
  const head = headSource(SESSION_HEAD);
  const options = {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid: head.fetch,
    push: pusher,
    debounceMs: 1,
  };
  // Batch 1 dispatches (head still matching) and its push is held in flight.
  const first = queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    options,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 1, "batch 1's push is in flight");

  // The PR moves; batch 2 is stale-dropped (which also clears failed-retries).
  head.set("moved00");
  await queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "b.ts", reviewed: true }],
    options,
  );
  assert.equal(syncStatus("o/r#1").staleSkipped, true);

  // Batch 1's held push now fails — its old-head verdict must be discarded,
  // not recorded for the next healthy batch to re-push.
  calls[0]!.reject(new Error("gh rejected, late"));
  await first;
  assert.deepEqual(syncStatus("o/r#1").failed, [], "the pre-drop failure was discarded");

  // A later healthy batch pushes only its own change.
  head.set(SESSION_HEAD);
  const third = queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "c.ts", reviewed: true }],
    options,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(
    calls.slice(1).map((call) => call.path),
    ["c.ts"],
    "the stale a.ts verdict was not retried",
  );
  calls[1]!.resolve();
  await third;
});

void test("batch dispatch is serialized: a slow verification cannot let a newer batch enqueue first", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  const fetches: ((oid: string) => void)[] = [];
  const fetchHeadOid = (): Promise<string> =>
    new Promise<string>((resolve) => {
      fetches.push(resolve);
    });
  const options = {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid,
    push: pusher,
    debounceMs: 1,
  };

  // Batch 1 (mark) dispatches; its verification fetch is held open.
  const first = queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    options,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fetches.length, 1, "batch 1 is verifying");

  // Batch 2 (the superseding unmark) reaches its window while batch 1 still
  // verifies. Un-serialized, its (faster) verification would enqueue the
  // unmark FIRST — and batch 1's later mark would supersede it, leaving
  // GitHub opposite the user's final intent.
  const second = queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: false }],
    options,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fetches.length, 1, "batch 2's verification waits for batch 1's dispatch");

  fetches[0]!(SESSION_HEAD);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fetches.length, 2, "batch 2 verifies only after batch 1 enqueued");
  fetches[1]!(SESSION_HEAD);
  await Promise.all([first, second]);
  assert.deepEqual(
    calls.map(([, path, reviewed]) => [path, reviewed]),
    [
      ["a.ts", true],
      ["a.ts", false],
    ],
    "dispatch order matches call order — the unmark is what GitHub last sees",
  );
});

void test("a stale episode that begins mid-reconcile survives the reconcile's success", async (t) => {
  t.after(resetForTests);
  await causeStaleSkip("o/r#1"); // episode 1
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reconciling = reconcileAfterRefresh("o/r#1", () => held);

  await causeStaleSkip("o/r#1"); // episode 2, while the reconcile is in flight
  release();
  await reconciling;
  assert.equal(
    needsReconcile("o/r#1"),
    true,
    "the reconcile cleared only the episode it started from",
  );
  assert.equal(syncStatus("o/r#1").staleSkipped, true);

  await reconcileAfterRefresh("o/r#1", async () => {});
  assert.equal(needsReconcile("o/r#1"), false, "the next refresh clears episode 2");
});

void test("keepsLocalDecision reports true for buffered, pending, and failed unmark intents", async (t) => {
  t.after(resetForTests);
  const head = headSource(SESSION_HEAD);

  assert.equal(keepsLocalDecision("o/r#1", "a.ts"), false, "unknown PR reports false");

  // 1. Buffered unmark
  const { pusher, calls } = controllablePusher();
  const unmarkPromise = queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: false }],
    {
      admit: () => () => {},
      sessionHeadOid: SESSION_HEAD,
      fetchHeadOid: head.fetch,
      push: pusher,
      debounceMs: 100,
    },
  );
  assert.equal(keepsLocalDecision("o/r#1", "a.ts"), true, "buffered unmark reports true");
  assert.equal(keepsLocalDecision("o/r#1", "b.ts"), false, "unrelated path reports false");

  // Buffered mark (not unmark)
  void queueViewedChanges("o/r#1", viewedTarget("PR_id"), [{ path: "b.ts", reviewed: true }], {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid: head.fetch,
    push: pusher,
    debounceMs: 100,
  });
  assert.equal(keepsLocalDecision("o/r#1", "b.ts"), false, "buffered mark reports false");

  // Let debounce expire and start dispatch
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(keepsLocalDecision("o/r#1", "a.ts"), true, "in-flight unmark reports true");

  // Settle with failure
  await pushViewedChanges(
    "o/r#2",
    viewedTarget("PR_id"),
    [{ path: "fail.ts", reviewed: false }],
    async () => {
      throw new Error("gh failed");
    },
  );
  assert.equal(keepsLocalDecision("o/r#2", "fail.ts"), true, "failed unmark retry reports true");

  // Settle unmarkPromise to clean up
  for (const call of calls) call.resolve();
  await unmarkPromise;
});

/* ------------------------------------------- skipIfAlreadyPushed */

import { recordConfirmed } from "../src/viewedSync.ts";
import { viewedTarget } from "./helpers/viewedTarget.ts";

void test("queueViewedChanges skipIfAlreadyPushed skips redundant true pushes based on confirmed state", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  const head = headSource(SESSION_HEAD);
  const options = {
    admit: () => () => {},
    sessionHeadOid: SESSION_HEAD,
    fetchHeadOid: head.fetch,
    push: pusher,
    debounceMs: 5,
    skipIfAlreadyPushed: true,
  };

  // (a) confirmed true + nothing pending -> skipped
  recordConfirmed("o/r#1", "a.ts", true);
  await queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    options,
  );
  assert.deepEqual(calls, [], "confirmed true + nothing pending is skipped");

  // (b) intent true but the push failed -> not skipped (since confirmed is not true)
  const { pusher: failPusher } = recordingPusher(new Set(["b.ts"]));
  await pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "b.ts", reviewed: true }],
    failPusher,
  );
  assert.deepEqual(syncStatus("o/r#1").failed, ["b.ts"]);
  await queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "b.ts", reviewed: true }],
    options,
  );
  assert.deepEqual(calls, [["PR_id", "b.ts", true]], "intent true but push failed is not skipped");

  // (c) after recordConfirmed(key, path, false) -> a flip push of true is NOT skipped
  await queueViewedChanges("o/r#1", viewedTarget("PR_id"), [{ path: "c.ts", reviewed: true }], {
    ...options,
    skipIfAlreadyPushed: false,
  });
  recordConfirmed("o/r#1", "c.ts", false);
  await queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "c.ts", reviewed: true }],
    options,
  );
  assert.deepEqual(
    calls.slice(1), // ignore b.ts call
    [
      ["PR_id", "c.ts", true], // first write-driven push
      ["PR_id", "c.ts", true], // second flip push (NOT skipped)
    ],
    "after recordConfirmed false, true is not skipped",
  );

  // (d) write-driven pushes (no option) are never skipped
  recordConfirmed("o/r#1", "d.ts", true);
  const writeOptions = { ...options, skipIfAlreadyPushed: false };
  await queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "d.ts", reviewed: true }],
    writeOptions,
  );
  assert.deepEqual(
    calls.slice(3),
    [["PR_id", "d.ts", true]],
    "write-driven pushes are never skipped",
  );
});

void test("stop() isolates active push count so in-flight releases do not drive concurrency negative", async (t) => {
  const sync = createViewedSync({ owns: () => true });
  t.after(() => sync.stop());

  let releaseInFlight!: () => void;
  const inFlightPromise = new Promise<void>((r) => {
    releaseInFlight = r;
  });

  const inFlightPusher: ViewedPusher = async () => {
    await inFlightPromise;
  };

  // Start a push that remains in flight
  const pushPromise = sync.pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_id"),
    [{ path: "a.ts", reviewed: true }],
    inFlightPusher,
  );

  // Stop while push is in flight
  sync.stop();

  let concurrent = 0;
  let maxConcurrent = 0;
  let releaseSecond!: () => void;
  const secondPromise = new Promise<void>((r) => {
    releaseSecond = r;
  });

  // Start a push in the new generation while old push is still in flight
  const newGenPusher: ViewedPusher = async () => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await secondPromise;
    concurrent--;
  };

  const slowPusher: ViewedPusher = async () => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise((r) => setTimeout(r, 15));
    concurrent--;
  };

  const secondPush = sync.pushViewedChanges(
    "o/r#2",
    viewedTarget("PR_id"),
    [{ path: "b.ts", reviewed: true }],
    newGenPusher,
  );

  // Release the in-flight push from the old generation
  releaseInFlight();
  await pushPromise;

  // Launch 5 more pushes simultaneously while secondPush is still active
  const pushes = Array.from({ length: 5 }, (_, i) =>
    sync.pushViewedChanges(
      `o/r#3`,
      viewedTarget("PR_id"),
      [{ path: `file${i}.ts`, reviewed: true }],
      slowPusher,
    ),
  );

  // Let them run, then release second push
  await new Promise((r) => setTimeout(r, 5));
  releaseSecond();
  await secondPush;
  await Promise.all(pushes);

  assert.equal(maxConcurrent, 3, "concurrency limit of 3 was strictly enforced after stop()");
});

void test("Viewed queue: a gh token for another user discovered at dispatch does not mark as B", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  const sync = createViewedSync({ owns: () => true, github: gh.github });
  t.after(() => sync.stop());
  gh.account.onChange(() => sync.stop());
  gh.respondWhen(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR" } } } }),
  );
  // gh now has only B: the pinned read falls back to B's token, found at dispatch's lease.
  gh.account.switchTo("fake-B", { id: "U_B", login: "B" });
  gh.account.ghLogout("octocat");
  gh.account.advance(60001);
  await sync.pushViewedChanges("o/r#1", viewedTarget("PR"), [{ path: "a.ts", reviewed: true }]);
  const state = gh.account.state();
  assert.equal(state.kind === "signed-out" && state.reason, "mismatch");
  const markRequests = gh
    .requests()
    .filter((r) => JSON.stringify(r.body).includes("markFileAsViewed"));
  assert.equal(markRequests.length, 0, "must not push Viewed changes under account B");
});

const unconfirmedWithB = (t: TestContext) => {
  const gh = fakeGitHub(t, {
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat", { confirmed: false }), ghIdentity("B")],
    }),
  });
  gh.account.switchTo("token_B", { id: "U_B", login: "B" });
  gh.account.switchTo("token_octocat", { id: "U_octocat", login: "octocat" });
  gh.respondAlways(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR" } } } }),
  );
  return gh;
};

const markRequestsOf = (gh: ReturnType<typeof fakeGitHub>) =>
  gh.requests().filter((r) => JSON.stringify(r.body ?? "").includes("markFileAsViewed"));

void test("a Viewed push goes through the client leased for it, never the root client", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;
  gh.respondAlways(
    "markFileAsViewed(",
    JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }),
  );
  const sentBy: string[] = [];
  const github: GitHub = {
    ...gh.github,
    setViewed: async (...args) => {
      sentBy.push("root");
      return gh.github.setViewed(...args);
    },
    withLease: (lease) => {
      const leased = gh.github.withLease(lease);
      return {
        ...leased,
        setViewed: async (...args) => {
          sentBy.push("leased");
          return leased.setViewed(...args);
        },
      };
    },
  };
  const sync = createViewedSync({ owns: () => true, github, scope: gh.scope });
  t.after(() => sync.stop());
  await sync.pushViewedChanges("o/r#1", viewedTarget("PR"), [{ path: "a.ts", reviewed: true }]);
  assert.deepEqual(sentBy, ["leased"]);
});

void test("a Viewed push queued while unconfirmed waits as pending and is sent after confirm", async (t) => {
  const gh = unconfirmedWithB(t);
  await gh.account.ready;
  const sync = createViewedSync({ owns: () => true, github: gh.github, scope: gh.scope });
  t.after(() => sync.stop());

  const pushed = sync.pushViewedChanges("o/r#1", viewedTarget("PR"), [
    { path: "a.ts", reviewed: true },
  ]);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sync.syncStatus("o/r#1"), {
    pending: ["a.ts"],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
  assert.equal(markRequestsOf(gh).length, 0, "nothing posts on an unconfirmed source");

  await gh.account.confirm("U_octocat");
  await pushed;
  assert.equal(markRequestsOf(gh).length, 1);
  assert.deepEqual(sync.syncStatus("o/r#1").pending, []);
  assert.deepEqual(sync.syncStatus("o/r#1").failed, []);
});

void test("a push waiting for confirmation when its PR is forgotten is not sent once confirmed", async (t) => {
  const gh = unconfirmedWithB(t);
  await gh.account.ready;
  const sync = createViewedSync({ owns: () => true, github: gh.github, scope: gh.scope });
  t.after(() => sync.stop());

  const pushed = sync.pushViewedChanges("o/r#1", viewedTarget("PR"), [
    { path: "a.ts", reviewed: true },
  ]);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sync.syncStatus("o/r#1").pending, ["a.ts"], "the push waits for confirmation");

  sync.forget("o/r#1");
  await gh.account.confirm("U_octocat");
  await pushed.catch(() => {});
  assert.equal(markRequestsOf(gh).length, 0, "a forgotten PR's push stays dropped");
});

void test("pushes an identity change drops leave their PR owing a reconciliation, not an upstream-change notice", async (t) => {
  const gh = unconfirmedWithB(t);
  await gh.account.ready;
  const sync = createViewedSync({ owns: () => true, github: gh.github, scope: gh.scope });
  t.after(() => sync.stop());
  // As the server does: a second stop from its onChange handler, after the scoped reset.
  gh.account.onChange(() => sync.stop());

  const pushed = sync.pushViewedChanges("o/r#1", viewedTarget("PR"), [
    { path: "a.ts", reviewed: true },
  ]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sync.needsReconcile("o/r#1"), false);

  await gh.account.activateIdentity("U_B");
  await pushed;
  assert.equal(markRequestsOf(gh).length, 0, "the deferred push is not sent as anyone");
  assert.equal(sync.needsReconcile("o/r#1"), true);
  assert.equal(sync.syncStatus("o/r#1").staleSkipped, false);
  assert.equal(sync.needsReconcile("o/r#2"), false, "a PR with nothing dropped owes nothing");

  // A reconcile that found no writable lease sent nothing: the PR still owes it.
  await sync.reconcileAfterRefresh("o/r#1", async () => ({ skipped: true }));
  assert.equal(sync.needsReconcile("o/r#1"), true);

  let ran = 0;
  await sync.reconcileAfterRefresh("o/r#1", async () => {
    ran += 1;
  });
  assert.equal(ran, 1);
  assert.equal(sync.needsReconcile("o/r#1"), false);
});

void test("a sign-out drops deferred pushes without leaving anything owed", async (t) => {
  const gh = fakeGitHub(t, {
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat", { confirmed: false })],
    }),
  });
  gh.respondAlways(
    "markFileAsViewed",
    JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR" } } } }),
  );
  await gh.account.ready;
  const sync = createViewedSync({ owns: () => true, github: gh.github, scope: gh.scope });
  t.after(() => sync.stop());
  gh.account.onChange(() => sync.stop());

  const pushed = sync.pushViewedChanges("o/r#1", viewedTarget("PR"), [
    { path: "a.ts", reviewed: true },
  ]);
  await new Promise((r) => setTimeout(r, 20));
  await gh.account.signOut();
  await pushed;
  assert.equal(gh.account.state().kind, "signed-out");
  assert.equal(markRequestsOf(gh).length, 0);
  assert.equal(
    sync.needsReconcile("o/r#1"),
    false,
    "whoever signs in later gets no bulk push of reading progress",
  );
});

void test("a stale skip owed under one identity is not carried to another", async (t) => {
  const gh = unconfirmedWithB(t);
  await gh.account.confirm("U_octocat");
  const sync = createViewedSync({ owns: () => true, github: gh.github, scope: gh.scope });
  t.after(() => sync.stop());
  await sync.queueViewedChanges("o/r#1", viewedTarget("PR"), [{ path: "a.ts", reviewed: true }], {
    admit: () => () => {},
    sessionHeadOid: "old",
    fetchHeadOid: async () => "new",
    debounceMs: 0,
  });
  assert.equal(sync.needsReconcile("o/r#1"), true);
  await gh.account.activateIdentity("U_B");
  assert.equal(sync.needsReconcile("o/r#1"), false);
});

void test("pushes dropped by an identity change are pushed by the next refresh for the new identity", async (t) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "10";
  t.after(() => {
    if (prevDebounce === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });
  const gh = unconfirmedWithB(t);
  gh.respondAlways(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "a.ts", viewerViewedState: "UNVIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  const root = initRepo(t, "viewed-owed-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const head = commitFile(root, "a.ts", "2\n", "head");
  const commits = [{ oid: head.oid, headline: "head" }];
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits,
    gh,
  });
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());

  const checked = await fetch(`${s.pr}/reviewed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "a.ts",
      commit: "head",
      reviewed: true,
      expectedHead: head.oid,
      mode: "shown",
    }),
  });
  assert.equal(checked.status, 200, await checked.text());
  const syncStatusNow = async () =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    (await (await fetch(`${s.pr}/sync-status`)).json()) as SyncStatusPayload;
  for (let i = 0; i < 100 && (await syncStatusNow()).pending.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual((await syncStatusNow()).pending, ["a.ts"], "waiting, not failed");
  assert.equal(markRequestsOf(gh).length, 0);

  // B replaces the identity (with octocat still stored, an activation would leave the tab
  // on octocat); the deferred push is dropped.
  await gh.account.replaceUser("token_B", { id: "U_B", login: "B" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(markRequestsOf(gh).length, 0, "the dropped push is not sent by itself");
  const generationB = gh.account.generation();

  await s.refresh(head.oid, commits);
  for (let i = 0; i < 200 && markRequestsOf(gh).length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const marks = markRequestsOf(gh);
  assert.equal(marks.length, 1, "the refresh pushes the owed mark");
  assert.equal(marks[0]?.generation, generationB, "pushed as B");
  assert.equal(gh.account.generation(), generationB);
});

/**
 * Two stored identities: octocat (active, its gh source unconfirmed) and B. PR 1 is open as
 * octocat with a Viewed push for a.ts deferred, waiting for the source to be confirmed.
 */
const deferredUnderUnconfirmed = async (t: TestContext, prefix: string) => {
  const prevDebounce = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = "10";
  t.after(() => {
    if (prevDebounce === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prevDebounce;
  });
  const gh = unconfirmedWithB(t);
  gh.respondAlways(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "a.ts", viewerViewedState: "UNVIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  const root = initRepo(t, prefix);
  const base = commitFile(root, "a.ts", "1\n", "base");
  const head = commitFile(root, "a.ts", "2\n", "head");
  const commits = [{ oid: head.oid, headline: "head" }];
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits,
    gh,
  });
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());
  const checked = await fetch(`${s.pr}/reviewed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: "a.ts",
      commit: "head",
      reviewed: true,
      expectedHead: head.oid,
      mode: "shown",
    }),
  });
  assert.equal(checked.status, 200, await checked.text());
  const syncStatusNow = async () =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    (await (await fetch(`${s.pr}/sync-status`)).json()) as SyncStatusPayload;
  for (let i = 0; i < 100 && (await syncStatusNow()).pending.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual((await syncStatusNow()).pending, ["a.ts"], "waiting, not failed");
  assert.equal(markRequestsOf(gh).length, 0);
  return { gh, s, head, commits };
};

void test("Choose another that re-routes the tab: the dropped pushes are owed to the chosen identity", async (t) => {
  const { gh, s, head, commits } = await deferredUnderUnconfirmed(t, "viewed-owed-reroute-");
  // Choose another, two identities: the unconfirmed octocat is removed and B, the identity
  // chosen instead, serves the tab (re-routed in place).
  await gh.account.removeIdentity("U_octocat");
  assert.equal(gh.account.storedUserId(), "U_B");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(markRequestsOf(gh).length, 0, "the dropped push is not sent by itself");
  const generationB = gh.account.generation();

  await s.refresh(head.oid, commits);
  for (let i = 0; i < 200 && markRequestsOf(gh).length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const marks = markRequestsOf(gh);
  assert.equal(marks.length, 1, "the refresh pushes the owed mark");
  assert.equal(marks[0]?.login, "B", "pushed as the chosen identity");
  assert.equal(marks[0]?.generation, generationB);
});

void test("Choose another that leaves the tab on its identity pushes nothing into the chosen one", async (t) => {
  const { gh, s, head, commits } = await deferredUnderUnconfirmed(t, "viewed-owed-stays-");
  // Choose another, two identities: B becomes active. Octocat is still stored, so the tab
  // stays octocat's (an active switch moves no open tab): B is not the tab's identity, and
  // the pushes dropped from octocat's unconfirmed source are not sent anywhere.
  await gh.account.activateIdentity("U_B");
  await new Promise((r) => setTimeout(r, 50));
  // The migrated PR opens again, as octocat's own context.
  s.answerOpen();
  const reopened = await fetch(`${s.pr}/session`);
  assert.equal(reopened.status, 200, await reopened.text());

  await s.refresh(head.oid, commits);
  await new Promise((r) => setTimeout(r, 200));
  await gh.idle();
  assert.deepEqual(
    markRequestsOf(gh).map((r) => r.login),
    [],
    "nothing is pushed as B, nor on octocat's rejected source",
  );

  // The tab is then switched to B explicitly: a per-tab switch pushes nothing into B either.
  const switched = await fetch(`${s.pr}/acting`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityKey: builtIdentityKey("github.com", "U_B") }),
  });
  assert.equal(switched.status, 200, await switched.text());
  s.answerOpen();
  const asB = await fetch(`${s.pr}/session`, {
    headers: { "x-purr-identity": builtIdentityKey("github.com", "U_B") },
  });
  assert.equal(asB.status, 200, await asB.text());
  await s.refresh(head.oid, commits);
  await new Promise((r) => setTimeout(r, 200));
  await gh.idle();
  assert.deepEqual(
    markRequestsOf(gh).map((r) => r.login),
    [],
    "nothing is pushed as B",
  );
});

void test("forget drops one PR's pushes only", async (t) => {
  const sync = createViewedSync({ owns: () => true });
  t.after(() => sync.stop());
  const gate = Promise.withResolvers<void>();
  const sent: [string, string, boolean][] = [];
  const gated: ViewedPusher = async (target, path, viewed) => {
    sent.push([target.change.id, path, viewed]);
    await gate.promise;
  };
  // PR 1's push is in flight and already superseded: its chain would push again.
  const inFlight = sync.pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "a.ts", reviewed: true }],
    gated,
  );
  void sync.pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "a.ts", reviewed: false }],
    gated,
  );
  // PR 2's pushes take the other two slots; PR 1's next push waits for one.
  const other = sync.pushViewedChanges(
    "o/r#2",
    viewedTarget("PR_2"),
    [
      { path: "x.ts", reviewed: true },
      { path: "y.ts", reviewed: true },
    ],
    gated,
  );
  const waiting = sync.pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "b.ts", reviewed: true }],
    gated,
  );
  // PR 1's first batch is verifying GitHub's head; its next is still in its debounce window.
  const headRead = Promise.withResolvers<string>();
  const verifying = sync.queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "d.ts", reviewed: true }],
    {
      admit: () => () => {},
      sessionHeadOid: "head",
      fetchHeadOid: () => headRead.promise,
      push: gated,
      debounceMs: 0,
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  const buffered = sync.queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "c.ts", reviewed: true }],
    {
      admit: () => () => {},
      sessionHeadOid: "head",
      fetchHeadOid: async () => "head",
      push: gated,
      debounceMs: 60_000,
    },
  );

  sync.forget("o/r#1");

  await assert.rejects(waiting, AccountChangedError);
  await assert.rejects(verifying, AccountChangedError);
  await assert.rejects(buffered, AccountChangedError);
  headRead.resolve("head");
  assert.deepEqual(sync.syncStatus("o/r#1"), {
    pending: [],
    failed: [],
    staleSkipped: false,
    staleEpoch: 0,
  });
  assert.deepEqual(sync.syncStatus("o/r#2").pending.toSorted(), ["x.ts", "y.ts"]);
  gate.resolve();
  await Promise.all([inFlight, other]);
  assert.deepEqual(
    sent,
    [
      ["PR_1", "a.ts", true],
      ["PR_2", "x.ts", true],
      ["PR_2", "y.ts", true],
    ],
    "PR 1 sent nothing after the in-flight push; PR 2 sent everything",
  );
  assert.deepEqual(sync.syncStatus("o/r#2").pending, []);
});

const reviewedFile = (session: Session) => fileReviewedAt(session, undefined, "file.txt", "shown");

const settleTick = () => new Promise((r) => setTimeout(r, 30));

/** Checks or unchecks the file through the ledger, at the session's head. */
const writeReviewed = (session: Session, reviewed: boolean) =>
  applyReviewWrite(session, {
    scope: "head",
    expectedHead: session.head,
    mode: "shown",
    changes: [],
    files: [{ path: "file.txt", reviewed }],
  });

/**
 * A PR with one file, reviewed through the real ledger and disk state, and a fake GitHub
 * whose Viewed flags follow the mark/unmark mutations it receives.
 */
const restartFixture = async (
  t: TestContext,
  identities: StoredIdentity[],
  activeUserId: string,
  initiallyViewed = true,
) => {
  const prior = process.env.PURR_STATE_DIR;
  const stateDir = tmpDir(t, "purr-viewed-owed-state-");
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    if (prior === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prior;
  });
  const dir = initRepo(t, "purr-viewed-owed-repo-");
  const base = commitFile(dir, "file.txt", "one\n", "base").oid;
  const head = commitFile(dir, "file.txt", "one\ntwo\n", "head").oid;
  const gh = fakeGitHub(t, {
    settings: createInMemorySettingsStore({ mode: { source: "gh" }, activeUserId, identities }),
  });
  await gh.account.ready;
  const remote = { viewed: initiallyViewed };
  gh.respondAlways("viewerViewedState", () =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [
                { path: "file.txt", viewerViewedState: remote.viewed ? "VIEWED" : "UNVIEWED" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  gh.respondAlways("UnmarkFileAsViewedInput!", () => {
    remote.viewed = false;
    return "{}";
  });
  gh.respondAlways("$input: MarkFileAsViewedInput!", () => {
    remote.viewed = true;
    return "{}";
  });
  /** GitHub's current head, as the poller would report it. */
  const github = { head };
  const make = (
    sync: ViewedSync,
    at = head,
    state = store.load("o/r", 1, "github.com"),
  ): Session => ({
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "PR_1",
      number: 1,
      commits: [],
      headRefOid: at,
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base,
    head: at,
    dir,
    ...withLedger(state, { repo: "o/r", number: 1 }),
    owner: { scope: gh.scope, account: gh.account },
    account: gh.account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      github: gh.github,
      connectivity: gh.connectivity,
      viewedSync: sync,
      scope: gh.scope,
      youLogins: () => undefined,
      currentHeadOid: async () => github.head,
    },
  });
  const sent = (login: string, mutation: "MarkFileAsViewedInput!" | "UnmarkFileAsViewedInput!") =>
    gh
      .requestsAs(login)
      .filter((r) =>
        JSON.stringify(r.body).includes(
          mutation === "MarkFileAsViewedInput!" ? `$input: ${mutation}` : mutation,
        ),
      ).length;
  const unmarks = (login: string) => sent(login, "UnmarkFileAsViewedInput!");
  const marks = (login: string) => sent(login, "MarkFileAsViewedInput!");
  const records = (): string[] =>
    readdirSync(stateDir, { recursive: true })
      .map(String)
      .filter((name) => name.endsWith(".viewed.json"));
  /** The paths the owed records on disk name. */
  const owedPaths = (): string[] =>
    records().flatMap((name) => {
      const parsed: unknown = JSON.parse(readFileSync(join(stateDir, name), "utf8"));
      return typeof parsed === "object" &&
        parsed !== null &&
        "paths" in parsed &&
        Array.isArray(parsed.paths)
        ? parsed.paths.filter((path): path is string => typeof path === "string")
        : [];
    });
  /** Imports GitHub's flag, then unchecks the file while its push cannot go out yet. */
  const uncheckWhileDeferred = async (sync: ViewedSync): Promise<Session> => {
    const session = make(sync);
    await importViewedStates(session);
    assert.equal(await reviewedFile(session), true);
    await writeReviewed(session, false);
    // The process ends before the push goes out: its pusher never answers.
    void sync.pushViewedChanges(
      "o/r#1",
      viewedTarget("PR_1"),
      [{ path: "file.txt", reviewed: false }],
      () => new Promise<void>(() => {}),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sync.keepsLocalDecision("o/r#1", "file.txt"), true);
    return session;
  };
  return {
    gh,
    dir,
    head,
    github,
    remote,
    make,
    reviewed: reviewedFile,
    unmarks,
    marks,
    records,
    owedPaths,
    uncheckWhileDeferred,
  };
};

const CLEAN: SyncStatusPayload = { pending: [], failed: [], staleSkipped: false, staleEpoch: 0 };

void test("an unmark waiting for confirmation survives a restart and is settled once, as its identity", async (t) => {
  const f = await restartFixture(t, [ghIdentity("octocat", { confirmed: false })], "U_octocat");
  const before = createViewedSync({ owns: () => true, github: f.gh.github });
  await f.uncheckWhileDeferred(before);

  // A new process: the saved state and a fresh controller.
  const after = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => after.resetForTests());
  const restarted = f.make(after);
  assert.equal(await f.reviewed(restarted), false, "the uncheck was saved");
  await importViewedStates(restarted);

  assert.equal(await f.reviewed(restarted), false, "GitHub's older Viewed flag does not undo it");
  assert.deepEqual(after.syncStatus("o/r#1").pending, ["file.txt"]);
  await settleTick();
  assert.equal(f.unmarks("octocat"), 0, "nothing is sent before confirmation");

  await f.gh.account.confirm("U_octocat");
  await settleTick();
  assert.equal(f.unmarks("octocat"), 1, "exactly one unmark, sent as the owing identity");
  assert.deepEqual(after.syncStatus("o/r#1"), CLEAN);
  assert.deepEqual(f.records(), [], "settled: the record is gone");

  // A further restart owes nothing and sends nothing.
  const again = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => again.resetForTests());
  await importViewedStates(f.make(again));
  await settleTick();
  assert.deepEqual(again.syncStatus("o/r#1"), CLEAN);
  assert.equal(f.unmarks("octocat"), 1);
});

/**
 * After a restart owing the deferred uncheck: a session whose reads of GitHub's Viewed flags
 * wait for `held`, so the settlement's comparison can be placed against the queue's pushes.
 */
const restartedWithHeldRead = async (
  f: Awaited<ReturnType<typeof restartFixture>>,
  t: TestContext,
) => {
  await f.uncheckWhileDeferred(createViewedSync({ owns: () => true, github: f.gh.github }));
  const held = Promise.withResolvers<void>();
  const heldGithub: GitHub = {
    ...f.gh.github,
    withLease: (lease) => {
      const client = f.gh.github.withLease(lease);
      return {
        ...client,
        viewedStates: async (...args) => {
          await held.promise;
          return client.viewedStates(...args);
        },
      };
    },
  };
  const sync = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => sync.resetForTests());
  const made = f.make(sync);
  assert.ok(made.deps);
  const session: Session = { ...made, deps: { ...made.deps, github: heldGithub } };
  /** Checks the file again and queues its push; `pushed` settles once the push lands. */
  const recheck = async () => {
    await writeReviewed(session, true);
    const pushed = sync.queueViewedChanges(
      "o/r#1",
      viewedTarget("PR_1"),
      [{ path: "file.txt", reviewed: true }],
      {
        admit: () => () => {},
        sessionHeadOid: f.head,
        fetchHeadOid: async () => f.github.head,
        debounceMs: 0,
      },
    );
    return { pushed };
  };
  return { sync, session, held, recheck };
};

void test("a recheck made while the restart's settlement waits for confirmation is what reaches GitHub", async (t) => {
  const f = await restartFixture(t, [ghIdentity("octocat", { confirmed: false })], "U_octocat");
  const { sync, session, held, recheck } = await restartedWithHeldRead(f, t);
  await importViewedStates(session);
  // The settlement of the owed uncheck now waits for the identity's confirmation.
  await settleTick();
  assert.equal(await f.reviewed(session), false);

  // Before confirming, the reviewer checks the file again.
  const { pushed } = await recheck();
  await settleTick();
  assert.equal(f.unmarks("octocat") + f.marks("octocat"), 0, "nothing is sent before confirmation");

  await f.gh.account.confirm("U_octocat");
  await pushed;
  held.resolve();
  await settleTick();
  assert.equal(f.remote.viewed, true, "GitHub ends viewed, as the file reads locally");
  assert.equal(await f.reviewed(session), true);
  assert.equal(f.unmarks("octocat"), 0, "the superseded uncheck is never sent");
  assert.deepEqual(sync.syncStatus("o/r#1"), CLEAN);
  assert.deepEqual(f.records(), [], "settled: the record is gone");
});

void test("a recheck pushed while the settlement compares is never followed by the older uncheck", async (t) => {
  const f = await restartFixture(t, [ghIdentity("octocat", { confirmed: false })], "U_octocat");
  const { sync, session, held, recheck } = await restartedWithHeldRead(f, t);
  await importViewedStates(session);
  await settleTick();
  await f.gh.account.confirm("U_octocat");
  // The settlement has read the ledger (unreviewed) and waits on GitHub's flags.
  await settleTick();
  await (
    await recheck()
  ).pushed;
  assert.equal(f.remote.viewed, true);

  held.resolve();
  await settleTick();
  assert.equal(f.remote.viewed, true, "GitHub keeps the newer decision");
  assert.equal(f.unmarks("octocat"), 0, "the older uncheck is not sent after it");
  assert.equal(await f.reviewed(session), true);
  assert.deepEqual(sync.syncStatus("o/r#1"), CLEAN);
  assert.deepEqual(f.records(), []);
});

void test("a reconciliation leaves the protection of a path the queue decided meanwhile until that push lands", async (t) => {
  const f = await restartFixture(t, [ghIdentity("octocat", { confirmed: false })], "U_octocat");
  await f.uncheckWhileDeferred(createViewedSync({ owns: () => true, github: f.gh.github }));
  await f.gh.account.confirm("U_octocat");
  const sync = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => sync.resetForTests());
  sync.loadOwed("o/r#1");

  const reconciled = Promise.withResolvers<{ skipped?: boolean }>();
  const reconciling = sync.reconcileAfterRefresh("o/r#1", () => reconciled.promise);
  // While it runs, the queue takes the path's decision; its push has not landed.
  void sync.pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "file.txt", reviewed: false }],
    () => new Promise<void>(() => {}),
  );
  reconciled.resolve({});
  await reconciling;

  assert.equal(f.records().length, 1, "the path stays protected on disk");
  assert.equal(sync.keepsLocalDecision("o/r#1", "file.txt"), true);
});

void test("a mark owed at one head is not sent after the file changes upstream", async (t) => {
  const f = await restartFixture(t, [ghIdentity("octocat")], "U_octocat", false);
  const before = createViewedSync({ owns: () => true, github: f.gh.github });
  const old = f.make(before);
  await writeReviewed(old, true);
  await before.pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "file.txt", reviewed: true }],
    async () => {
      throw new Error("offline");
    },
  );
  assert.deepEqual(before.syncStatus("o/r#1").failed, ["file.txt"]);
  assert.deepEqual(f.owedPaths(), ["file.txt"], "the failed mark is owed on disk");

  // While purr is closed, the author changes the file.
  const newHead = commitFile(f.dir, "file.txt", "one\ntwo\nthree\n", "change").oid;
  f.github.head = newHead;
  const after = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => after.resetForTests());
  const reopened = f.make(after, newHead);
  assert.equal(await f.reviewed(reopened), false, "the new contents were never read");
  await importViewedStates(reopened);
  // The import settles the owed sync in the background; what it sent is judged once it has.
  await eventually(() => after.syncStatus("o/r#1").pending.length === 0, "the owed sync to settle");

  assert.equal(f.marks("octocat"), 0, "the old mark is not sent for the new contents");
  assert.equal(f.remote.viewed, false);
  await importViewedStates(reopened);
  assert.equal(await f.reviewed(reopened), false, "the file stays unreviewed");
  assert.deepEqual(after.syncStatus("o/r#1"), CLEAN, "the reconciliation settled what was owed");
  assert.deepEqual(f.records(), []);
});

void test("a session opened at an older head than GitHub's leaves the owed sync pending", async (t) => {
  const f = await restartFixture(t, [ghIdentity("octocat")], "U_octocat", false);
  const before = createViewedSync({ owns: () => true, github: f.gh.github });
  await writeReviewed(f.make(before), true);
  await before.pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "file.txt", reviewed: true }],
    async () => {
      throw new Error("offline");
    },
  );
  f.github.head = commitFile(f.dir, "file.txt", "one\ntwo\nthree\n", "change").oid;

  // Restored at the old head (as from the session cache) while GitHub has moved on.
  const after = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => after.resetForTests());
  await importViewedStates(f.make(after, f.head));
  await settleTick();

  assert.equal(f.marks("octocat"), 0, "nothing is reconciled against a head GitHub left");
  assert.deepEqual(after.syncStatus("o/r#1").pending, ["file.txt"]);
  assert.equal(after.needsReconcile("o/r#1"), true, "the next refresh owes the sync");
});

void test("a recheck reconciled after a failed uncheck leaves nothing owed for a restart", async (t) => {
  const f = await restartFixture(t, [ghIdentity("octocat")], "U_octocat");
  const sync = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => sync.resetForTests());
  const session = f.make(sync);
  await importViewedStates(session);
  assert.equal(await f.reviewed(session), true);
  await writeReviewed(session, false);
  await sync.pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "file.txt", reviewed: false }],
    async () => {
      throw new Error("offline");
    },
  );
  assert.deepEqual(f.records().length, 1, "the failed uncheck is owed");

  // The reviewer checks the file again; before its batch goes out an unrelated file changes
  // upstream, so the batch is skipped and the next refresh reconciles.
  await writeReviewed(session, true);
  const newHead = commitFile(f.dir, "other.txt", "unrelated\n", "elsewhere").oid;
  f.github.head = newHead;
  await sync.queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "file.txt", reviewed: true }],
    {
      admit: () => () => {},
      sessionHeadOid: f.head,
      fetchHeadOid: async () => newHead,
      debounceMs: 0,
    },
  );
  const refreshed = f.make(sync, newHead);
  assert.equal(await f.reviewed(refreshed), true);
  await sync.reconcileAfterRefresh("o/r#1", () => syncViewed(refreshed));
  assert.equal(sync.needsReconcile("o/r#1"), false);
  assert.deepEqual(f.records(), [], "the reconciliation settled the owed sync");

  const later = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => later.resetForTests());
  await importViewedStates(f.make(later, newHead));
  await settleTick();
  assert.equal(f.unmarks("octocat"), 0, "the superseded uncheck is never sent");
  assert.equal(await f.reviewed(f.make(later, newHead)), true);
});

void test("a push failing after its PR was forgotten records nothing for a restart", async (t) => {
  const f = await restartFixture(t, [ghIdentity("octocat")], "U_octocat");
  const sync = createViewedSync({ owns: () => true, github: f.gh.github });
  const session = f.make(sync);
  await importViewedStates(session);
  await writeReviewed(session, false);
  const gate = Promise.withResolvers<void>();
  let dispatched = false;
  const inFlight = sync.pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "file.txt", reviewed: false }],
    async () => {
      dispatched = true;
      await gate.promise;
    },
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dispatched, true);
  sync.forget("o/r#1");
  gate.reject(new Error("network lost"));
  await inFlight;
  assert.deepEqual(f.records(), [], "the late failure does not bring the push back");

  const later = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => later.resetForTests());
  await importViewedStates(f.make(later));
  await settleTick();
  assert.equal(f.unmarks("octocat"), 0, "nothing the rebind cancelled is sent");
});

void test("a sync owed by an identity no longer stored is dropped on restart; the uncheck stays", async (t) => {
  const f = await restartFixture(
    t,
    [ghIdentity("octocat", { confirmed: false }), ghIdentity("hubot")],
    "U_octocat",
  );
  const before = createViewedSync({ owns: () => true, github: f.gh.github });
  await f.uncheckWhileDeferred(before);
  await f.gh.account.removeIdentity("U_octocat");

  const after = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => after.resetForTests());
  after.loadOwed("o/r#1");
  assert.deepEqual(after.syncStatus("o/r#1").pending, [], "the dropped sync is not reported");
  assert.equal(after.keepsLocalDecision("o/r#1", "file.txt"), false);
  assert.equal(await f.reviewed(f.make(after)), false, "the local decision stays");
  assert.deepEqual(f.records(), [], "the record no longer holds it");
  assert.equal(
    f.gh.requestsAs("hubot").filter((r) => JSON.stringify(r.body).includes("FileAsViewed")).length,
    0,
  );
});

void test("state written without an owed-sync record owes nothing", async (t) => {
  const f = await restartFixture(t, [ghIdentity("octocat")], "U_octocat");
  const sync = createViewedSync({ owns: () => true, github: f.gh.github });
  t.after(() => sync.resetForTests());
  const session = f.make(sync, f.head, { collapsed: [], notes: [], marks: [], acks: [] });
  await importViewedStates(session);
  await settleTick();
  assert.equal(await f.reviewed(session), true, "GitHub's Viewed flag imports as before");
  assert.deepEqual(sync.syncStatus("o/r#1"), CLEAN);
  assert.equal(sync.keepsLocalDecision("o/r#1", "file.txt"), false);
  assert.equal(sync.needsReconcile("o/r#1"), false);
});

void test("a confirmed identity's successful push touches no owed-sync file", async (t) => {
  const f = await restartFixture(t, [ghIdentity("octocat")], "U_octocat");
  const accessed: string[] = [];
  const sync = createViewedSync({
    owns: () => true,
    github: f.gh.github,
    recordFiles: {
      read: () => {
        accessed.push("read");
        return null;
      },
      write: (_file, record) => {
        accessed.push(record ? "write" : "remove");
      },
    },
  });
  t.after(() => sync.resetForTests());
  await sync.queueViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "file.txt", reviewed: true }],
    {
      admit: () => () => {},
      sessionHeadOid: f.head,
      fetchHeadOid: async () => f.head,
      debounceMs: 0,
      push: async () => {},
    },
  );
  assert.deepEqual(accessed, [], "pushes that go out at once keep no record");
  // A failed push is what records an owed sync.
  await sync.pushViewedChanges(
    "o/r#1",
    viewedTarget("PR_1"),
    [{ path: "file.txt", reviewed: false }],
    async () => {
      throw new Error("offline");
    },
  );
  assert.deepEqual(accessed, ["read", "write"]);
});

/** Reviewed at one push, with a line of it removed by the next, and Viewed on GitHub. */
const viewedWithRemoval = async (
  t: TestContext,
  name: string,
  before: string | null = null,
  reviewed = "one\ntwo\nthree\n",
  head = "one\nthree\nfour\n",
) => {
  const pr = setup(t, `purr-viewed-${name}-`);
  const base = pr.commit({ o: "o\n", ...(before === null ? {} : { f: before }) }, "base");
  const a = pr.commit({ f: reviewed });
  await pr.check(pr.at([base, a]), "f");
  const s = pr.at([base, a, pr.commit({ f: head })]);
  const gh = fakeGitHub(t);
  s.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: gh.github,
    connectivity: gh.connectivity,
  };
  gh.respondAlways(
    "viewerViewedState",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            files: {
              nodes: [{ path: "f", viewerViewedState: "VIEWED" }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
  return { pr, s, gh };
};

void test("a file GitHub calls Viewed is imported, and its removal still stands", async (t) => {
  const { s } = await viewedWithRemoval(t, "keeps");
  const [entry] = (await signalOf(s)).entries;
  assert.equal(entry!.items[0]!.firstLine, "two");
  await importViewedStates(s);
  const covered = (await scopeCoverage(s, undefined, "shown")).get("f");
  assert.deepEqual([covered?.reviewed, covered?.covered], [false, 3]);
  assert.deepEqual((await signalOf(s)).entries, [entry]);
});

void test("a removal beside an equal line the PR deletes still stands after the import", async (t) => {
  const { s } = await viewedWithRemoval(
    t,
    "equal",
    "top\ntick();\nend\n",
    "top\ntick();\ntick();\nend\n",
    "top\nend\n",
  );
  const { entries } = await signalOf(s);
  assert.equal(entries[0]!.items[0]!.left, 1);
  await importViewedStates(s);
  const covered = (await scopeCoverage(s, undefined, "shown")).get("f");
  assert.deepEqual([covered?.reviewed, covered?.covered, covered?.outstanding], [false, 1, 1]);
  assert.deepEqual((await signalOf(s)).entries, entries);
});

void test("opening the PR again imports nothing more and tells GitHub nothing", async (t) => {
  const { pr, s, gh } = await viewedWithRemoval(t, "again");
  await importViewedStates(s);
  const { marks, names } = pr.state;
  await importViewedStates(s);
  assert.equal(pr.state.marks, marks);
  assert.equal(pr.state.names, names);
  assert.ok(!gh.requests().some((r) => JSON.stringify(r).includes("FileAsViewed")));
});
