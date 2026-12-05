// Golden values for every per-PR key and path the server builds. The key formats have one
// owner (src/providers/github/prKeys.ts, src/prFiles.ts); these strings are what an install
// already has on disk and what clients already compare on the wire, so a change to the owner
// that moves any of them fails here. The values are recorded, not derived: never regenerate
// them to make a change pass.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import * as state from "../src/state.ts";
import { sessionCacheFile, sessionViewerFile } from "../src/sessionCache.ts";
import { owedFileFor } from "../src/viewedSync.ts";
import { loadOutbox, saveOutbox, type Outbox } from "../src/outbox.ts";
import { createMergeOpStore, prKeyOf, refOfPrKey } from "../src/mergeOps.ts";
import { refKey } from "../src/processStamps.ts";
import { mergeRecentPrs } from "../src/sessions.ts";
import { mentionCacheKey, pendingReviewLockKey } from "../src/server.ts";
import { ledgerKey } from "../src/ledger.ts";
import { prKey as uiPrKey } from "../src/uiState.ts";
import { legacyKey, legacyKeyAsGiven, refFromLegacyKey } from "../src/providers/github/prKeys.ts";
import * as prFiles from "../src/prFiles.ts";
import { tmpDir } from "./helpers/tmp.ts";

interface Golden {
  host: string;
  ref: { owner: string; repo: string; number: number };
  /** Relative to the state directory. */
  state: string;
  lock: string;
  owner: string;
  viewed: string;
  /** Relative to the cache directory. */
  sessionCache: string;
  viewer: string;
  /** Names inside the directory the caller gives. */
  outbox: string;
  mergeOpDir: string;
  /** In-memory, disk and wire keys. */
  refKey: string;
  ledgerKey: string;
  uiKey: string;
  mergeOpKey: string;
}

const VIEWER_ID = "U_kgDOAbc=";

const GOLDEN: readonly Golden[] = [
  {
    host: "github.com",
    ref: { owner: "Octo-Cat", repo: "Smoke.Test_1", number: 42 },
    state: "octo-cat__smoke.test_1__42.json",
    lock: "octo-cat__smoke.test_1__42.lock",
    owner: "octo-cat__smoke.test_1__42.owner.json",
    viewed: "octo-cat__smoke.test_1__42.viewed.json",
    sessionCache: "sessions/octo-cat__smoke.test_1__42.json",
    viewer: "sessions/octo-cat__smoke.test_1__42.viewer.VV9rZ0RPQWJjPQ.json",
    outbox: "octo-cat__smoke.test_1__42.outbox.json",
    mergeOpDir: "Octo-Cat__Smoke.Test_1__42",
    refKey: "octo-cat/smoke.test_1#42",
    ledgerKey: "octo-cat/smoke.test_1#42",
    uiKey: "octo-cat/smoke.test_1#42",
    mergeOpKey: "Octo-Cat/Smoke.Test_1#42",
  },
  {
    host: "github.com",
    ref: { owner: "mona_octo", repo: "dot.files", number: 7 },
    state: "mona_octo__dot.files__7.json",
    lock: "mona_octo__dot.files__7.lock",
    owner: "mona_octo__dot.files__7.owner.json",
    viewed: "mona_octo__dot.files__7.viewed.json",
    sessionCache: "sessions/mona_octo__dot.files__7.json",
    viewer: "sessions/mona_octo__dot.files__7.viewer.VV9rZ0RPQWJjPQ.json",
    outbox: "mona_octo__dot.files__7.outbox.json",
    mergeOpDir: "mona_octo__dot.files__7",
    refKey: "mona_octo/dot.files#7",
    ledgerKey: "mona_octo/dot.files#7",
    uiKey: "mona_octo/dot.files#7",
    mergeOpKey: "mona_octo/dot.files#7",
  },
  {
    host: "GHE.Faux-Org.Example",
    ref: { owner: "Faux-Org", repo: "wid__gets", number: 1234 },
    state: "ghe.faux-org.example/faux-org__wid__gets__1234.json",
    lock: "ghe.faux-org.example/faux-org__wid__gets__1234.lock",
    owner: "ghe.faux-org.example/faux-org__wid__gets__1234.owner.json",
    viewed: "ghe.faux-org.example/faux-org__wid__gets__1234.viewed.json",
    sessionCache: "ghe.faux-org.example/sessions/faux-org__wid__gets__1234.json",
    viewer: "ghe.faux-org.example/sessions/faux-org__wid__gets__1234.viewer.VV9rZ0RPQWJjPQ.json",
    outbox: "faux-org__wid__gets__1234.outbox.json",
    mergeOpDir: "Faux-Org__wid__gets__1234",
    refKey: "faux-org/wid__gets#1234",
    ledgerKey: "faux-org/wid__gets#1234",
    uiKey: "faux-org/wid__gets#1234",
    mergeOpKey: "Faux-Org/wid__gets#1234",
  },
  {
    host: "github.com",
    ref: { owner: "octo", repo: "smoke", number: 1 },
    state: "octo__smoke__1.json",
    lock: "octo__smoke__1.lock",
    owner: "octo__smoke__1.owner.json",
    viewed: "octo__smoke__1.viewed.json",
    sessionCache: "sessions/octo__smoke__1.json",
    viewer: "sessions/octo__smoke__1.viewer.VV9rZ0RPQWJjPQ.json",
    outbox: "octo__smoke__1.outbox.json",
    mergeOpDir: "octo__smoke__1",
    refKey: "octo/smoke#1",
    ledgerKey: "octo/smoke#1",
    uiKey: "octo/smoke#1",
    mergeOpKey: "octo/smoke#1",
  },
];

