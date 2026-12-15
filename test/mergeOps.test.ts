// The merge-operation store (src/mergeOps.ts): derived state for every file
// combination, evidence precedence, atomic publication, collision-free names,
// fail-closed reads, acknowledgement and retention (async-merge spec §3.6).

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { T0, iso, claim, accepted } from "./helpers/mergeOpFixtures.ts";
import {
  createMergeOpStore,
  deriveMergeOp,
  isBlockingForAdmission,
  MERGE_OP_EXPIRY_MS,
  MergeOpStoreError,
  type MergeOpSubmitted,
} from "../src/mergeOps.ts";

const fresh = async (t: import("node:test").TestContext, over = {}) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const store = createMergeOpStore(root);
  const opId = store.newOpId();
  await store.writeClaim("o/r#1", opId, claim(over));
  return { root, store, opId, one: async () => (await store.list("o/r#1"))[0]! };
};

void test("claim only: submitting before the deadline, outcome_unknown after it even with a live pid", async (t) => {
  const { one } = await fresh(t);
  assert.equal(deriveMergeOp(await one(), T0 + 1000).state, "submitting");
  assert.equal(deriveMergeOp(await one(), T0 + 150_001).state, "outcome_unknown");
});

void test("submitted outcomes map to states and origins", async (t) => {
  const cases: [Omit<MergeOpSubmitted, "detectedAt">, string, string][] = [
    [
      {
        outcome: "rejected",
        httpStatus: 400,
        details: { message: "Pull request is in draft.", code: "not_mergeable" },
        origin: "ours",
      },
      "failed",
      "ours",
    ],
    [
      { outcome: "already", httpStatus: 200, status: "merged", origin: "observed" },
      "merged",
      "observed",
    ],
    [
      { outcome: "already", httpStatus: 200, status: "enqueued", origin: "observed" },
      "enqueued",
      "observed",
    ],
    [{ outcome: "indeterminate", origin: "ours" }, "outcome_unknown", "ours"],
    [{ outcome: "accepted", httpStatus: 202, origin: "ours" }, "outcome_unknown", "ours"],
    [{ outcome: "accepted", httpStatus: 202, uuid: "u", origin: "ours" }, "pending", "ours"],
  ];
  for (const [submitted, state, origin] of cases) {
    const { store, opId, one } = await fresh(t);
    await store.writeSubmitted("o/r#1", opId, { ...submitted, detectedAt: iso(T0) });
    const view = deriveMergeOp(await one(), T0 + 1000);
    assert.deepEqual([view.state, view.origin], [state, origin]);
  }
});

void test("terminal evidence wins over later pending, transport and not_found", async (t) => {
  const { store, opId, one } = await fresh(t);
  await store.writeSubmitted("o/r#1", opId, accepted);
  await store.writeObservation("o/r#1", opId, {
    kind: "status",
    status: "merged",
    details: { sha: "c".repeat(40) },
    observedAt: iso(T0 + 2000),
  });
  await store.writeObservation("o/r#1", opId, {
    kind: "status",
    status: "pending",
    details: {},
    observedAt: iso(T0 + 3000),
  });
  await store.writeObservation("o/r#1", opId, {
    kind: "error",
    error: "transport",
    observedAt: iso(T0 + 4000),
  });
  await store.writeObservation("o/r#1", opId, {
    kind: "error",
    error: "not_found",
    observedAt: iso(T0 + 5000),
  });
  const view = deriveMergeOp(await one(), T0 + 6000);
  assert.deepEqual([view.state, view.result?.mergeCommitOid], ["merged", "c".repeat(40)]);
});

void test("a terminal observation after outcome_unknown makes the op terminal", async (t) => {
  const { store, opId, one } = await fresh(t);
  await store.writeSubmitted("o/r#1", opId, accepted);
  await store.writeObservation("o/r#1", opId, {
    kind: "error",
    error: "not_found",
    observedAt: iso(T0 + 1000),
  });
  assert.equal(deriveMergeOp(await one(), T0 + 2000).state, "outcome_unknown");
  await store.writeObservation("o/r#1", opId, {
    kind: "status",
    status: "merged",
    details: {},
    observedAt: iso(T0 + 3000),
  });
  assert.equal(deriveMergeOp(await one(), T0 + 4000).state, "merged");
});

void test("expiry boundaries at 24h", async (t) => {
  const { store, opId, one } = await fresh(t);
  await store.writeSubmitted("o/r#1", opId, accepted);
  assert.equal(deriveMergeOp(await one(), T0).state, "pending");
  assert.equal(deriveMergeOp(await one(), T0 + MERGE_OP_EXPIRY_MS).state, "pending");
  assert.equal(deriveMergeOp(await one(), T0 + MERGE_OP_EXPIRY_MS + 1).state, "outcome_unknown");
});

