import { test, type TestContext } from "node:test";
import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { openEvents, waitForEvent } from "./helpers/sseClient.ts";
import { startPrServer, initRepo, commitFile, postJson, boundOf } from "./helpers/prServer.ts";
import { setGitLauncherForTests } from "../src/git.ts";
import * as sessionCache from "../src/sessionCache.ts";
import { testLedger } from "./helpers/ledger.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import type { Session } from "../src/review.ts";
import type { ReviewState } from "../src/state.ts";
import type { SessionPayload } from "@purr/api-types";
import { createDisposerScope } from "../src/cache.ts";
import { createScopeDeps } from "../src/scopeResolver.ts";
import { applyReviewWrite, type ReviewWrite } from "../src/reviewWrites.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses, mirroring the client's `api<T>`
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const setupTestRepo = (t: TestContext) => {
  const repoDir = initRepo(t, "purr-snapshot-test-");
  const base = commitFile(repoDir, "file.txt", "base content\n", "base commit");
  const c1 = commitFile(repoDir, "file.txt", "changed content\n", "pr commit 1");
  return {
    repoDir,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "pr commit 1" }],
  };
};

void test("a fresh build and a Refresh mint different snapshotIds; a restore keeps the saved one; a legacy file gets one persisted by persistSnapshotId and keeps it on reopen, also while viewerStale", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
  });

  // Fresh build
  const res1 = await fetch(`${prServer.pr}/session`);
  assert.equal(res1.status, 200);
  const data1 = await json<{ snapshotId?: string }>(res1);
  assert.ok(
    typeof data1.snapshotId === "string" && data1.snapshotId.length > 0,
    "session has snapshotId",
  );

  // Refresh
  const c2 = commitFile(repoDir, "file.txt", "refreshed content\n", "pr commit 2");
  await prServer.refresh(c2.oid, [{ oid: c2.oid, headline: "pr commit 2" }]);

  const res2 = await fetch(`${prServer.pr}/session`);
  assert.equal(res2.status, 200);
  const data2 = await json<{ snapshotId?: string }>(res2);
  assert.ok(
    typeof data2.snapshotId === "string" && data2.snapshotId.length > 0,
    "refreshed session has snapshotId",
  );
  assert.notEqual(data1.snapshotId, data2.snapshotId, "refresh mints a different snapshotId");

  // Restore keeps the saved one
  const account = fakeAccount();
  const scope = createDisposerScope();
  const scopeDeps = createScopeDeps({ account, scope });
  const dummyState: ReviewState = { collapsed: [], notes: [], marks: [], acks: [], names: [] };
  const ledger = testLedger(dummyState);
  const dummySession: Session = {
    snapshotId: "saved-snapshot-123",
    repo: "octo/smoke",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: [{ oid: c2.oid, messageHeadline: "c2" }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: baseOid,
    head: c2.oid,
    state: dummyState,
    ledger,
    dir: repoDir,
    owner: { scope, account },
    account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      account,
      scope,
      scopeDeps,
    },
  };

  const curState = account.state();
  const curPrincipal = curState.kind === "signed-in" ? curState.principal : null;
  sessionCache.saveSession(
    prServer.ref,
    dummySession,
    undefined,
    "github.com",
    { ...sessionCache.defaultSessionCacheDeps, account },
    {
      principal: curPrincipal,
      generation: account.generation(),
      viewerStale: false,
    },
  );
  const cacheDeps = { ...sessionCache.defaultSessionCacheDeps, owner: { scope, account } };
  const restored = await sessionCache.loadSession(prServer.ref, ledger, account, cacheDeps);
  assert.ok(restored !== null, "session loaded from cache");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const restoredSession = (restored as unknown as { session: Session }).session;
  assert.equal(restoredSession.snapshotId, "saved-snapshot-123", "restore keeps saved snapshotId");

  // Legacy file gets one persisted by persistSnapshotId and keeps it on reopen, also while viewerStale
  const cacheFile = sessionCache.sessionCacheFile(prServer.ref, "github.com");
  const legacyPayload = {
    version: 2,
    cachedAt: new Date().toISOString(),
    repo: "octo/smoke",
    pr: { id: "pr_1", number: 1, commits: [{ oid: c2.oid, messageHeadline: "c2" }] },
    head: c2.oid,
    base: baseOid,
    dir: repoDir,
    // No snapshotId
    // No principal, different viewerLogin -> causes viewerStale: true
    viewerLogin: "someone-else",
  };
  writeFileSync(cacheFile, JSON.stringify(legacyPayload, null, 2));

  const restoredLegacy1 = await sessionCache.loadSession(prServer.ref, ledger, account, cacheDeps);
  assert.ok(restoredLegacy1 !== null, "legacy session loaded");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const legacySession1 = (restoredLegacy1 as unknown as { session: Session }).session;
  assert.ok(
    typeof legacySession1.snapshotId === "string" && legacySession1.snapshotId.length > 0,
    "legacy session gets a minted snapshotId",
  );

  // Check that the file on disk was updated with the persisted snapshotId
  const rawParsed: unknown = JSON.parse(readFileSync(cacheFile, "utf8"));
  assert.ok(isRecord(rawParsed));
  assert.equal(rawParsed.snapshotId, legacySession1.snapshotId, "snapshotId was persisted to disk");

  // Reopening returns the exact same snapshotId
  const restoredLegacy2 = await sessionCache.loadSession(prServer.ref, ledger, account, cacheDeps);
  assert.ok(restoredLegacy2 !== null, "legacy session reloaded");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const legacySession2 = (restoredLegacy2 as unknown as { session: Session }).session;
  assert.equal(
    legacySession2.snapshotId,
    legacySession1.snapshotId,
    "reopening keeps the persisted snapshotId",
  );
});