/** Points the state and cache directories at fresh scratch directories for one test. */
const scratchDirs = (t: TestContext): { stateRoot: string; cacheRoot: string } => {
  const stateRoot = tmpDir(t, "purr-golden-state-");
  const cacheRoot = tmpDir(t, "purr-golden-cache-");
  const prev = { state: process.env.PURR_STATE_DIR, cache: process.env.PURR_CACHE_DIR };
  process.env.PURR_STATE_DIR = stateRoot;
  process.env.PURR_CACHE_DIR = cacheRoot;
  t.after(() => {
    process.env.PURR_STATE_DIR = prev.state;
    process.env.PURR_CACHE_DIR = prev.cache;
  });
  return { stateRoot, cacheRoot };
};

const slugOf = ({ owner, repo }: Golden["ref"]): string => `${owner}/${repo}`;

for (const golden of GOLDEN) {
  const { host, ref } = golden;
  const name = `${host} ${slugOf(ref)}#${ref.number}`;

  void test(`state-directory paths stay byte-identical: ${name}`, (t) => {
    const { stateRoot } = scratchDirs(t);
    const rel = (path: string): string => relative(stateRoot, path);
    assert.equal(rel(state.fileFor(slugOf(ref), ref.number, host)), golden.state);
    assert.equal(rel(state.fileFor(ref, ref.number, host)), golden.state);
    assert.equal(rel(state.lockFileFor(slugOf(ref), ref.number, host)), golden.lock);
    assert.equal(rel(state.ownerFileFor(slugOf(ref), ref.number, host)), golden.owner);
    assert.equal(rel(owedFileFor(refKey(ref), host)), golden.viewed);
  });

  void test(`session cache paths stay byte-identical: ${name}`, (t) => {
    const { cacheRoot } = scratchDirs(t);
    const rel = (path: string): string => relative(cacheRoot, path);
    assert.equal(rel(sessionCacheFile(ref, host)), golden.sessionCache);
    assert.equal(rel(sessionViewerFile(ref, host, VIEWER_ID)), golden.viewer);
  });

  void test(`outbox and merge-op names stay byte-identical: ${name}`, async (t) => {
    const outboxDir = tmpDir(t, "purr-golden-outbox-");
    const outbox: Outbox = {
      repo: slugOf(ref),
      number: ref.number,
      pullRequestId: "PR_golden",
      entries: [
        {
          id: "entry",
          createdAt: "2026-01-01T00:00:00.000Z",
          kind: "conversation",
          body: "golden",
        },
      ],
    };
    saveOutbox(outbox, outboxDir);
    assert.deepEqual(readdirSync(outboxDir), [golden.outbox]);

    const mergeRoot = tmpDir(t, "purr-golden-merge-ops-");
    await createMergeOpStore(mergeRoot).ack(prKeyOf(ref), "0".repeat(32));
    assert.deepEqual(readdirSync(mergeRoot), [golden.mergeOpDir]);
  });

  void test(`the key owner builds the golden values: ${name}`, (t) => {
    const { stateRoot, cacheRoot } = scratchDirs(t);
    const inState = (path: string): string => relative(stateRoot, path);
    const inCache = (path: string): string => relative(cacheRoot, path);
    const sessions = (path: string): string =>
      inCache(sessionCacheFile(ref, host)).replace(/[^/]+$/, "") + path;
    assert.equal(inState(prFiles.stateFile(host, ref)), golden.state);
    assert.equal(inState(prFiles.lockFile(host, ref)), golden.lock);
    assert.equal(inState(prFiles.ownerFile(host, ref)), golden.owner);
    assert.equal(inState(prFiles.viewedFile(host, legacyKey(ref))), golden.viewed);
    assert.equal(prFiles.outboxFile("", ref), golden.outbox);
    assert.equal(prFiles.mergeOpDir("", ref), golden.mergeOpDir);
    assert.equal(sessions(prFiles.sharedSessionFile("", ref)), golden.sessionCache);
    assert.equal(sessions(prFiles.viewerSessionFile("", ref, VIEWER_ID)), golden.viewer);
    assert.equal(legacyKey(ref), golden.refKey);
    assert.equal(legacyKeyAsGiven(ref), golden.mergeOpKey);
    assert.deepEqual(refFromLegacyKey(golden.mergeOpKey), ref);
  });

  void test(`PR keys stay byte-identical: ${name}`, () => {
    assert.equal(refKey(ref), golden.refKey);
    assert.equal(ledgerKey(slugOf(ref), ref.number), golden.ledgerKey);
    assert.equal(uiPrKey(ref.owner, ref.repo, ref.number), golden.uiKey);
    assert.equal(prKeyOf(ref), golden.mergeOpKey);
    assert.deepEqual(refOfPrKey(golden.mergeOpKey), ref);
  });
}

