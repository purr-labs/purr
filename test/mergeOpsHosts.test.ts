// Whose a merge record is, and where it lives: one store per host over one state directory.
// github.com's records and every record from before they named a host share `<state>/merge-ops`;
// another host's new ones have their own directory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { prApiPath, type MergeOperationView, type MergeReadPayload } from "@purr/api-types";

import { http } from "./helpers/asyncMergeHttp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { accepted, claim as namedClaim, iso, T0 } from "./helpers/mergeOpFixtures.ts";
import {
  boxJson,
  json,
  MERGE_PUT,
  MERGE_UUID,
  mergeBody,
  postJson,
} from "./helpers/mergeRouteFixture.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { createDisposerScope } from "../src/cache.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { createMergeOpReconciler } from "../src/mergeOpReconciler.ts";
import {
  createMergeOpStore,
  deriveMergeOp,
  hostOfClaim,
  isBlockingForAdmission,
  MERGE_OP_RETENTION_MS,
  MergeOpStoreError,
  type MergeOperationRead,
} from "../src/mergeOps.ts";
import { startServer } from "../src/server.ts";

const PR = "octo/smoke#1";
const STEM = "octo__smoke__1";
const GHE = "ghe.example";
const OTHER = "git.other.example";

/** A claim as it was before claims named their host, unless `over` names it. */
const claim = (over: Record<string, unknown> = {}) => namedClaim({ host: undefined, ...over });

const startedOn = (host: string) => ({ startedBy: { host, userId: "U_1" } });
const opIdOf = (digit: string): string => digit.repeat(32);

/** A state directory, the PR's record directories in it, and a store per host. */
const scratch = (t: import("node:test").TestContext) => {
  const stateDir = tmpDir(t, "purr-merge-hosts-");
  return {
    stateDir,
    shared: join(stateDir, "merge-ops", STEM),
    own: join(stateDir, GHE, "merge-ops", STEM),
    storeOf: (host: string) => createMergeOpStore({ stateDir, host }),
  };
};

/** Writes a record's files as they are, as another process (or an older purr) left them. */
const put = (base: string, opId: string, files: Record<string, unknown>): string => {
  const dir = join(base, opId);
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
  }
  return dir;
};

const idsOf = async (store: ReturnType<typeof createMergeOpStore>): Promise<string[]> =>
  (await store.list(PR)).map((op) => op.opId).toSorted();

const pendingObservation = {
  kind: "status",
  status: "pending",
  details: {},
  observedAt: iso(T0),
} as const;

const mergedObservation = {
  kind: "status",
  status: "merged",
  details: { sha: "c".repeat(40) },
  observedAt: iso(T0 + 1000),
} as const;

/**
 * What an unfinished record of a merge started at `start` can hold, by the state a record that
 * names its host would read as soon after.
 */
const unfinished = (start = T0): Record<string, Record<string, unknown>> => {
  const times = { startedAt: iso(start), submitDeadline: iso(start + 150_000) };
  return {
    submitting: { "claim.json": claim(times) },
    pending: { "claim.json": claim({ ...times, stacked: true }), "submitted.json": accepted },
    outcome_unknown: {
      "claim.json": claim(times),
      "submitted.json": { outcome: "indeterminate", origin: "ours", detectedAt: iso(start) },
    },
  };
};
const FINISHED: Record<string, Record<string, unknown>> = {
  merged: {
    "claim.json": claim({ stacked: true }),
    "submitted.json": accepted,
    "obs-1-aa-000001.json": mergedObservation, // as the store names one
  },
  enqueued: {
    "claim.json": claim(),
    "submitted.json": {
      outcome: "already",
      status: "enqueued",
      origin: "ours",
      detectedAt: iso(T0),
    },
  },
  failed: {
    "claim.json": claim(),
    "submitted.json": { outcome: "rejected", origin: "ours", detectedAt: iso(T0) },
  },
};

/** Writes `records` into `base` under the op ids `a…`, `b…`, … and answers the ids by name. */
const putAll = (
  base: string,
  records: Record<string, Record<string, unknown>>,
  digits = "abc",
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(records).map(([name, files], i) => {
      const opId = opIdOf(digits[i]!);
      put(base, opId, files);
      return [name, opId];
    }),
  );

