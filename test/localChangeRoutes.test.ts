// A change a local provider serves, registered with the server: every request naming it (its
// path, a `?prs=` list, a `?pr=`, a presence body, an open) and every pre-open of it (the launch
// PR, a deferred launch) is decided for its provider first, cold or warm, so none reaches
// GitHub, chooses an identity or leases an account.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { prApiPath, UNSUPPORTED_CODE } from "@purr/api-types";
import type { Server } from "node:http";
import { launchWeb } from "../src/launch.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { PROVIDER_COLUMNS, UnservedOperationError } from "../src/providers/capabilities.ts";
import type { LocalChanges } from "../src/providers/localChanges.ts";
import { startServer, type StartServerOptions } from "../src/server.ts";
import { openSession, openSessionFor, syncCommand } from "../src/review.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { withEnv } from "./helpers/env.ts";
import { emptyReviewState, testLedger } from "./helpers/ledger.ts";
import { createLocalProvider } from "./helpers/localProvider.ts";
import { tmpDir } from "./helpers/tmp.ts";

const VIEWER = "octocat";
const KEY = "local/sandbox#1";
/** The change's locator: at this point a registered local change is named as a GitHub PR is. */
const LOCATOR = "github:github.com:local/sandbox#1";
const ENCODED = encodeURIComponent(LOCATOR);
const PATH = prApiPath({ locator: LOCATOR });

/** A repository with `main` and a `feature` branch one commit ahead. */
const sandbox = (t: TestContext): { dir: string; head: string } => {
  const dir = tmpDir(t, "purr-local-routes-");
  builderGit("init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  builderGit("-C", dir, "add", "a.ts");
  builderGit("-C", dir, "commit", "-q", "-m", "base");
  builderGit("-C", dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
  builderGit("-C", dir, "commit", "-q", "-am", "change a");
  return { dir, head: builderGit("-C", dir, "rev-parse", "HEAD") };
};

const post = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };

/** Every request form that names the local change, and the answer each must get. */
const REQUESTS: { path: string; init?: RequestInit; status: number; unsupported?: true }[] = [
  { path: `${PATH}/review`, status: 404, unsupported: true },
  { path: `${PATH}/review/ops/op-1`, status: 404, unsupported: true },
  { path: `${PATH}/sync-status`, status: 404, unsupported: true },
  { path: `${PATH}/annotations?scope=head`, status: 404, unsupported: true },
  { path: `${PATH}/merge`, status: 404, unsupported: true },
  {
    path: `${PATH}/merge/rebase-stack`,
    init: post,
    status: 404,
    unsupported: true,
  },
  { path: `${PATH}/review/viewed`, init: post, status: 404, unsupported: true },
  // A tab naming another identity: no identity is resolved for a local change at all.
  {
    path: `${PATH}/session`,
    init: { headers: { "X-Purr-Identity": "U_somebody_else" } },
    status: 200,
  },
  { path: `/api/activity?prs=${ENCODED}&active=${ENCODED}`, status: 200 },
  { path: `/api/prs/identity?prs=${ENCODED}`, status: 200 },
  {
    path: `/api/asset-proxy?url=${encodeURIComponent("https://github.com/user-attachments/assets/a")}&pr=${ENCODED}`,
    status: 404,
    unsupported: true,
  },
  {
    path: "/api/presence",
    init: {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        window: "w1",
        seq: 1,
        prs: [LOCATOR],
        acting: { [LOCATOR]: "github:github.com:U_octocat" },
      }),
    },
    status: 200,
  },
];

/** The server's own JSON answer: an error's code, an identity batch, an opened or launch ref. */
const parsed = (
  text: string,
): { code?: string; identities?: object; ref?: unknown; initialPr?: unknown } =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  JSON.parse(text) as { code?: string; identities?: object; ref?: unknown; initialPr?: unknown };

