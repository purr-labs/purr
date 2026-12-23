// The merge-operation reconciler (src/mergeOpReconciler.ts): discovery of
// other processes' ops, deadline transitions, observation with recovery,
// terminal-first publication then enrichment, single-flight, emission on
// revision change only (async-merge spec §3.6).

import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDir } from "./helpers/tmp.ts";
import { T0, claim, accepted } from "./helpers/mergeOpFixtures.ts";
import { createMergeOpStore, MergeOpStoreError, type MergeOperationRead } from "../src/mergeOps.ts";
import { createMergeOpReconciler, type MergeResultRead } from "../src/mergeOpReconciler.ts";
import { wireMergeOp } from "../src/providers/github/wireKeys.ts";
import { GitHubTimeoutError } from "../src/githubErrors.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";

const watched = () => [{ owner: "o", repo: "r", number: 1 }];
const make = (root: string, over: Partial<Parameters<typeof createMergeOpReconciler>[0]> = {}) => {
  const published: MergeOperationRead[] = [];
  let now = T0;
  const account = over.account ?? fakeAccount();
  const scope = over.scope ?? createDisposerScope();
  const recon = createMergeOpReconciler({
    store: createMergeOpStore(root),
    watched,
    getResult: async () => ({ kind: "status", status: "pending" }),
    refreshLayers: async () => [],
    publish: (v) => published.push(v),
    account,
    scope,
    now: () => now,
    pollTickMs: 60_000,
    ...over,
  });
  return {
    recon,
    published,
    setNow: (ms: number) => {
      now = ms;
    },
  };
};

void test("discovers another process's op and emits it without any file event", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  const { recon, published } = make(root);
  const opId = writer.newOpId();
  await writer.writeClaim("o/r#1", opId, claim());
  await recon.runOnce();
  assert.deepEqual([published.at(-1)?.opId, published.at(-1)?.state], [opId, "submitting"]);
});

void test("every view keeps its prKey and goes out with its PR's locator in place of it, read and published alike", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  const { recon, published } = make(root);
  await writer.writeClaim("O/R#1", writer.newOpId(), claim());
  await recon.publishChanged("O/R#1");
  const [read] = await recon.viewsFor("O/R#1");
  for (const view of [published.at(-1), read]) {
    assert.ok(view, "a view");
    assert.equal(view.prKey, "O/R#1");
    const wire = wireMergeOp("GHE.example:8443", view);
    assert.deepEqual([wire?.locator, wire?.number], ["github:ghe.example:8443:o/r#1", 1]);
    assert.ok(wire !== undefined && !("prKey" in wire), "the wire names no prKey");
  }
});

void test("a creator that dies before submitted.json becomes outcome_unknown after the deadline", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  const { recon, published, setNow } = make(root);
  await writer.writeClaim("o/r#1", writer.newOpId(), claim());
  await recon.runOnce();
  setNow(T0 + 150_001);
  await recon.runOnce();
  assert.equal(published.at(-1)?.state, "outcome_unknown");
});

void test("pending → transport error → pending records the recovery", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  const answers: (() => Promise<MergeResultRead>)[] = [
    async () => ({ kind: "status", status: "pending" }),
    async () => {
      throw new GitHubTimeoutError("x");
    },
    async () => ({ kind: "status", status: "pending" }),
  ];
  const { recon, published, setNow } = make(root, { getResult: () => answers.shift()!() });
  const opId = writer.newOpId();
  await writer.writeClaim("o/r#1", opId, claim());
  await writer.writeSubmitted("o/r#1", opId, accepted);
  for (const step of [1000, 2000, 3000]) {
    setNow(T0 + step);
    await recon.observe("o/r#1", opId, 10_000);
  }
  await recon.publishChanged("o/r#1");
  assert.equal(published.at(-1)?.observation, undefined);
});

void test("the terminal fact is published before enrichment, then the enriched revision", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  let releaseLayers!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseLayers = resolve;
  });
  let enrichmentStarted!: () => void;
  const enriching = new Promise<void>((resolve) => {
    enrichmentStarted = resolve;
  });
  const { recon, published } = make(root, {
    getResult: async () => ({ kind: "status", status: "merged", sha: "c".repeat(40) }),
    refreshLayers: async () => {
      enrichmentStarted();
      await gate;
      return [{ number: 1, outcome: "merged" }];
    },
  });
  const opId = writer.newOpId();
  await writer.writeClaim("o/r#1", opId, claim({ stacked: true }));
  await writer.writeSubmitted("o/r#1", opId, accepted);
  const run = recon.runOnce();
  await enriching;
  // Taken here, asserted after the run: a failure must not leave the run going past this test.
  const beforeLayers = published.at(-1);
  releaseLayers();
  await run;
  assert.deepEqual(
    [beforeLayers?.state, beforeLayers?.layers, beforeLayers?.layersUnavailable],
    ["merged", null, true],
  );
  assert.deepEqual(published.at(-1)?.layers, [{ number: 1, outcome: "merged" }]);
});