/** A reconciler over `store` that counts what it would ask its host. */
const reconcilerOf = (store: ReturnType<typeof createMergeOpStore>) => {
  const asked: string[] = [];
  const published: MergeOperationRead[] = [];
  const reconciler = createMergeOpReconciler({
    store,
    watched: () => [{ owner: "octo", repo: "smoke", number: 1 }],
    getResult: async (prKey) => {
      asked.push(`result ${prKey}`);
      return { kind: "status", status: "merged" };
    },
    refreshLayers: async (prKey) => {
      asked.push(`layers ${prKey}`);
      return [{ number: 1, outcome: "merged" }];
    },
    publish: (view) => published.push(view),
    account: fakeAccount(),
    scope: createDisposerScope(),
    now: () => T0 + 2000,
    pollTickMs: 60_000,
  });
  return { reconciler, asked, published };
};

void test("two hosts' merges of the same PR are never seen by each other", async (t) => {
  const { shared, storeOf } = scratch(t);
  const [hub, ghe, other] = [storeOf("github.com"), storeOf(GHE), storeOf(OTHER)];
  const [hubOp, gheOp] = [hub.newOpId(), ghe.newOpId()];
  await hub.writeClaim(PR, hubOp, claim({ host: "github.com" }));
  await ghe.writeClaim(PR, gheOp, claim({ host: GHE }));
  // From before records named their host: all of them are in the shared directory.
  put(shared, opIdOf("a"), { "claim.json": claim(startedOn("github.com")) });
  put(shared, opIdOf("b"), { "claim.json": claim({ prUrl: `https://${GHE}/octo/smoke/pull/1` }) });

  assert.deepEqual(await idsOf(hub), [hubOp, opIdOf("a")].toSorted());
  assert.deepEqual(await idsOf(ghe), [gheOp, opIdOf("b")].toSorted());
  assert.deepEqual(await idsOf(other), []);
});

void test("a new Enterprise record goes to the host's own directory, a github.com one stays put", async (t) => {
  const { stateDir, shared, own, storeOf } = scratch(t);
  const [hub, ghe] = [storeOf("github.com"), storeOf("GHE.example")];
  const [hubOp, gheOp] = [hub.newOpId(), ghe.newOpId()];
  await hub.writeClaim(PR, hubOp, claim({ host: "github.com" }));
  await ghe.writeClaim(PR, gheOp, claim({ host: GHE }));
  await hub.writeSubmitted(PR, hubOp, accepted);
  await ghe.writeSubmitted(PR, gheOp, accepted);

  assert.deepEqual(readdirSync(stateDir).toSorted(), [GHE, "merge-ops"].toSorted());
  assert.deepEqual(readdirSync(shared), [hubOp]);
  assert.deepEqual(readdirSync(own), [gheOp]);
  assert.deepEqual(readdirSync(join(own, gheOp)).toSorted(), ["claim.json", "submitted.json"]);
  // github.com's own directory is the shared one: read once, so a record is listed once.
  assert.deepEqual(await idsOf(hub), [hubOp]);

  await ghe.ack(PR, gheOp);
  await ghe.cleanup(PR, Date.now() + MERGE_OP_RETENTION_MS + 1000);
  assert.deepEqual(readdirSync(own), [], "a host's own records are cleaned up too");
});

void test("an old record is found, updated, dismissed and cleaned up where it is", async (t) => {
  const { stateDir, shared, storeOf } = scratch(t);
  const ghe = storeOf(GHE);
  assert.deepEqual(await idsOf(ghe), []);
  // Written by another process after this store first looked.
  const opId = opIdOf("a");
  const dir = put(shared, opId, { "claim.json": claim(startedOn(GHE)) });

  await ghe.writeSubmitted(PR, opId, accepted);
  await ghe.writeObservation(PR, opId, pendingObservation);
  await ghe.writeLayers(PR, opId, { error: "transport", refreshedAt: iso(T0) });
  const [found] = await ghe.list(PR);
  assert.deepEqual(
    [found?.opId, found?.submitted, found?.observations.length, found?.layers.length],
    [opId, accepted, 1, 1],
  );
  await ghe.ack(PR, opId);
  assert.ok(existsSync(join(dir, "ack.json")));
  assert.equal(existsSync(join(stateDir, GHE)), false, "nothing was written anywhere else");

  await ghe.cleanup(PR, Date.now() + 1000);
  assert.deepEqual(await idsOf(ghe), [opId], "kept for a while after its dismissal");
  await ghe.cleanup(PR, Date.now() + MERGE_OP_RETENTION_MS + 1000);
  assert.deepEqual(readdirSync(shared), []);
});