void test("a request with an old snapshot answers 409, per family: diff, bulk diff, notes, commit/next, commit-checks", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
  });

  const sessionRes = await fetch(`${prServer.pr}/session`);
  const sessionData = await json<{ snapshotId: string }>(sessionRes);
  const currentSnapshot = sessionData.snapshotId;
  const oldSnapshot = "old-snapshot-outdated";

  // 1. diff
  const diffRes = await fetch(`${prServer.pr}/diff?snapshot=${oldSnapshot}&path=file.txt`);
  assert.equal(diffRes.status, 409, "diff answers 409");
  const diffBody = await json<{ code: string; snapshotId: string }>(diffRes);
  assert.equal(diffBody.code, "snapshot-changed");
  assert.equal(diffBody.snapshotId, currentSnapshot);

  // 2. bulk diff
  const bulkDiffRes = await postJson(`${prServer.pr}/diff/bulk?snapshot=${oldSnapshot}`, {
    paths: ["file.txt"],
  });
  assert.equal(bulkDiffRes.status, 409, "bulk diff answers 409");
  const bulkDiffBody = await json<{ code: string; snapshotId: string }>(bulkDiffRes);
  assert.equal(bulkDiffBody.code, "snapshot-changed");
  assert.equal(bulkDiffBody.snapshotId, currentSnapshot);

  // 3. notes
  const notesRes = await fetch(`${prServer.pr}/notes?snapshot=${oldSnapshot}`);
  assert.equal(notesRes.status, 409, "notes answers 409");
  const notesBody = await json<{ code: string; snapshotId: string }>(notesRes);
  assert.equal(notesBody.code, "snapshot-changed");
  assert.equal(notesBody.snapshotId, currentSnapshot);

  // 4. commit/next
  const commitNextRes = await fetch(
    `${prServer.pr}/commit/next?snapshot=${oldSnapshot}&oid=${headOid}`,
  );
  assert.equal(commitNextRes.status, 409, "commit/next answers 409");
  const commitNextBody = await json<{ code: string; snapshotId: string }>(commitNextRes);
  assert.equal(commitNextBody.code, "snapshot-changed");
  assert.equal(commitNextBody.snapshotId, currentSnapshot);

  // 5. commit-checks
  const commitChecksRes = await fetch(`${prServer.pr}/commit-checks?snapshot=${oldSnapshot}`);
  assert.equal(commitChecksRes.status, 409, "commit-checks answers 409");
  const commitChecksBody = await json<{ code: string; snapshotId: string }>(commitChecksRes);
  assert.equal(commitChecksBody.code, "snapshot-changed");
  assert.equal(commitChecksBody.snapshotId, currentSnapshot);
});

