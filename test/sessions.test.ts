// oxlint-disable typescript/no-unsafe-type-assertion
// oxlint-disable typescript/no-unnecessary-type-assertion
import { editSessionPr, sessionChangeOf } from "./helpers/sessionChange.ts";
import { NO_CAPABILITIES, PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { githubSessionChange } from "../src/providers/github/operations.ts";
import { test, beforeEach } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { ensureLocalChangeDir } from "../src/providers/local/namespace.ts";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import {
  cacheCloneAt,
  cacheDir,
  createSessionManager as createManager,
  mergeRecentPrs,
  parsePrRef,
  protectedCacheDirs,
  resolveRepoDir,
  UnmanagedCloneError,
  LocalCopyGoneError,
  type SessionLoadResult,
  type PrRef,
  type ResolveDeps,
} from "../src/sessions.ts";
import { cloneDirFor, clonePlaces } from "../src/cloneLayout.ts";
import { isPurrBareClone } from "../src/hostStorage.ts";
import { offlineReviewPayload } from "../src/engine.ts";
import { parsePrPath, startServer } from "../src/server.ts";
import { createChangeDispatch, githubChangeId } from "../src/providers/dispatch.ts";
import { defaultConnectivity, type Connectivity } from "../src/connectivity.ts";
import { createBaseChangeDeps } from "../src/baseChange.ts";
import { createScopeDeps, ensureScope } from "../src/scopeResolver.ts";
import { createDisposerScope } from "../src/cache.ts";
import * as review from "../src/review.ts";
import type { GitHubSession } from "../src/review.ts";
import type { PullRequest } from "../src/github.ts";
import type { ReviewPayload, ReviewThreadPayload } from "@purr/api-types";
import type { Ledger } from "../src/ledger.ts";
import { createPrOwners, OwnedElsewhereError, type HostOwners } from "../src/prOwners.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { tryLock } from "../src/prLock.ts";
import * as store from "../src/state.ts";
import type { Mark } from "../src/state.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { emptyReviewState, testLedger, testOwners } from "./helpers/ledger.ts";
import { makeBareSlot } from "./helpers/bareSlot.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";
import { isBareNumber } from "@purr/github-refs";
import { prApiPath } from "@purr/api-types";
import { builtLocator } from "./helpers/builtKeys.ts";

/** A PR's route prefix on github.com, named by its locator as the client names it. */
const prRoute = (owner: string, repo: string, number: number): string =>
  prApiPath({ locator: builtLocator("github.com", { owner, repo, number }) });

let currentGh: FakeGitHub;
beforeEach((t) => {
  currentGh = fakeGitHub(t as TestContext);
  currentGh.respondAlways("viewerViewedState", "!error");
});

/** The manager under test, on its own owner registry (a temp state directory, no file locks). */
const createSessionManager = (
  openFn: Parameters<typeof createManager>[0],
  cache?: Parameters<typeof createManager>[1],
  owners: HostOwners = testOwners().forHost("github.com"),
): ReturnType<typeof createManager> =>
  createManager(
    async (ref, ledger, previous) => adopt(await openFn(ref, ledger, previous), ledger),
    cache?.load
      ? {
          ...cache,
          load: async (ref, ledger, account) => {
            const found = await cache.load!(ref, ledger, account);
            if (found.outcome === "restored") {
              return { ...found, session: adopt(found.session, ledger) };
            }
            return found;
          },
        }
      : cache,
    owners,
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: currentGh.github,
      connectivity: currentGh.connectivity,
      scope: currentGh.scope,
    },
  );

/**
 * Doubles that build a session up front, or keep one in a cache, move it
 * onto the ledger the manager acquired, as a real build or restore would
 * have used it. In place, so a test's reference to it stays the served one.
 */
function adopt(session: GitHubSession, ledger: Ledger): GitHubSession {
  if (session.ledger !== ledger) {
    Object.assign(ledger.state, session.state);
    session.state = ledger.state;
    session.ledger = ledger;
  }
  return session;
}

/* ---------------------------------------------------------- PR ref parsing */

const GITHUB = { origin: "https://github.com" };

void test("parsePrRef reads owner/repo#N, URLs on the origin, and bare numbers", () => {
  assert.deepEqual(parsePrRef("faux-org/demo#7"), { owner: "faux-org", repo: "demo", number: 7 });
  assert.deepEqual(parsePrRef("https://github.com/faux-org/demo/pull/7", GITHUB), {
    owner: "faux-org",
    repo: "demo",
    number: 7,
  });
  assert.deepEqual(parsePrRef("https://github.com/o/r/pull/12/files#diff-x", GITHUB), {
    owner: "o",
    repo: "r",
    number: 12,
  });
  assert.deepEqual(parsePrRef(" 42 ", { currentRepo: "faux-org/demo" }), {
    owner: "faux-org",
    repo: "demo",
    number: 42,
  });
  assert.deepEqual(parsePrRef("#42", { currentRepo: "o/r" }), {
    owner: "o",
    repo: "r",
    number: 42,
  });
});

void test("a bare PR number is digits, optionally after one #, and nothing else", () => {
  for (const text of [" 42 ", "#42", "007"]) assert.equal(isBareNumber(text), true, text);
  for (const text of ["42x", "##42", "o/r#42", "-1", "4 2", "#", "", "４２"]) {
    assert.equal(isBareNumber(text), false, JSON.stringify(text));
  }
});

void test("parsePrRef reads a URL only on the configured web origin", () => {
  const enterprise = { origin: "https://ghe.example:8443" };
  assert.deepEqual(parsePrRef("https://ghe.example:8443/o/r/pull/1", enterprise), {
    owner: "o",
    repo: "r",
    number: 1,
  });
  assert.deepEqual(
    parsePrRef("https://ghe.example/o/r/pull/1", { origin: "https://ghe.example:443" }),
    {
      owner: "o",
      repo: "r",
      number: 1,
    },
  );
  for (const url of [
    "https://github.com/o/r/pull/1",
    "https://ghe.example/o/r/pull/1",
    "https://user:pw@ghe.example:8443/o/r/pull/1",
    "http://ghe.example:8443/o/r/pull/1",
    "ftp://ghe.example:8443/o/r/pull/1",
  ]) {
    assert.equal(parsePrRef(url, enterprise), null, url);
  }
  // github.com's own aliases are other hosts now: `www.` and plain http are not this origin.
  assert.equal(parsePrRef("https://www.github.com/o/r/pull/1", GITHUB), null);
  assert.equal(parsePrRef("http://github.com/o/r/pull/1", GITHUB), null);
  // No origin known: no URL is a reference.
  assert.equal(parsePrRef("https://github.com/o/r/pull/1"), null);
  // Refs and numbers do not depend on the origin.
  assert.deepEqual(parsePrRef("o/r#3", enterprise), { owner: "o", repo: "r", number: 3 });
});

void test("parsePrRef rejects what it cannot resolve", () => {
  assert.equal(parsePrRef("42"), null, "a bare number needs a current repo");
  assert.equal(parsePrRef("42", { currentRepo: null }), null);
  assert.equal(parsePrRef("not a pr"), null);
  assert.equal(parsePrRef("owner/repo"), null, "a repo without a number is not a PR");
  assert.equal(parsePrRef("https://github.com/o/r/issues/3", GITHUB), null);
});

void test("parsePrRef rejects traversal and flag-looking segments", () => {
  assert.equal(parsePrRef("../..#1"), null, "dot-dot must never reach the cache path join");
  assert.equal(parsePrRef("./.#1"), null);
  assert.equal(parsePrRef("-x/-y#1"), null, "leading dashes must never reach gh argv");
  assert.equal(parsePrRef("https://github.com/-x/r/pull/1", GITHUB), null);
  assert.equal(
    parsePrRef("1", { currentRepo: "../.." }),
    null,
    "a hostile currentRepo is rejected too",
  );
});

void test("legacyKey canonicalizes to owner/repo#number", () => {
  assert.equal(legacyKey({ owner: "o", repo: "r", number: 3 }), "o/r#3");
});

void test("refs canonicalize case: GitHub names are case-insensitive", () => {
  assert.deepEqual(parsePrRef("Faux-Org/Demo#1"), { owner: "faux-org", repo: "demo", number: 1 });
  assert.deepEqual(parsePrRef("https://github.com/Faux-Org/Demo/pull/2", GITHUB), {
    owner: "faux-org",
    repo: "demo",
    number: 2,
  });
  assert.deepEqual(parsePrRef("3", { currentRepo: "Faux-Org/Demo" }), {
    owner: "faux-org",
    repo: "demo",
    number: 3,
  });
  assert.equal(legacyKey({ owner: "Faux-Org", repo: "Demo", number: 1 }), "faux-org/demo#1");
});