void test("whose record it is", () => {
  const page = (host: string) => `https://${host}/octo/smoke/pull/1`;
  const cases: [string, Record<string, unknown>, string | null][] = [
    ["the starter's host", startedOn(GHE), GHE],
    ["the page's host", { prUrl: page(GHE) }, GHE],
    ["a page on a port", { prUrl: page(`${GHE}:8443`) }, `${GHE}:8443`],
    ["both, the same", { ...startedOn(GHE), prUrl: page(GHE) }, GHE],
    ["both, one host in two spellings", { ...startedOn("GHE.Example"), prUrl: page(GHE) }, GHE],
    ["both, different", { ...startedOn(GHE), prUrl: page("github.com") }, null],
    // A URL names no default port, whatever the account does; the starter's spelling is the account's.
    [
      "both, one with the default port",
      { ...startedOn(`${GHE}:443`), prUrl: page(`${GHE}:443`) },
      `${GHE}:443`,
    ],
    ["both, on two ports", { ...startedOn(`${GHE}:8443`), prUrl: page(GHE) }, null],
    ["neither", {}, null],
    ["a page that is no URL", { prUrl: "not a url" }, null],
    ["a page that is no URL, and a starter", { ...startedOn(GHE), prUrl: "not a url" }, GHE],
    ["a starter on no valid host, and a page", { ...startedOn("a/b"), prUrl: page(GHE) }, GHE],
    ["its own host", { host: GHE }, GHE],
    ["its own host, whatever its starter says", { host: GHE, ...startedOn(OTHER) }, GHE],
    ["its own host, whatever its page says", { host: GHE, prUrl: page(OTHER) }, GHE],
    ["no valid host of its own, and a starter", { host: "a/b", ...startedOn(GHE) }, GHE],
    [
      "no valid host of its own, and two that differ",
      { host: "a/b", ...startedOn(GHE), prUrl: page(OTHER) },
      null,
    ],
  ];
  for (const [name, fields, host] of cases) {
    assert.equal(hostOfClaim(claim(fields)), host, name);
  }
});