void test("the pre-check runs before prepareScopes: an old-snapshot request whose scope would not resolve on the new session answers 409, not 400", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
  });

  const sessionRes = await fetch(`${prServer.pr}/session`);
  const sessionData = await json<{ snapshotId: string }>(sessionRes);
  const currentSnapshot = sessionData.snapshotId;
  const oldSnapshot = "old-snapshot-outdated";

  // Request with invalid commit scope that would fail prepareScopes with 400
  const invalidScopeRes = await fetch(
    `${prServer.pr}/diff?snapshot=${oldSnapshot}&commit=nonexistent00000000000000000000000000000000&path=file.txt`,
  );
  assert.equal(invalidScopeRes.status, 409, "pre-check answers 409 before prepareScopes would 400");
  const body = await json<{ code: string; snapshotId: string }>(invalidScopeRes);
  assert.equal(body.code, "snapshot-changed");
  assert.equal(body.snapshotId, currentSnapshot);
});

void test("the post-check catches a rebuild during the handler: gate the handler, rebuild, release: 409 instead of the computed body; and when the handler then throws, 409 instead of the error", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
  });

  const sessionRes = await fetch(`${prServer.pr}/session`);
  const sessionData = await json<{ snapshotId: string }>(sessionRes);
  const initialSnapshot = sessionData.snapshotId;

  // Case 1: Gated handler succeeds after rebuild
  const reached1 = Promise.withResolvers<void>();
  const release1 = Promise.withResolvers<void>();
  let interceptVerify1 = true;
  const restore1 = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (args, options) => {
      if (interceptVerify1 && args.includes("--verify")) {
        interceptVerify1 = false;
        reached1.resolve();
        const child = base.spawn(args, options);
        // Delay completion until release1 is resolved
        const origOn = child.on.bind(child);
        child.on = (event: string, listener: (...args: unknown[]) => void) => {
          if (event === "close" || event === "exit") {
            return origOn(event, (...eventArgs: unknown[]) => {
              void release1.promise.then(() => listener(...eventArgs));
            });
          }
          return origOn(event, listener);
        };
        return child;
      }
      return base.spawn(args, options);
    },
  }));
  t.after(restore1);

  const pendingReq1 = fetch(
    `${prServer.pr}/commit/next?snapshot=${initialSnapshot}&oid=${headOid}`,
  );
  await reached1.promise;

  // Rebuild the session while handler is blocked
  const c2 = commitFile(repoDir, "file.txt", "change 2\n", "pr commit 2");
  await prServer.refresh(c2.oid, [{ oid: c2.oid, headline: "pr commit 2" }]);

  // Release gate
  release1.resolve();

  const res1 = await pendingReq1;
  assert.equal(res1.status, 409, "post-check catches rebuild and answers 409");
  const body1 = await json<{ code: string; snapshotId: string }>(res1);
  assert.equal(body1.code, "snapshot-changed");
  assert.notEqual(body1.snapshotId, initialSnapshot);
  restore1();

  // Case 2: Gated handler throws after rebuild
  const currentSnapshot2 = body1.snapshotId;
  const reached2 = Promise.withResolvers<void>();
  const release2 = Promise.withResolvers<void>();
  let interceptVerify2 = true;
  const restore2 = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (args, options) => {
      if (interceptVerify2 && args.includes("--verify")) {
        interceptVerify2 = false;
        reached2.resolve();
        const child = base.spawn(args, options);
        const origOn = child.on.bind(child);
        child.on = (event: string, listener: (...args: unknown[]) => void) => {
          if (event === "close" || event === "exit") {
            return origOn(event, () => {
              void release2.promise.then(() => {
                // Emit non-zero exit code to trigger throw
                listener(1, null);
              });
            });
          }
          return origOn(event, listener);
        };
        return child;
      }
      return base.spawn(args, options);
    },
  }));
  t.after(restore2);

  const pendingReq2 = fetch(
    `${prServer.pr}/commit/next?snapshot=${currentSnapshot2}&oid=${c2.oid}`,
  );
  await reached2.promise;

  // Rebuild again while handler is blocked
  const c3 = commitFile(repoDir, "file.txt", "change 3\n", "pr commit 3");
  await prServer.refresh(c3.oid, [{ oid: c3.oid, headline: "pr commit 3" }]);

  // Release gate to let child fail and throw
  release2.resolve();

  const res2 = await pendingReq2;
  assert.equal(res2.status, 409, "post-check on throwing handler answers 409 instead of error");
  const body2 = await json<{ code: string; snapshotId: string }>(res2);
  assert.equal(body2.code, "snapshot-changed");
  assert.notEqual(body2.snapshotId, currentSnapshot2);
  restore2();
});

