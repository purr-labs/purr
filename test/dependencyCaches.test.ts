/* oxlint-disable typescript/no-unsafe-type-assertion */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createDisposerScope } from "../src/cache.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { setGitLauncherForTests } from "../src/git.ts";
import { createTtlCache } from "../src/dependencies/cache.ts";
import { createOutbound } from "../src/dependencies/fetch.ts";
import { prepareNpmManifest } from "../src/dependencies/npm/index.ts";
import { startPrServer, initRepo as initPrRepo } from "./helpers/prServer.ts";
import type { DependencyChangesPayload } from "@purr/api-types";
import type { ManifestContext } from "../src/dependencies/ecosystems.ts";

const recordLaunches = (t: TestContext): string[] => {
  const launches: string[] = [];
  const restore = setGitLauncherForTests((base) => ({
    spawn: (args, options) => {
      launches.push(args.join(" "));
      return base.spawn(args, options);
    },
    execFile: (args, options) => {
      launches.push(args.join(" "));
      return base.execFile(args, options);
    },
  }));
  t.after(restore);
  return launches;
};

const initRepo = (t: TestContext, prefix: string): string => {
  const dir = tmpDir(t, prefix);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.name", "tester"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "tester@example.com"]);
  return dir;
};

const commitFile = (
  dir: string,
  path: string,
  content: string,
  msg: string,
): { oid: string; blob: string } => {
  const full = join(dir, path);
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(full, content);
  execFileSync("git", ["-C", dir, "add", path]);
  execFileSync("git", ["-C", dir, "commit", "-qm", msg]);
  const [oid, blob] = execFileSync("git", ["-C", dir, "rev-parse", "HEAD", `HEAD:${path}`], {
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/);
  return { oid: oid!, blob: blob! };
};

// ---------------------------------------------------------------------------
// 1. memCache in src/dependencies/cache.ts
// ---------------------------------------------------------------------------
void test("ttlCache: memCache serves memory hits without calling load; single-flights; honours TTL expiry; does not cache unavailable", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let currentTime = 10_000;
  let loadCount = 0;
  const load = async () => {
    loadCount++;
    return { kind: "ok" as const, value: `data-${loadCount}` };
  };

  const cache = createTtlCache({
    now: () => currentTime,
    dir: null,
    scope,
  });

  // 1. First get calls load
  const first = await cache.get("pkg:lodash", 5_000, load);
  assert.deepEqual(first, { kind: "ok", value: "data-1" });
  assert.equal(loadCount, 1, "first get must invoke load");

  // 2. Second get within TTL is served from memCache without calling load
  const second = await cache.get("pkg:lodash", 5_000, load);
  assert.deepEqual(second, { kind: "ok", value: "data-1" });
  assert.equal(loadCount, 1, "second get within TTL must NOT invoke load");

  // 3. Concurrent requests join the in-flight coordinator
  const [c1, c2] = await Promise.all([
    cache.get("pkg:react", 5_000, load),
    cache.get("pkg:react", 5_000, load),
  ]);
  assert.deepEqual(c1, c2);
  assert.equal(loadCount, 2, "concurrent requests must join single-flight promise");

  // 4. TTL expiry recomputes
  currentTime += 6_000;
  const third = await cache.get("pkg:lodash", 5_000, load);
  assert.deepEqual(third, { kind: "ok", value: "data-3" });
  assert.equal(loadCount, 3, "get after TTL must invoke load again");

  // 5. Unavailable is not cached in memCache
  let unavailCount = 0;
  const loadUnavailable = async () => {
    unavailCount++;
    return { kind: "unavailable" as const };
  };
  const u1 = await cache.get("pkg:missing", 5_000, loadUnavailable);
  assert.equal(u1.kind, "unavailable");
  assert.equal(unavailCount, 1);
  const u2 = await cache.get("pkg:missing", 5_000, loadUnavailable);
  assert.equal(u2.kind, "unavailable");
  assert.equal(unavailCount, 2, "unavailable must not be cached in memory");
});

