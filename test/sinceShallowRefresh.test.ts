// oxlint-disable typescript/no-unsafe-type-assertion
// oxlint-disable typescript/no-unnecessary-type-assertion
// Design 2026-09-24 §5: a shallow clone's since baselines are provisional
// (approximate/shallow) until its history completes; then they re-resolve
// and the client is told.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { buildSinceScenarios, sessionFor } from "./helpers/sinceScenarios.ts";

import { shallowP2 } from "./helpers/shallowP2.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fullBareClone, makeScratchRemote, prJson } from "./helpers/scratchRemote.ts";
import { ensureScope, resolutionOf, resolvedScope } from "../src/scopeResolver.ts";

import { resolveShallowScopes } from "../src/reconcileScopes.ts";
import { startServer } from "../src/server.ts";
import { defaultConnectivity, resetForTests as resetConnectivity } from "../src/connectivity.ts";
import { commitShapes, warmMergeCommits } from "../src/review.ts";
import type { Deepener } from "../src/deepen.ts";
import { prApiPath, type ScopeBaselineChangedEvent } from "@purr/api-types";
import type { PrEventOf } from "../src/events.ts";
import { builtLocator } from "./helpers/builtKeys.ts";

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();

void test("completing a clone's history re-resolves its shallow baselines and publishes the change", async (t) => {
  const origin = tmpDir(t, "purr-shallow-refresh-origin-");
  const s2 = buildSinceScenarios(origin)[1]!;
  sh(origin, "git config uploadpack.allowAnySHA1InWant true");
  const clones = tmpDir(t, "purr-shallow-refresh-");
  sh(clones, `git clone -q --no-local --depth=2 --branch s2 ${origin} c`);
  const clone = join(clones, "c");
  sh(clone, `git fetch -q --depth=1 origin ${s2.reviewed}`);
  const session = sessionFor(clone, s2, [s2.reviewed]);
  const before = await ensureScope(session, { kind: "since", oid: s2.reviewed });
  assert.equal(before.reason, "shallow");

  sh(clone, "git fetch -q --unshallow origin");
  const events: PrEventOf<ScopeBaselineChangedEvent>[] = [];
  await resolveShallowScopes([session], clone, (event) => events.push(event));

  const after = await resolvedScope(session, `since:${s2.reviewed}`);
  assert.equal(after?.baseline, "replayed");
  assert.deepEqual(events, [
    {
      owner: "o",
      repo: "r",
      number: 1,
      scope: `since:${s2.reviewed}`,
      from: after.left,
      resolution: resolutionOf(after),
    },
  ]);
  assert.equal(session.lastReview, undefined, "no lastReview to refresh in this fixture");
});

void test("completing a clone's history re-resolves its shallow PR-relative baselines and publishes the change", async (t) => {
  const { clone, p2, session } = shallowP2(t);

  // ensure PR relative for the range and the merge commit
  const beforeMerge = await ensureScope(session, {
    kind: "commit",
    oid: p2.merge,
  });
  assert.equal(beforeMerge.reason, "shallow");
  const beforeRange = await ensureScope(session, {
    kind: "range",
    from: p2.change2,
    to: p2.change3,
  });
  assert.equal(beforeRange.reason, "shallow");

  await warmMergeCommits(session);
  const mergeShapeBefore = (await commitShapes(session)).find((c) => c.oid === p2.merge);
  assert.equal(mergeShapeBefore?.baseline, "approximate"); // from "shallow" baseline

  sh(clone, "git fetch -q --unshallow origin");
  const events: PrEventOf<ScopeBaselineChangedEvent>[] = [];
  await resolveShallowScopes([session], clone, (event) => events.push(event));

  const afterMerge = await resolvedScope(session, p2.merge);
  assert.equal(afterMerge?.baseline, "replayed");
  const afterRange = await resolvedScope(session, `${p2.change2}..${p2.change3}`);
  assert.equal(afterRange?.baseline, "replayed");

  assert.equal(events.length, 2);
  const rangeEvent = events.find((e) => e.scope === `${p2.change2}..${p2.change3}`);
  assert.ok(rangeEvent);
  assert.equal(rangeEvent.from, afterRange.left);

  const mergeEvent = events.find((e) => e.scope === p2.merge);
  assert.ok(mergeEvent);
  assert.equal(mergeEvent.from, afterMerge.left);

  const mergeShapeAfter = (await commitShapes(session)).find((c) => c.oid === p2.merge);
  assert.equal(mergeShapeAfter?.baseline, "replayed"); // because it's replayed cleanly
});