void test("GET line-history with an old snapshot answers 409 before headers; GET raw with an old snapshot answers 409, also when the rebuild happens between read and write", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
  });

  const sessionRes = await fetch(`${prServer.pr}/session`);
  const sessionData = await json<{ snapshotId: string }>(sessionRes);
  const currentSnapshot = sessionData.snapshotId;
  const oldSnapshot = "old-snapshot-outdated";

  // GET line-history with old snapshot
  const lineHistoryRes = await fetch(
    `${prServer.pr}/line-history?snapshot=${oldSnapshot}&path=file.txt&rev=${headOid}`,
  );
  assert.equal(lineHistoryRes.status, 409, "line-history answers 409 before headers");
  assert.ok(lineHistoryRes.headers.get("content-type")?.includes("application/json"));
  const lineHistoryBody = await json<{ code: string; snapshotId: string }>(lineHistoryRes);
  assert.equal(lineHistoryBody.code, "snapshot-changed");
  assert.equal(lineHistoryBody.snapshotId, currentSnapshot);

  // GET raw with old snapshot
  const rawRes = await fetch(
    `${prServer.pr}/raw?snapshot=${oldSnapshot}&path=file.txt&rev=${headOid}`,
  );
  assert.equal(rawRes.status, 409, "GET raw answers 409");
  const rawBody = await json<{ code: string; snapshotId: string }>(rawRes);
  assert.equal(rawBody.code, "snapshot-changed");
  assert.equal(rawBody.snapshotId, currentSnapshot);

  // GET raw when rebuild happens between read and write
  const reachedRaw = Promise.withResolvers<void>();
  const releaseRaw = Promise.withResolvers<void>();
  let interceptCatFile = true;
  const restoreRaw = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (args, options) => {
      if (interceptCatFile && args.includes("cat-file") && args.includes("-p")) {
        interceptCatFile = false;
        const child = base.spawn(args, options);
        reachedRaw.resolve();
        const origOn = child.on.bind(child);
        child.on = (event: string, listener: (...args: unknown[]) => void) => {
          if (event === "close" || event === "exit") {
            return origOn(event, (...eventArgs: unknown[]) => {
              void releaseRaw.promise.then(() => listener(...eventArgs));
            });
          }
          return origOn(event, listener);
        };
        return child;
      }
      return base.spawn(args, options);
    },
  }));
  t.after(restoreRaw);

  const pendingRaw = fetch(
    `${prServer.pr}/raw?snapshot=${currentSnapshot}&path=file.txt&rev=${headOid}`,
  );
  await reachedRaw.promise;

  // Rebuild the session between read and write
  const c2 = commitFile(repoDir, "file.txt", "change 2\n", "pr commit 2");
  await prServer.refresh(c2.oid, [{ oid: c2.oid, headline: "pr commit 2" }]);

  // Release gate
  releaseRaw.resolve();

  const rawPostCheckRes = await pendingRaw;
  assert.equal(
    rawPostCheckRes.status,
    409,
    "GET raw post-check answers 409 when rebuild happened between read and write",
  );
  const rawPostCheckBody = await json<{ code: string; snapshotId: string }>(rawPostCheckRes);
  assert.equal(rawPostCheckBody.code, "snapshot-changed");
  assert.notEqual(rawPostCheckBody.snapshotId, currentSnapshot);
  restoreRaw();
});