interface World {
  base: string;
  head: string;
  /** The local provider's own capability column. */
  capabilities: unknown;
  /** How many times the registration built the change's session. */
  builds: () => number;
  /** Asserts nothing after `mark()` reached GitHub or took a lease. */
  assertUntouched: () => Promise<void>;
  /** Starts the count again (after what the server does for its own account at startup). */
  mark: () => Promise<void>;
}

/** `local/sandbox#1` registered with a local provider, and a fake GitHub counting its use. */
const registered = async (t: TestContext, signedOut = false) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-local-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-local-cache-"),
    PURR_GC: "0",
  });
  const { dir, head } = sandbox(t);
  const source = createLocalProvider({
    repo: dir,
    viewer: VIEWER,
    now: () => "2026-12-01T00:00:00Z",
  }).source({
    number: 1,
    title: "Change a",
    body: "One commit.",
    author: "hubot",
    baseBranch: "main",
    headBranch: "feature",
  });
  const clone = tmpDir(t, "purr-local-clone-");
  execFileSync("git", ["init", "--bare", "-q", clone]);

  const gh = fakeGitHub(t, { login: VIEWER });
  await gh.account.ready;
  if (signedOut) await gh.account.signOut();
  // Counted from here, before any server or command starts.
  let leases = 0;
  const lease = gh.account.lease.bind(gh.account);
  gh.account.lease = (...args) => {
    leases += 1;
    return lease(...args);
  };
  let builds = 0;
  const localChanges: LocalChanges = new Map([
    [
      KEY,
      {
        open: async () => {
          builds += 1;
          return openSessionFor({
            repo: "local/sandbox",
            number: 1,
            dir: clone,
            ledger: testLedger(emptyReviewState(), { repo: "local/sandbox", number: 1 }),
            deps: { account: gh.account, scope: gh.github.scope, youLogins: () => undefined },
            capabilities: source.operations.capabilities,
            located: {
              repo: "local/sandbox",
              opened: { pr: await source.operations.open(), source },
            },
          });
        },
      },
    ],
  ]);
  let before = 0;
  let leasesBefore = 0;
  return {
    gh,
    localChanges,
    head,
    capabilities: source.operations.capabilities,
    builds: () => builds,
    mark: async () => {
      await gh.idle();
      before = gh.requests().length;
      leasesBefore = leases;
    },
    assertUntouched: async () => {
      await gh.idle();
      assert.deepEqual(
        gh
          .requests()
          .slice(before)
          .map((request) => `${request.path} ${JSON.stringify(request.body ?? "").slice(0, 80)}`),
        [],
      );
      assert.equal(leases - leasesBefore, 0);
    },
  };
};

/**
 * A server with `local/sandbox#1` registered, started with `options` by `startServer`, or by the
 * web launcher the CLI and desktop start it with. A pre-open at startup is counted too.
 */
const world = async (
  t: TestContext,
  options: Pick<StartServerOptions, "initial" | "launchTarget"> = {},
  signedOut = false,
  via: "startServer" | "launchWeb" = "startServer",
): Promise<World> => {
  const r = await registered(t, signedOut);
  const shared = {
    port: 0,
    open: false,
    github: r.gh.github,
    connectivity: r.gh.connectivity,
    account: r.gh.account,
    localChanges: r.localChanges,
  };
  let server: Server;
  if (via === "launchWeb") {
    const launched = await launchWeb({ initial: null, ...options, ...shared });
    t.after(() => launched.stopBackground());
    server = launched.server;
  } else {
    server = await startServer({ initial: null, ...options, ...shared });
  }
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    base: `http://127.0.0.1:${address.port}`,
    head: r.head,
    capabilities: r.capabilities,
    builds: r.builds,
    mark: r.mark,
    assertUntouched: r.assertUntouched,
  };
};

/** The served session of the local change: its head and the column it reports. */
const assertSession = async ({ base, head, capabilities }: World): Promise<void> => {
  const res = await fetch(`${base}${PATH}/session`);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  const payload = JSON.parse(text) as { head: string; capabilities: unknown };
  assert.equal(payload.head, head);
  // The session reports its own provider's column, never its GitHub host's.
  assert.deepEqual(payload.capabilities, capabilities);
};