void test("result and layer reads name the PR they observe", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  const reads: string[] = [];
  const { recon } = make(root, {
    getResult: async (prKey) => {
      reads.push(`result ${prKey}`);
      return { kind: "status", status: "merged" };
    },
    refreshLayers: async (prKey) => {
      reads.push(`layers ${prKey}`);
      return [{ number: 1, outcome: "merged" }];
    },
  });
  const opId = writer.newOpId();
  await writer.writeClaim("o/r#1", opId, claim({ stacked: true }));
  await writer.writeSubmitted("o/r#1", opId, accepted);
  await recon.runOnce();
  assert.deepEqual(reads, ["result o/r#1", "layers o/r#1"]);
});

void test("a bottom-layer stack op (merge set of one) is enriched too", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  let called = 0;
  const { recon } = make(root, {
    getResult: async () => ({ kind: "status", status: "merged" }),
    refreshLayers: async () => {
      called++;
      return [{ number: 1, outcome: "merged" }];
    },
  });
  const opId = writer.newOpId();
  await writer.writeClaim("o/r#1", opId, claim({ stacked: true }));
  await writer.writeSubmitted("o/r#1", opId, accepted);
  await recon.runOnce();
  assert.equal(called, 1);
});

void test("a failing layer refresh is retried on the next run", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  const results = [
    () => Promise.reject(new Error("x")),
    () => Promise.resolve([{ number: 1, outcome: "merged" as const }]),
  ];
  const { recon, published } = make(root, {
    getResult: async () => ({ kind: "status", status: "merged" }),
    refreshLayers: () => results.shift()!(),
  });
  const opId = writer.newOpId();
  await writer.writeClaim("o/r#1", opId, claim({ stacked: true }));
  await writer.writeSubmitted("o/r#1", opId, accepted);
  await recon.runOnce();
  assert.equal(published.at(-1)?.layersUnavailable, true);
  await recon.runOnce();
  assert.deepEqual(published.at(-1)?.layers, [{ number: 1, outcome: "merged" }]);
});

void test("an unknown outcome is not enriched; a later definitive merge is", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  const layerReads: string[] = [];
  const answers = [
    async (): Promise<MergeResultRead> => ({ kind: "not_found" }),
    async (): Promise<MergeResultRead> => ({ kind: "status", status: "merged" }),
  ];
  const { recon, published, setNow } = make(root, {
    getResult: () => answers.shift()!(),
    refreshLayers: async () => {
      layerReads.push("read");
      return [{ number: 1, outcome: "merged" }];
    },
  });
  const opId = writer.newOpId();
  await writer.writeClaim("o/r#1", opId, claim({ stacked: true }));
  await writer.writeSubmitted("o/r#1", opId, accepted);
  await recon.runOnce();
  assert.deepEqual([published.at(-1)?.state, layerReads.length], ["outcome_unknown", 0]);
  setNow(T0 + 20_000);
  await recon.observe("o/r#1", opId, 10_000);
  await recon.runOnce();
  assert.deepEqual(
    [published.at(-1)?.state, published.at(-1)?.layers, layerReads.length],
    ["merged", [{ number: 1, outcome: "merged" }], 1],
  );
});

void test("observe() is single-flighted per op", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { recon } = make(root, {
    getResult: async () => {
      calls++;
      await gate;
      return { kind: "status", status: "pending" };
    },
  });
  const opId = writer.newOpId();
  await writer.writeClaim("o/r#1", opId, claim());
  await writer.writeSubmitted("o/r#1", opId, accepted);
  const both = Promise.all([
    recon.observe("o/r#1", opId, 10_000),
    recon.observe("o/r#1", opId, 10_000),
  ]);
  release();
  await both;
  assert.equal(calls, 1);
});

void test("emits only on revision change", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  const { recon, published } = make(root);
  await writer.writeClaim("o/r#1", writer.newOpId(), claim());
  await recon.runOnce();
  const count = published.length;
  await recon.runOnce();
  assert.equal(published.length, count);
});

void test("two reconcilers on one state dir see each other's observations", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  const a = make(root, {
    getResult: async () => ({ kind: "status", status: "merged", sha: "c".repeat(40) }),
  });
  const b = make(root);
  const opId = writer.newOpId();
  await writer.writeClaim("o/r#1", opId, claim());
  await writer.writeSubmitted("o/r#1", opId, accepted);
  await a.recon.observe("o/r#1", opId, 10_000);
  await b.recon.runOnce();
  assert.equal(b.published.at(-1)?.state, "merged");
});