void test("requests without the snapshot parameter are served as before, same families", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
  });

  // diff
  const diffRes = await fetch(`${prServer.pr}/diff?path=file.txt`);
  assert.equal(diffRes.status, 200);

  // bulk diff
  const bulkDiffRes = await postJson(`${prServer.pr}/diff/bulk`, {
    paths: ["file.txt"],
  });
  assert.equal(bulkDiffRes.status, 200);

  // notes
  const notesRes = await fetch(`${prServer.pr}/notes`);
  assert.equal(notesRes.status, 200);

  // commit/next
  const commitNextRes = await fetch(`${prServer.pr}/commit/next?oid=${headOid}`);
  assert.equal(commitNextRes.status, 200);

  // commit-checks
  const commitChecksRes = await fetch(`${prServer.pr}/commit-checks`);
  assert.equal(commitChecksRes.status, 200);
});

void test("a mutation response's snapshotId is the producing session's: replace the session between request admission and response computation; the response carries the new session's id", async (t) => {
  const { repoDir, baseOid, headOid } = setupTestRepo(t);
  const account = fakeAccount();
  const scope = createDisposerScope();
  const scopeDeps = createScopeDeps({ account, scope });
  const dummyState: ReviewState = { collapsed: [], notes: [], marks: [], acks: [], names: [] };
  const ledger = testLedger(dummyState);

  const sessionA: Session = {
    snapshotId: "snapshot-A",
    repo: "octo/smoke",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: [{ oid: headOid, messageHeadline: "c1" }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: baseOid,
    head: headOid,
    state: dummyState,
    ledger,
    dir: repoDir,
    owner: { scope, account },
    account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      account,
      scope,
      scopeDeps,
    },
  };
  ledger.attach(sessionA);

  const c2 = commitFile(repoDir, "file.txt", "change 2\n", "pr commit 2");
  const sessionB: Session = {
    snapshotId: "snapshot-B",
    repo: "octo/smoke",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "pr_1",
      number: 1,
      commits: [{ oid: c2.oid, messageHeadline: "c2" }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    base: baseOid,
    head: c2.oid,
    state: dummyState,
    ledger,
    dir: repoDir,
    owner: { scope, account },
    account,
    deps: {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      account,
      scope,
      scopeDeps,
    },
  };

  // Replace session on ledger before the write's response is answered
  ledger.replace(sessionB);

  const write: ReviewWrite = {
    scope: "head",
    changes: [],
    files: [{ path: "file.txt", reviewed: true }],
    mode: "shown",
  };

  const { response } = await applyReviewWrite(sessionA, write);
  assert.equal(
    response.snapshotId,
    "snapshot-B",
    "mutation response carries producing session's snapshotId",
  );
});

void test("Refresh emits snapshot-changed", async (t) => {
  const { repoDir, baseOid, headOid, commits } = setupTestRepo(t);
  const prServer = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
  });

  const sse = await openEvents(prServer.pr.replace(/\/api\/pr\/.*$/, ""));
  t.after(() => sse.close());

  const c2 = commitFile(repoDir, "file.txt", "change 2\n", "pr commit 2");
  await prServer.refresh(c2.oid, [{ oid: c2.oid, headline: "pr commit 2" }]);

  const event = await waitForEvent(sse.events, "snapshot-changed");
  assert.ok(event, "received snapshot-changed event");
  assert.ok(isRecord(event.data));
  assert.equal(
    event.data.locator,
    builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }),
  );
  assert.ok(
    typeof event.data.snapshotId === "string" && event.data.snapshotId.length > 0,
    "event carries snapshotId",
  );
});