/* ------------------------------------------------------- clone cache paths */

void test("the clone cache follows XDG_CACHE_HOME, defaulting to ~/.cache", (t) => {
  withEnv(t, { XDG_CACHE_HOME: undefined, PURR_CACHE_DIR: undefined });
  assert.equal(cacheDir(), join(process.env.HOME!, ".cache", "purr"));

  withEnv(t, { XDG_CACHE_HOME: "/tmp/xdg-cache" });
  assert.equal(cacheDir(), join("/tmp/xdg-cache", "purr"));

  withEnv(t, { PURR_CACHE_DIR: "/tmp/explicit" });
  assert.equal(cacheDir(), "/tmp/explicit");
});

void test("cloneDirFor nests bare clones by owner and repo", (t) => {
  withEnv(t, { XDG_CACHE_HOME: "/tmp/xdg-cache", PURR_CACHE_DIR: undefined });
  assert.equal(
    cloneDirFor({ host: "github.com", owner: "faux-org", repo: "demo" }),
    join("/tmp/xdg-cache", "purr", "repos", "faux-org", "demo"),
  );
});

/* --------------------------------------------------- repo path resolution */

const REF: PrRef = { owner: "o", repo: "r", number: 1 };

const makeDeps = (
  overrides: Partial<ResolveDeps> = {},
): ResolveDeps & { cloned: string[]; removed: string[] } => {
  const cloned: string[] = [];
  const removed: string[] = [];
  return {
    host: "github.com",
    account: fakeAccount(),
    scope: createDisposerScope(),
    cwd: () => "/work/elsewhere",
    remoteRepoOf: () => null,
    savedSessions: () => [],
    exists: () => false,
    clone: (repo, dir) => {
      cloned.push(`${repo} -> ${dir}`);
    },
    remove: (dir) => {
      removed.push(dir);
    },
    rmdir: (dir) => {
      removed.push(dir);
    },
    cloned,
    removed,
    ...overrides,
  };
};

void test("resolveRepoDir prefers the cwd when it is a clone of the repo", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const deps = makeDeps({
    cwd: () => "/work/r",
    remoteRepoOf: (dir) => (dir === "/work/r" ? "O/R" : null), // case-insensitive
    savedSessions: () => [{ repo: "o/r", pr: 9, repoPath: "/saved/r" }],
  });
  assert.equal(await resolveRepoDir(REF, deps), "/work/r");
  assert.deepEqual(deps.cloned, []);
});

void test("resolveRepoDir falls back to a saved session's recorded clone", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const deps = makeDeps({
    remoteRepoOf: (dir) => (dir === "/saved/r" ? "o/r" : null),
    savedSessions: () => [
      { repo: "other/repo", pr: 2, repoPath: "/saved/other" },
      { repo: "o/r", pr: 9 }, // no recorded path — skipped
      { repo: "o/r", pr: 3, repoPath: "/saved/gone" }, // vanished — skipped
      { repo: "o/r", pr: 4, repoPath: "/saved/r" },
    ],
    exists: (dir) => dir === "/saved/r",
  });
  assert.equal(await resolveRepoDir(REF, deps), "/saved/r");
  assert.deepEqual(deps.cloned, []);
});

void test("resolveRepoDir auto-clones into the cache as a last resort", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const deps = makeDeps();
  const expected = join("/tmp/cache", "repos", "o", "r");
  assert.equal(await resolveRepoDir(REF, deps), expected);
  assert.deepEqual(deps.cloned, [`o/r -> ${expected}`]);
});

void test("resolveRepoDir reuses a healthy cache clone without recloning", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const expected = join("/tmp/cache", "repos", "o", "r");
  const deps = makeDeps({
    exists: (dir) => dir === expected,
    isPurrBareClone: (dir) => dir === expected,
    remoteRepoOf: (dir) => (dir === expected ? "o/r" : null),
  });
  assert.equal(await resolveRepoDir(REF, deps), expected);
  assert.deepEqual(deps.cloned, []);
  assert.deepEqual(deps.removed, []);
});

void test("resolveRepoDir removes and re-clones when a bare clone belongs to a different repo", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const expected = join("/tmp/cache", "repos", "o", "r");
  // The dir is a purr bare clone but its origin is definitely a different GitHub repo.
  const deps = makeDeps({
    exists: (dir) => dir === expected,
    isPurrBareClone: (dir) => dir === expected,
    remoteRepoOf: (dir) => (dir === expected ? "other/repo" : null),
  });
  assert.equal(await resolveRepoDir(REF, deps), expected);
  assert.deepEqual(deps.removed, [expected]);
  assert.deepEqual(deps.cloned, [`o/r -> ${expected}`]);
});

void test("resolveRepoDir removes and re-clones when cache entry is an empty directory", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const expected = join("/tmp/cache", "repos", "o", "r");
  const deps = makeDeps({
    exists: (dir) => dir === expected,
    isEmptyDir: (dir) => dir === expected,
  });
  assert.equal(await resolveRepoDir(REF, deps), expected);
  assert.deepEqual(deps.removed, [expected]);
  assert.deepEqual(deps.cloned, [`o/r -> ${expected}`]);
});

void test("cacheCloneAt falls through to not-empty check when empty-dir removal fails with ENOTEMPTY", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const slotDir = join(cache, "repos", "o", "r");
  const enotempty = Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" });
  const deps = makeDeps({
    exists: (dir) => dir === slotDir,
    isEmptyDir: (dir) => dir === slotDir,
    rmdir: () => {
      throw enotempty;
    },
    isPurrBareClone: () => false,
  });

  await assert.rejects(
    () => cacheCloneAt(slotDir, { host: "github.com", owner: "o", repo: "r" }, deps),
    (err: unknown) => {
      assert.ok(err instanceof UnmanagedCloneError);
      assert.match(err.message, /not a bare clone/);
      return true;
    },
  );
  assert.deepEqual(deps.cloned, [], "clone must not be called");
});

void test("cacheCloneAt proceeds to clone when empty-slot removal throws ENOENT", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const slotDir = join(cache, "repos", "o", "r");
  const enoent = Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
  const deps = makeDeps({
    exists: (dir) => dir === slotDir,
    isEmptyDir: (dir) => dir === slotDir,
    rmdir: () => {
      throw enoent;
    },
  });

  await cacheCloneAt(slotDir, { host: "github.com", owner: "o", repo: "r" }, deps);
  assert.deepEqual(deps.cloned, [`o/r -> ${slotDir}`], "clone must be called");
});

void test("cacheCloneAt clones where a linked slot leads, and refuses one leading into a local provider's storage, removing nothing", async (t) => {
  const state = realpathSync(tmpDir(t, "purr-ns-state-"));
  const cache = realpathSync(tmpDir(t, "purr-ns-cache-"));
  withEnv(t, { PURR_STATE_DIR: state, PURR_CACHE_DIR: cache });
  const inside = ensureLocalChangeDir("repos", "demo", "sandbox", 1);
  mkdirSync(join(cache, "repos"), { recursive: true });
  symlinkSync(inside, join(cache, "repos", "o"));
  const refused = (err: unknown) => err instanceof UnmanagedCloneError;

  // Cold: nothing at the slot yet, so the clone would create it inside the namespace.
  const cold = makeDeps({ exists: (dir) => existsSync(dir) });
  await assert.rejects(
    () =>
      cacheCloneAt(
        join(cache, "repos", "o", "r"),
        { host: "github.com", owner: "o", repo: "r" },
        cold,
      ),
    refused,
  );
  assert.deepEqual([cold.cloned, cold.removed], [[], []]);

  // An empty slot there, and a purr-shaped clone of another repository there.
  mkdirSync(join(inside, "empty"));
  makeBareSlot(join(inside, "other"));
  for (const [name, remote] of [
    ["empty", null],
    ["other", "o/elsewhere"],
  ] as const) {
    const deps = makeDeps({
      exists: (dir) => existsSync(dir),
      remoteRepoOf: () => remote,
      rmdir: (dir) => {
        deps.removed.push(dir);
        rmSync(dir, { recursive: true });
      },
      remove: (dir) => {
        deps.removed.push(dir);
        rmSync(dir, { recursive: true });
      },
    });
    await assert.rejects(
      () =>
        cacheCloneAt(
          join(cache, "repos", "o", name),
          { host: "github.com", owner: "o", repo: name },
          deps,
        ),
      refused,
      name,
    );
    assert.deepEqual([deps.cloned, deps.removed], [[], []], name);
    assert.ok(existsSync(join(inside, name)), name);
  }

  // A link elsewhere is followed: the clone is made where the slot really leads.
  const owner = realpathSync(tmpDir(t, "purr-owner-"));
  symlinkSync(owner, join(cache, "repos", "p"));
  const linked = makeDeps({ exists: (dir) => existsSync(dir) });
  await cacheCloneAt(
    join(cache, "repos", "p", "r"),
    { host: "github.com", owner: "p", repo: "r" },
    linked,
  );
  assert.deepEqual(linked.cloned, [`p/r -> ${join(owner, "r")}`]);
});