// ---------------------------------------------------------------------------
// 2. negativeCache in src/dependencies/fetch.ts
// ---------------------------------------------------------------------------
void test("outbound: negativeCache prevents repeat calls for failed requests; expires after TTL; fresh bypasses", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  let currentTime = 1_000;
  let fetchCount = 0;
  const fetchMock = async (url: string) => {
    fetchCount++;
    if (url.includes("fail-503")) {
      return new Response("Service Unavailable", { status: 503 });
    }
    if (url.includes("rate-limited")) {
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "retry-after": "120" },
      });
    }
    return new Response(JSON.stringify({ ok: true, count: fetchCount }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const outbound = createOutbound({
    fetch: fetchMock,
    now: () => currentTime,
    scope,
  });

  // 1. Initial 503 failure is negative-cached
  const res1 = await outbound.json("https://api.example.com/fail-503");
  assert.equal(res1.kind, "unavailable");
  assert.equal(fetchCount, 1);

  // 2. Second call within 60s is served from negativeCache (fetch is NOT called)
  const res2 = await outbound.json("https://api.example.com/fail-503");
  assert.equal(res2.kind, "unavailable");
  assert.equal(fetchCount, 1, "negativeCache must prevent repeated fetch within TTL");

  // 3. After 60s failure TTL, negativeCache expires and fetch is retried
  currentTime += 61_000;
  const res3 = await outbound.json("https://api.example.com/fail-503");
  assert.equal(res3.kind, "unavailable");
  assert.equal(fetchCount, 2, "after failure TTL, negativeCache must expire and retry fetch");

  // 4. 429 Retry-After sets custom retry duration
  const res4 = await outbound.json("https://api.example.com/rate-limited");
  assert.equal(res4.kind, "unavailable");
  assert.equal(fetchCount, 3);

  // At 119s: still negative-cached
  currentTime += 119_000;
  const res5 = await outbound.json("https://api.example.com/rate-limited");
  assert.equal(res5.kind, "unavailable");
  assert.equal(fetchCount, 3, "429 Retry-After must keep negativeCache active at 119s");

  // At 121s: retry-after expired, retries fetch
  currentTime += 2_000;
  const res6 = await outbound.json("https://api.example.com/rate-limited");
  assert.equal(res6.kind, "unavailable");
  assert.equal(fetchCount, 4, "429 Retry-After expired at 121s must retry fetch");

  // 5. fresh: true option bypasses negative cache immediately
  const res7 = await outbound.json("https://api.example.com/fail-503", { fresh: true });
  assert.equal(res7.kind, "unavailable");
  assert.equal(fetchCount, 5, "fresh: true must bypass negativeCache immediately");
});