void test("undo response carries producing session's snapshotId after a concurrent rebuild", async (t) => {
  const cfg = setupTestRepo(t);
  const server = await startPrServer(t, cfg);
  await fetch(`${server.pr}/session`);
  const { sessionsOf } = await import("../src/server.ts");
  const { undoReviewWrite } = await import("../src/reviewWrites.ts");
  const old = sessionsOf(server.server)!.peek(server.ref)!;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const orig = old.ledger.read.bind(old.ledger);
  let first = true;
  old.ledger.read = async <T>(fn: (s: Session) => Promise<T>) => {
    if (first) {
      first = false;
      reached.resolve();
      await release.promise;
    }
    return orig(fn);
  };
  const pending = undoReviewWrite(old, undefined, "shown");
  await reached.promise;
  const c2 = commitFile(cfg.repoDir, "file.txt", "after rebuild\n", "new head");
  await server.refresh(c2.oid, [{ oid: c2.oid, headline: "new head" }]);
  const current = sessionsOf(server.server)!.peek(server.ref)!;
  assert.notEqual(current.snapshotId, old.snapshotId);
  release.resolve();
  const outcome = await pending;
  assert.equal(
    outcome.snapshotId,
    current.snapshotId,
    "undo response carries producing session's snapshotId",
  );
});

