import { stateDir } from "../src/hostStorage.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

import { storageRoot, importLegacy, hasLegacyData } from "../src/hostStorage.ts";
import { save as saveState, load as loadState, lockFileFor, ownerFileFor } from "../src/state.ts";
import { saveOutbox, loadOutbox, addEntry, computeHeldOutbox } from "../src/outbox.ts";
import { onlySignedIn } from "./helpers/accountFakes.ts";
import { cloneCachePath } from "../src/sessions.ts";
import { sessionCacheFile } from "../src/sessionCache.ts";
import { scanCache, assertEvictable, applyPlan, planEvictionAll } from "../src/storage.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";

const useTempRoots = (t: TestContext) => {
  const base = tmpDir(t, "purr-host-storage-");
  const state = join(base, "state");
  const cache = join(base, "cache");
  mkdirSync(state, { recursive: true });
  mkdirSync(cache, { recursive: true });

  const prevPurrState = process.env.PURR_STATE_DIR;
  const prevPurrCache = process.env.PURR_CACHE_DIR;
  process.env.PURR_STATE_DIR = state;
  process.env.PURR_CACHE_DIR = cache;

  t.after(() => {
    process.env.PURR_STATE_DIR = prevPurrState;
    process.env.PURR_CACHE_DIR = prevPurrCache;
  });

  return { base, state, cache };
};

const makeBareRepo = (dir: string): void => {
  mkdirSync(join(dir, "objects"), { recursive: true });
  writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(dir, "config"), "[core]\n\trepositoryformatversion = 0\n");
};

void test("storageRoot produces byte-identical roots for github.com and qualified roots for GHES", (t) => {
  const { state, cache } = useTempRoots(t);

  assert.equal(storageRoot("state", "github.com"), state);
  assert.equal(storageRoot("cache", "github.com"), cache);
  assert.equal(storageRoot("repos", "github.com"), join(cache, "repos"));

  assert.equal(storageRoot("state", "ghes.example.com"), join(state, "ghes.example.com"));
  assert.equal(storageRoot("cache", "ghes.example.com"), join(cache, "ghes.example.com"));
  assert.equal(storageRoot("repos", "ghes.example.com"), join(cache, "repos", "ghes.example.com"));
});

void test("storageRoot throws for unsanitized hosts: '..', '../x', 'a/b', ''", (t) => {
  useTempRoots(t);

  assert.throws(() => storageRoot("state", ".."), /invalid host/);
  assert.throws(() => storageRoot("state", "../x"), /invalid host/);
  assert.throws(() => storageRoot("state", "a/b"), /invalid host/);
  assert.throws(() => storageRoot("state", ""), /invalid host/);
});

void test("opening the same o/r#1 on github.com and on a GHES host (fake accounts) uses separate state, outbox, cache and clone dirs, and github.com paths are byte-identical to today's", async (t) => {
  const { state, cache } = useTempRoots(t);

  const ghAccount = fakeAccount({ host: "github.com" });
  const ghesAccount = fakeAccount({ host: "ghes.internal" });

  const ghHost = ghAccount.host().host;
  const ghesHost = ghesAccount.host().host;

  // 1. State & Lock / Owner files
  const ghLock = lockFileFor("o/r", 1, ghHost);
  const ghesLock = lockFileFor("o/r", 1, ghesHost);
  assert.equal(ghLock, join(state, "o__r__1.lock"));
  assert.equal(ghesLock, join(state, "ghes.internal", "o__r__1.lock"));

  const ghOwner = ownerFileFor("o/r", 1, ghHost);
  const ghesOwner = ownerFileFor("o/r", 1, ghesHost);
  assert.equal(ghOwner, join(state, "o__r__1.owner.json"));
  assert.equal(ghesOwner, join(state, "ghes.internal", "o__r__1.owner.json"));

  saveState("o/r", 1, { collapsed: ["gh"], notes: [], marks: [], acks: [] }, ghHost);
  saveState("o/r", 1, { collapsed: ["ghes"], notes: [], marks: [], acks: [] }, ghesHost);

  assert.deepEqual(loadState("o/r", 1, ghHost).collapsed, ["gh"]);
  assert.deepEqual(loadState("o/r", 1, ghesHost).collapsed, ["ghes"]);

  // 2. Outbox files
  const ghStore = storageRoot("state", ghHost);
  const ghesStore = storageRoot("state", ghesHost);
  addEntry("o/r", 1, "pr1", { kind: "conversation", body: "gh outbox" }, undefined, ghStore);
  addEntry("o/r", 1, "pr1", { kind: "conversation", body: "ghes outbox" }, undefined, ghesStore);

  const ghOutbox = loadOutbox("o/r", 1, ghStore);
  const ghesOutbox = loadOutbox("o/r", 1, ghesStore);
  assert.equal(
    ghOutbox?.entries[0]?.kind === "conversation" ? ghOutbox.entries[0].body : undefined,
    "gh outbox",
  );
  assert.equal(
    ghesOutbox?.entries[0]?.kind === "conversation" ? ghesOutbox.entries[0].body : undefined,
    "ghes outbox",
  );

  // 3. Clone dirs
  const ghClone = cloneCachePath({ owner: "o", repo: "r" }, ghHost);
  const ghesClone = cloneCachePath({ owner: "o", repo: "r" }, ghesHost);
  assert.equal(ghClone, join(cache, "repos", "o", "r"));
  assert.equal(ghesClone, join(cache, "repos", "ghes.internal", "o", "r"));

  // 4. Session cache files
  const ghSessionFile = sessionCacheFile({ owner: "o", repo: "r", number: 1 }, ghHost);
  const ghesSessionFile = sessionCacheFile({ owner: "o", repo: "r", number: 1 }, ghesHost);
  assert.equal(ghSessionFile, join(cache, "sessions", "o__r__1.json"));
  assert.equal(ghesSessionFile, join(cache, "ghes.internal", "sessions", "o__r__1.json"));
});