void test("layer results missing a merge-set layer stay unavailable and are retried", async (t) => {
  // A layer GitHub no longer shows (a null node) must not shrink the report to
  // the layers it did show and call that complete (async-merge §3.7).
  const root = tmpDir(t, "purr-merge-ops-");
  const writer = createMergeOpStore(root);
  const results = [
    () => Promise.resolve([{ number: 1, outcome: "open" as const }]),
    () =>
      Promise.resolve([
        { number: 2, outcome: "merged" as const },
        { number: 1, outcome: "open" as const },
      ]),
  ];
  const { recon, published } = make(root, {
    getResult: async () => ({ kind: "status", status: "merged" }),
    refreshLayers: () => results.shift()!(),
  });
  const opId = writer.newOpId();
  await writer.writeClaim(
    "o/r#1",
    opId,
    claim({
      stacked: true,
      mergeSet: [
        { number: 2, nodeId: "PR_2", headOid: "2".repeat(40) },
        { number: 1, nodeId: "PR_1", headOid: "1".repeat(40) },
      ],
    }),
  );
  await writer.writeSubmitted("o/r#1", opId, accepted);
  await recon.runOnce();
  assert.equal(published.at(-1)?.layersUnavailable, true);
  assert.equal(published.at(-1)?.layers, null);
  await recon.runOnce();
  assert.equal(published.at(-1)?.layers?.length, 2);
});

void test("reconciler sanitizes unreadable records log text with terminalSafe", async (t) => {
  const root = tmpDir(t, "purr-merge-ops-");
  const logs: string[] = [];
  const evilError = new MergeOpStoreError("bad \x1b[31mevil\x1b[0m record");
  const orig = console.error;
  console.error = (msg: unknown) => logs.push(String(msg));
  t.after(() => {
    console.error = orig;
  });
  const { recon } = make(root, {
    store: {
      ...createMergeOpStore(root),
      list: async () => {
        throw evilError;
      },
    },
  });
  await recon.runOnce();
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.includes("\x1b"), false, "must not contain escape sequences");
  assert.ok(logs[0]?.includes("evil"), "must contain message content");
});

void test("merge reconciler re-arms periodic scheduling across account reset", async (t) => {
  const root = tmpDir(t, "purr-merge-rearm-");
  const account = fakeAccount();
  await account.ready;
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let tickCount = 0;
  const recon = createMergeOpReconciler({
    store: createMergeOpStore(root),
    watched: () => [{ owner: "o", repo: "r", number: 1 }],
    getResult: async () => {
      tickCount++;
      return { kind: "status", status: "pending" };
    },
    refreshLayers: async () => [],
    publish: () => {},
    account,
    scope,
    pollTickMs: 10,
  });

  const writer = createMergeOpStore(root);
  const opId = writer.newOpId();
  const nowMs = Date.now();
  await writer.writeClaim(
    "o/r#1",
    opId,
    claim({
      startedAt: new Date(nowMs).toISOString(),
      submitDeadline: new Date(nowMs + 150_000).toISOString(),
    }),
  );
  await writer.writeSubmitted("o/r#1", opId, {
    ...accepted,
    detectedAt: new Date(nowMs).toISOString(),
  });

  recon.start();
  // Wait for initial ticks
  await new Promise((resolve) => setTimeout(resolve, 50));
  const beforeReset = tickCount;
  assert.ok(beforeReset >= 1, "reconciler should have ticked");

  // Account reset happens
  await account.switchUser("token_new", { id: "U_new", login: "newuser" });
  account.advance(60_000);
  await account.lease();

  // Wait after reset
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(tickCount > beforeReset, "reconciler must continue ticking after reset");
  recon.stop();
});

void test("a merge read by another identity: not found stays pending, unless the change is gone", async (t) => {
  for (const gone of [false, true]) {
    const root = tmpDir(t, "purr-merge-ops-");
    const writer = createMergeOpStore(root);
    const { recon } = make(root, {
      getResult: async () => ({
        kind: "not_found",
        notByStarter: true,
        ...(gone ? { gone: true as const } : {}),
      }),
    });
    const opId = writer.newOpId();
    await writer.writeClaim("o/r#1", opId, claim());
    await writer.writeSubmitted("o/r#1", opId, accepted);
    await recon.observe("o/r#1", opId, 10_000);
    const [files] = await writer.list("o/r#1");
    assert.deepEqual(
      files?.observations.map((o) => (o.kind === "error" ? o.error : o.status)),
      gone ? ["not_found"] : [],
      gone ? "a gone change's merge is not found" : "another identity's not-found waits",
    );
  }
});