void test("isPurrBareClone accurately identifies bare clone shape", (t) => {
  const dir = tmpDir(t, "purr-bare-shape-");
  // Empty dir
  assert.equal(isPurrBareClone(dir), false, "empty dir is not a bare clone");

  // Non-bare clone (with .git directory)
  const nonBareDir = tmpDir(t, "purr-non-bare-");
  mkdirSync(join(nonBareDir, ".git"), { recursive: true });
  makeBareSlot(nonBareDir);
  assert.equal(isPurrBareClone(nonBareDir), false, "dir with .git dir is not bare");

  // Dir with .git file (worktree)
  const wtDir = makeBareSlot(tmpDir(t, "purr-wt-"));
  writeFileSync(join(wtDir, ".git"), "gitdir: /some/path\n");
  assert.equal(isPurrBareClone(wtDir), false, "dir with .git file is not bare");

  // Real bare clone
  const bareDir = makeBareSlot(tmpDir(t, "purr-bare-"));
  assert.equal(isPurrBareClone(bareDir), true, "real bare clone is recognized");
});

void test("cacheCloneAt refuses a non-bare clone (with .git dir) and the dir still exists", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const slotDir = makeBareSlot(join(cache, "repos", "o", "r"));
  mkdirSync(join(slotDir, ".git"), { recursive: true });
  const deps = makeDeps({
    exists: (dir) => existsSync(dir),
  });

  await assert.rejects(
    () => cacheCloneAt(slotDir, { host: "github.com", owner: "o", repo: "r" }, deps),
    (err: unknown) => {
      assert.ok(err instanceof UnmanagedCloneError);
      assert.equal(err.code, "clone_unmanaged");
      return true;
    },
  );
  assert.equal(existsSync(slotDir), true, "dir must still exist");
  assert.equal(existsSync(join(slotDir, ".git")), true, ".git dir must still exist");
  assert.deepEqual(deps.removed, [], "remove must not be called");
  assert.deepEqual(deps.cloned, [], "clone must not be called");
});

void test("cacheCloneAt refuses a dir containing a .git file and the dir still exists", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const slotDir = makeBareSlot(join(cache, "repos", "o", "r"));
  writeFileSync(join(slotDir, ".git"), "gitdir: /path/to/repo/.git/worktrees/x\n");
  const deps = makeDeps({
    exists: (dir) => existsSync(dir),
  });

  await assert.rejects(
    () => cacheCloneAt(slotDir, { host: "github.com", owner: "o", repo: "r" }, deps),
    (err: unknown) => {
      assert.ok(err instanceof UnmanagedCloneError);
      assert.equal(err.code, "clone_unmanaged");
      return true;
    },
  );
  assert.equal(existsSync(slotDir), true, "dir must still exist");
  assert.equal(existsSync(join(slotDir, ".git")), true, ".git file must still exist");
  assert.deepEqual(deps.removed, [], "remove must not be called");
  assert.deepEqual(deps.cloned, [], "clone must not be called");
});

void test("cacheCloneAt refuses when existing slot is bare clone but remoteRepoOf is null (unknown origin)", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  const slotDir = makeBareSlot(join(cache, "repos", "o", "r"));
  const deps = makeDeps({
    exists: (dir) => existsSync(dir),
    remoteRepoOf: () => null, // unknown / unparseable origin
  });

  await assert.rejects(
    () => cacheCloneAt(slotDir, { host: "github.com", owner: "o", repo: "r" }, deps),
    (err: unknown) => {
      assert.ok(err instanceof UnmanagedCloneError);
      assert.equal(err.code, "clone_unmanaged");
      return true;
    },
  );
  assert.equal(existsSync(slotDir), true, "dir must still exist");
  assert.deepEqual(deps.removed, [], "remove must not be called");
  assert.deepEqual(deps.cloned, [], "clone must not be called");
});

void test("cacheCloneAt replaces real purr bare clone when remote is definitely a different GitHub repo", async (t) => {
  const cache = tmpDir(t, "purr-cache-");
  withEnv(t, { PURR_CACHE_DIR: cache });
  const slotDir = makeBareSlot(join(cache, "repos", "o", "r"));
  const deps = makeDeps({
    exists: (dir) => existsSync(dir),
    remoteRepoOf: () => "other/repo",
  });

  await cacheCloneAt(slotDir, { host: "github.com", owner: "o", repo: "r" }, deps);
  assert.deepEqual(deps.removed, [slotDir]);
  assert.deepEqual(deps.cloned, [`o/r -> ${slotDir}`]);
});

void test("Enterprise round-trip: initCacheClone origin is recognized by remoteRepoOf and reused by cacheCloneAt", async (t) => {
  for (const host of ["ghe.example.com", "ghe.example.com:443", "ghe.example.com:8443"]) {
    const cache = tmpDir(t, "purr-cache-ghe-");
    const slotDir = join(cache, "repos", "myowner", "myrepo");
    mkdirSync(join(cache, "repos", "myowner"), { recursive: true });

    const { initCacheClone, remoteRepoOf, remoteUrlFor } = await import("../src/git.ts");
    await initCacheClone("myowner/myrepo", slotDir, remoteUrlFor("myowner/myrepo", host));

    assert.equal(await remoteRepoOf(slotDir, host), "myowner/myrepo");

    const deps = makeDeps({
      exists: (dir) => existsSync(dir),
      host,
      remoteRepoOf,
    });

    await cacheCloneAt(slotDir, { host, owner: "myowner", repo: "myrepo" }, deps);
    assert.deepEqual(deps.removed, [], "slot must not be removed");
    assert.deepEqual(deps.cloned, [], "slot must not be re-cloned");
  }
});

void test("a cache clone is reused when the reader's git config rewrites github.com to a caching mirror", async (t) => {
  const cache = tmpDir(t, "purr-cache-rewrite-");
  const config = join(cache, "gitconfig");
  execFileSync("git", [
    "config",
    "-f",
    config,
    "url.https://git-cache.example/github.com/.insteadOf",
    "https://github.com/",
  ]);
  withEnv(t, { GIT_CONFIG_GLOBAL: config });
  const slotDir = join(cache, "repos", "o", "r");
  mkdirSync(join(cache, "repos", "o"), { recursive: true });

  const { initCacheClone, remoteRepoOf, remoteUrlFor } = await import("../src/git.ts");
  await initCacheClone("o/r", slotDir, remoteUrlFor("o/r", "github.com"));

  const deps = makeDeps({ exists: existsSync, remoteRepoOf });
  await cacheCloneAt(slotDir, { host: "github.com", owner: "o", repo: "r" }, deps);
  assert.deepEqual(deps.removed, [], "slot must not be removed");
  assert.deepEqual(deps.cloned, [], "slot must not be re-cloned");
});

void test("two opens of one repo wait for the cache clone being made, never delete it", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const expected = join("/tmp/cache", "repos", "o", "r");
  // The clone's directory exists from its first moment; its remote comes last.
  const clone = { started: false, made: false, waiting: [] as (() => void)[] };
  const deps = makeDeps({
    exists: (dir) => dir === expected && clone.started,
    remoteRepoOf: (dir) => (dir === expected && clone.made ? "o/r" : null),
    clone: (repo, dir) => {
      clone.started = true;
      deps.cloned.push(`${repo} -> ${dir}`);
      return new Promise<void>((resolve) => {
        clone.waiting.push(resolve);
      });
    },
  });
  const first = resolveRepoDir(REF, deps);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(clone.started, true);
  const second = resolveRepoDir({ ...REF, number: 2 }, deps);
  await new Promise((resolve) => setImmediate(resolve));
  clone.made = true;
  for (const resolve of clone.waiting) resolve();
  assert.deepEqual(await Promise.all([first, second]), [expected, expected]);
  assert.deepEqual(deps.removed, [], "the second open never took the clone for a broken one");
  assert.equal(deps.cloned.length, 1);
});

/* --------------------------------------------- onCloneComplete (storage §3) */

void test("resolveRepoDir's onCloneComplete fires only on the clone branch", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const expected = join("/tmp/cache", "repos", "o", "r");
  const completed: string[] = [];
  const deps = makeDeps({ onCloneComplete: (dir) => void completed.push(dir) });
  assert.equal(await resolveRepoDir(REF, deps), expected);
  assert.deepEqual(completed, [expected], "a brand-new clone fires the hook exactly once");
});