void test("import copies, keeps existing destination files and reports them", async (t) => {
  const { state, cache } = useTempRoots(t);
  const targetHost = "ghes.example.com";

  // Create legacy data in unqualified namespace
  saveState(
    "owner/repo",
    1,
    {
      collapsed: ["legacy"],
      notes: [],
      marks: [],
      acks: [],
    },
    "github.com",
  );

  const legacyOutbox = {
    repo: "owner/repo",
    number: 1,
    entries: [
      {
        id: "e1",
        createdAt: new Date().toISOString(),
        changeId: "pr1",
        kind: "conversation" as const,
        body: "queued note",
      },
      {
        id: "e2",
        createdAt: new Date().toISOString(),
        changeId: "pr1",
        owner: { host: "github.com", userId: "u1", login: "octo" },
        kind: "conversation" as const,
        body: "owned note",
      },
    ],
  };
  saveOutbox(legacyOutbox, stateDir());

  // An outbox with NO qualifying entries (all already owned or imported)
  const noQualifyOutbox = {
    repo: "owner/repo",
    number: 99,
    entries: [
      {
        id: "e99",
        createdAt: new Date().toISOString(),
        changeId: "pr99",
        owner: { host: "github.com", userId: "u1", login: "octo" },
        kind: "conversation" as const,
        body: "skip me",
      },
    ],
  };
  saveOutbox(noQualifyOutbox, stateDir());

  mkdirSync(join(cache, "sessions"), { recursive: true });
  writeFileSync(
    join(cache, "sessions", "owner__repo__1.json"),
    JSON.stringify({
      version: 2,
      cachedAt: new Date().toISOString(),
      repo: "owner/repo",
      pr: { number: 1, id: "pr1", title: "Test PR" },
      head: "abc",
      base: "def",
      dir: "/foreign/or/null/dir",
    }),
  );

  // Pre-create one destination file so it is kept
  mkdirSync(join(state, targetHost), { recursive: true });
  saveState(
    "owner/repo",
    1,
    {
      collapsed: ["destination-exists"],
      notes: [],
      marks: [],
      acks: [],
    },
    targetHost,
  );

  assert.equal(hasLegacyData(), true);

  const result = await importLegacy(targetHost);

  // State was pre-existing: kept
  assert.ok(result.kept.some((f) => f.includes("owner__repo__1.json")));
  // Outbox was new: copied
  assert.ok(result.copied.some((f) => f.includes("owner__repo__1.outbox.json")));
  // Outbox 99 had no qualifying entries: skipped!
  assert.ok(!result.copied.some((f) => f.includes("owner__repo__99.outbox.json")));
  assert.ok(!existsSync(join(state, targetHost, "owner__repo__99.outbox.json")));

  // Session was copied with foreign dir dropped and reported
  assert.ok(result.copied.some((f) => f.includes("sessions") || f.includes("owner__repo__1.json")));
  const destSessionRaw: unknown = JSON.parse(
    readFileSync(join(cache, targetHost, "sessions", "owner__repo__1.json"), "utf8"),
  );
  assert.ok(typeof destSessionRaw === "object" && destSessionRaw !== null);
  assert.equal(
    "dir" in destSessionRaw ? destSessionRaw.dir : undefined,
    undefined,
    "foreign dir dropped on import",
  );

  // Destination review state kept pre-existing content
  const destState = loadState("owner/repo", 1, targetHost);
  assert.deepEqual(destState.collapsed, ["destination-exists"]);

  // Destination outbox copied only qualifying entries
  const destOutbox = loadOutbox("owner/repo", 1, storageRoot("state", targetHost));
  assert.ok(destOutbox);
  assert.equal(destOutbox.entries.length, 1);
  assert.equal(
    destOutbox.entries[0]?.kind === "conversation" ? destOutbox.entries[0].body : undefined,
    "queued note",
  );
  assert.equal(destOutbox.entries[0]?.importedTo, undefined);
  assert.equal(destOutbox.entries[0]?.owner, undefined);

  // Source outbox had importedTo marked on EXACTLY the qualifying entry
  const sourceOutbox = loadOutbox("owner/repo", 1, state);
  assert.equal(sourceOutbox?.entries[0]?.importedTo, targetHost);
  assert.equal(sourceOutbox?.entries[1]?.importedTo, undefined);
});

