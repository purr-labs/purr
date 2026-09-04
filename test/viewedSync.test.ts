import { test } from "node:test";
import assert from "node:assert/strict";

import { pushViewedChanges, syncStatus, resetForTests } from "../src/viewedSync.ts";
import type { ViewedPusher } from "../src/viewedSync.ts";

/** Records every call; a set of `path`s configured to reject simulates gh failures. */
const recordingPusher = (
  failing: Set<string> = new Set(),
): { pusher: ViewedPusher; calls: [string, string, boolean][] } => {
  const calls: [string, string, boolean][] = [];
  const pusher: ViewedPusher = async (pullRequestId, path, viewed) => {
    calls.push([pullRequestId, path, viewed]);
    if (failing.has(path)) throw new Error(`gh rejected ${path}`);
  };
  return { pusher, calls };
};

void test("pushes exactly the given changes and reports none pending or failed on success", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  await pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: true }], pusher);
  assert.deepEqual(calls, [["PR_id", "a.ts", true]]);
  assert.deepEqual(syncStatus("o/r#1"), { pending: [], failed: [] });
});

void test("a failed push is recorded in `failed` and left out of `pending` once settled", async (t) => {
  t.after(resetForTests);
  const { pusher } = recordingPusher(new Set(["a.ts"]));
  await pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: true }], pusher);
  assert.deepEqual(syncStatus("o/r#1"), { pending: [], failed: ["a.ts"] });
});

void test("a failed path is retried on the PR's next call, alongside the new change", async (t) => {
  t.after(resetForTests);
  const failing = new Set(["a.ts"]);
  const { pusher, calls } = recordingPusher(failing);
  await pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: true }], pusher);
  assert.deepEqual(syncStatus("o/r#1"), { pending: [], failed: ["a.ts"] });

  // a.ts now succeeds; b.ts is the new change from a second reviewed toggle.
  failing.delete("a.ts");
  await pushViewedChanges("o/r#1", "PR_id", [{ path: "b.ts", reviewed: false }], pusher);
  assert.deepEqual(
    calls.slice(1),
    [
      ["PR_id", "a.ts", true],
      ["PR_id", "b.ts", false],
    ],
    "the retried failure and the fresh change both went out",
  );
  assert.deepEqual(syncStatus("o/r#1"), { pending: [], failed: [] });
});

void test("a newer change for the same path overrides a stale failed retry", async (t) => {
  t.after(resetForTests);
  const { pusher } = recordingPusher(new Set(["a.ts"]));
  await pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: true }], pusher);
  assert.deepEqual(syncStatus("o/r#1"), { pending: [], failed: ["a.ts"] });

  // The user unmarked it before the retry ever fired — the unmark is what should be pushed.
  const { pusher: secondPusher, calls } = recordingPusher();
  await pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: false }], secondPusher);
  assert.deepEqual(calls, [["PR_id", "a.ts", false]]);
});

void test("different PRs track failures independently", async (t) => {
  t.after(resetForTests);
  const { pusher } = recordingPusher(new Set(["a.ts"]));
  await pushViewedChanges("o/r#1", "PR_id_1", [{ path: "a.ts", reviewed: true }], pusher);
  assert.deepEqual(syncStatus("o/r#1"), { pending: [], failed: ["a.ts"] });
  assert.deepEqual(syncStatus("o/r#2"), { pending: [], failed: [] });
});

void test("a bulk mark's several flipped paths are all pushed", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = recordingPusher();
  await pushViewedChanges(
    "o/r#1",
    "PR_id",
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
  assert.deepEqual(syncStatus("o/r#1"), { pending: [], failed: [] });
});

void test("an unknown PR key reports empty status rather than throwing", () => {
  assert.deepEqual(syncStatus("never/seen#99"), { pending: [], failed: [] });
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
  const pusher: ViewedPusher = (pullRequestId, path, reviewed) =>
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

  const first = pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: true }], pusher);
  await flush();
  assert.equal(calls.length, 1, "the mark dispatches immediately");
  assert.deepEqual(syncStatus("o/r#1"), { pending: ["a.ts"], failed: [] });

  const second = pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: false }], pusher);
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
    { pending: [], failed: [] },
    "settles clean on the final intent",
  );
});

void test("a stale in-flight push that fails after being superseded never resurrects into `failed`", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = controllablePusher();

  const first = pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: true }], pusher);
  await flush();
  const second = pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: false }], pusher);
  await flush();
  assert.equal(calls.length, 1);

  // The stale mark fails only after being superseded — its failure must be discarded outright,
  // not recorded as the path's current state (which would re-push the wrong intent next time).
  calls[0]!.reject(new Error("gh rejected the stale mark"));
  await flush();
  assert.deepEqual(
    syncStatus("o/r#1"),
    { pending: ["a.ts"], failed: [] },
    "the stale failure is discarded, not recorded",
  );
  assert.equal(calls.length, 2, "the superseding unmark dispatched instead");

  calls[1]!.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(syncStatus("o/r#1"), { pending: [], failed: [] });
});

void test("a genuine failure — not superseded by anything newer — is recorded in `failed`", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = controllablePusher();
  const call = pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: true }], pusher);
  await flush();
  calls[0]!.reject(new Error("gh rejected"));
  await call;
  assert.deepEqual(syncStatus("o/r#1"), { pending: [], failed: ["a.ts"] });
});

void test("pending reflects one live chain through both the in-flight push and its superseding redispatch", async (t) => {
  t.after(resetForTests);
  const { pusher, calls } = controllablePusher();
  assert.deepEqual(syncStatus("o/r#1"), { pending: [], failed: [] });

  const first = pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: true }], pusher);
  await flush();
  assert.deepEqual(syncStatus("o/r#1").pending, ["a.ts"]);

  const second = pushViewedChanges("o/r#1", "PR_id", [{ path: "a.ts", reviewed: false }], pusher);
  await flush();
  assert.deepEqual(syncStatus("o/r#1").pending, ["a.ts"], "still one live chain, not settled yet");

  calls[0]!.resolve();
  await flush();
  assert.deepEqual(syncStatus("o/r#1").pending, ["a.ts"], "the redispatched push is now in flight");

  calls[1]!.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(syncStatus("o/r#1").pending, []);
});