void test("an old record is its server's, whether the account spells the default port or not", async (t) => {
  const { shared, storeOf } = scratch(t);
  const [page, starter, both] = [opIdOf("a"), opIdOf("b"), opIdOf("c")];
  const prUrl = `https://${GHE}/octo/smoke/pull/1`;
  put(shared, page, { "claim.json": claim({ prUrl }) });
  put(shared, starter, { "claim.json": claim(startedOn(GHE)) });
  put(shared, both, { "claim.json": claim({ ...startedOn(`${GHE}:443`), prUrl }) });
  for (const [host, seen] of [
    [GHE, [page, starter, both]],
    [`${GHE}:443`, [page, starter, both]],
    [`${GHE}:8443`, []],
    ["github.com", []],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one store at a time
    const ops = await storeOf(host).list(PR);
    assert.deepEqual(ops.map(({ opId }) => opId).toSorted(), seen, host);
    assert.ok(
      ops.every(({ hostKnown }) => hostKnown),
      host,
    );
  }
});

void test("a server reached on a port keeps its records when its pages name no port", async (t) => {
  const { stateDir, shared, storeOf } = scratch(t);
  const onPort = `${GHE}:8443`;
  const store = storeOf(onPort);
  const opId = store.newOpId();
  const fields = { host: onPort, ...startedOn(onPort), prUrl: `https://${GHE}/octo/smoke/pull/1` };
  await store.writeClaim(PR, opId, claim(fields));
  assert.deepEqual(readdirSync(join(stateDir, onPort, "merge-ops", STEM)), [opId]);
  // The same record in the directory both hosts read.
  put(shared, opIdOf("a"), { "claim.json": claim(fields) });

  assert.deepEqual(
    Object.fromEntries((await store.list(PR)).map((op) => [op.opId, op.hostKnown])),
    { [opId]: true, [opIdOf("a")]: true },
  );
  assert.deepEqual(await idsOf(storeOf(GHE)), []);
});

void test("a record of unknown host is every host's, and says so", async (t) => {
  const { shared, storeOf } = scratch(t);
  const [bare, torn, known] = [opIdOf("a"), opIdOf("b"), opIdOf("c")];
  put(shared, bare, { "claim.json": claim() });
  put(shared, torn, {
    "claim.json": claim({ ...startedOn(GHE), prUrl: "https://github.com/octo/smoke/pull/1" }),
  });
  put(shared, known, { "claim.json": claim(startedOn(GHE)) });
  const knownBy = async (host: string) =>
    Object.fromEntries((await storeOf(host).list(PR)).map((op) => [op.opId, op.hostKnown]));
  assert.deepEqual(await knownBy("github.com"), { [bare]: false, [torn]: false });
  assert.deepEqual(await knownBy(GHE), { [bare]: false, [torn]: false, [known]: true });

  // Either may dismiss it, and that holds for both.
  await storeOf(GHE).ack(PR, bare);
  const seen = (await storeOf("github.com").list(PR)).find((op) => op.opId === bare);
  assert.ok(seen?.ackedAt);
});

void test("an unfinished record of unknown host is outcome_unknown on every host, and blocks", async (t) => {
  const { shared, storeOf } = scratch(t);
  const ids = putAll(shared, unfinished());
  for (const host of ["github.com", GHE]) {
    // oxlint-disable-next-line no-await-in-loop -- one host at a time
    const read = Object.fromEntries((await storeOf(host).list(PR)).map((op) => [op.opId, op]));
    for (const [name, opId] of Object.entries(ids)) {
      const files = read[opId]!;
      // The same files with their host named: the state the case is about.
      const known = deriveMergeOp({ ...files, hostKnown: true }, T0 + 2000);
      assert.deepEqual([known.state, "serverUnknown" in known], [name, false]);

      const view = deriveMergeOp(files, T0 + 2000);
      assert.deepEqual(
        [view.state, view.serverUnknown, isBlockingForAdmission(view)],
        ["outcome_unknown", true, "outcome_unknown"],
        `${name} on ${host}`,
      );
      const dismissed = deriveMergeOp({ ...files, ackedAt: iso(T0) }, T0 + 2000);
      assert.equal(isBlockingForAdmission(dismissed), null, `${name}, dismissed`);
    }
  }
});

void test("a finished record of unknown host is not shown", async (t) => {
  const { shared, storeOf } = scratch(t);
  const ids = putAll(shared, FINISHED);
  for (const host of ["github.com", GHE]) {
    const store = storeOf(host);
    // oxlint-disable-next-line no-await-in-loop -- one host at a time
    const read = Object.fromEntries((await store.list(PR)).map((op) => [op.opId, op]));
    for (const [name, opId] of Object.entries(ids)) {
      assert.equal(deriveMergeOp(read[opId]!, T0 + 2000).state, name);
    }
    const { reconciler, asked, published } = reconcilerOf(store);
    // oxlint-disable-next-line no-await-in-loop -- one host at a time
    assert.deepEqual(await reconciler.viewsFor(PR), [], host);
    // oxlint-disable-next-line no-await-in-loop -- one host at a time
    await reconciler.runOnce();
    assert.deepEqual([published, asked], [[], []], host);
  }
  // One whose host is known still is.
  put(shared, opIdOf("d"), {
    "claim.json": claim(startedOn(GHE)),
    "submitted.json": FINISHED.failed!["submitted.json"],
  });
  assert.deepEqual(
    (await reconcilerOf(storeOf(GHE)).reconciler.viewsFor(PR)).map((view) => view.state),
    ["failed"],
  );
});

void test("a run over records of unknown host shows them once and asks nothing", async (t) => {
  const { shared, storeOf } = scratch(t);
  const ids = putAll(shared, unfinished());
  for (const host of ["github.com", GHE]) {
    const { reconciler, asked, published } = reconcilerOf(storeOf(host));
    // oxlint-disable-next-line no-await-in-loop -- one host at a time
    await reconciler.runOnce();
    // oxlint-disable-next-line no-await-in-loop -- one host at a time
    await reconciler.runOnce();
    assert.deepEqual(published.map((view) => view.opId).toSorted(), Object.values(ids).toSorted());
    assert.deepEqual(asked, [], host);
  }
  assert.deepEqual(
    readdirSync(join(shared, ids.pending!)).toSorted(),
    ["claim.json", "submitted.json"],
    "nothing was recorded either",
  );
});

void test("dismissing it on one host dismisses it on all", async (t) => {
  const { shared, storeOf } = scratch(t);
  const ids = putAll(shared, unfinished());
  const blockedOn = async (host: string) =>
    (await reconcilerOf(storeOf(host)).reconciler.viewsFor(PR))
      .filter((view) => isBlockingForAdmission(view) !== null)
      .map((view) => view.opId)
      .toSorted();
  assert.deepEqual(await blockedOn("github.com"), Object.values(ids).toSorted());

  await storeOf(GHE).ack(PR, ids.pending!);
  const left = [ids.submitting!, ids.outcome_unknown!].toSorted();
  for (const host of ["github.com", GHE, OTHER]) {
    // oxlint-disable-next-line no-await-in-loop -- one host at a time
    assert.deepEqual(await blockedOn(host), left, host);
  }
});

void test("offline and cold, it still shows and can be dismissed, with no request to any host", async (t) => {
  const stateDir = tmpDir(t, "purr-merge-hosts-cold-");
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
  });
  const shared = join(stateDir, "merge-ops", STEM);
  const ids = putAll(shared, unfinished(Date.now()));
  const done = putAll(shared, FINISHED, "def");
  const ref = { owner: "octo", repo: "smoke", number: 1 };

  /** A server that has opened nothing, on `host`, and its PR's routes. */
  const coldServer = async (host: string) => {
    const gh = fakeGitHub(t, { host, defaultDeny: true });
    const server = await startServer({
      initial: null,
      port: 0,
      open: false,
      github: gh.github,
      connectivity: gh.connectivity,
      account: gh.account,
      identities: gh.identities,
    });
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const pr = `http://127.0.0.1:${address.port}${prApiPath({ locator: builtLocator(host, ref) })}`;
    const waiting = (operations: MergeOperationView[]) =>
      operations
        .filter((op) => {
          assert.deepEqual([op.state, op.serverUnknown], ["outcome_unknown", true]);
          return !op.acked;
        })
        .map((op) => op.opId)
        .toSorted();
    return {
      gh,
      server,
      /** What still waits for the reader, with the box's read and without it. */
      read: async () =>
        waiting((await json<MergeReadPayload>(await fetch(`${pr}/merge`))).operations),
      operations: async () =>
        waiting((await json<MergeReadPayload>(await fetch(`${pr}/merge/operations`))).operations),
      dismiss: async (opId: string) => {
        const { operations } = await json<MergeReadPayload>(await fetch(`${pr}/merge/operations`));
        const { revision } = operations.find((op) => op.opId === opId)!;
        const headers = { "x-purr-account": gh.account.revision() };
        const answer = await postJson(`${pr}/merge/ack`, { opId, revision }, headers);
        assert.equal(answer.status, 204);
      },
    };
  };

  let left = Object.values(ids).toSorted();
  for (const [host, dismissed] of [
    ["github.com", ids.pending!],
    [GHE, ids.submitting!],
  ] as const) {
    /* oxlint-disable no-await-in-loop -- the second host sees what the first one dismissed */
    const { gh, server, read, operations, dismiss } = await coldServer(host);
    gh.connectivity.reportGitHubFailure(new GitHubNetworkError());
    assert.deepEqual(await read(), left, `${host}, offline`);
    // Online, the box's own read would ask the host about the PR; these must not.
    gh.connectivity.reportGitHubSuccess();
    assert.deepEqual(await operations(), left, `${host}, online`);
    for (const opId of [...Object.values(ids), ...Object.values(done)]) {
      await server.mergeOps.observe(PR, opId, 1000);
      await server.mergeOps.enrich(PR, opId, 1000);
    }
    await server.mergeOps.publishChanged(PR);
    assert.equal(await server.mergeService.ownMergeState(ref), null, host);
    gh.connectivity.reportGitHubFailure(new GitHubNetworkError());
    await dismiss(dismissed);
    left = left.filter((opId) => opId !== dismissed);
    assert.deepEqual(await read(), left, `${host}, after the dismissal`);
    assert.deepEqual(gh.requests(), [], host);
    /* oxlint-enable no-await-in-loop */
  }
});