void test("transport error marks observation unavailable; a later pending clears it", async (t) => {
  const { store, opId, one } = await fresh(t);
  await store.writeSubmitted("o/r#1", opId, accepted);
  await store.writeObservation("o/r#1", opId, {
    kind: "status",
    status: "pending",
    details: {},
    observedAt: iso(T0 + 500),
  });
  await store.writeObservation("o/r#1", opId, {
    kind: "error",
    error: "transport",
    observedAt: iso(T0 + 1000),
  });
  assert.equal(deriveMergeOp(await one(), T0 + 1500).observation, "unavailable");
  await store.writeObservation("o/r#1", opId, {
    kind: "status",
    status: "pending",
    details: {},
    observedAt: iso(T0 + 2000),
  });
  assert.equal(deriveMergeOp(await one(), T0 + 2500).observation, undefined);
});

void test("stack enrichment: layersUnavailable until a good refresh; never invented; revision changes", async (t) => {
  const { store, opId, one } = await fresh(t, { stacked: true });
  await store.writeSubmitted("o/r#1", opId, accepted);
  await store.writeObservation("o/r#1", opId, {
    kind: "status",
    status: "merged",
    details: {},
    observedAt: iso(T0 + 1000),
  });
  const a = deriveMergeOp(await one(), T0 + 2000);
  assert.deepEqual([a.state, a.layers, a.layersUnavailable], ["merged", null, true]);
  await store.writeLayers("o/r#1", opId, { error: "transport", refreshedAt: iso(T0 + 2500) });
  assert.equal(deriveMergeOp(await one(), T0 + 3000).layersUnavailable, true);
  await store.writeLayers("o/r#1", opId, {
    layers: [{ number: 1, outcome: "merged" }],
    refreshedAt: iso(T0 + 3500),
  });
  const b = deriveMergeOp(await one(), T0 + 4000);
  assert.deepEqual(
    [b.layers, b.layersUnavailable],
    [[{ number: 1, outcome: "merged" }], undefined],
  );
  assert.notEqual(a.revision, b.revision);
});

void test("a non-stack op never reports layersUnavailable", async (t) => {
  const { store, opId, one } = await fresh(t);
  await store.writeSubmitted("o/r#1", opId, {
    outcome: "rejected",
    origin: "ours",
    detectedAt: iso(T0),
  });
  assert.equal(deriveMergeOp(await one(), T0 + 1000).layersUnavailable, undefined);
});

void test("revision changes on a clock-only transition", async (t) => {
  const { one } = await fresh(t);
  assert.notEqual(
    deriveMergeOp(await one(), T0).revision,
    deriveMergeOp(await one(), T0 + 150_001).revision,
  );
});

void test("a reader during an interrupted publish never sees the final file", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached!: () => void;
  const atHook = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const store = createMergeOpStore(root, {
    beforePublish: async () => {
      reached();
      await paused;
    },
  });
  const opId = store.newOpId();
  const writing = store.writeClaim("o/r#1", opId, claim());
  await atHook;
  assert.equal(existsSync(join(root, "o__r__1", opId, "claim.json")), false);
  assert.deepEqual(await createMergeOpStore(root).list("o/r#1"), []);
  release();
  await writing;
  assert.equal((await createMergeOpStore(root).list("o/r#1")).length, 1);
});

void test("observation names never collide across store instances or a reopened store", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const a = createMergeOpStore(root);
  const opId = a.newOpId();
  await a.writeClaim("o/r#1", opId, claim());
  await a.writeSubmitted("o/r#1", opId, accepted);
  const obs = { kind: "status", status: "pending", details: {}, observedAt: iso(T0) } as const;
  await Promise.all([
    a.writeObservation("o/r#1", opId, obs),
    createMergeOpStore(root).writeObservation("o/r#1", opId, obs),
    createMergeOpStore(root).writeObservation("o/r#1", opId, obs),
  ]);
  assert.equal((await a.list("o/r#1"))[0]!.observations.length, 3);
});

void test("a corrupt, malformed or unreadable record fails the read closed", async (t) => {
  const { root, opId } = await fresh(t);
  writeFileSync(join(root, "o__r__1", opId, "submitted.json"), "{not json");
  await assert.rejects(createMergeOpStore(root).list("o/r#1"), MergeOpStoreError);
  const nullDir = join(root, "o__r__3", "cafe");
  mkdirSync(nullDir, { recursive: true });
  writeFileSync(join(nullDir, "claim.json"), "null");
  await assert.rejects(createMergeOpStore(root).list("o/r#3"), MergeOpStoreError);
  const ackDir = join(root, "o__r__4", "beef");
  mkdirSync(ackDir, { recursive: true });
  writeFileSync(join(ackDir, "claim.json"), JSON.stringify(claim()));
  writeFileSync(join(ackDir, "ack.json"), JSON.stringify({ ackedAt: "not-a-date" }));
  await assert.rejects(createMergeOpStore(root).list("o/r#4"), MergeOpStoreError);
  const enumDir = join(root, "o__r__5", "f00d");
  mkdirSync(enumDir, { recursive: true });
  writeFileSync(
    join(enumDir, "claim.json"),
    JSON.stringify(
      claim({
        requested: { action: "explode", sha: "a".repeat(40), bypass: false, deleteBranch: false },
      }),
    ),
  );
  await assert.rejects(createMergeOpStore(root).list("o/r#5"), MergeOpStoreError);
  const dir = join(root, "o__r__2", "deadbeef");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claim.json"), JSON.stringify(claim()));
  chmodSync(join(dir, "claim.json"), 0o000);
  t.after(() => {
    // The tmpDir may already be gone; restoring the mode is only for its removal.
    try {
      chmodSync(join(dir, "claim.json"), 0o600);
    } catch {
      // already removed
    }
  });
  await assert.rejects(createMergeOpStore(root).list("o/r#2"), MergeOpStoreError);
});