void test("endpoint-level responses carry snapshotId for reviewed, reviewed/bulk, undo, and notes POST/PATCH/DELETE", async (t) => {
  const cfg = setupTestRepo(t);
  const server = await startPrServer(t, cfg);
  const sessionRes = await fetch(`${server.pr}/session`);
  const sessionData = await json<SessionPayload>(sessionRes);
  const expectedSnapshotId = sessionData.snapshotId;

  // 1. POST /reviewed
  const reviewedRes = await postJson(`${server.pr}/reviewed`, {
    path: "file.txt",
    reviewed: true,
    commit: cfg.headOid,
    expectedHead: cfg.headOid,
  });
  assert.equal(reviewedRes.status, 200);
  const reviewedBody = await json<{ snapshotId?: string }>(reviewedRes);
  assert.equal(
    reviewedBody.snapshotId,
    expectedSnapshotId,
    "POST /reviewed response carries snapshotId",
  );

  // 2. POST /reviewed/bulk
  const bulkRes = await postJson(`${server.pr}/reviewed/bulk`, {
    paths: ["file.txt"],
    reviewed: false,
    commit: cfg.headOid,
    expectedHead: cfg.headOid,
  });
  assert.equal(bulkRes.status, 200);
  const bulkBody = await json<{ snapshotId?: string }>(bulkRes);
  assert.equal(
    bulkBody.snapshotId,
    expectedSnapshotId,
    "POST /reviewed/bulk response carries snapshotId",
  );

  // 3. POST /review/undo
  const undoRes = await postJson(`${server.pr}/review/undo`, {});
  assert.equal(undoRes.status, 200);
  const undoBody = await json<{ snapshotId?: string }>(undoRes);
  assert.equal(
    undoBody.snapshotId,
    expectedSnapshotId,
    "POST /review/undo response carries snapshotId",
  );

  // 4. POST /notes
  const blobSha = sessionData.headFiles[0]?.blob;
  assert.ok(blobSha, "head file blob present");
  const createNoteRes = await postJson(`${server.pr}/notes`, {
    blobSha,
    line: 1,
    side: "RIGHT",
    name: "note-1",
    note: "a note",
  });
  assert.equal(createNoteRes.status, 200);
  const createNoteBody = await json<{ snapshotId?: string; notes: { id: string }[] }>(
    createNoteRes,
  );
  assert.equal(
    createNoteBody.snapshotId,
    expectedSnapshotId,
    "POST /notes response carries snapshotId",
  );
  const noteId = createNoteBody.notes[0]?.id;
  assert.ok(noteId, "note created");

  // 5. PATCH /notes/:id
  const patchNoteRes = await fetch(`${server.pr}/notes/${encodeURIComponent(noteId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ note: "updated note" }),
  });
  assert.equal(patchNoteRes.status, 200);
  const patchNoteBody = await json<{ snapshotId?: string }>(patchNoteRes);
  assert.equal(
    patchNoteBody.snapshotId,
    expectedSnapshotId,
    "PATCH /notes/:id response carries snapshotId",
  );

  // 6. DELETE /notes/:id
  const deleteNoteRes = await fetch(`${server.pr}/notes/${encodeURIComponent(noteId)}`, {
    method: "DELETE",
  });
  assert.equal(deleteNoteRes.status, 200);
  const deleteNoteBody = await json<{ snapshotId?: string }>(deleteNoteRes);
  assert.equal(
    deleteNoteBody.snapshotId,
    expectedSnapshotId,
    "DELETE /notes/:id response carries snapshotId",
  );
});

void test("disappeared entry triggers 409 snapshot-changed post-check identically on success and error paths", async (t) => {
  const cfg = setupTestRepo(t);
  const server = await startPrServer(t, cfg);
  const sessionRes = await fetch(`${server.pr}/session`);
  const sessionData = await json<{ snapshotId: string }>(sessionRes);
  const snapshotId = sessionData.snapshotId;
  const { sessionsOf } = await import("../src/server.ts");
  const manager = sessionsOf(server.server)!;

  // Case 1: Handler throws after entry removed
  const entry1 = manager.peekEntry(server.ref)!;
  const reached1 = Promise.withResolvers<void>();
  const release1 = Promise.withResolvers<void>();
  entry1.commitViews = async () => {
    reached1.resolve();
    await release1.promise;
    throw new Error("handler failed after entry dropped");
  };
  const pendingThrow = fetch(`${server.pr}/notes?snapshot=${snapshotId}`);
  await reached1.promise;
  manager.drop(server.ref);
  release1.resolve();
  const resThrow = await pendingThrow;
  assert.equal(resThrow.status, 409, "throwing handler answers 409 when entry disappeared");
  const bodyThrow = await json<{ code: string }>(resThrow);
  assert.equal(bodyThrow.code, "snapshot-changed");

  // Case 2: Handler succeeds after entry removed (re-open so we have an entry)
  server.answerOpen();
  const entry2 = await manager.open(server.ref, boundOf(server.server, server.ref));
  const reached2 = Promise.withResolvers<void>();
  const release2 = Promise.withResolvers<void>();
  const origCommitViews = entry2.commitViews.bind(entry2);
  entry2.commitViews = async (m) => {
    reached2.resolve();
    await release2.promise;
    return origCommitViews(m);
  };
  const pendingSuccess = fetch(`${server.pr}/notes?snapshot=${entry2.session.snapshotId}`);
  await reached2.promise;
  manager.drop(server.ref);
  release2.resolve();
  const resSuccess = await pendingSuccess;
  assert.equal(resSuccess.status, 409, "successful handler answers 409 when entry disappeared");
  const bodySuccess = await json<{ code: string }>(resSuccess);
  assert.equal(bodySuccess.code, "snapshot-changed");
});