void test("a damaged claim is an error for every host; another host's damaged files are not", async (t) => {
  const { shared, own, storeOf } = scratch(t);
  put(shared, opIdOf("a"), {
    "claim.json": claim(startedOn(GHE)),
    "submitted.json": "{not json",
  });
  assert.deepEqual(await idsOf(storeOf("github.com")), []);
  await assert.rejects(storeOf(GHE).list(PR), MergeOpStoreError);

  for (const [i, damaged] of ["{not json", claim({ host: 7 })].entries()) {
    const second = scratch(t);
    const opId = opIdOf(String(i));
    put(second.shared, opId, { "claim.json": damaged });
    for (const host of ["github.com", GHE]) {
      const store = second.storeOf(host);
      // oxlint-disable-next-line no-await-in-loop -- one small case at a time
      await assert.rejects(store.list(PR), MergeOpStoreError, host);
      // oxlint-disable-next-line no-await-in-loop -- one small case at a time
      await assert.rejects(store.ack(PR, opId), MergeOpStoreError, host);
    }
    assert.deepEqual(readdirSync(join(second.shared, opId)), ["claim.json"]);
  }

  // One in a host's own directory is that host's alone.
  put(own, opIdOf("c"), { "claim.json": "{not json" });
  await assert.rejects(storeOf(GHE).list(PR), MergeOpStoreError);
  assert.deepEqual(await idsOf(storeOf("github.com")), []);
});