void test("rerun fills only gaps", async (t) => {
  const { state: _state } = useTempRoots(t);
  const targetHost = "ghes.example.com";

  saveState("owner/repo", 1, { collapsed: [], notes: [], marks: [], acks: [] }, "github.com");

  const first = await importLegacy(targetHost);
  assert.ok(first.copied.some((f) => f.includes("owner__repo__1.json")));
  assert.equal(first.kept.length, 0);

  // Add a gap (second PR) in unqualified state
  saveState("owner/repo", 2, { collapsed: [], notes: [], marks: [], acks: [] }, "github.com");

  const rerun = await importLegacy(targetHost);
  assert.ok(rerun.kept.some((f) => f.includes("owner__repo__1.json")));
  assert.ok(rerun.copied.some((f) => f.includes("owner__repo__2.json")));
});

void test("imported legacy outbox entries get importedTo and github.com's heldOutbox ignores them", async (t) => {
  const { state: _state } = useTempRoots(t);
  const targetHost = "ghes.example.com";

  const legacyEntryId = "entry-legacy-1";
  const legacyOutbox = {
    repo: "owner/repo",
    number: 1,
    entries: [
      {
        id: legacyEntryId,
        createdAt: new Date().toISOString(),
        changeId: "pr1",
        kind: "conversation" as const,
        body: "legacy entry",
      },
    ],
  };
  saveOutbox(legacyOutbox, stateDir());

  // Before import: github.com heldOutbox sees it as ownership-unknown
  const preImportOutbox = loadOutbox("owner/repo", 1, stateDir());
  const octo = { host: "github.com", userId: "u1", login: "octo" };
  const preGroups = computeHeldOutbox(preImportOutbox, octo, onlySignedIn(octo));
  assert.equal(preGroups.length, 1);
  assert.equal(preGroups[0]?.owner, null);

  await importLegacy(targetHost);

  // After import: unqualified outbox entry marked importedTo
  const postImportUnqualified = loadOutbox("owner/repo", 1, stateDir());
  assert.equal(postImportUnqualified?.entries[0]?.importedTo, targetHost);

  // github.com heldOutbox ignores entries with importedTo
  const ghGroups = computeHeldOutbox(postImportUnqualified, octo, onlySignedIn(octo));
  assert.equal(ghGroups.length, 0);

  // But on the target host, it arrives without importedTo and ownership-unknown
  const ghesOutbox = loadOutbox("owner/repo", 1, storageRoot("state", targetHost));
  assert.ok(ghesOutbox);
  assert.equal(ghesOutbox.entries[0]?.importedTo, undefined);
  const corp = { host: targetHost, userId: "u2", login: "corp" };
  const ghesGroups = computeHeldOutbox(ghesOutbox, corp, onlySignedIn(corp));
  assert.equal(ghesGroups.length, 1);
  assert.equal(ghesGroups[0]?.owner, null);
});