void test("onCloneComplete never fires for a cwd hit", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const completed: string[] = [];
  const deps = makeDeps({
    cwd: () => "/work/r",
    remoteRepoOf: (dir) => (dir === "/work/r" ? "o/r" : null),
    onCloneComplete: (dir) => void completed.push(dir),
  });
  assert.equal(await resolveRepoDir(REF, deps), "/work/r");
  assert.deepEqual(completed, []);
});

void test("onCloneComplete never fires for a saved-session hit", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const completed: string[] = [];
  const deps = makeDeps({
    remoteRepoOf: (dir) => (dir === "/saved/r" ? "o/r" : null),
    savedSessions: () => [{ repo: "o/r", pr: 4, repoPath: "/saved/r" }],
    exists: (dir) => dir === "/saved/r",
    onCloneComplete: (dir) => void completed.push(dir),
  });
  assert.equal(await resolveRepoDir(REF, deps), "/saved/r");
  assert.deepEqual(completed, []);
});

void test("onCloneComplete never fires for a healthy cache hit — no new bytes landed", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const expected = join("/tmp/cache", "repos", "o", "r");
  const completed: string[] = [];
  const deps = makeDeps({
    exists: (dir) => dir === expected,
    isPurrBareClone: (dir) => dir === expected,
    remoteRepoOf: (dir) => (dir === expected ? "o/r" : null),
    onCloneComplete: (dir) => void completed.push(dir),
  });
  assert.equal(await resolveRepoDir(REF, deps), expected);
  assert.deepEqual(completed, []);
});

void test("onCloneComplete fires again after a different-origin cache entry is replaced", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const expected = join("/tmp/cache", "repos", "o", "r");
  const completed: string[] = [];
  const deps = makeDeps({
    exists: (dir) => dir === expected,
    isPurrBareClone: (dir) => dir === expected,
    remoteRepoOf: (dir) => (dir === expected ? "other/repo" : null),
    onCloneComplete: (dir) => void completed.push(dir),
  });
  assert.equal(await resolveRepoDir(REF, deps), expected);
  assert.deepEqual(deps.removed, [expected]);
  assert.deepEqual(completed, [expected], "the rebuild IS a clone — the hook covers it too");
});

void test("a failing onCloneComplete never fails the open — the clone already succeeded", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const expected = join("/tmp/cache", "repos", "o", "r");
  const deps = makeDeps({
    onCloneComplete: () => {
      throw new Error("cap sweep blew up: EACCES");
    },
  });
  // Must resolve, not reject — a failing cap-only sweep is never allowed to
  // fail the PR whose clone just landed (design §3's "fire-and-forget").
  assert.equal(await resolveRepoDir(REF, deps), expected);
});

void test("a rejecting (async) onCloneComplete never fails the open either", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const expected = join("/tmp/cache", "repos", "o", "r");
  const deps = makeDeps({
    onCloneComplete: async () => {
      throw new Error("cap sweep blew up, asynchronously this time");
    },
  });
  assert.equal(await resolveRepoDir(REF, deps), expected);
});

/* --------------------------------------------------------- session manager */

/** A cached session as the session cache restores it: on the PR's acquired ledger. */
const rehomed = (session: GitHubSession | undefined, ledger: Ledger): SessionLoadResult =>
  session
    ? { outcome: "restored", session: adopt(session, ledger), viewerStale: false }
    : { outcome: "no-file" };

const fakeSession = (
  ref: PrRef,
  ledger = testLedger(emptyReviewState()),
  scope = createDisposerScope(),
): GitHubSession => {
  const account = fakeAccount();
  return {
    snapshotId: "snapshot-test",
    repo: `${ref.owner}/${ref.repo}`,
    // Only identity matters to the manager; the PR body is never read here.
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({ number: ref.number, commits: [] } as unknown as Parameters<
      typeof sessionChangeOf
    >[0]),
    head: "head",
    base: "base",
    state: ledger.state,
    ledger,
    dir: "/tmp/fake",
    owner: { scope, account },
    account,
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };
};

void test("the session manager opens once per ref and reopens after invalidate", async () => {
  let opens = 0;
  const manager = createSessionManager((ref, ledger) => {
    opens += 1;
    return fakeSession(ref, ledger);
  });

  const a = await manager.open({ owner: "o", repo: "r", number: 1 });
  const again = await manager.open({ owner: "o", repo: "r", number: 1 });
  assert.equal(a, again, "same ref returns the cached entry");
  assert.equal(opens, 1);

  await manager.open({ owner: "o", repo: "r", number: 2 });
  assert.equal(opens, 2, "a different number is a different session");

  manager.invalidate({ owner: "o", repo: "r", number: 1 });
  const reopened = await manager.open({ owner: "o", repo: "r", number: 1 });
  assert.notEqual(reopened, a);
  assert.equal(opens, 3);

  assert.deepEqual(manager.openRefs().map(legacyKey), ["o/r#2", "o/r#1"]);
});

void test("protectedCacheDirs covers a session mid-open, before any bytes land", async (t) => {
  withEnv(t, { PURR_CACHE_DIR: "/tmp/cache" });
  const manager = createSessionManager((ref, ledger) => fakeSession(ref, ledger));
  const ref: PrRef = { owner: "o", repo: "r", number: 1 };
  const opening = manager.open(ref);
  // `open` registers the ref BEFORE the (possibly minutes-long) build starts
  // — see its own single-flight doc — so this is already true synchronously,
  // before `openFn` has run even one microtask: the "opening" state.
  assert.deepEqual(
    protectedCacheDirs(manager, "github.com"),
    new Set(Object.values(clonePlaces({ host: "github.com", owner: "o", repo: "r" }))),
  );
  await opening;
  assert.deepEqual(
    protectedCacheDirs(manager, "github.com"),
    new Set(Object.values(clonePlaces({ host: "github.com", owner: "o", repo: "r" }))),
    "still protected once open — it's a LIVE session now",
  );
  manager.invalidate(ref);
  assert.deepEqual(
    protectedCacheDirs(manager, "github.com"),
    new Set(),
    "gone once no session holds it",
  );
});

void test("rebuild swaps in the fresh session on success", async () => {
  let opens = 0;
  const manager = createSessionManager((ref, ledger) => {
    opens += 1;
    return fakeSession(ref, ledger);
  });
  const ref: PrRef = { owner: "o", repo: "r", number: 1 };
  const original = await manager.open(ref);
  const rebuilt = await manager.rebuild(ref);
  assert.notEqual(rebuilt, original, "a successful rebuild is a NEW session");
  assert.equal(opens, 2);
  const served = await manager.open(ref);
  assert.equal(served, rebuilt, "later opens serve the swapped-in session");
});

void test("a gesture the old session makes while a rebuild is pending is in the swapped-in session", async (t) => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-sessions-state-") });
  const ref: PrRef = { owner: "o", repo: "r", number: 1 };
  let gate: Promise<void> | null = null;
  // Like `buildSession`: the state is read once, at the start of the build.
  const manager = createSessionManager(async (r, ledger) => {
    const session = { ...fakeSession(r, ledger), state: ledger.state, ledger };
    // The build's own metadata write (`buildSession` records the title).
    session.state.title = gate ? "rebuilt title" : "opened title";
    if (gate) await gate;
    return session;
  });
  const original = await manager.open(ref);

  const held = Promise.withResolvers<void>();
  gate = held.promise;
  const rebuilding = manager.rebuild(ref);
  // The rebuild has read its state; the old session keeps serving and saving.
  const mark: Mark = {
    id: "m1",
    oldBlob: "old",
    newBlob: "new",
    oldRange: null,
    newRange: [1, 2],
    markedAt: "head",
    path: "a.ts",
    context: "all",
  };
  original.session.state.marks = [...original.session.state.marks, mark];
  original.session.state.collapsed = ["a.ts"];
  held.resolve();
  const rebuilt = await rebuilding;

  assert.notEqual(rebuilt.session, original.session);
  assert.equal(rebuilt.session.state, original.session.state, "one state per PR");
  assert.deepEqual(
    rebuilt.session.state.marks.map((m) => m.id),
    ["m1"],
    "the swapped-in session must carry the gesture",
  );
  assert.deepEqual(rebuilt.session.state.collapsed, ["a.ts"]);
  assert.equal(rebuilt.session.state.title, "rebuilt title", "the build's metadata stays");
});