void test("a write never lands in another host's record", async (t) => {
  const { stateDir, shared, storeOf } = scratch(t);
  const opId = opIdOf("a");
  const dir = put(shared, opId, { "claim.json": claim(startedOn(GHE)) });
  const hub = storeOf("github.com");
  for (const write of [
    () => hub.writeSubmitted(PR, opId, accepted),
    () => hub.writeObservation(PR, opId, pendingObservation),
    () => hub.writeLayers(PR, opId, { error: "transport", refreshedAt: iso(T0) }),
    () => hub.ack(PR, opId),
    () => hub.writeClaim(PR, opIdOf("b"), claim({ host: GHE })),
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- each write is refused by itself
    await assert.rejects(write(), MergeOpStoreError);
  }
  assert.deepEqual(readdirSync(dir), ["claim.json"]);
  assert.deepEqual(readdirSync(shared), [opId]);
  assert.deepEqual(readdirSync(stateDir), ["merge-ops"]);
});

void test("cleanup leaves another host's record alone until it is dismissed and expired", async (t) => {
  const { shared, storeOf } = scratch(t);
  const long = { ackedAt: iso(Date.now() - MERGE_OP_RETENTION_MS - 1000) };
  const theirs = { "claim.json": claim(startedOn(GHE)) };
  const [open, recent, expired] = [opIdOf("a"), opIdOf("b"), opIdOf("c")];
  const [damagedAck, damaged, mine] = [opIdOf("d"), opIdOf("e"), opIdOf("f")];
  put(shared, open, { ...theirs, "obs.json.tmp-1": "" });
  put(shared, recent, { ...theirs, "ack.json": { ackedAt: iso(Date.now()) } });
  put(shared, expired, { ...theirs, "ack.json": long });
  put(shared, damagedAck, { ...theirs, "ack.json": "{not json" });
  put(shared, damaged, { ...theirs, "submitted.json": "{not json", "ack.json": long });
  put(shared, mine, { "claim.json": claim(startedOn("github.com")), "obs.json.tmp-1": "" });
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const opId of [open, mine]) utimesSync(join(shared, opId, "obs.json.tmp-1"), old, old);

  await storeOf("github.com").cleanup(PR, Date.now());
  assert.deepEqual(
    readdirSync(shared).toSorted(),
    [open, recent, damagedAck, damaged, mine].toSorted(),
  );
  assert.deepEqual(readdirSync(join(shared, open)).toSorted(), ["claim.json", "obs.json.tmp-1"]);
  assert.deepEqual(readdirSync(join(shared, mine)), ["claim.json"], "its own leftovers go");
});