/**
 * Inputs no valid ref produces, which the old copies accepted all the same: each surface
 * still answers with the string it answered before, and none throws.
 */
void test("odd inputs keep their old keys and paths", (t) => {
  const { stateRoot, cacheRoot } = scratchDirs(t);
  const big = 2 ** 53;
  assert.equal(
    relative(stateRoot, owedFileFor("Octo/Smoke#0007", "github.com")),
    "Octo__Smoke__0007.viewed.json",
  );
  assert.equal(relative(stateRoot, state.fileFor("A/b/c", 1)), "a__b/c__1.json");
  assert.equal(relative(stateRoot, state.lockFileFor("octo/smoke", -7)), "octo__smoke__-7.lock");
  assert.equal(
    relative(cacheRoot, sessionCacheFile({ owner: "Café", repo: "x..y", number: big })),
    "sessions/café__x..y__9007199254740992.json",
  );
  assert.equal(
    refKey({ owner: "Café", repo: "Smoke", number: big }),
    "café/smoke#9007199254740992",
  );
  assert.equal(refKey({ owner: "O", repo: "R", number: Number.NaN }), "o/r#nan");
  assert.equal(uiPrKey("O", "R", Number.NaN), "o/r#NaN");
  assert.equal(ledgerKey("Octo", 1), "octo#1");
  assert.equal(prKeyOf({ owner: "-x", repo: ".", number: -7 }), "-x/.#-7");
  assert.deepEqual(refOfPrKey("Octo/Smoke#0007"), { owner: "Octo", repo: "Smoke", number: 7 });
});

void test("a saved session with a negative number is listed and merged into recents", (t) => {
  const { stateRoot } = scratchDirs(t);
  writeFileSync(
    join(stateRoot, "octo__smoke__7.json"),
    JSON.stringify({ repo: "octo/smoke", pr: -7, lastInteractionAt: "2026-01-01T00:00:00.000Z" }),
  );
  const sessions = state.listSessions();
  assert.deepEqual(
    sessions.map(({ repo, pr }) => ({ repo, pr })),
    [{ repo: "octo/smoke", pr: -7 }],
  );
  assert.deepEqual(mergeRecentPrs(sessions, null, []), [
    { owner: "octo", repo: "smoke", number: -7, source: "session" },
  ]);
});