void test("a registered local change reaches no GitHub path, cold or warm: no request, no lease", async (t) => {
  const w = await world(t);
  // What the server does at startup for its own account is before the count.
  await w.mark();

  const sendAll = async (when: string): Promise<void> => {
    for (const { path, init, status, unsupported } of REQUESTS) {
      const res = await fetch(`${w.base}${path}`, init);
      const text = await res.text();
      assert.equal(res.status, status, `${when} ${path}: ${text}`);
      if (unsupported) {
        assert.equal(parsed(text).code, UNSUPPORTED_CODE, path);
      }
      if (path.startsWith("/api/prs/identity")) {
        assert.deepEqual(parsed(text).identities, {}, path);
      }
    }
  };

  // Cold: no session exists yet, and the first request names the review.
  await sendAll("cold");
  await assertSession(w);
  // Warm: the session is built.
  await sendAll("warm");
  await w.assertUntouched();
});

void test("opening a registered local change by name looks up no repository and no identity", async (t) => {
  const w = await world(t);
  await w.mark();
  const res = await fetch(`${w.base}/api/pr/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ref: KEY }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.deepEqual(parsed(text).ref, {
    locator: LOCATOR,
    repoPath: "local/sandbox",
    repoName: "sandbox",
    repoOwner: "local",
    number: 1,
  });
  await assertSession(w);
  await w.assertUntouched();
});

void test("a registered local change as the launch PR opens through its provider before listening", async (t) => {
  const w = await world(t, { initial: { owner: "local", repo: "sandbox", number: 1 } });
  // The launch built it, once, with no request or lease from the start of the server on.
  assert.equal(w.builds(), 1);
  await w.assertUntouched();
  await assertSession(w);
  assert.equal(w.builds(), 1);
  await w.assertUntouched();
});

for (const signedOut of [false, true]) {
  void test(`a deferred launch naming a registered local change opens it with no account lookup (${signedOut ? "signed out" : "signed in"})`, async (t) => {
    const w = await world(t, { launchTarget: KEY }, signedOut);
    // The server starts its pre-open at startup: wait for the build, then nothing was asked.
    for (let i = 0; i < 200 && w.builds() === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(w.builds(), 1);
    await w.assertUntouched();
    const boot = await fetch(`${w.base}/api/boot`);
    const text = await boot.text();
    assert.equal(boot.status, 200, text);
    assert.deepEqual(parsed(text).initialPr, {
      locator: LOCATOR,
      repoPath: "local/sandbox",
      repoName: "sandbox",
      repoOwner: "local",
      number: 1,
    });
    // The boot's own reads (the working directory's repository, the viewer) name no PR.
    await w.mark();
    await assertSession(w);
    assert.equal(w.builds(), 1);
    await w.assertUntouched();
  });
}

void test("the web launcher registers local changes: a local launch PR reaches no GitHub path", async (t) => {
  const w = await world(
    t,
    { initial: { owner: "local", repo: "sandbox", number: 1 } },
    false,
    "launchWeb",
  );
  assert.equal(w.builds(), 1);
  await w.assertUntouched();
  await assertSession(w);
  assert.equal(w.builds(), 1);
  await w.assertUntouched();
});

void test("the terminal's status opens a registered local change through its provider, and sync refuses it", async (t) => {
  const r = await registered(t);
  const owners = createPrOwners({ host: "github.com" });
  t.after(() => owners.closeAll());
  const deps = {
    github: r.gh.github,
    connectivity: r.gh.connectivity,
    account: r.gh.account,
    youLogins: () => undefined,
  };
  const columns = () => PROVIDER_COLUMNS.github;
  await r.mark();
  const session = await openSession(KEY, owners, deps, columns, r.localChanges);
  assert.equal(session.head, r.head);
  assert.equal(r.builds(), 1);
  await assert.rejects(
    syncCommand(KEY, owners, deps, columns, r.localChanges),
    UnservedOperationError,
  );
  assert.equal(r.builds(), 1);
  await r.assertUntouched();
});