void test("cleanup of a host's own directory follows no symlink out of it", async (t) => {
  const { own, storeOf } = scratch(t);
  const victim = tmpDir(t, "purr-merge-hosts-victim-");
  const long = { ackedAt: iso(Date.now() - MERGE_OP_RETENTION_MS - 1000) };
  put(victim, "op", { "claim.json": claim({ host: GHE }), "ack.json": long });
  const kept = put(own, "not-an-op-id", { "claim.json": claim({ host: GHE }), "ack.json": long });
  symlinkSync(join(victim, "op"), join(own, opIdOf("a")));
  put(own, opIdOf("b"), { "claim.json": claim({ host: GHE }), "ack.json": long });

  await storeOf(GHE).cleanup(PR, Date.now());
  assert.deepEqual(readdirSync(own).toSorted(), [opIdOf("a"), "not-an-op-id"].toSorted());
  assert.ok(existsSync(join(kept, "claim.json")));
  assert.ok(existsSync(join(victim, "op", "claim.json")));
});

void test("an Enterprise server merges beside github.com's pending merge of the same name", async (t) => {
  const stateDir = tmpDir(t, "purr-merge-hosts-state-");
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
  });
  const shared = join(stateDir, "merge-ops", STEM);
  const now = Date.now();
  put(shared, opIdOf("a"), {
    "claim.json": claim({
      ...startedOn("github.com"),
      startedAt: iso(now),
      submitDeadline: iso(now + 150_000),
    }),
  });

  const gh = fakeGitHub(t, { host: GHE, login: "entuser" });
  const repoDir = initRepo(t, "purr-merge-hosts-repo-");
  const base = commitFile(repoDir, "a", "a", "base");
  const head = commitFile(repoDir, "a", "b", "head");
  writeStateFile(storageRoot("state", GHE), "octo/smoke", 1, { repoPath: repoDir });
  const { pr } = await startPrServer(t, {
    repoDir,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    account: gh.account,
    stateDirectory: stateDir,
    cloneRemoteUrl: () =>
      execFileSync("git", ["-C", repoDir, "remote", "get-url", "origin"], {
        encoding: "utf8",
      }).trim(),
  });
  assert.equal((await fetch(`${pr}/session`)).status, 200);
  gh.respondAlways("viewerMergeHeadlineText", boxJson(head.oid));
  gh.respondAlways(
    "node(id:",
    JSON.stringify({ data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } } }),
  );
  gh.respondWhen(
    MERGE_PUT,
    http("202 Accepted", { status: "pending", details: { uuid: MERGE_UUID } }),
  );
  gh.respondAlways(
    `merge-async/${MERGE_UUID}`,
    http("200 OK", { status: "merged", details: { sha: "f".repeat(40) } }),
  );
  const operations = async () =>
    (await json<{ operations: MergeOperationView[] }>(await fetch(`${pr}/merge/operations`)))
      .operations;
  assert.deepEqual(await operations(), []);

  const merged = await fetch(`${pr}/merge`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify(mergeBody(head.oid)),
  });
  assert.equal(merged.status, 200, await merged.clone().text());

  const own = join(stateDir, GHE, "merge-ops", STEM);
  const [opId, ...rest] = readdirSync(own);
  assert.ok(opId !== undefined);
  assert.deepEqual(rest, []);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the claim this server wrote
  const written = JSON.parse(readFileSync(join(own, opId, "claim.json"), "utf8")) as {
    host?: string;
  };
  assert.equal(written.host, GHE);
  assert.deepEqual(
    (await operations()).map((op) => [op.opId, op.state]),
    [[opId, "merged"]],
  );
  assert.deepEqual(readdirSync(shared), [opIdOf("a")]);
  assert.deepEqual(readdirSync(join(shared, opIdOf("a"))), ["claim.json"]);
});