void test("the keys that keep a ref's spelling still keep it", async (t) => {
  // The mention cache and the pending-review lock never folded case.
  assert.equal(mentionCacheKey({ repo: "Octo/Smoke", pr: { number: 7 } }), "Octo/Smoke#7");
  assert.equal(pendingReviewLockKey("Octo/Smoke", 7), "Octo/Smoke#7");
  // A merge op's key and directory keep the ref's spelling too, on disk and on the wire.
  const mixed = { owner: "Octo", repo: "Smoke", number: 7 };
  assert.equal(prKeyOf(mixed), "Octo/Smoke#7");
  const mergeRoot = tmpDir(t, "purr-golden-merge-ops-");
  await createMergeOpStore(mergeRoot).ack(prKeyOf(mixed), "0".repeat(32));
  assert.deepEqual(readdirSync(mergeRoot), ["Octo__Smoke__7"]);
});

/* ------------------------------------------------- the recorded installs */

const INSTALLS = resolve("test/fixtures/installs");

/** Points the state directory at a recorded install, read only. */
const atInstall = (t: TestContext, install: string): string => {
  const root = join(INSTALLS, install, "state");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = root;
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  return root;
};

const smoke = (pr: number, lastInteractionAt: string, title: string): state.SessionSummary => ({
  repo: "octo/smoke",
  pr,
  lastInteractionAt,
  repoPath: "@@INSTALL_ROOT@@/clone",
  title,
});

const WIDGETS: state.SessionSummary = {
  repo: "faux-org/widgets",
  pr: 7,
  lastInteractionAt: "2026-12-05T13:55:10.949Z",
  repoPath: "@@INSTALL_ROOT@@/work",
  title: "Tune the widget",
};

void test("listSessions reads the recorded install F0 as it always has", (t) => {
  const root = atInstall(t, "F0");
  assert.equal(loadOutbox("octo/smoke", 1, root)?.repo, "octo/smoke");
  const f0 = [smoke(1, "2026-12-05T13:53:39.272Z", "Widen the widget")];
  assert.deepEqual(state.listSessions(), f0);
  assert.deepEqual(state.listSessions("ghe.faux-org.example"), []);
  assert.deepEqual(state.listAllSessions(), f0);
});

void test("listSessions reads the recorded install F1 as it always has", (t) => {
  atInstall(t, "F1");
  const f1 = [
    smoke(3, "2026-12-05T13:53:40.826Z", "Add notes"),
    smoke(2, "2026-12-05T13:53:40.731Z", "Say more in the README"),
    smoke(1, "2026-12-05T13:53:40.716Z", "Widen the widget"),
  ];
  assert.deepEqual(state.listSessions(), f1);
  assert.deepEqual(state.listSessions("ghe.faux-org.example"), [WIDGETS]);
  assert.deepEqual(state.listAllSessions(), [WIDGETS, ...f1]);
});

void test("the recorded installs' files sit where today's builders put them", (t) => {
  const root = atInstall(t, "F1");
  const cacheRoot = join(INSTALLS, "F1", "cache");
  const prevCache = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = cacheRoot;
  t.after(() => {
    process.env.PURR_CACHE_DIR = prevCache;
  });
  for (const pr of [1, 2, 3]) {
    const ref = { owner: "octo", repo: "smoke", number: pr };
    assert.ok(existsSync(state.fileFor("octo/smoke", pr)), `state file of #${pr}`);
    assert.ok(existsSync(sessionCacheFile(ref)), `session cache file of #${pr}`);
  }
  assert.ok(existsSync(state.fileFor("faux-org/widgets", 7, "ghe.faux-org.example")));
  assert.deepEqual(readdirSync(join(root, "merge-ops")), ["octo__smoke__3"]);
  assert.ok(
    existsSync(
      sessionViewerFile({ owner: "octo", repo: "smoke", number: 2 }, "github.com", "U_hubot"),
    ),
  );
});
