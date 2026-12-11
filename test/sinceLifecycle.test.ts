// The since resolver's lifecycle through the real routes (design 2026-09-24
// §5, §7, §9): a session the history-completion notification missed, a
// session restored from the disk cache, revisions a since view introduces
// after the session payload was fetched, and baseline objects git gc pruned.
//
// Every test restores its session from a hand-written disk-cache snapshot,
// so no route calls gh (`defaultDeny`) and the snapshot's since entry can say
// exactly what an earlier run left behind.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import type {
  BlobLinesPayload,
  LastReviewPayload,
  RangeViewPayload,
  SessionPayload,
  ScopeBaselineChangedEvent,
} from "@purr/api-types";
import { prApiPath } from "@purr/api-types";

import { tmpDir } from "./helpers/tmp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import {
  flatPrJson,
  fullBareClone,
  makeScratchRemote,
  scratchGit,
  type ScratchRemote,
} from "./helpers/scratchRemote.ts";
import { startServer } from "../src/server.ts";
import { changeDisplay, EventBroker, type PrEventOf } from "../src/events.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import {
  defaultConnectivity,
  isOnline,
  reportGitHubFailure,
  resetForTests as resetConnectivity,
} from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import type { Deepener } from "../src/deepen.ts";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses, mirroring the client's `api<T>`
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const notImplemented = (): never => {
  throw new Error("not used in this test");
};

interface Fixture {
  fixture: ScratchRemote;
  clone: string;
  /** R: the viewer's reviewed commit — the PR's first commit, forked before `main` moved. */
  reviewed: string;
  /** Another reviewer's review commit, force-pushed away: in the clone, on no ref, not a PR commit. */
  otherReview: string;
  api: string;
  published: PrEventOf<ScopeBaselineChangedEvent>[];
  complete: (dir: string) => void;
}

/**
 * A restored session on a complete bare clone. `lastReview` is what the
 * snapshot on disk says; `shallowMarker` fakes a depth-limited clone the way
 * `test/sinceShallowRefresh.test.ts` does (git reads only the file's presence).
 */