void test("a failed rebuild keeps the cached session serving (refresh-while-offline)", async () => {
  let fail = false;
  const manager = createSessionManager((ref, ledger) => {
    if (fail) throw new Error("dial tcp: lookup api.github.com: no such host");
    return fakeSession(ref, ledger);
  });
  const ref: PrRef = { owner: "o", repo: "r", number: 1 };
  const original = await manager.open(ref);

  fail = true;
  await assert.rejects(manager.rebuild(ref), /no such host/);
  // The blocker this pins: invalidate-then-open here would have evicted the
  // session and dead-ended EVERY later route for this PR while offline.
  const served = await manager.open(ref);
  assert.equal(served, original, "the old session still serves after a failed rebuild");
});

void test("a failed COLD open (no cached session) still errors cleanly and retries fresh", async () => {
  let fail = true;
  const manager = createSessionManager((ref, ledger) => {
    if (fail) throw new Error("dial tcp: connect: connection refused");
    return fakeSession(ref, ledger);
  });
  const ref: PrRef = { owner: "o", repo: "r", number: 9 };
  await assert.rejects(manager.open(ref), /connection refused/);
  assert.deepEqual(manager.openRefs(), [], "the failed open never leaves a dead record");
  fail = false;
  const opened = await manager.open(ref);
  assert.equal(opened.session.pr.number, 9);
});

void test("case-variant refs share one session", async () => {
  let opens = 0;
  const manager = createSessionManager((ref, ledger) => {
    opens += 1;
    return fakeSession(ref, ledger);
  });
  const lower = await manager.open({ owner: "faux-org", repo: "demo", number: 1 });
  const mixed = await manager.open({ owner: "Faux-Org", repo: "Demo", number: 1 });
  assert.equal(lower, mixed);
  assert.equal(opens, 1);
});

void test("concurrent opens of one ref single-flight through one build", async () => {
  let opens = 0;
  let release!: (session: GitHubSession) => void;
  let built: Ledger | undefined;
  const manager = createSessionManager((_ref, ledger) => {
    opens += 1;
    built = ledger;
    return new Promise<GitHubSession>((resolve) => {
      release = resolve;
    });
  });

  // Both requests arrive while the (slow) clone is still running.
  const first = manager.open(REF);
  const second = manager.open(REF);
  await new Promise((resolve) => setImmediate(resolve)); // let the deferred openFn start
  release(fakeSession(REF, built));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b, "one clone/fetch serves both requests");
  assert.equal(opens, 1);
});

void test("a failed open is evicted, so the next open retries", async () => {
  let opens = 0;
  const manager = createSessionManager((_ref, ledger) => {
    opens += 1;
    if (opens === 1) throw new Error("clone failed");
    return fakeSession(REF, ledger);
  });

  await assert.rejects(manager.open(REF), /clone failed/);
  assert.deepEqual(manager.openRefs(), [], "the failed record does not linger");
  const entry = await manager.open(REF);
  assert.equal(entry.session.repo, "o/r");
  assert.equal(opens, 2);
});

void test("session manager serves from cache when available without calling openFn", async () => {
  let opens = 0;
  const cached = fakeSession(REF);
  const cacheMap = new Map<string, GitHubSession>([[legacyKey(REF), cached]]);

  const manager = createSessionManager(
    (_ref, ledger) => {
      opens += 1;
      return fakeSession(REF, ledger);
    },
    {
      load: (ref, ledger) => rehomed(cacheMap.get(legacyKey(ref)), ledger),
      save: (ref, s) => {
        cacheMap.set(legacyKey(ref), s);
      },
      delete: (ref) => {
        cacheMap.delete(legacyKey(ref));
      },
    },
  );

  const entry = await manager.open(REF);
  assert.equal(entry.session, cached);
  assert.equal(opens, 0, "openFn must not be called when cache hits");
});

void test("session manager calls openFn and saves to cache on cache miss", async () => {
  let opens = 0;
  const cacheMap = new Map<string, GitHubSession>();
  let saved = 0;

  const manager = createSessionManager(
    (_ref, ledger) => {
      opens += 1;
      return fakeSession(REF, ledger);
    },
    {
      load: (ref, ledger) => rehomed(cacheMap.get(legacyKey(ref)), ledger),
      save: (ref, s) => {
        saved += 1;
        cacheMap.set(legacyKey(ref), s);
      },
      delete: (ref) => {
        cacheMap.delete(legacyKey(ref));
      },
    },
  );

  const entry = await manager.open(REF);
  assert.equal(opens, 1);
  assert.equal(saved, 1);
  assert.equal(cacheMap.get(legacyKey(REF)), entry.session);
});

void test("rebuild bypasses cache, calls openFn, and updates cache", async () => {
  let opens = 0;
  const original = fakeSession(REF);
  const cacheMap = new Map<string, GitHubSession>([[legacyKey(REF), original]]);

  const manager = createSessionManager(
    () => {
      opens += 1;
      return fakeSession({ ...REF, number: 999 });
    },
    {
      load: (ref, ledger) => rehomed(cacheMap.get(legacyKey(ref)), ledger),
      save: (ref, s) => {
        cacheMap.set(legacyKey(ref), s);
      },
      delete: (ref) => {
        cacheMap.delete(legacyKey(ref));
      },
    },
  );

  const rebuilt = await manager.rebuild(REF);
  assert.equal(opens, 1, "rebuild calls openFn even when cache exists");
  assert.equal(cacheMap.get(legacyKey(REF)), rebuilt.session);
});

void test("invalidate removes session from in-memory entries and deletes from cache", async () => {
  const cacheMap = new Map<string, GitHubSession>([[legacyKey(REF), fakeSession(REF)]]);
  let deletes = 0;

  const manager = createSessionManager((_ref, ledger) => fakeSession(REF, ledger), {
    load: (ref, ledger) => rehomed(cacheMap.get(legacyKey(ref)), ledger),
    save: (ref, s) => {
      cacheMap.set(legacyKey(ref), s);
    },
    delete: (ref) => {
      deletes += 1;
      cacheMap.delete(legacyKey(ref));
    },
  });

  await manager.open(REF);
  assert.equal(manager.openRefs().length, 1);

  manager.invalidate(REF);
  assert.equal(manager.openRefs().length, 0);
  assert.equal(deletes, 1);
  assert.equal(cacheMap.has(legacyKey(REF)), false);
});

/* ------------------------------------------------------------ recent merge */

void test("mergeRecentPrs lists cwd open PRs first, then saved sessions, deduped", () => {
  const merged = mergeRecentPrs(
    [
      { repo: "o/r", pr: 1, repoPath: "/x" }, // duplicate of an open PR
      { repo: "other/repo", pr: 5 },
    ],
    "o/r",
    [
      { number: 1, title: "first", updatedAt: "2026-08-30", headRefName: "feat-1" },
      { number: 2, title: "second", updatedAt: "2026-08-29" },
    ],
  );
  assert.deepEqual(merged, [
    {
      owner: "o",
      repo: "r",
      number: 1,
      title: "first",
      branch: "feat-1",
      updatedAt: "2026-08-30",
      source: "open",
    },
    { owner: "o", repo: "r", number: 2, title: "second", updatedAt: "2026-08-29", source: "open" },
    { owner: "other", repo: "repo", number: 5, source: "session" },
  ]);
});

void test("mergeRecentPrs outside a repo is just the saved sessions", () => {
  assert.deepEqual(mergeRecentPrs([{ repo: "o/r", pr: 7 }], null, []), [
    { owner: "o", repo: "r", number: 7, source: "session" },
  ]);
});

// #3: a saved session's title (recorded at its last build — see
// `review.ts#buildSession`) is the ONLY source of a title for a PR whose
// repo isn't the cwd's, since `openPrs` only ever covers the cwd repo.
// Without this, that recents row renders `#N` with no title at all.
void test("mergeRecentPrs surfaces a saved session's recorded title", () => {
  const merged = mergeRecentPrs([{ repo: "other/repo", pr: 5, title: "Fix the thing" }], "o/r", []);
  assert.deepEqual(merged, [
    { owner: "other", repo: "repo", number: 5, title: "Fix the thing", source: "session" },
  ]);
});

void test("mergeRecentPrs omits the title honestly when the saved session has none", () => {
  const merged = mergeRecentPrs([{ repo: "other/repo", pr: 5 }], "o/r", []);
  assert.deepEqual(merged, [{ owner: "other", repo: "repo", number: 5, source: "session" }]);
  assert.equal("title" in merged[0]!, false);
});

void test("mergeRecentPrs prefers an open PR's live title over a saved session's stale one", () => {
  const merged = mergeRecentPrs(
    [{ repo: "o/r", pr: 1, title: "Stale title from last review" }],
    "o/r",
    [{ number: 1, title: "Current title", updatedAt: "2026-08-30" }],
  );
  assert.deepEqual(merged, [
    {
      owner: "o",
      repo: "r",
      number: 1,
      title: "Current title",
      updatedAt: "2026-08-30",
      source: "open",
    },
  ]);
});