/** A `Deepener` whose only working method is `onComplete` — nothing else in
 * this test's flow should ever call the real deepening machinery. */
const notImplemented = (): never => {
  throw new Error("not used in this test");
};

/** A server on a clone that is depth-limited in name only (a `shallow` file
 * over full history), with the deepener's completion hook in hand. */
const startShallowServer = async (t: TestContext) => {
  const root = tmpDir(t, "purr-shallow-refresh-server-");
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 5, prCommits: 3 });
  const clone = fullBareClone(fixture, join(root, "clone"));
  // Fakes the clone as depth-limited without actually truncating any
  // history: `git rev-parse --is-shallow-repository` reads only this
  // file's presence (verified against real git), so `reviewed` stays
  // reachable and `resolveSince`'s candidates are exactly what a real
  // build would report.
  writeFileSync(join(clone, "shallow"), `${fixture.rootOid}\n`);

  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  writeStateFile(stateDir, `${fixture.owner}/${fixture.repo}`, fixture.number, {
    approved: {},
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: clone,
  });
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const gh = fakeGitHub(t, { defaultDeny: true, connectivity: defaultConnectivity });
  gh.respondWhen("PurrPullRequest", prJson(fixture));
  gh.respondWhen(
    "compare/",
    JSON.stringify({ merge_base_commit: { sha: fixture.mergeBase }, files: [] }),
  );

  // A holder object, not a bare `let`: TS's control-flow narrowing tracks a
  // captured local by its last VISIBLE assignment in this function's own
  // control flow, which never includes the write `onComplete`'s callback
  // makes deep inside `startServer` — so a plain `let` narrows to `never`
  // at every read below. A property read isn't narrowed the same way.
  const hook: { onComplete: ((dir: string) => void) | null } = { onComplete: null };
  const fakeDeepener: Deepener = {
    ensure: notImplemented,
    state: notImplemented,
    cancel: notImplemented,
    activeDirs: () => new Set(),
    finishing: () => false,
    stopAll: () => {},
    release: () => {},
    onComplete: (listener) => {
      hook.onComplete = listener;
      return () => {
        hook.onComplete = null;
      };
    },
  };

  const server: Server = await startServer({
    initial: { owner: fixture.owner, repo: fixture.repo, number: fixture.number },
    port: 0,
    open: false,
    deepen: fakeDeepener,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  assert.ok(
    hook.onComplete,
    "startServer must subscribe via deepen.onComplete when a Deepener is given",
  );

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  const base = `http://127.0.0.1:${address.port}`;
  return { fixture, clone, hook, base };
};

void test("a rejecting re-resolution during onComplete never becomes an unhandled rejection", async (t) => {
  const { fixture, clone, hook, base } = await startShallowServer(t);
  const reviewed = fixture.prCommits[0]!;

  // Populate the session's since-cache with a "shallow" resolution the same
  // way any request does: `ensureScopesForRequest` runs before every PR route.
  const seeded = await fetch(
    `${base}${prApiPath({ locator: builtLocator("github.com", fixture) })}/session?since=${reviewed}`,
  );
  assert.equal(seeded.status, 200, await seeded.text());

  // Corrupt the clone so the re-resolution inside `resolveShallowScopes`
  // genuinely throws (a real git failure), not a contrived stub.
  rmSync(clone, { recursive: true, force: true });

  const unhandled: unknown[] = [];
  const onUnhandledRejection = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandledRejection);
  t.after(() => {
    process.removeListener("unhandledRejection", onUnhandledRejection);
  });

  hook.onComplete?.(clone);
  // Gives the fire-and-forget re-resolution — and Node's unhandled-rejection
  // detection, which only fires after a microtask turn — room to surface.
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.deepEqual(unhandled, [], "the rejection must be caught by server.ts, never unhandled");
});

void test("a completed history updates the merge commit rows the session serves", async (t) => {
  const { fixture, clone, hook, base } = await startShallowServer(t);
  const url = `${base}${prApiPath({ locator: builtLocator("github.com", fixture) })}/session`;
  const mergeRow = async () => {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      commits: { oid: string; parents: string[]; baseline: string; baselineReason?: string }[];
    };
    const row = body.commits.find((c) => c.parents.length === 2);
    assert.ok(row, "the fixture's last PR commit is a merge");
    return row;
  };
  assert.equal((await mergeRow()).baselineReason, "shallow");

  rmSync(join(clone, "shallow"));
  hook.onComplete?.(clone);
  let row = await mergeRow();
  for (let i = 0; i < 50 && row.baseline !== "replayed"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    row = await mergeRow();
  }
  assert.equal(row.baseline, "replayed");
});