const restoredServer = async (
  t: TestContext,
  {
    lastReview,
    shallowMarker = false,
  }: { lastReview?: Partial<LastReviewPayload>; shallowMarker?: boolean },
): Promise<Fixture> => {
  const root = tmpDir(t, "purr-since-lifecycle-");
  const fixture = makeScratchRemote(join(root, "remote"), { baseCommits: 5, prCommits: 3 });
  // Another reviewer reviewed a commit that was later force-pushed away.
  scratchGit(fixture.workDir, "checkout", "-q", "-b", "other", fixture.forkOid);
  writeFileSync(join(fixture.workDir, "p.txt"), "the other reviewer's version\n");
  scratchGit(fixture.workDir, "add", "-A");
  scratchGit(fixture.workDir, "commit", "-qm", "force-pushed away");
  const otherReview = scratchGit(fixture.workDir, "rev-parse", "HEAD");
  scratchGit(fixture.workDir, "push", "-q", "origin", `${otherReview}:refs/heads/gone`);
  scratchGit(fixture.workDir, "checkout", "-q", "pr");
  const clone = fullBareClone(fixture, join(root, "clone"));
  scratchGit(clone, "update-ref", "-d", "refs/heads/gone");
  if (shallowMarker) writeFileSync(join(clone, "shallow"), `${fixture.rootOid}\n`);

  const reviewed = fixture.prCommits[0]!;
  const cacheDir = join(root, "cache");
  const stateDir = join(root, "state");
  mkdirSync(join(cacheDir, "sessions"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeStateFile(stateDir, `${fixture.owner}/${fixture.repo}`, fixture.number, {
    approved: {},
    collapsed: [],
    notes: [],
    marks: [],
    repoPath: clone,
  });
  const snapshot: LastReviewPayload = {
    anchor: "anchor-snapshot",
    reviewedOid: reviewed,
    reviewedShort: reviewed.slice(0, 7),
    submittedAt: "2026-01-02T00:00:00Z",
    state: "COMMENTED",
    status: "changes",
    baseline: "approximate",
    baselineReason: "shallow",
    baseChanged: false,
    ...lastReview,
  };
  writeFileSync(
    join(cacheDir, "sessions", `${fixture.owner}__${fixture.repo}__${fixture.number}.json`),
    // A version-2 (single-file) cache, read through the v2 migration.
    JSON.stringify({
      version: 2,
      repo: `${fixture.owner}/${fixture.repo}`,
      head: fixture.headOid,
      base: fixture.trueMergeBase,
      dir: clone,
      pr: JSON.parse(flatPrJson(fixture)),
      clone: { managed: false, history: "full" },
      viewerLogin: "octocat",
      lastReview: snapshot,
      reviewCommits: [reviewed, otherReview],
    }),
  );
  const previous = { cache: process.env.PURR_CACHE_DIR, state: process.env.PURR_STATE_DIR };
  process.env.PURR_CACHE_DIR = cacheDir;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_CACHE_DIR = previous.cache;
    process.env.PURR_STATE_DIR = previous.state;
    resetConnectivity();
  });
  const gh = fakeGitHub(t, { defaultDeny: true, connectivity: defaultConnectivity });

  const hook: { onComplete: ((dir: string) => void) | null } = { onComplete: null };
  const deepen: Deepener = {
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
  const published: PrEventOf<ScopeBaselineChangedEvent>[] = [];
  const eventBroker = new EventBroker({ host: "github.com" });
  eventBroker.publishScopeBaselineChanged = (change, event) => {
    published.push({ ...event, ...changeDisplay(change) });
  };
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    sessionCache: true,
    deepen,
    eventBroker,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  return {
    fixture,
    clone,
    reviewed,
    otherReview,
    api: `http://127.0.0.1:${address.port}${prApiPath({ locator: builtLocator("github.com", fixture) })}`,
    published,
    complete: (dir) => hook.onComplete?.(dir),
  };
};

const get = async <T>(url: string): Promise<T> => {
  const response = await fetch(url);
  assert.equal(response.status, 200, `${url}: ${await response.clone().text()}`);
  return json<T>(response);
};

/** Announcements in a fixed order, for comparing them as a set. */
const byScope = (a: { scope: string }, b: { scope: string }): number =>
  a.scope.localeCompare(b.scope);

void test("a session the completion notification could not fix reconciles on its next request", async (t) => {
  const f = await restoredServer(t, { shallowMarker: true });
  const before = await get<RangeViewPayload>(`${f.api}/range?since=${f.reviewed}`);
  assert.equal(before.baseline, "approximate", "a depth-limited clone never replays");

  // The one notification lands while this session's baseline still reads the
  // clone as depth-limited — the same outcome as a session that was still
  // opening when it fired: nothing the handler can fix.
  f.complete(f.clone);
  await new Promise((resolve) => setTimeout(resolve, 50));
  rmSync(join(f.clone, "shallow"));

  const session = await get<SessionPayload>(`${f.api}/session`);
  assert.equal(session.lastReview?.baseline, "replayed", "the since entry follows the clone");
  const after = await get<RangeViewPayload>(`${f.api}/range?since=${f.reviewed}`);
  assert.equal(after.baseline, "replayed");
  // The PR's last commit merges an advanced main: a depth-limited clone could
  // not replay it either, so it re-resolves with the since entry, and each
  // announces its own new resolution once. The PR's other commits are
  // ordinary: they never read as approximate, so nothing re-resolves them.
  const merge = session.commits.find((commit) => commit.oid === f.fixture.prCommits.at(-1));
  assert.ok(merge);
  assert.equal(merge.baseline, "replayed", "the merge commit follows the clone too");
  const pr = { owner: f.fixture.owner, repo: f.fixture.repo, number: f.fixture.number };
  // Two independent announcements: their order is whichever scope the open
  // happened to resolve first, so they are compared as a set.
  assert.deepEqual(
    f.published.toSorted(byScope),
    [
      { ...pr, scope: merge.oid, from: merge.left, resolution: merge.resolution },
      { ...pr, scope: `since:${f.reviewed}`, from: after.from, resolution: after.resolution },
    ].toSorted(byScope),
  );
});

void test("a restored session rebuilds its since entry from the resolver, not the disk snapshot", async (t) => {
  // The snapshot was saved while the clone was still shallow; history has
  // completed since (a restart after completion).
  const f = await restoredServer(t, {});
  const session = await get<SessionPayload>(`${f.api}/session`);
  assert.equal(session.lastReview?.baseline, "replayed");
  assert.equal(session.lastReview?.baselineReason, undefined);
  const range = await get<RangeViewPayload>(`${f.api}/range?since=${f.reviewed}`);
  assert.equal(range.baseline, session.lastReview?.baseline, "rail and view agree");
  assert.ok(session.sinceRevs.includes(f.reviewed) && session.sinceRevs.includes(range.from));
});

void test("a since view returns the revisions its resolution introduced (offline, restored session)", async (t) => {
  const f = await restoredServer(t, {
    lastReview: { baseline: "replayed", baselineReason: undefined },
  });
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  assert.equal(isOnline(), false);
  const session = await get<SessionPayload>(`${f.api}/session`);
  assert.ok(!session.sinceRevs.includes(f.otherReview), "nobody resolved the other link yet");
  const range = await get<RangeViewPayload>(`${f.api}/range?since=${f.otherReview}`);
  assert.ok(range.sinceRevs?.includes(f.otherReview), "R rides along with its view");
  assert.ok(range.sinceRevs?.includes(range.from), "and so does T");
  assert.ok(range.sinceRevs?.includes(f.reviewed), "the whole resolved set, not just this one");
});

void test("revision-only reads regenerate a pruned baseline tree instead of reading it as absent", async (t) => {
  const f = await restoredServer(t, {
    lastReview: { baseline: "replayed", baselineReason: undefined },
  });
  const range = await get<RangeViewPayload>(`${f.api}/range?since=${f.reviewed}`);
  assert.equal(range.baseline, "replayed");
  const tree = range.from;
  rmSync(join(f.clone, "objects", tree.slice(0, 2), tree.slice(2)));

  const lines = await get<BlobLinesPayload>(`${f.api}/lines?rev=${tree}&path=p.txt&from=1&to=5`);
  assert.deepEqual(lines.lines, ["pr 1"], "T regenerated, read as the file it holds");

  rmSync(join(f.clone, "objects", tree.slice(0, 2), tree.slice(2)));
  const raw = await fetch(`${f.api}/raw?rev=${tree}&path=p.txt`);
  assert.equal(raw.status, 200);
  assert.equal(await raw.text(), "pr 1\n");
});