/* --------------------------------------------------------- pr route parsing */

/** The server's dispatcher on github.com, with no local provider. */
const githubDispatch = createChangeDispatch({
  providers: new Map(),
  hosts: new Set(["github.com"]),
});

/** `/api/pr/<locator>/<tail>` for a raw locator string, encoded as the client encodes it. */
const locatorPath = (locatorText: string, tail: string): string =>
  `/api/pr/${encodeURIComponent(locatorText)}${tail ? `/${tail}` : ""}`;

void test("parsePrPath extracts the ref and the scoped tail", () => {
  assert.deepEqual(parsePrPath(`${prRoute("o", "r", 7)}/session`, githubDispatch), {
    id: githubChangeId("github.com", { owner: "o", repo: "r", number: 7 }),
    tail: "session",
  });
  const bulk = parsePrPath(`${prRoute("o", "my-repo.js", 7)}/reviewed/bulk`, githubDispatch);
  assert.ok(bulk && !("refused" in bulk) && !("lookup" in bulk));
  assert.equal(bulk.tail, "reviewed/bulk");
  assert.deepEqual(
    parsePrPath(`${prRoute("Faux-Org", "Demo", 1)}/session`, githubDispatch),
    {
      id: githubChangeId("github.com", { owner: "faux-org", repo: "demo", number: 1 }),
      tail: "session",
    },
    "case-variant refs canonicalize to one locator",
  );
  const invalid = {
    refused: { status: 400, code: "invalid-locator", error: "invalid PR locator" },
  };
  assert.deepEqual(
    parsePrPath(locatorPath("github:github.com:Faux-Org/Demo#1", "session"), githubDispatch),
    invalid,
    "a locator has one spelling: a case variant is refused",
  );
  assert.equal(
    parsePrPath(prRoute("o", "r", 7), githubDispatch),
    null,
    "a ref without a tail is not a route",
  );
  assert.equal(parsePrPath("/api/session", githubDispatch), null);
  assert.deepEqual(
    parsePrPath(locatorPath("github:github.com:../r#1", "session"), githubDispatch),
    invalid,
    "traversal segments are rejected",
  );
  assert.deepEqual(
    parsePrPath(locatorPath("github:github.com:o/..#1", "session"), githubDispatch),
    invalid,
  );
  assert.deepEqual(
    parsePrPath(locatorPath("github:github.com:-x/-y#1", "session"), githubDispatch),
    invalid,
    "flag-looking segments are rejected",
  );
  assert.deepEqual(
    parsePrPath(locatorPath("github:example.com:o/r#7", "session"), githubDispatch),
    {
      refused: {
        status: 404,
        code: "unserved-host",
        error: "this purr serves github.com, not example.com",
      },
    },
    "a locator on another host is refused",
  );
  assert.deepEqual(
    parsePrPath("/api/pr/o/r/7/session", githubDispatch),
    {
      refused: {
        status: 409,
        code: "client-outdated",
        error: "this page is older than purr: reload it",
      },
    },
    "the retired owner/repo/number shape is refused as an outdated client",
  );
});

const restoreHarness = (
  t: import("node:test").TestContext,
  {
    cachedSession,
    openFn,
  }: {
    cachedSession: import("../src/review.ts").GitHubSession;
    openFn?: (
      ref: import("../src/sessions.ts").PrRef,
    ) => Promise<import("../src/review.ts").GitHubSession>;
  },
) => {
  const ref = { owner: "o", repo: "r", number: 2 };
  const manager = createSessionManager(
    openFn ||
      (async () => {
        throw new Error("Should not be called");
      }),
    {
      load: () => ({ outcome: "restored", session: cachedSession, viewerStale: false }),
    },
  );
  return { sessions: manager, ref };
};

const p2CachedSession = async (t: import("node:test").TestContext) => {
  const root = tmpDir(t, "purr-cache-load-merge-");
  const { buildShapes } = await import("./helpers/prRelativeScenarios.ts");
  const { sessionFor } = await import("./helpers/sinceScenarios.ts");

  const s = buildShapes(root);

  const session = sessionFor(root, { base: s.p2.base, head: s.p2.change3 }, []);
  editSessionPr(session, {
    commits: [s.p2.change1, s.p2.change2, s.p2.merge, s.p2.change3].map((oid) => ({ oid })),
  });
  return { session, p2: s.p2, root };
};

const sessionWithUnwarmableMerge = async (t: import("node:test").TestContext) => {
  const { session, p2, root } = await p2CachedSession(t);
  const { commitParents } = await import("../src/git.ts");
  const parents = await commitParents(p2.merge, root);
  rmSync(`${root}/.git/objects/${parents[0]!.slice(0, 2)}/${parents[0]!.slice(2)}`, {
    force: true,
  });
  return session;
};

const freshSession = async (t: import("node:test").TestContext) => {
  const dir = tmpDir(t, "purr-fresh-session-");
  freshSession.lastDir = dir;
  const { sessionFor } = await import("./helpers/sinceScenarios.ts");
  return sessionFor(dir, { base: "base", head: "head" }, []);
};
freshSession.lastDir = "";

void test("a merge warm-up failure on disk restore marks gone and throws LocalCopyGoneError", async (t) => {
  const opened: string[] = [];
  const { sessions, ref } = restoreHarness(t, {
    cachedSession: await sessionWithUnwarmableMerge(t),
    openFn: async (r) => {
      opened.push(r.owner + "/" + r.repo + "#" + r.number);
      return freshSession(t);
    },
  });

  await assert.rejects(
    () => sessions.open(ref),
    (err) => err instanceof LocalCopyGoneError && err.reason === "merge-commits",
  );
  assert.equal(sessions.isGone(ref), true);
  assert.deepEqual(opened, [], "no fresh rebuild must run on merge warm-up failure");
});

void test("a disk-restored session serves a merge commit's replayed view", async (t) => {
  const { session, p2 } = await p2CachedSession(t);
  const { sessions, ref } = restoreHarness(t, { cachedSession: session });
  const entry = await sessions.open(ref);
  const views = await entry.commitViews("shown");
  const merge = views.find((v) => v.oid === p2.merge)!;

  assert.equal(merge.baseline, "replayed");
});

void test("a restored session with the default transport forbidden still rereads through the injected client", async (t) => {
  const fake = fakeGitHub(t);
  const { root, p2 } = await p2CachedSession(t);
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const ledger = testLedger(emptyReviewState());
  const rawSession = fakeSession(ref, ledger);
  rawSession.dir = root;
  rawSession.base = p2.base;
  rawSession.head = p2.change3;
  rawSession.lastReview = {
    anchor: "anchor0",
    reviewedOid: p2.change1,
    reviewedShort: p2.change1.slice(0, 7),
    submittedAt: "2026-09-01T00:00:00Z",
    state: "COMMENTED",
    status: "changes",
    baseline: "exact",
    baseChanged: false,
  };
  delete rawSession.deps;

  fake.respondAlways(
    "viewer",
    JSON.stringify({
      data: {
        viewer: { login: "injected-viewer" },
        repository: {
          pullRequest: {
            reviews: {
              nodes: [
                {
                  id: "PRR_1",
                  author: { login: "injected-viewer" },
                  viewerDidAuthor: true,
                  state: "APPROVED",
                  submittedAt: "2026-09-02T00:00:00Z",
                  commit: { oid: p2.change2 },
                },
              ],
            },
          },
        },
      },
    }),
  );

  const manager = createManager(
    () => assert.fail("cache hit must not call openFn"),
    {
      load: (_r, l) => ({ outcome: "restored", session: adopt(rawSession, l), viewerStale: false }),
    },
    testOwners().forHost("github.com"),
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: fake.github,
      connectivity: fake.connectivity,
      baseChangeDeps: createBaseChangeDeps({
        github: fake.github,
        connectivity: fake.connectivity,
        account: fake.account,
        scope: fake.scope,
      }),
    },
  );

  const entry = await manager.open(ref);
  assert.equal(entry.session.deps?.github, fake.github);

  const moved = await review.rereadLastReview(entry.session);
  assert.equal(moved, true);
  assert.equal(entry.session.viewerLogin, "injected-viewer");
  assert.equal(entry.session.lastReview?.state, "APPROVED");
});