// ---------------------------------------------------------------------------
// 3. lockfileCache, configCache, workspaceNamesCache
// ---------------------------------------------------------------------------
void test("npm caches: configCache and lockfileCache reuse parsed objects when ownerScope is provided; scope disposal clears them", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const dir = initRepo(t, "purr-npm-caches-");
  commitFile(
    dir,
    "pnpm-workspace.yaml",
    "packages:\n  - 'packages/*'\n",
    "workspace configuration",
  );
  commitFile(dir, "package.json", '{"name":"root"}\n', "root package");
  commitFile(
    dir,
    "packages/a/package.json",
    '{"name":"a","dependencies":{"lodash":"^4.17.21"}}\n',
    "package a",
  );
  commitFile(
    dir,
    "packages/b/package.json",
    '{"name":"b","dependencies":{"lodash":"^4.17.21"}}\n',
    "package b",
  );
  const lockContent = `lockfileVersion: '9.0'
importers:
  packages/a:
    dependencies:
      lodash:
        specifier: ^4.17.21
        version: 4.17.21
  packages/b:
    dependencies:
      lodash:
        specifier: ^4.17.21
        version: 4.17.21
packages:
  lodash@4.17.21:
    resolution: {integrity: sha512-test}
`;
  const head = commitFile(dir, "pnpm-lock.yaml", lockContent, "pnpm lockfile");

  const lockfileOid = execFileSync("git", ["-C", dir, "rev-parse", `${head.oid}:pnpm-lock.yaml`], {
    encoding: "utf8",
  }).trim();
  const wsConfigOid = execFileSync(
    "git",
    ["-C", dir, "rev-parse", `${head.oid}:pnpm-workspace.yaml`],
    { encoding: "utf8" },
  ).trim();

  const ctxA: ManifestContext = {
    dir,
    side: "right",
    rev: head.oid,
    path: "packages/a/package.json",
    owner: "octo",
    caps: { manifestBytes: 1_000_000, lockfileBytes: 10_000_000, scanFiles: 1000 },
    ownerScope: scope,
  };

  const ctxB: ManifestContext = {
    dir,
    side: "right",
    rev: head.oid,
    path: "packages/b/package.json",
    owner: "octo",
    caps: { manifestBytes: 1_000_000, lockfileBytes: 10_000_000, scanFiles: 1000 },
    ownerScope: scope,
  };

  // First prepare for package a populates configCache, lockfileCache, and workspaceNamesCache
  const scopeA = await prepareNpmManifest(ctxA);
  assert.ok(scopeA.notes.length === 0);

  // Now, prepare package b under same ownerScope: it reuses all 3 caches!
  const launches = recordLaunches(t);
  const scopeB = await prepareNpmManifest(ctxB);
  assert.ok(scopeB.notes.length === 0);

  // Verify that neither the lockfile nor the workspace yaml blob is re-read from git
  const catFileArgs = launches.filter(
    (cmd) => cmd.includes("cat-file -p") || cmd.includes("cat-file blob"),
  );
  const catFileOids = catFileArgs.map((cmd) => cmd.split(" ").at(-1));
  assert.ok(
    !catFileOids.includes(lockfileOid),
    "lockfile blob must NOT be re-read from git when lockfileCache hits",
  );
  assert.ok(
    !catFileOids.includes(wsConfigOid),
    "workspace config blob must NOT be re-read from git when configCache hits",
  );

  // Disposing scope clears its caches: preparing under a new scope re-reads from git
  scope.dispose();
  const freshScope = createDisposerScope();
  t.after(() => freshScope.dispose());

  const freshLaunches: string[] = [];
  const restore = setGitLauncherForTests((base) => ({
    spawn: (args, options) => {
      freshLaunches.push(args.join(" "));
      return base.spawn(args, options);
    },
    execFile: (args, options) => {
      freshLaunches.push(args.join(" "));
      return base.execFile(args, options);
    },
  }));
  try {
    await prepareNpmManifest({ ...ctxB, ownerScope: freshScope });
    const freshCatOids = freshLaunches
      .filter((cmd) => cmd.includes("cat-file -p") || cmd.includes("cat-file blob"))
      .map((cmd) => cmd.split(" ").at(-1));
    assert.ok(
      freshCatOids.includes(lockfileOid),
      "lockfile blob must be re-read from git after old scope disposal",
    );
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------
// 4. Unscoped prepare runs uncached without borrowing any ambient cache
// ---------------------------------------------------------------------------
void test("npm caches: an answer read under a larger size cap is not reused under a smaller one", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const dir = initRepo(t, "purr-npm-caps-");
  commitFile(dir, ".npmrc", `; ${"padding ".repeat(8)}\nfund=false\n`, "config");
  commitFile(dir, "package.json", '{"name":"root"}\n', "root package");
  const head = commitFile(dir, "sub/package.json", '{"name":"sub"}\n', "second package");
  const under = (manifestBytes: number, scanFiles = 100): ReturnType<typeof prepareNpmManifest> =>
    prepareNpmManifest({
      dir,
      side: "right",
      rev: head.oid,
      path: "package.json",
      owner: "octo",
      caps: { manifestBytes, lockfileBytes: 1_000_000, scanFiles },
      ownerScope: scope,
    });

  assert.deepEqual((await under(1_000)).notes, []);
  // The config no longer fits, so it can't vouch for a registry: as on a cold cache.
  const [note] = (await under(20)).notes;
  assert.match(note?.message ?? "", /insights are off/);
  assert.deepEqual((await under(1_000)).notes, []);

  // The names come from the manifests that fit: none under a cap smaller than `package.json`.
  const names = async (manifestBytes: number, scanFiles?: number): Promise<unknown> => {
    const prepared = await under(manifestBytes, scanFiles);
    assert.ok("workspaceNames" in prepared && prepared.workspaceNames instanceof Set);
    return [...prepared.workspaceNames];
  };
  assert.deepEqual(await names(1_000), ["root", "sub"]);
  assert.deepEqual(await names(10), []);
  // And from no more manifests than the scan reads.
  assert.deepEqual(await names(1_000, 1), ["root"]);
});

void test("npm: unscoped npm prepare runs uncached without populating or borrowing scope caches", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const dir = initRepo(t, "5d-ambient-");
  commitFile(
    dir,
    "package.json",
    '{"name":"root","dependencies":{"lodash":"4.17.21"}}',
    "manifest",
  );
  const lock = commitFile(
    dir,
    "package-lock.json",
    '{"name":"root","lockfileVersion":3,"packages":{"":{"name":"root","dependencies":{"lodash":"4.17.21"}},"node_modules/lodash":{"version":"4.17.21"}}}',
    "lock",
  );

  const ctxNoOwner: ManifestContext = {
    dir,
    side: "right",
    rev: lock.oid,
    path: "package.json",
    owner: "o",
    caps: { manifestBytes: 1_000_000, lockfileBytes: 1_000_000, scanFiles: 100 },
    // Deliberately no ownerScope
  };

  // 1. Call without ownerScope runs uncached
  const launches1 = recordLaunches(t);
  await prepareNpmManifest(ctxNoOwner);
  const catFiles1 = launches1.filter(
    (cmd) => cmd.includes("cat-file -p") || cmd.includes("cat-file blob"),
  );
  assert.ok(catFiles1.length > 0, "first unscoped call must read from git");

  // 2. Second unscoped call still reads from git (does NOT hit or populate any ambient cache)
  const launches2 = recordLaunches(t);
  await prepareNpmManifest(ctxNoOwner);
  const catFiles2 = launches2.filter(
    (cmd) => cmd.includes("cat-file -p") || cmd.includes("cat-file blob"),
  );
  assert.ok(
    catFiles2.length > 0,
    "second unscoped call must also read from git (strictly uncached)",
  );

  // 3. Unscoped call does NOT populate scope's cache: calling with ownerScope: scope reads from git to populate its own cache
  const launchesScoped = recordLaunches(t);
  await prepareNpmManifest({ ...ctxNoOwner, ownerScope: scope });
  const catFilesScoped = launchesScoped.filter(
    (cmd) => cmd.includes("cat-file -p") || cmd.includes("cat-file blob"),
  );
  assert.ok(
    catFilesScoped.length > 0,
    "scoped prepare must populate its own cache rather than inheriting from prior unscoped run",
  );

  // 4. Subsequent call with ownerScope: scope hits cache
  const launchesScopedHit = recordLaunches(t);
  await prepareNpmManifest({ ...ctxNoOwner, ownerScope: scope });
  const catFilesScopedHit = launchesScopedHit.filter(
    (cmd) => cmd.includes("cat-file -p") || cmd.includes("cat-file blob"),
  );
  assert.equal(catFilesScopedHit.length, 0, "second scoped call must hit cache");
});