void test("storage scanner lists and deletes qualified entries", async (t) => {
  const { cache } = useTempRoots(t);

  // Create both unqualified and qualified clones
  const ghClone = join(cache, "repos", "octo", "purr");
  const ghesClone = join(cache, "repos", "ghes.internal", "corp", "repo");
  makeBareRepo(ghClone);
  makeBareRepo(ghesClone);

  const inventory = scanCache();
  assert.equal(inventory.repos.length, 2);

  const ghEntry = inventory.repos.find((r) => r.dir === ghClone);
  const ghesEntry = inventory.repos.find((r) => r.dir === ghesClone);
  assert.ok(ghEntry);
  assert.ok(ghesEntry);
  assert.equal(ghesEntry.host, "ghes.internal");
  assert.equal(ghesEntry.owner, "corp");
  assert.equal(ghesEntry.repo, "repo");

  // Deletion guard assertEvictable allows both
  assert.doesNotThrow(() => assertEvictable(ghClone, new Set()));
  assert.doesNotThrow(() => assertEvictable(ghesClone, new Set()));

  // Evict the qualified entry via plan and applyPlan
  const plan = planEvictionAll(inventory, new Set([ghClone]));
  assert.equal(plan.evict.length, 1);
  assert.equal(plan.evict[0]?.dir, ghesClone);
  assert.equal(plan.evict[0]?.repo, "ghes.internal/corp/repo");

  const result = applyPlan(plan, new Set([ghClone]));
  assert.equal(result.evicted.length, 1);
  assert.equal(result.failed.length, 0);
  assert.equal(existsSync(ghesClone), false);
  assert.equal(existsSync(ghClone), true);
});

void test("POST /api/storage/import refuses github.com and imports on non-github.com host", async (t) => {
  // Test 1: github.com refuses import
  const ghCloneDir = initRepo(t, "purr-gh-import-");
  const { oid: baseOid } = commitFile(ghCloneDir, "file.txt", "base\n", "base");
  const { oid: headOid } = commitFile(ghCloneDir, "file.txt", "base\nhead\n", "head");

  const ghAccount = fakeAccount({ host: "github.com" });
  const ghServer = await startPrServer(t, {
    repoDir: ghCloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head" }],
    account: ghAccount,
  });

  const ghAddr = ghServer.server.address();
  if (!ghAddr || typeof ghAddr === "string") throw new Error("no server address");
  const ghPort = ghAddr.port;
  const ghRes = await fetch(`http://127.0.0.1:${ghPort}/api/storage/import`, {
    method: "POST",
    headers: {
      "X-Purr-Account": ghAccount.revision(),
    },
  });
  assert.equal(ghRes.status, 400);
  await ghServer.close();

  // Test 2: GHES host performs import
  const ghesCloneDir = initRepo(t, "purr-ghes-import-");
  const { oid: ghesBaseOid } = commitFile(ghesCloneDir, "file.txt", "base\n", "base");
  const { oid: ghesHeadOid } = commitFile(ghesCloneDir, "file.txt", "base\nhead\n", "head");

  const ghesAccount = fakeAccount({ host: "ghes.internal" });
  const ghesServer = await startPrServer(t, {
    repoDir: ghesCloneDir,
    baseOid: ghesBaseOid,
    headOid: ghesHeadOid,
    commits: [{ oid: ghesHeadOid, headline: "head" }],
    account: ghesAccount,
  });

  // Create legacy unqualified state file
  saveState(
    "octo/smoke",
    2,
    { collapsed: ["legacy"], notes: [], marks: [], acks: [] },
    "github.com",
  );

  const ghesAddr = ghesServer.server.address();
  if (!ghesAddr || typeof ghesAddr === "string") throw new Error("no server address");
  const ghesPort = ghesAddr.port;
  const ghesRes = await fetch(`http://127.0.0.1:${ghesPort}/api/storage/import`, {
    method: "POST",
    headers: {
      "X-Purr-Account": ghesAccount.revision(),
    },
  });
  assert.equal(ghesRes.status, 200);
  const rawData: unknown = await ghesRes.json();
  assert.ok(
    typeof rawData === "object" &&
      rawData !== null &&
      "copied" in rawData &&
      Array.isArray(rawData.copied),
  );
  assert.ok(rawData.copied.some((f) => typeof f === "string" && f.includes("octo__smoke__2.json")));

  await ghesServer.close();
});