void test("rebuild carries app scopeDeps with injected connectivity across adoptLastReview", async (t) => {
  const { root, p2 } = await p2CachedSession(t);
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const ledger = testLedger(emptyReviewState());

  let onlineChecks = 0;
  const customConnectivity: Connectivity = {
    ...defaultConnectivity,
    isOnline: () => {
      onlineChecks++;
      return false;
    },
  };

  const missingOid = "1111111111111111111111111111111111111111";
  const oldSession = fakeSession(ref, ledger);
  oldSession.dir = root;
  oldSession.base = p2.base;
  oldSession.head = p2.change3;
  oldSession.viewerLogin = "reviewer";
  oldSession.reviewCommits = [missingOid];
  oldSession.lastReview = {
    anchor: "anchor0",
    reviewedOid: missingOid,
    reviewedShort: missingOid.slice(0, 7),
    submittedAt: "2026-09-01T00:00:00Z",
    state: "COMMENTED",
    status: "changes",
    baseline: "unavailable",
    baselineReason: "offline",
    baseChanged: false,
  };

  const freshBuild = fakeSession(ref, ledger);
  freshBuild.dir = root;
  freshBuild.base = p2.base;
  freshBuild.head = p2.change3;
  freshBuild.viewerLogin = "reviewer";

  const manager = createManager(
    (_r, l) => adopt(freshBuild, l),
    {
      load: (_r, _l) => ({
        outcome: "restored",
        session: adopt(oldSession, _l),
        viewerStale: false,
      }),
    },
    testOwners().forHost("github.com"),
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: currentGh.github,
      connectivity: customConnectivity,
    },
  );

  await manager.open(ref);

  const rebuilt = await manager.rebuild(ref);
  assert.ok(onlineChecks > 0, "must query injected connectivity");
  assert.equal(rebuilt.session.lastReview?.baseline, "unavailable");
  assert.equal(rebuilt.session.lastReview?.baselineReason, "offline");
});

void test("custom-openFn rebuild with session.deps.connectivity.isOnline() === false reports reason offline", async (t) => {
  const { root, p2 } = await p2CachedSession(t);
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const ledger = testLedger(emptyReviewState());

  let customOnlineChecks = 0;
  const customOfflineConn: Connectivity = {
    ...defaultConnectivity,
    isOnline: () => {
      customOnlineChecks++;
      return false;
    },
  };

  const missingOid = "2222222222222222222222222222222222222222";
  const oldSession = fakeSession(ref, ledger);
  oldSession.dir = root;
  oldSession.base = p2.base;
  oldSession.head = p2.change3;
  oldSession.viewerLogin = "reviewer";
  oldSession.reviewCommits = [missingOid];
  oldSession.lastReview = {
    anchor: "anchor0",
    reviewedOid: missingOid,
    reviewedShort: missingOid.slice(0, 7),
    submittedAt: "2026-09-01T00:00:00Z",
    state: "COMMENTED",
    status: "changes",
    baseline: "unavailable",
    baselineReason: "offline",
    baseChanged: false,
  };

  const freshBuild = fakeSession(ref, ledger);
  freshBuild.dir = root;
  freshBuild.base = p2.base;
  freshBuild.head = p2.change3;
  freshBuild.viewerLogin = "reviewer";
  freshBuild.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    github: currentGh.github,
    connectivity: customOfflineConn,
  };

  // createManager has NO reviewDeps.connectivity (manager level has none)
  const manager = createManager(
    (_r, l) => adopt(freshBuild, l),
    {
      load: (_r, _l) => ({
        outcome: "restored",
        session: adopt(oldSession, _l),
        viewerStale: false,
      }),
    },
    testOwners().forHost("github.com"),
    { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope: currentGh.scope },
  );

  await manager.open(ref);

  const rebuilt = await manager.rebuild(ref);
  assert.ok(customOnlineChecks > 0, "must query custom openFn connectivity");
  assert.equal(rebuilt.session.lastReview?.baseline, "unavailable");
  assert.equal(rebuilt.session.lastReview?.baselineReason, "offline");
});

void test("injected-offline session's revision-only read never calls the default fetch", async (t) => {
  const { root, p2 } = await p2CachedSession(t);
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const ledger = testLedger(emptyReviewState());

  const missingOid = "3333333333333333333333333333333333333333";
  const session = fakeSession(ref, ledger);
  session.dir = root;
  session.base = p2.base;
  session.head = p2.change3;
  Object.assign(
    session,
    sessionChangeOf({
      id: "PR_1",
      number: ref.number,
      commits: [{ oid: p2.change1 }, { oid: p2.change2 }, { oid: p2.change3 }],
      statusCheckRollup: [],
      reviewRequests: [],
      latestReviews: [],
      assignees: [],
      state: "OPEN",
      isDraft: false,
      title: "smoke PR",
      baseRefName: "main",
      headRefOid: p2.change3,
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
  );
  session.reviewCommits = [missingOid];

  const offlineConnectivity: Connectivity = {
    ...defaultConnectivity,
    isOnline: () => false,
  };

  const testScope = createDisposerScope();
  t.after(() => testScope.dispose());

  const offlineScopeDeps = createScopeDeps({
    connectivity: offlineConnectivity,
    account: session.account,
    scope: testScope,
  });

  // Pre-seed the resolved since scope with reason "offline"
  await ensureScope(session, { kind: "since", oid: missingOid }, offlineScopeDeps);

  const server = await startServer({
    openFn: (_r, l) => adopt(session, l),
    connectivity: offlineConnectivity,
    github: currentGh.github,
    port: 0,
    open: false,
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const address = server.address();
  if (!address || typeof address === "string") throw new Error("bad address");

  // Make a revision-only read specifying ?rev=${missingOid}
  const res = await fetch(
    `http://127.0.0.1:${address.port}${prRoute("octo", "smoke", 1)}/commit-checks?rev=${missingOid}`,
  );
  assert.equal(res.status, 200);
});

void test("open acquires the PR before building, and the session serves the state read under the lock", async (t) => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-sessions-own-") });
  store.save(
    "octo/smoke",
    1,
    { ...store.load("octo/smoke", 1, "github.com"), epoch: 2, title: "disk" },
    "github.com",
  );
  let built: Ledger | undefined;
  const manager = createSessionManager(
    (ref, ledger) => {
      built = ledger;
      return fakeSession(ref, ledger);
    },
    undefined,
    createPrOwners({ tryLock }).forHost("github.com"),
  );
  const entry = await manager.open({ owner: "octo", repo: "smoke", number: 1 });
  assert.equal(built?.epoch, 3);
  assert.equal(entry.session.state.title, "disk");
  assert.equal(entry.session.ledger, built);
  assert.equal(built?.admitted, 0, "the build's own admission ended with it");
});

void test("a session restored from the disk cache serves the freshly acquired state", async (t) => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-sessions-own-") });
  const owners = createPrOwners({ tryLock });
  const manager = createSessionManager(
    () => assert.fail("a cache hit builds nothing"),
    {
      load: (ref, ledger) => ({
        outcome: "restored",
        session: fakeSession(ref, ledger),
        viewerStale: false,
      }),
    },
    owners.forHost("github.com"),
  );
  const entry = await manager.open({ owner: "octo", repo: "smoke", number: 1 });
  assert.equal(entry.session.state, owners.forHost("github.com").get("octo/smoke", 1)?.state);
});

void test("a session built on another ledger is refused, not served", async (t) => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-sessions-own-") });
  const manager = createManager(
    (ref) => fakeSession(ref),
    undefined,
    createPrOwners({ tryLock }).forHost("github.com"),
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: currentGh.github,
      connectivity: currentGh.connectivity,
    },
  );
  await assert.rejects(
    manager.open({ owner: "octo", repo: "smoke", number: 1 }),
    /built on another ledger/,
  );
});

void test("a rebuild reuses the PR's ledger", async (t) => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-sessions-own-") });
  const ledgers: Ledger[] = [];
  const manager = createSessionManager(
    (ref, ledger) => (ledgers.push(ledger), fakeSession(ref, ledger)),
    undefined,
    createPrOwners({ tryLock }).forHost("github.com"),
  );
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  await manager.open(ref);
  await manager.rebuild(ref);
  assert.equal(ledgers.length, 2);
  assert.equal(ledgers[0], ledgers[1]);
});

void test("a PR another process owns fails to open, naming that owner", async (t) => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-sessions-own-") });
  const elsewhere = createPrOwners({ tryLock, info: () => ({ port: 4999, cwd: "/elsewhere" }) });
  await elsewhere.forHost("github.com").acquire("octo/smoke", 1);
  t.after(() => elsewhere.closeAll());
  const manager = createSessionManager(
    (ref, ledger) => fakeSession(ref, ledger),
    undefined,
    createPrOwners({ tryLock }).forHost("github.com"),
  );
  await assert.rejects(
    manager.open({ owner: "octo", repo: "smoke", number: 1 }),
    (error: unknown) => error instanceof OwnedElsewhereError && error.owner?.port === 4999,
  );
});