// ---------------------------------------------------------------------------
// 5. Servers A and B do not redirect or interfere with each other's npm caches
// ---------------------------------------------------------------------------
void test("npm: servers A and B do not redirect each other's npm work", async (t) => {
  const scopeA = createDisposerScope();
  const scopeB = createDisposerScope();
  t.after(() => {
    scopeA.dispose();
    scopeB.dispose();
  });

  const dir = initRepo(t, "5d-multi-server-");
  commitFile(dir, "package.json", '{"name":"root"}\n', "root");
  commitFile(
    dir,
    "packages/a/package.json",
    '{"name":"a","dependencies":{"lodash":"4.17.21"}}\n',
    "pkg a",
  );
  commitFile(
    dir,
    "packages/b/package.json",
    '{"name":"b","dependencies":{"lodash":"4.17.21"}}\n',
    "pkg b",
  );
  const lock = commitFile(
    dir,
    "package-lock.json",
    '{"name":"root","lockfileVersion":3,"packages":{"":{"name":"root"},"node_modules/lodash":{"version":"4.17.21"}}}',
    "lock",
  );

  const ctxA: ManifestContext = {
    dir,
    side: "right",
    rev: lock.oid,
    path: "packages/a/package.json",
    owner: "o",
    caps: { manifestBytes: 1_000_000, lockfileBytes: 1_000_000, scanFiles: 100 },
    ownerScope: scopeA,
  };

  const ctxB: ManifestContext = {
    dir,
    side: "right",
    rev: lock.oid,
    path: "packages/b/package.json",
    owner: "o",
    caps: { manifestBytes: 1_000_000, lockfileBytes: 1_000_000, scanFiles: 100 },
    ownerScope: scopeB,
  };

  // Server A prepares package a under scopeA
  await prepareNpmManifest(ctxA);

  // Server B prepares package a under scopeB: runs git commands (does NOT borrow server A's cache)
  const launchesB1 = recordLaunches(t);
  await prepareNpmManifest({ ...ctxA, ownerScope: scopeB });
  const catFilesB1 = launchesB1.filter(
    (cmd) => cmd.includes("cat-file -p") || cmd.includes("cat-file blob"),
  );
  assert.ok(
    catFilesB1.length > 0,
    "server B must populate its own cache rather than borrowing server A's",
  );

  // Closing / disposing server A's scope has zero effect on server B
  scopeA.dispose();

  // Server B prepares package b under scopeB: hits server B's cache, zero cat-file calls for shared lockfile
  const launchesB2 = recordLaunches(t);
  await prepareNpmManifest(ctxB);
  const lockfileOid = execFileSync(
    "git",
    ["-C", dir, "rev-parse", `${lock.oid}:package-lock.json`],
    {
      encoding: "utf8",
    },
  ).trim();
  const catFilesB2 = launchesB2
    .filter((cmd) => cmd.includes("cat-file -p") || cmd.includes("cat-file blob"))
    .map((cmd) => cmd.split(" ").at(-1));
  assert.ok(
    !catFilesB2.includes(lockfileOid),
    "server B must retain its cached lockfile after server A scope is disposed",
  );
});