void test("publishing twice is EEXIST and leaves no temp files", async (t) => {
  const { root, store, opId } = await fresh(t);
  await assert.rejects(store.writeClaim("o/r#1", opId, claim({ pin: "other" })), /EEXIST/);
  assert.deepEqual(
    readdirSync(join(root, "o__r__1", opId)).filter((n) => n.includes(".tmp-")),
    [],
  );
});

void test("ack is idempotent; admission blocks pending and unacknowledged unknown only", async (t) => {
  const { store, opId, one } = await fresh(t);
  await store.writeSubmitted("o/r#1", opId, {
    outcome: "indeterminate",
    origin: "ours",
    detectedAt: iso(T0),
  });
  assert.equal(isBlockingForAdmission(deriveMergeOp(await one(), T0)), "outcome_unknown");
  await store.ack("o/r#1", opId);
  await store.ack("o/r#1", opId);
  assert.equal(isBlockingForAdmission(deriveMergeOp(await one(), T0)), null);
});

void test("cleanup removes only acknowledged ops more than ten minutes after the ack", async (t) => {
  const { store, opId } = await fresh(t);
  await store.writeSubmitted("o/r#1", opId, {
    outcome: "rejected",
    origin: "ours",
    detectedAt: iso(T0),
  });
  await store.cleanup("o/r#1", Date.now() + 3_600_000);
  assert.equal((await store.list("o/r#1")).length, 1);
  await store.ack("o/r#1", opId);
  await store.cleanup("o/r#1", Date.now() + 1000);
  assert.equal((await store.list("o/r#1")).length, 1);
  await store.cleanup("o/r#1", Date.now() + 600_001);
  assert.equal((await store.list("o/r#1")).length, 0);
});

void test("cleanup deletes only proven merge-op records and never follows symlinks or non-record directories", async (t) => {
  const root = tmpDir(t, "purr-merge-cleanup-safety-");
  const store = createMergeOpStore(root);
  const prKey = "o/r#1";
  const opId = store.newOpId();
  await store.writeClaim(prKey, opId, claim());
  await store.ack(prKey, opId);

  // 1. Foreign directory with invalid name pattern
  const base = join(root, "o__r__1");
  const foreignDir = join(base, "not-a-valid-op-id");
  mkdirSync(foreignDir);
  writeFileSync(join(foreignDir, "file.txt"), "keep me");

  // 2. Directory with valid opId name pattern but missing claim.json
  const noClaimOpId = store.newOpId();
  const noClaimDir = join(base, noClaimOpId);
  mkdirSync(noClaimDir);
  writeFileSync(join(noClaimDir, "other.json"), "{}");

  // 3. Symlink to an external victim directory that looks like an acknowledged op
  const victimDir = tmpDir(t, "purr-victim-");
  writeFileSync(join(victimDir, "claim.json"), JSON.stringify(claim()));
  writeFileSync(
    join(victimDir, "ack.json"),
    JSON.stringify({ ackedAt: new Date(Date.now() - 1_000_000).toISOString() }),
  );
  writeFileSync(join(victimDir, "secret.txt"), "do not delete");
  const symlinkOp = join(base, store.newOpId());
  symlinkSync(victimDir, symlinkOp);

  // Run cleanup after retention threshold
  await store.cleanup(prKey, Date.now() + 600_001);

  // The proven expired op was deleted
  assert.equal(existsSync(join(base, opId)), false, "proven expired op must be deleted");

  // Foreign directory was not deleted
  assert.equal(existsSync(join(foreignDir, "file.txt")), true, "foreign directory must be kept");

  // Directory without claim.json was not deleted
  assert.equal(
    existsSync(join(noClaimDir, "other.json")),
    true,
    "directory without claim.json must be kept",
  );

  // Symlinked directory was not followed or deleted, and victim file remains
  assert.equal(existsSync(symlinkOp), true, "symlink must not be followed or removed");
  assert.equal(existsSync(join(victimDir, "secret.txt")), true, "victim file must be intact");
});

void test("an operation links to the PR page its claim recorded, and a claim from before has no link", async (t) => {
  const page = "https://github.com/o/r/pull/1";
  const recorded = await fresh(t, { prUrl: page });
  assert.equal(deriveMergeOp(await recorded.one(), T0 + 1000).url, page);
  const older = await fresh(t);
  assert.equal("url" in deriveMergeOp(await older.one(), T0 + 1000), false);
});