void test("an open attaches its session to the ledger, and a rebuild publishes its swap", async (t) => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-sessions-swap-") });
  let fail = false;
  const manager = createSessionManager(
    (ref, ledger) => {
      if (fail) throw new Error("offline");
      return fakeSession(ref, ledger);
    },
    undefined,
    createPrOwners({ tryLock }).forHost("github.com"),
  );
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const opened = await manager.open(ref);
  const ledger = opened.session.ledger;
  assert.equal(ledger.session, opened.session);
  assert.equal(ledger.revision, 0);
  const rebuilt = await manager.rebuild(ref);
  assert.equal(ledger.revision, 1, "the swap is one publish");
  assert.equal(ledger.session, rebuilt.session);
  assert.equal(ledger.standing(opened.session), "retired");
  assert.equal(ledger.standing(rebuilt.session), "current");
  fail = true;
  await assert.rejects(manager.rebuild(ref), /offline/);
  assert.equal(ledger.revision, 1, "a failed rebuild publishes nothing");
  assert.equal(ledger.session, rebuilt.session);
});

void test("independent processes allocate distinct review epochs under the same clock", () => {
  const script = `Date.now = () => 123456; const { nextReviewEpoch } = await import("./src/sessions.ts"); process.stdout.write(String(nextReviewEpoch()));`;
  const first = Number(execFileSync(process.execPath, ["-e", script], { encoding: "utf8" }));
  const second = Number(execFileSync(process.execPath, ["-e", script], { encoding: "utf8" }));
  assert.ok(Number.isSafeInteger(first));
  assert.ok(Number.isSafeInteger(second));
  assert.notEqual(first, second);
});

void test("rebuild uses the build's side-read decision", async () => {
  let backgroundCalls = 0;
  let builds = 0;
  await currentGh.account.lease();
  const manager = createManager(
    (ref, ledger) => {
      const next = fakeSession(ref, ledger);
      next.account = currentGh.account;
      next.owner = { ...next.owner!, account: currentGh.account };
      next.sideReadsDeferred = ++builds === 2;
      return next;
    },
    undefined,
    testOwners().forHost("github.com"),
    {
      capabilities: PROVIDER_COLUMNS.github,
      youLogins: () => undefined,
      github: currentGh.github,
      connectivity: currentGh.connectivity,
      scope: currentGh.scope,
    },
    () => {
      backgroundCalls++;
    },
  );
  await manager.open(REF);
  await manager.rebuild(REF);
  assert.equal(backgroundCalls, 1);
});

void test("opening a PR with legacy local drafts does not wait for confirmation", async (t) => {
  const repoDir = initRepo(t, "purr-drafts-unconfirmed-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "a\n", "base");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "a\nb\n", "edit");
  // A gh install from before identities, offline at boot: unverified and unconfirmed.
  const gh = fakeGitHub(t, {
    legacyAuto: true,
    fingerprintKnown: false,
    fetchViewer: async () => {
      throw new GitHubNetworkError("network down");
    },
  });
  await gh.account.ready;
  assert.equal(gh.account.state().kind, "unverified");
  assert.equal(gh.account.confirmed(), false);

  const drafts = [{ id: "d1", path: "file.txt", line: 2, side: "RIGHT", body: "old draft" }];
  const server = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits: [{ oid: headOid, headline: "edit" }],
    gh,
    state: { drafts, reviewBody: "saved body" },
  });
  server.answerOpen();

  const res = await Promise.race([
    fetch(`${server.pr}/session`),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("the open waited for confirmation")), 5_000),
    ),
  ]);
  assert.equal(res.status, 200);
  const legacy = store.legacyLocalDrafts(store.load("octo/smoke", 1, "github.com"));
  assert.equal(legacy?.drafts.length, 1, "the drafts stay local until the source is confirmed");
  assert.equal(
    gh.requests().filter((r) => /addPullRequestReview/.test(JSON.stringify(r.body))).length,
    0,
  );
});

/** A saved review answer: the viewer's pending review, a thread of only pending comments, and
 * a thread with a published comment and a pending reply. */
const savedReviewWithPending = (): ReviewPayload => {
  const comment = (id: string, pending: boolean): ReviewThreadPayload["comments"][number] => ({
    id,
    databaseId: null,
    body: id,
    createdAt: "2026-09-01T00:00:00Z",
    pending,
    viewerCanUpdate: true,
    viewerCanDelete: true,
    url: null,
    reactions: [],
  });
  const thread = (id: string, comments: ReviewThreadPayload["comments"]): ReviewThreadPayload => ({
    id,
    path: "file.txt",
    subjectType: "LINE",
    line: 2,
    startLine: null,
    originalLine: 2,
    originalStartLine: null,
    originalCommit: null,
    commit: null,
    diffHunk: "",
    side: "RIGHT",
    startSide: null,
    isResolved: false,
    isOutdated: false,
    viewerCanResolve: true,
    viewerCanUnresolve: false,
    comments,
    commentsTruncated: false,
  });
  return {
    pending: { id: "PRR_1", body: "so far" },
    threads: [
      thread("T_draft", [comment("C_draft", true)]),
      thread("T_published", [comment("C_published", false), comment("C_reply", true)]),
    ],
    conversation: [],
    timeline: [],
  };
};

void test("a saved review answer is narrowed on restore: no pending review where the provider has none", async () => {
  const restore = async (capabilities: review.ReviewDeps["capabilities"]) => {
    const manager = createManager(
      () => {
        throw new Error("a restore never builds");
      },
      {
        load: (ref, ledger) => ({
          ...rehomed(fakeSession(ref, ledger), ledger),
          reviewPayload: savedReviewWithPending(),
        }),
      },
      testOwners().forHost("github.com"),
      { capabilities, youLogins: () => undefined, scope: createDisposerScope() },
    );
    const { reviewPayload } = await manager.open(REF);
    return {
      pending: reviewPayload?.pending ?? null,
      threads: reviewPayload?.threads.map((t) => [t.id, t.comments.map((c) => c.id)]),
    };
  };
  assert.deepEqual(await restore({ ...PROVIDER_COLUMNS.github, batchedReview: false }), {
    pending: null,
    threads: [["T_published", ["C_published"]]],
  });
  assert.deepEqual(await restore(PROVIDER_COLUMNS.github), {
    pending: { id: "PRR_1", body: "so far" },
    threads: [
      ["T_draft", ["C_draft"]],
      ["T_published", ["C_published", "C_reply"]],
    ],
  });
});

void test("a saved pull request is mapped again on restore, under the provider's column", async () => {
  const restore = async (capabilities: review.ReviewDeps["capabilities"]) => {
    const manager = createManager(
      () => {
        throw new Error("a restore never builds");
      },
      {
        load: (ref, ledger) => {
          const saved = fakeSession(ref, ledger);
          assert.ok(saved.source.provider === "github");
          const pr = { ...saved.source.pr, isDraft: true };
          // As the cache loads it: GitHub's answer kept, the change mapped with no capabilities.
          // oxlint-disable-next-line no-unsafe-type-assertion -- test double, partial pull request
          Object.assign(saved, githubSessionChange(pr as PullRequest, NO_CAPABILITIES));
          return rehomed(saved, ledger);
        },
      },
      testOwners().forHost("github.com"),
      { capabilities, youLogins: () => undefined, scope: createDisposerScope() },
    );
    return (await manager.open(REF)).session.pr.draft;
  };
  assert.equal(await restore({ ...NO_CAPABILITIES, draftState: true }), true);
  assert.equal(await restore({ ...NO_CAPABILITIES, draftState: false }), undefined);
});

void test("the offline review answer is narrowed too: a kept pending review is not served where the provider has none", (t) => {
  withEnv(t, { PURR_STATE_DIR: tmpDir(t, "purr-offline-narrow-") });
  const offline = (capabilities: review.ReviewDeps["capabilities"]) => {
    const payload = offlineReviewPayload(
      fakeSession(REF),
      { has: () => true },
      capabilities,
      undefined,
      savedReviewWithPending(),
    );
    return {
      pending: payload.pending,
      threads: payload.threads.map((thread) => [thread.id, thread.comments.map((c) => c.id)]),
    };
  };
  assert.deepEqual(offline({ ...PROVIDER_COLUMNS.github, batchedReview: false }), {
    pending: null,
    threads: [["T_published", ["C_published"]]],
  });
  assert.deepEqual(offline(PROVIDER_COLUMNS.github).pending, { id: "PRR_1", body: "so far" });
});