void test("scanner and assertEvictable handle a half-initialised legacy repos/<o>/<r> and an empty repos/<host>/<owner>", (t) => {
  const { cache } = useTempRoots(t);

  // A half-initialised legacy clone: directory exists but has no HEAD or objects yet
  const halfInit = join(cache, "repos", "octo", "halfinit");
  mkdirSync(halfInit, { recursive: true });

  // An empty host owner directory: repos/ghes.corp/someowner with no repo inside
  const emptyHostOwner = join(cache, "repos", "ghes.corp", "emptyowner");
  mkdirSync(emptyHostOwner, { recursive: true });

  const inventory = scanCache();
  // halfInit is an empty directory slot under octo, so it counts as an empty repo slot
  assert.ok(
    inventory.repos.some((r) => r.dir === halfInit && r.owner === "octo" && r.repo === "halfinit"),
  );
  // emptyHostOwner is an owner directory under a host, NOT a repo slot!
  assert.ok(!inventory.repos.some((r) => r.dir === emptyHostOwner));

  // assertEvictable allows halfInit (empty dir slot) but refuses emptyHostOwner (it's depth 2 under repos, but has a host name so it's an owner dir, not a grandchild repo)
  assert.doesNotThrow(() => assertEvictable(halfInit, new Set()));
  assert.throws(() => assertEvictable(emptyHostOwner, new Set()));
});

void test("opens the same o/r#1 through real server/session paths on github.com and on GHES uses separate dirs, and GHES open never touches github.com clone", async (t) => {
  const { base, cache } = useTempRoots(t);
  const sharedStateDir = join(base, "shared-state");
  mkdirSync(sharedStateDir, { recursive: true });

  const cloneDir = initRepo(t, "purr-real-server-paths-");
  const originDir = join(dirname(cloneDir), "github.com", "octo", "smoke.git");
  const { oid: baseOid } = commitFile(cloneDir, "file.txt", "base content\n", "base commit");
  const { oid: headOid } = commitFile(cloneDir, "file.txt", "base content\nmore\n", "head commit");

  // 1. Open on github.com through real startPrServer path (cloning via cloneRemoteUrl)
  const ghAccount = fakeAccount({ host: "github.com", login: "octo", userId: "U_octo" });
  const ghServer = await startPrServer(t, {
    repoDir: cloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head commit" }],
    account: ghAccount,
    stateDirectory: sharedStateDir,
    cloneRemoteUrl: () => originDir,
  });

  const ghRes = await fetch(`${ghServer.pr}/session`);
  assert.equal(ghRes.status, 200);

  const ghStateFile = join(sharedStateDir, "octo__smoke__1.json");
  const ghCloneDir = join(cache, "repos", "octo", "smoke");
  assert.ok(
    existsSync(ghStateFile),
    "github.com state file exists at byte-identical legacy location",
  );
  assert.ok(existsSync(ghCloneDir), "github.com clone exists at byte-identical legacy location");

  // Put a marker file in the github.com clone to prove it is untouched later
  const ghMarker = join(ghCloneDir, "gh-marker.txt");
  writeFileSync(ghMarker, "untouched by ghes\n");
  const ghMarkerMtime = statSync(ghMarker).mtimeMs;

  await ghServer.close();

  // 2. Open on GHES through real startPrServer path
  const ghesAccount = fakeAccount({ host: "ghes.internal", login: "corp", userId: "U_corp" });
  const ghesServer = await startPrServer(t, {
    repoDir: cloneDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "head commit" }],
    account: ghesAccount,
    stateDirectory: sharedStateDir,
    cloneRemoteUrl: () => originDir,
  });

  const ghesRes = await fetch(`${ghesServer.pr}/session`);
  assert.equal(ghesRes.status, 200);

  const ghesStateFile = join(sharedStateDir, "ghes.internal", "octo__smoke__1.json");
  const ghesCloneDir = join(cache, "repos", "ghes.internal", "octo", "smoke");
  assert.ok(existsSync(ghesStateFile), "GHES state file exists in host-qualified location");
  assert.ok(existsSync(ghesCloneDir), "GHES clone exists in host-qualified location");
  assert.notEqual(ghCloneDir, ghesCloneDir);

  // Verify the github.com clone was never modified or touched
  assert.equal(statSync(ghMarker).mtimeMs, ghMarkerMtime);

  await ghesServer.close();
});

void test("guard: resolved storageRoot is never under real home state dir during tests", () => {
  const realHome = homedir();
  const realStateDir = join(realHome, ".local", "state");
  const realCacheDir = join(realHome, ".cache");

  const resolvedState = storageRoot("state", "github.com");
  const resolvedCache = storageRoot("cache", "github.com");

  assert.ok(
    !resolvedState.startsWith(realStateDir),
    `resolved state dir (${resolvedState}) must not be under real home state dir (${realStateDir})`,
  );
  assert.ok(
    !resolvedCache.startsWith(realCacheDir),
    `resolved cache dir (${resolvedCache}) must not be under real home cache dir (${realCacheDir})`,
  );
});