// ---------------------------------------------------------------------------
// 6. dependenciesCache in src/changeDependencies.ts
// ---------------------------------------------------------------------------
void test("GET /dependencies route hits dependenciesCache on repeat requests", async (t) => {
  const root = initPrRepo(t, "purr-deproute-cache-");
  const base = commitFile(root, "package.json", '{"name":"r","dependencies":{}}\n', "base");
  const head = commitFile(
    root,
    "package.json",
    '{\n  "name": "r",\n  "dependencies": {\n    "left-pad": "^1.3.0"\n  }\n}\n',
    "add",
  );
  const { pr } = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [
      { oid: base.oid, headline: "base" },
      { oid: head.oid, headline: "add" },
    ],
    additions: 5,
    deletions: 1,
    changedFiles: 1,
    files: [{ path: "package.json", additions: 5, deletions: 1 }],
  });

  const res1 = await fetch(`${pr}/dependencies?scope=head`);
  assert.equal(res1.status, 200);
  const payload1 = (await res1.json()) as DependencyChangesPayload;
  assert.equal(payload1.items.length, 1);
  assert.equal(payload1.items[0]?.declaredAs, "left-pad");

  const launches = recordLaunches(t);
  const res2 = await fetch(`${pr}/dependencies?scope=head`);
  assert.equal(res2.status, 200);
  const payload2 = (await res2.json()) as DependencyChangesPayload;
  assert.deepEqual(payload1, payload2);
  const diffCalls = launches.filter((cmd) => cmd.includes("diff --name-status"));
  assert.equal(diffCalls.length, 0, "repeat GET /dependencies must make zero git diff calls");
});
