// A change a local provider serves, registered with the server under its provider's name: every
// request naming it by locator (its path, a `?prs=` list, an `active`, a `?pr=`, a presence body,
// an open, a resolve) and every pre-open of it (a launch target) is decided by the dispatcher
// first, cold or warm, signed in or out, so none reaches GitHub, leases an account or reads one.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CLIENT_PROTOCOL,
  CLIENT_PROTOCOL_HEADER,
  PROVIDER_UNREACHABLE_CODE,
  UNSUPPORTED_CODE,
} from "@purr/api-types";
import type { Server } from "node:http";
import type { Account } from "../src/account/account.ts";
import { createDisposerScope } from "../src/cache.ts";
import { GitError, localGitEnv, RepoMissingError } from "../src/git.ts";
import type { Deepener } from "../src/deepen.ts";
import { launchWeb } from "../src/launch.ts";
import { slotOf } from "../src/hostSource.ts";
import { startWith } from "./helpers/multiAccountServer.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { PROVIDER_COLUMNS, UnservedOperationError } from "../src/providers/capabilities.ts";
import {
  createChangeDispatch,
  type LocalChangeId,
  type LocalProviders,
} from "../src/providers/dispatch.ts";
import { createLocalSessions } from "../src/providers/localSessions.ts";
import { localChangeDir, localOriginDir } from "../src/providers/local/namespace.ts";
import { startServer, type StartServerOptions } from "../src/server.ts";
import * as reviewModule from "../src/review.ts";
import { openSession, syncCommand } from "../src/review.ts";
import { reviewKey } from "../src/reviewWrites.ts";
import { cloneDirFor } from "../src/cloneLayout.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { recordGitLaunches } from "./helpers/gitSpawnLog.ts";
import { withEnv } from "./helpers/env.ts";
import {
  createLocalProvider,
  LOCAL_TEST_COLUMN,
  localRegistration,
  TEST_PROVIDER,
  type LocalChangeSeed,
} from "./helpers/localProvider.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { launchOf, openedBy } from "./helpers/serverReads.ts";

const VIEWER = "octocat";
/** Who acts in the local provider: no GitHub login, and never reported as one. */
const LOCAL_VIEWER = "sandbox-reviewer";
const LOCATOR = "testlocal:local:sandbox#1";
const ENCODED = encodeURIComponent(LOCATOR);
const PATH = `/api/pr/${ENCODED}`;
/** The local change's ref, as every answer naming it must carry it. */
const LOCAL_REF = {
  locator: LOCATOR,
  repoPath: "local/sandbox",
  repoName: "sandbox",
  repoOwner: "local",
  number: 1,
  needsAccount: false,
  subjectsKey: TEST_PROVIDER,
  webLinks: false,
  // The provider's column, as its session reports it: the ref and the session give one answer.
  capabilities: LOCAL_TEST_COLUMN,
  providerName: TEST_PROVIDER,
};

/** A repository with `main` and a `feature` branch one commit ahead, setting `a` to `value`. */
const sandbox = (dir: string, value = 2): { dir: string; head: string } => {
  builderGit("init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  builderGit("-C", dir, "add", "a.ts");
  builderGit("-C", dir, "commit", "-q", "-m", "base");
  builderGit("-C", dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "a.ts"), `export const a = ${value};\n`);
  builderGit("-C", dir, "commit", "-q", "-am", "change a");
  return { dir, head: builderGit("-C", dir, "rev-parse", "HEAD") };
};

const SEED: LocalChangeSeed = {
  number: 1,
  title: "Change a",
  body: "One commit.",
  author: "hubot",
  baseBranch: "main",
  headBranch: "feature",
};

const post = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** What a change's entry in a batch answer carries. */
interface Entry {
  title?: string;
  state?: string;
  ref?: unknown;
}
/** The server's own JSON answer, read field by field. */
interface Json {
  code?: string;
  status?: string;
  error?: string;
  ref?: unknown;
  head?: string;
  commits?: { oid: string }[];
  capabilities?: unknown;
  pending?: unknown;
  threads?: unknown;
  offline?: unknown;
  /** A batch's entries: the tabs' activity, or their titles. */
  activity?: { locator: string; activity: Entry }[];
  identities?: { locator: string; identity: Entry }[];
  /** The accounts a batch was read as. */
  stamps?: unknown[];
}
type Answer = Json;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
const parsed = (text: string): Answer => JSON.parse(text) as Answer;
/** What a batch `answer` says of each tab, by its locator. */
const entriesOf = ({ activity, identities }: Answer): Record<string, Entry> =>
  Object.fromEntries([
    ...(activity ?? []).map((entry) => [entry.locator, entry.activity] as const),
    ...(identities ?? []).map((entry) => [entry.locator, entry.identity] as const),
  ]);
/** The request for the titles of the tabs `prs`. */
const titles = (...prs: string[]): RequestInit => json("POST", { prs, refs: [] });

/** Every request form that names the local change, the answer each must get, and its check. */
const REQUESTS: {
  path: string;
  init?: RequestInit;
  status: number;
  unsupported?: true;
  check?: (body: Answer) => void;
}[] = [
  // The change's review, from its provider's own operations.
  {
    path: `${PATH}/review`,
    status: 200,
    check: (body) => {
      assert.equal(body.pending, null);
      assert.deepEqual(body.threads, []);
    },
  },
  // An operation id's outcome, from the change's own ledger: none is held at no epoch.
  {
    path: `${PATH}/review/ops/op-1`,
    status: 200,
    check: (body) => assert.equal(body.status, "unknown-owner"),
  },
  { path: `${PATH}/sync-status`, status: 404, unsupported: true },
  { path: `${PATH}/annotations?scope=head`, status: 404, unsupported: true },
  { path: `${PATH}/merge/rebase-stack`, init: post, status: 404, unsupported: true },
  { path: `${PATH}/review/viewed`, init: post, status: 404, unsupported: true },
  // A tab naming another identity: no identity is resolved for a local change at all.
  {
    path: `${PATH}/session`,
    init: { headers: { "X-Purr-Identity": "U_somebody_else" } },
    status: 200,
    check: (body) => assert.deepEqual(body.ref, LOCAL_REF),
  },
  {
    path: `/api/lists/activity?prs=${ENCODED}&active=${ENCODED}`,
    status: 200,
    check: (body) => {
      const entries = entriesOf(body);
      assert.deepEqual(Object.keys(entries), [LOCATOR]);
      assert.equal(entries[LOCATOR]?.title, "Change a");
      assert.deepEqual(entries[LOCATOR]?.ref, LOCAL_REF);
    },
  },
  {
    path: "/api/lists/identity",
    init: titles(LOCATOR),
    status: 200,
    check: (body) => {
      const entries = entriesOf(body);
      assert.deepEqual(Object.keys(entries), [LOCATOR]);
      assert.equal(entries[LOCATOR]?.title, "Change a");
      assert.equal(entries[LOCATOR]?.state, "OPEN");
      assert.deepEqual(entries[LOCATOR]?.ref, LOCAL_REF);
    },
  },
  {
    path: "/api/presence",
    init: json("PUT", { window: "w1", seq: 1, prs: [LOCATOR], acting: { [LOCATOR]: "U_octocat" } }),
    status: 200,
  },
  {
    path: `/api/ui-state/pr/${ENCODED}`,
    init: json("PUT", { lastSeen: 1_700_000_000_000 }),
    status: 200,
  },
];

interface Registered {
  gh: ReturnType<typeof fakeGitHub>;
  /** The account the server is given: it records every member read once armed (`mark`). */
  account: Account;
  providers: LocalProviders;
  head: string;
  capabilities: unknown;
  /** How many times the registration opened a change's source. */
  builds: () => number;
  /** How many times the registration looked a change up. */
  lookups: () => number;
  /** Starts the count again (after what the server does for its own account at startup). */
  mark: () => Promise<void>;
  /** Asserts nothing after `mark()` reached GitHub or took a lease, nor (unless told) read the account. */
  assertUntouched: (options?: { accountReads?: true }) => Promise<void>;
}

/** The arguments the launcher puts first on a local-policy git child. */
const LOCAL_POLICY_ARGS = ["-c", "protocol.allow=never", "-c", "protocol.file.allow=always"];

/** A git failure as a fetch with no network raises it. */
const unreachable = (): GitError =>
  new GitError(["fetch"], 128, "fatal: unable to access: Connection refused");

/**
 * Fresh state and cache directories for the test, and the provider's own repository where the
 * local provider namespace keeps it: its origin for `sandbox`.
 */
const sandboxOrigin = (t: TestContext): { dir: string; head: string } => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-local-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-local-cache-"),
    PURR_GC: "0",
  });
  return sandbox(localOriginDir(TEST_PROVIDER, "sandbox"));
};

/** `testlocal:local:sandbox#1` registered with a local provider, and a fake GitHub counting use. */
const registered = async (
  t: TestContext,
  signedOut = false,
  durable = false,
): Promise<Registered> => {
  // Else a server reads the remotes of the directory the tests run in as it starts, with git that
  // is not the local change's.
  withEnv(t, { GH_REPO: "octo/smoke" });
  const { dir, head } = sandboxOrigin(t);
  const provider = createLocalProvider({
    repo: dir,
    viewer: LOCAL_VIEWER,
    now: () => "2026-12-01T00:00:00Z",
    ...(durable
      ? { durable: {}, capabilities: { ...LOCAL_TEST_COLUMN, batchedReview: true } }
      : {}),
  });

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
  // The account the server reads: a sentinel that records every member read once armed.
  let armed = false;
  const reads: string[] = [];
  const account = new Proxy(gh.account, {
    get: (target, property) => {
      if (armed) reads.push(String(property));
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  let builds = 0;
  let lookups = 0;
  const registration = localRegistration(
    provider,
    { sandbox: [SEED] },
    { opened: () => builds++, looked: () => lookups++ },
  );
  const providers: LocalProviders = new Map([
    [
      TEST_PROVIDER,
      {
        ...registration,
        // `broken` is a change whose lookup fails: the provider's store cannot be read. `gone`'s
        // fails as a missing repository does, `unreachable`'s as a git fetch with no network.
        // `cutoff` is found, and its open fails as `unreachable`'s lookup does. `veiled` is found,
        // but reading its display fails the same way.
        lookup: (name: string, number: number) =>
          name === "broken"
            ? Promise.reject(new Error("the provider's store is unreadable"))
            : name === "gone"
              ? Promise.reject(new RepoMissingError("the provider's repository is gone"))
              : name === "unreachable"
                ? Promise.reject(unreachable())
                : name === "cutoff"
                  ? Promise.resolve({
                      display: { owner: "local", repo: name },
                      open: () => Promise.reject(unreachable()),
                    })
                  : name === "veiled"
                    ? Promise.resolve({
                        get display(): { owner: string; repo: string } {
                          throw unreachable();
                        },
                        open: () => Promise.reject(unreachable()),
                      })
                    : registration.lookup(name, number),
      },
    ],
  ]);
  let before = 0;
  let leasesBefore = 0;
  return {
    gh,
    account,
    providers,
    head,
    capabilities: provider.capabilities,
    builds: () => builds,
    lookups: () => lookups,
    mark: async () => {
      await gh.idle();
      before = gh.requests().length;
      leasesBefore = leases;
      reads.length = 0;
      armed = true;
    },
    assertUntouched: async (options = {}) => {
      await gh.idle();
      assert.deepEqual(
        gh
          .requests()
          .slice(before)
          .map((request) => `${request.path} ${JSON.stringify(request.body ?? "").slice(0, 80)}`),
        [],
      );
      assert.equal(leases - leasesBefore, 0);
      if (!options.accountReads) assert.deepEqual(reads, [], "the account was read");
    },
  };
};

interface World extends Registered {
  base: string;
}

/**
 * A server with `testlocal:local:sandbox#1` registered, started with `options` by `startServer`,
 * or by the web launcher the CLI and desktop start it with. A pre-open at startup is counted too.
 */
const world = async (
  t: TestContext,
  options: Pick<StartServerOptions, "launchTarget"> = {},
  signedOut = false,
  via: "startServer" | "launchWeb" = "startServer",
  durable = false,
  /** What the server is given in place of the registered providers, made from them. */
  providersOf: (providers: LocalProviders) => LocalProviders = (providers) => providers,
): Promise<World> => {
  const r = await registered(t, signedOut, durable);
  const shared = {
    port: 0,
    github: { ...r.gh.github, account: r.account },
    connectivity: r.gh.connectivity,
    account: r.account,
    providers: providersOf(r.providers),
  };
  let server: Server;
  if (via === "launchWeb") {
    const { port, providers, ...engine } = shared;
    const asked = { target: options.launchTarget ?? undefined };
    const launched = await launchWeb({ servers: [slotOf(engine)], asked, port, providers });
    t.after(() => launched.stopBackground());
    await launched.opened;
    server = launched.server;
  } else {
    server = await startServer({ initial: null, ...options, ...shared });
  }
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { ...r, base: `http://127.0.0.1:${address.port}` };
};

/** The served session of the local change: its head, its commits, its column and its own ref. */
const assertSession = async ({ base, head, capabilities }: World): Promise<void> => {
  const res = await fetch(`${base}${PATH}/session`);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const payload = parsed(text);
  assert.equal(payload.head, head);
  // Its commit views are read from its own session too.
  assert.deepEqual(
    payload.commits?.map((commit) => commit.oid),
    [head],
  );
  // The session reports its own provider's column, never its GitHub host's.
  assert.deepEqual(payload.capabilities, capabilities);
  // Its ref carries the very column its session reports.
  assert.deepEqual(payload.ref, { ...LOCAL_REF, capabilities });
  // A local answer carries no account revision: it never read one.
  assert.equal(res.headers.get("x-purr-account"), null);
};

void test("a local change's hovercard and asset redemption are unserved, with no GitHub path, lease or account read", async (t) => {
  const w = await world(t);
  await w.mark();
  const reads: [string, RequestInit][] = [
    [`${PATH}/user/octocat`, {}],
    [`${PATH}/asset/e30.e30`, {}],
  ];
  for (const [tail, init] of reads) {
    const res = await fetch(`${w.base}${tail}`, init);
    assert.equal(res.status, 404, `${tail}: ${await res.clone().text()}`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
    assert.equal(((await res.json()) as { code?: string }).code, "unsupported");
  }
  await w.assertUntouched();
});

void test("a local change's asset-urls answers held or blocked with no account read and never mints", async (t) => {
  const w = await world(t);
  await w.mark();
  const res = await fetch(`${w.base}${PATH}/asset-urls`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      incarnation: "",
      urls: [
        "https://github.com/user-attachments/assets/x",
        "https://example.com/photo.png",
        "https://raw.githubusercontent.com/o/r/main/x.png",
        "https://user:pw@example.com/photo.png",
        `${w.base}/api/asset-proxy?url=https%3A%2F%2Fgithub.com%2Fuser-attachments%2Fassets%2Fx`,
        `${w.base}/api/session`,
        "javascript:alert(1)",
        "not a url",
      ],
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get("x-purr-account"), null);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const payload = (await res.json()) as { urls: { kind: string }[] };
  assert.deepEqual(payload.urls, [
    // An attachment is read with an account's token: a local change has none to choose.
    { kind: "blocked" },
    { kind: "held", host: "example.com" },
    // GitHub's public user content is read with no token: loaded as written.
    { kind: "direct" },
    { kind: "blocked" },
    { kind: "blocked" },
    { kind: "blocked" },
    { kind: "blocked" },
    { kind: "blocked" },
  ]);
  await w.assertUntouched();
});

void test("a local change's repo reads run in its own clone, with no GitHub path, lease or account read", async (t) => {
  const w = await world(t);
  withEnv(t, { GH_TOKEN: "sentinel-credential-value" });
  await w.mark();
  const launches = recordGitLaunches(t);
  const repo = `${w.base}${PATH}/repo/local/sandbox`;
  const blob = await fetch(`${repo}/blob?path=a.ts&rev=${w.head}`);
  assert.equal(blob.status, 200, await blob.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  assert.equal(((await blob.json()) as { content?: string }).content, "export const a = 2;\n");
  const raw = await fetch(`${repo}/raw?path=a.ts&rev=${w.head}`);
  assert.equal(raw.status, 200);
  assert.equal(await raw.text(), "export const a = 2;\n");
  const commit = await fetch(`${repo}/commits/${w.head}`);
  assert.equal(commit.status, 200, await commit.clone().text());
  await commit.arrayBuffer();
  // Its line history, read by the change's own session.
  const history = await fetch(`${repo}/line-history?path=a.ts&rev=${w.head}&line=1&side=RIGHT`);
  assert.equal(history.status, 200, await history.clone().text());
  assert.match(await history.text(), /"kind":"end"/);
  // Another repository is never read through the change.
  const other = await fetch(`${w.base}${PATH}/repo/octo/smoke/blob?path=a.ts&rev=${w.head}`);
  assert.equal(other.status, 400);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  assert.equal(((await other.json()) as { code?: string }).code, "repo-mismatch");
  await w.assertUntouched();
  assert.ok(launches.length > 0);
  for (const { args, env } of launches) {
    assert.deepEqual(args.slice(0, 4), LOCAL_POLICY_ARGS, args.join(" "));
    // The allowlist, plus what a blob or history read adds to never fetch a missing object.
    const { GIT_NO_LAZY_FETCH, ...rest } = env ?? {};
    assert.deepEqual(rest, localGitEnv(), args.join(" "));
    assert.ok(GIT_NO_LAZY_FETCH === undefined || GIT_NO_LAZY_FETCH === "1", args.join(" "));
  }
});

for (const signedOut of [false, true]) {
  const as = signedOut ? "signed out" : "signed in";

  void test(`a cold local session read reaches no GitHub path, takes no lease and reads no account (${as})`, async (t) => {
    const w = await world(t, {}, signedOut);
    // A credential in the server's environment, which no git child of the change may inherit.
    withEnv(t, { GH_TOKEN: "sentinel-credential-value" });
    // What the server does at startup for its own account is before the count.
    await w.mark();
    const launches = recordGitLaunches(t);
    await assertSession(w);
    assert.equal(w.builds(), 1);
    await w.assertUntouched();
    // Every git child of the session's build ran under the local policy: no transport but the
    // filesystem, and only the allowlisted environment.
    assert.ok(
      launches.some(({ args }) => args.includes("init")),
      "the change's repository was made",
    );
    assert.ok(
      launches.some(({ args }) => args.includes("fetch")),
      "the change's repository was filled",
    );
    for (const { args, env } of launches) {
      assert.deepEqual(args.slice(0, 4), LOCAL_POLICY_ARGS, args.join(" "));
      assert.deepEqual(env, localGitEnv(), args.join(" "));
    }
  });

  void test(`a local change's writes reach no GitHub path, take no lease, read no account and run only local git (${as})`, async (t) => {
    const w = await world(t, {}, signedOut, "startServer", true);
    withEnv(t, { GH_TOKEN: "sentinel-credential-value" });
    await w.mark();
    const launches = recordGitLaunches(t);
    const write = async (tail: string, method: string, body: unknown): Promise<void> => {
      const res = await fetch(`${w.base}${PATH}${tail}`, {
        method,
        headers: { "Content-Type": "application/json", [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, `${tail}: ${await res.text()}`);
      assert.equal(res.headers.get("x-purr-account"), null, tail);
    };
    // Cold: the first request is a write.
    await write("/review/comments", "POST", {
      path: "a.ts",
      line: 1,
      side: "RIGHT",
      body: "a line note",
      mode: "review",
    });
    await write("/review/submit", "POST", { event: "COMMENT" });
    const base = builderGit("-C", localOriginDir(TEST_PROVIDER, "sandbox"), "rev-parse", "main");
    await write("/marks/batch", "POST", {
      mode: "shown",
      scope: "head",
      expectedBase: base,
      expectedHead: w.head,
      changes: [],
      files: [{ path: "a.ts", reviewed: true }],
    });
    // A push the reset undoes, so its refs move.
    const origin = localOriginDir(TEST_PROVIDER, "sandbox");
    await write(`/${TEST_PROVIDER}/push`, "POST", {});
    const head = "refs/purr/changes/1/head";
    assert.notEqual(builderGit("-C", origin, "rev-parse", head), w.head);
    await write(`/${TEST_PROVIDER}/reset`, "POST", {});
    assert.equal(builderGit("-C", origin, "rev-parse", head), w.head);
    await w.assertUntouched();
    assert.ok(
      launches.some(({ args }) => args.includes("update-ref")),
      "the provider's refs moved",
    );
    for (const { args, env } of launches) {
      assert.deepEqual(args.slice(0, 4), LOCAL_POLICY_ARGS, args.join(" "));
      assert.deepEqual(env, localGitEnv(), args.join(" "));
    }
  });

  void test(`every request naming a registered local change answers from its provider, cold and warm (${as})`, async (t) => {
    const w = await world(t, {}, signedOut);
    await w.mark();
    const sendAll = async (when: string): Promise<void> => {
      for (const { path, init, status, unsupported, check } of REQUESTS) {
        const res = await fetch(`${w.base}${path}`, init);
        const text = await res.text();
        assert.equal(res.status, status, `${when} ${path}: ${text}`);
        if (unsupported) assert.equal(parsed(text).code, UNSUPPORTED_CODE, path);
        check?.(parsed(text));
      }
    };
    // Cold: no session exists yet, and the first request names the review.
    await sendAll("cold");
    await assertSession(w);
    // Warm: the session is built.
    await sendAll("warm");
    assert.equal(w.builds(), 1);
    // Telemetry reports GitHub identities only: nothing of the local provider's.
    const usage = await fetch(`${w.base}/api/usage`);
    const reported = await usage.text();
    assert.equal(usage.status, 200, reported);
    for (const local of [LOCAL_VIEWER, TEST_PROVIDER, "sandbox"]) {
      assert.ok(!reported.includes(local), `${local} in ${reported}`);
    }
    // Presence and the usage report read the account for what they keep of GitHub's.
    await w.assertUntouched({ accountReads: true });
  });

  void test(`a launch target naming a registered local change opens it before listening (${as})`, async (t) => {
    const w = await world(t, { launchTarget: LOCATOR }, signedOut);
    // The launch built it, once, before the server listened.
    assert.equal(w.builds(), 1);
    // The launch names the change by its own locator, never as a GitHub PR.
    assert.deepEqual(openedBy(await launchOf(w.base)), LOCAL_REF);
    // The launch's own read (the working directory's repository) names no PR.
    await w.mark();
    await assertSession(w);
    assert.equal(w.builds(), 1);
    await w.assertUntouched();
  });
}

void test("opening and resolving a registered local change by locator makes no GitHub call", async (t) => {
  const w = await world(t);
  await w.mark();
  const open = await fetch(`${w.base}/api/pr/open`, json("POST", { ref: LOCATOR }));
  const openText = await open.text();
  assert.equal(open.status, 200, openText);
  assert.deepEqual(parsed(openText).ref, LOCAL_REF);
  const resolved = await fetch(`${w.base}/api/prs/resolve`, json("POST", { text: LOCATOR }));
  const resolvedText = await resolved.text();
  assert.equal(resolved.status, 200, resolvedText);
  assert.deepEqual(parsed(resolvedText).ref, LOCAL_REF);
  await assertSession(w);
  await w.assertUntouched();
});

void test("the web launcher registers local providers: a local launch target reaches no GitHub path", async (t) => {
  const w = await world(t, { launchTarget: LOCATOR }, false, "launchWeb");
  assert.equal(w.builds(), 1);
  await w.mark();
  await assertSession(w);
  assert.equal(w.builds(), 1);
  await w.assertUntouched();
});

void test("a locator this server does not serve is refused with its own status and code", async (t) => {
  const w = await world(t);
  await w.mark();
  const cases: [string, number, string][] = [
    // A registered provider's change its lookup does not find.
    ["testlocal:local:nosuch#1", 404, "unserved-change"],
    ["testlocal:local:sandbox#2", 404, "unserved-change"],
    // Another GitHub host.
    ["github:ghe.example:octo/purr#1", 404, "unserved-host"],
    // A provider nobody registered, and malformed local locators.
    ["nobody:local:sandbox#1", 400, "invalid-locator"],
    ["testlocal:local:sandbox#0", 400, "invalid-locator"],
    // Another spelling of a served change's number: one change, one spelling.
    ["testlocal:local:sandbox#01", 400, "invalid-locator"],
    ["testlocal:local:sandbox#1000000000", 400, "invalid-locator"],
    ["testlocal:remote:sandbox#1", 400, "invalid-locator"],
  ];
  for (const [locator, status, code] of cases) {
    const res = await fetch(`${w.base}/api/pr/${encodeURIComponent(locator)}/session`);
    const text = await res.text();
    assert.equal(res.status, status, `${locator}: ${text}`);
    assert.equal(parsed(text).code, code, locator);
  }
  assert.equal(w.builds(), 0);
  await w.assertUntouched({ accountReads: true });
});

void test("the terminal's status opens a registered local change through its provider, and sync refuses it", async (t) => {
  const r = await registered(t);
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  const deps = {
    github: { ...r.gh.github, account: r.account },
    connectivity: r.gh.connectivity,
    account: r.account,
    youLogins: () => undefined,
  };
  const columns = () => PROVIDER_COLUMNS.github;
  const dispatch = createChangeDispatch({
    providers: r.providers,
    // A local locator names no GitHub host, so none is served here: one would be refused.
    hosts: new Set(),
  });
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const local = {
    dispatch,
    sessions: createLocalSessions({ dispatch, owners, scope }),
  };
  await r.mark();
  const session = await openSession(LOCATOR, owners, deps, columns, local);
  assert.equal(session.head, r.head);
  assert.equal(r.builds(), 1);
  await assert.rejects(syncCommand(LOCATOR, owners, deps, columns, local), UnservedOperationError);
  assert.equal(r.builds(), 1);
  await r.assertUntouched();
});

void test("two changes of one provider keep their own sessions, keys and pending reviews", async (t) => {
  const { dir, head } = sandboxOrigin(t);
  // The same number under another name: its own origin, at its own head.
  const other = sandbox(localOriginDir(TEST_PROVIDER, "other"), 3);
  assert.notEqual(other.head, head);
  const provider = createLocalProvider({
    repo: dir,
    viewer: VIEWER,
    now: () => "2026-12-01T00:00:00Z",
    capabilities: { ...LOCAL_TEST_COLUMN, batchedReview: true },
  });
  const dispatch = createChangeDispatch({
    providers: new Map([
      [TEST_PROVIDER, localRegistration(provider, { sandbox: [SEED], other: [SEED] })],
    ]),
    hosts: new Set(),
  });
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  const sessions = createLocalSessions({
    dispatch,
    owners,
    scope,
  });
  const idOf = async (locator: string): Promise<LocalChangeId> => {
    const resolution = await dispatch.resolveLocator(locator);
    assert.ok("id" in resolution && resolution.id.kind === "local", locator);
    return resolution.id;
  };
  const one = await sessions.open(await idOf(LOCATOR));
  const two = await sessions.open(await idOf("testlocal:local:other#1"));
  assert.notEqual(one, two);
  assert.notEqual(one.dir, two.dir);
  assert.equal(one.head, head);
  assert.equal(two.head, other.head);
  assert.notEqual(reviewKey(one), reviewKey(two));

  // At the operations level: the server serves no review write route for a local change yet.
  await one.source.operations.startReview({ body: "Looks close." });
  assert.notEqual(await one.source.operations.pendingReview(), null);
  assert.equal(await two.source.operations.pendingReview(), null);
});

void test("a change whose name has an underscore is served end to end", async (t) => {
  sandboxOrigin(t);
  const { dir, head } = sandbox(localOriginDir(TEST_PROVIDER, "my_change"));
  const provider = createLocalProvider({
    repo: dir,
    name: "my_change",
    viewer: LOCAL_VIEWER,
    now: () => "2026-12-01T00:00:00Z",
  });
  const gh = fakeGitHub(t, { login: VIEWER });
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    providers: new Map([[TEST_PROVIDER, localRegistration(provider, { my_change: [SEED] })]]),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const locator = "testlocal:local:my_change#1";
  const res = await fetch(
    `http://127.0.0.1:${address.port}/api/pr/${encodeURIComponent(locator)}/session`,
  );
  const answer = parsed(await res.text());
  assert.equal(res.status, 200, JSON.stringify(answer));
  assert.equal(answer.head, head);
});

void test("a change whose operations answer another column than its registration's is not served", async (t) => {
  const { dir } = sandboxOrigin(t);
  const provider = createLocalProvider({
    repo: dir,
    viewer: VIEWER,
    now: () => "2026-12-01T00:00:00Z",
  });
  // An equal column, but not the registration's own object.
  const registration = {
    ...localRegistration(provider, { sandbox: [SEED] }),
    capabilities: { ...provider.capabilities },
  };
  const dispatch = createChangeDispatch({
    providers: new Map([[TEST_PROVIDER, registration]]),
    hosts: new Set(["github.com"]),
  });
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  const sessions = createLocalSessions({
    dispatch,
    owners,
    scope,
  });
  const resolution = await dispatch.resolveLocator(LOCATOR);
  assert.ok("id" in resolution && resolution.id.kind === "local");
  await assert.rejects(sessions.open(resolution.id), /do not answer testlocal's column/);
});

void test("each global route answering only local changes reads no account", async (t) => {
  const w = await world(t);
  // Built once first, so each request below is measured on its own.
  await assertSession(w);
  const requests: [string, RequestInit | undefined][] = [
    ["/api/pr/open", json("POST", { ref: LOCATOR })],
    [`/api/lists/activity?prs=${ENCODED}`, undefined],
    [`/api/lists/activity?prs=${ENCODED}&active=${ENCODED}`, undefined],
    ["/api/lists/identity", titles(LOCATOR)],
    ["/api/prs/resolve", json("POST", { text: LOCATOR })],
    // Its UI state's bucket is the instance's, never an account's.
    [`/api/ui-state/pr/${ENCODED}`, json("PUT", { lastSeen: 1_700_000_000_000 })],
  ];
  for (const [path, init] of requests) {
    await w.mark();
    const res = await fetch(`${w.base}${path}`, init);
    const text = await res.text();
    assert.equal(res.status, 200, `${path}: ${text}`);
    assert.equal(res.headers.get("x-purr-account"), null, path);
    await w.assertUntouched();
  }
});

void test("resolving a local change's location hash reads no account and answers its ref", async (t) => {
  const w = await world(t);
  await assertSession(w);
  await w.mark();
  const res = await fetch(
    `${w.base}/api/prs/resolve`,
    json("POST", { text: `#pr=${ENCODED}&file=a.ts` }),
  );
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.deepEqual(parsed(text).ref, LOCAL_REF);
  assert.equal(res.headers.get("x-purr-account"), null);
  await w.assertUntouched();
});

void test("a cross-origin request naming a local change is refused before its provider is asked", async (t) => {
  const w = await world(t);
  await w.mark();
  const res = await fetch(`${w.base}${PATH}/session`, {
    headers: { Origin: "https://elsewhere.example" },
  });
  assert.equal(res.status, 403, await res.text());
  assert.equal(w.lookups(), 0);
  assert.equal(w.builds(), 0);
});

void test("a provider whose lookup fails answers the request with a 500", async (t) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-local-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-local-cache-"),
    PURR_GC: "0",
  });
  const gh = fakeGitHub(t, { login: VIEWER });
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    providers: new Map([
      [
        TEST_PROVIDER,
        {
          capabilities: LOCAL_TEST_COLUMN,
          lookup: () => Promise.reject(new Error("the provider's store is unreadable")),
        },
      ],
    ]),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const res = await fetch(`http://127.0.0.1:${address.port}${PATH}/session`, {
    signal: AbortSignal.timeout(5_000),
  });
  const text = await res.text();
  assert.equal(res.status, 500, text);
  assert.match(parsed(text).error ?? "", /store is unreadable/);
});

void test("the terminal's commands as the CLI calls them, with no local provider, resolve a locator first", async (t) => {
  const r = await registered(t);
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  // What GitHub is asked to open: stopped there, the argument is what matters.
  const asked: (string | undefined)[] = [];
  const github = new Proxy(r.gh.github, {
    get: (target, property) =>
      property === "pullRequest"
        ? (text: string | undefined) => {
            asked.push(text);
            return Promise.reject(new Error("stop"));
          }
        : Reflect.get(target, property, target),
  });
  const deps = {
    github,
    connectivity: r.gh.connectivity,
    account: r.account,
    youLogins: () => undefined,
  };
  const columns = () => PROVIDER_COLUMNS.github;
  // A GitHub locator reaches GitHub as its PR, never as text to look up as a branch.
  await assert.rejects(
    openSession("github:github.com:octo/smoke#7", owners, deps, columns),
    /stop/,
  );
  await assert.rejects(
    syncCommand("github:github.com:octo/smoke#7", owners, deps, columns),
    /stop/,
  );
  assert.deepEqual(asked, ["octo/smoke#7", "octo/smoke#7"]);
  // A local locator nobody serves here is refused before GitHub is asked anything.
  await r.mark();
  await assert.rejects(openSession(LOCATOR, owners, deps, columns), /invalid PR locator/);
  await assert.rejects(syncCommand(LOCATOR, owners, deps, columns), /invalid PR locator/);
  assert.equal(asked.length, 2);
  await r.assertUntouched();
});

/** A GitHub PR the fake GitHub serves no data for: its answers still read the account. */
const GITHUB_KEY = "github:github.com:octo/smoke#1";

void test("a batch says it was read as the account only where it names GitHub's PR", async (t) => {
  const w = await world(t);
  await assertSession(w);
  const github = encodeURIComponent(GITHUB_KEY);
  const batches: [string, RequestInit | undefined, number][] = [
    ["/api/lists/activity", undefined, 0],
    [`/api/lists/activity?prs=${ENCODED}&active=${github}`, undefined, 0],
    [`/api/lists/activity?prs=${ENCODED},${github}&active=${ENCODED}`, undefined, 1],
    ["/api/lists/identity", titles(LOCATOR), 0],
    ["/api/lists/identity", titles(GITHUB_KEY, LOCATOR), 1],
  ];
  for (const [path, init, stamps] of batches) {
    const res = await fetch(`${w.base}${path}`, init);
    const text = await res.text();
    assert.equal(res.status, 200, `${path}: ${text}`);
    assert.equal(parsed(text).stamps?.length, stamps, `${path}: ${text}`);
    // Never in the header, which would name one account for all of it.
    assert.equal(res.headers.get("x-purr-account"), null, path);
  }
});

void test("the retired asset proxy refuses every form before any account is read", async (t) => {
  const w = await world(t);
  const asset = encodeURIComponent("https://github.com/user-attachments/assets/a");
  const github = encodeURIComponent("github:github.com:octo/smoke#1");
  const forms: [string, RequestInit | undefined][] = [
    // No `pr`, as the global proxy was first called.
    [`/api/asset-proxy?url=${asset}`, undefined],
    // A legacy `pr`, a GitHub locator, and a local change's locator.
    [`/api/asset-proxy?url=${asset}&pr=${encodeURIComponent("octo/smoke#1")}`, undefined],
    [`/api/asset-proxy?url=${asset}&pr=${github}`, undefined],
    [`/api/asset-proxy?url=${asset}&pr=${ENCODED}`, undefined],
    // An identity header alone, and with a `pr`.
    [`/api/asset-proxy?url=${asset}`, { headers: { "X-Purr-Identity": "U_octocat" } }],
    [`/api/asset-proxy?url=${asset}&pr=${github}`, { headers: { "X-Purr-Identity": "U_octocat" } }],
    // No URL at all.
    ["/api/asset-proxy", undefined],
  ];
  for (const [path, init] of forms) {
    await w.mark();
    const res = await fetch(`${w.base}${path}`, init);
    const text = await res.text();
    assert.equal(res.status, 410, `${path}: ${text}`);
    assert.equal(parsed(text).code, "retired", path);
    assert.equal(res.headers.get("content-type")?.startsWith("application/json"), true, path);
    assert.equal(res.headers.get("x-purr-account"), null, path);
    // Nothing reached GitHub, no lease was taken, and the account was not read.
    await w.assertUntouched();
  }
  // A global profile, which reads for no change, is still answered as the account.
  w.gh.respondWhen(
    "user(login:",
    JSON.stringify({
      data: {
        user: {
          login: "octocat",
          name: null,
          bio: null,
          company: null,
          location: null,
          avatarUrl: "https://x/o.png",
        },
      },
    }),
  );
  const profile = await fetch(`${w.base}/api/hosts/github.com/user/octocat`);
  assert.equal(profile.status, 200, await profile.clone().text());
  assert.notEqual(profile.headers.get("x-purr-account"), null);
});

void test("a failure answering only local changes reads no account", async (t) => {
  const w = await world(t);
  const BROKEN = "testlocal:local:broken#1";
  // The tab batch leaves the broken tab out and answers the rest (`batchPart`).
  const requests: [string, RequestInit | undefined, number, string[]?][] = [
    ["/api/pr/open", json("POST", { ref: BROKEN }), 500],
    ["/api/lists/identity", titles(BROKEN), 200, []],
    ["/api/lists/identity", titles(LOCATOR, BROKEN), 200, [LOCATOR]],
  ];
  for (const [path, init, status, answered] of requests) {
    await w.mark();
    const res = await fetch(`${w.base}${path}`, init);
    const text = await res.text();
    assert.equal(res.status, status, `${path}: ${text}`);
    if (answered) assert.deepEqual(Object.keys(entriesOf(parsed(text))), answered, path);
    assert.equal(res.headers.get("x-purr-account"), null, path);
    await w.assertUntouched();
  }
});

void test("a stray local change on a route that reads none keeps the account revision", async (t) => {
  const w = await world(t);
  await assertSession(w);
  for (const path of [`/api/usage?pr=${ENCODED}`, `/api/ui-state?pr=${ENCODED}`]) {
    const res = await fetch(`${w.base}${path}`);
    const text = await res.text();
    assert.equal(res.status, 200, `${path}: ${text}`);
    assert.notEqual(res.headers.get("x-purr-account"), null, path);
  }
});

void test("a presence body its parser refuses is an account-stamped 400, however large its acting", async (t) => {
  const w = await world(t);
  const acting: Record<string, string> = {};
  for (let index = 1; index <= 300_000; index++) acting[`testlocal:local:sandbox#${index}`] = "1";
  const started = performance.now();
  const res = await fetch(
    `${w.base}/api/presence`,
    json("PUT", { window: "w1", seq: 1, prs: [LOCATOR], acting }),
  );
  const text = await res.text();
  assert.equal(res.status, 400, text);
  assert.ok(performance.now() - started < 5_000, "the refusal took too long");
  // Nothing validated names a change: the refusal is answered as any other, with the account.
  assert.notEqual(res.headers.get("x-purr-account"), null);
});

void test("a local lookup's missing repository answers local-copy-gone with no account", async (t) => {
  const w = await world(t);
  await w.mark();
  const res = await fetch(
    `${w.base}/api/pr/${encodeURIComponent("testlocal:local:gone#1")}/session`,
  );
  const answer = parsed(await res.text());
  assert.equal(res.status, 503);
  assert.equal(answer.code, "local-copy-gone");
  assert.equal(res.headers.get("x-purr-account"), null);
  await w.assertUntouched();
});

void test("a presence naming only local changes reads no account", async (t) => {
  const w = await world(t);
  await assertSession(w);
  await w.mark();
  const res = await fetch(
    `${w.base}/api/presence`,
    json("PUT", { window: "w1", seq: 1, prs: [LOCATOR], acting: { [LOCATOR]: "1" } }),
  );
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.equal(res.headers.get("x-purr-account"), null);
  await w.assertUntouched();
});

void test("a local provider's network failure, in its lookup or its open, names that provider and leaves GitHub online", async (t) => {
  const w = await world(t);
  for (const name of ["unreachable", "cutoff"]) {
    await w.mark();
    const res = await fetch(
      `${w.base}/api/pr/${encodeURIComponent(`testlocal:local:${name}#1`)}/session`,
    );
    const answer = parsed(await res.text());
    assert.equal(res.status, 503, name);
    // Named as the provider that failed, and never GitHub's offline answer.
    assert.equal(answer.code, PROVIDER_UNREACHABLE_CODE, name);
    assert.equal(answer.error, "testlocal is unreachable", name);
    assert.equal(answer.offline, undefined, name);
    assert.equal(res.headers.get("x-purr-account"), null, name);
    await w.assertUntouched();
    assert.equal(w.gh.connectivity.isOnline(), true, `${name}: GitHub marked offline`);
  }
});

void test("a presence naming no identity for a local tab reads no account", async (t) => {
  const w = await world(t);
  await assertSession(w);
  for (const acting of [undefined, {}]) {
    await w.mark();
    const res = await fetch(
      `${w.base}/api/presence`,
      json("PUT", { window: "w1", seq: acting ? 2 : 1, prs: [LOCATOR], acting }),
    );
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.equal(res.headers.get("x-purr-account"), null);
    await w.assertUntouched();
  }
});

/**
 * The tab batches (`/api/lists/activity`, `/api/lists/identity`) naming GitHub's PR and the local change
 * `locator`: each answers 200 with GitHub's PR and leaves the local tab out, so one tab that can't
 * be read now never costs the others theirs.
 */
const assertLeftOut = async (w: World, locator: string): Promise<void> => {
  const local = encodeURIComponent(locator);
  const github = encodeURIComponent(GITHUB_KEY);
  // GitHub's PR has an identity to answer, so a batch answering no tab at all can't pass.
  w.gh.respondWhen(
    "PrIdentityFields",
    JSON.stringify({
      data: {
        p0: {
          pullRequest: {
            title: "GitHub's tab",
            headRefOid: "1111111111111111111111111111111111111111",
            isDraft: false,
            state: "OPEN",
            updatedAt: "2026-12-01T00:00:00Z",
            headRefName: "feature",
            baseRefName: "main",
            author: { login: "alice", __typename: "User" },
          },
        },
        rateLimit: { cost: 1, remaining: 4996, resetAt: "2099-01-01T01:00:00Z" },
      },
    }),
  );
  const activity = `/api/lists/activity?prs=${github},${local}&active=${local}`;
  const identity = "/api/lists/identity";
  for (const [path, init] of [
    [activity, undefined],
    [identity, titles(GITHUB_KEY, locator)],
  ] as const) {
    const res = await fetch(`${w.base}${path}`, init);
    const text = await res.text();
    assert.equal(res.status, 200, `${path}: ${text}`);
    const answered = entriesOf(parsed(text));
    assert.equal(answered[locator], undefined, `${path}: the local tab was answered`);
    assert.ok(answered[GITHUB_KEY], `${path}: GitHub's PR was left out`);
    if (path === identity) assert.equal(answered[GITHUB_KEY]?.title, "GitHub's tab");
  }
  assert.equal(w.gh.connectivity.isOnline(), true, "a local failure marked GitHub offline");
};

for (const name of ["unreachable", "veiled", "cutoff"]) {
  void test(`a local provider's failure in a tab batch beside GitHub's PR leaves only that tab out, and GitHub online (${name})`, async (t) => {
    await assertLeftOut(await world(t), `testlocal:local:${name}#1`);
  });
}

void test("a local tab another purr owns is left out of the tab batches, and every other tab is answered", async (t) => {
  const w = await world(t);
  // Another purr server (sharing this one's state) opens the change, taking its ownership.
  const other = await startServer({
    initial: null,
    port: 0,
    github: { ...w.gh.github, account: w.account },
    connectivity: w.gh.connectivity,
    account: w.account,
    providers: w.providers,
  });
  t.after(() => other.close());
  const address = other.address();
  assert.ok(address && typeof address !== "string");
  const taken = await fetch(`http://127.0.0.1:${address.port}${PATH}/session`);
  assert.equal(taken.status, 200, await taken.text());
  // This server is refused the change's own reads, as before.
  const refused = await fetch(`${w.base}${PATH}/session`);
  assert.equal(parsed(await refused.text()).code, "owned_elsewhere");
  await assertLeftOut(w, LOCATOR);
});

void test("GitHub's own network failure from git still marks GitHub offline", async (t) => {
  const failing: Deepener = {
    ensure: () => Promise.reject(unreachable()),
    state: () => Promise.reject(unreachable()),
    cancel: () => Promise.reject(unreachable()),
    activeDirs: () => new Set(),
    finishing: () => false,
    stopAll: () => {},
    release: () => {},
    onComplete: () => () => {},
  };
  const s = await startWith(t, "purr-github-git-offline-", {}, { deepen: () => failing });
  // purr's own bare clone of octo/smoke in the cache, whose download state the route reads.
  const dir = cloneDirFor({ host: "github.com", owner: "octo", repo: "smoke" });
  mkdirSync(dirname(dir), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", dir]);
  const res = await fetch(`${new URL(s.pr).origin}/api/hosts/github.com/repos/octo/smoke/clone`);
  const answer = parsed(await res.text());
  assert.equal(res.status, 503, JSON.stringify(answer));
  assert.equal(answer.offline, true);
  assert.equal(s.gh.connectivity.isOnline(), false);
});

/** What the change routes' answers carry, read field by field. */
interface RouteAnswer {
  code?: string;
  head?: string;
  content?: string;
  owner?: string;
  repo?: string;
  next?: unknown;
  diffs?: unknown[];
  sides?: unknown[];
  snippets?: unknown[];
  moves?: unknown;
  items?: unknown;
  screens?: unknown;
  notes?: { id: string }[];
  prState?: string;
  operations?: { opId: string; state: string; revision: string; acked: boolean }[];
  stamp?: { epoch: number; revision: number };
  commits?: { oid: string }[];
  box?: {
    headRefOid: string;
    gate: string;
    canMerge: boolean;
    prState: string;
    startActions: { action: string; pin: string }[];
  } | null;
  boxError?: { code: string; error: string } | null;
  operation?: { state: string; locator: string; origin: string; opId?: string };
  checks?: { prState?: string };
}
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
const routeAnswer = (text: string): RouteAnswer => JSON.parse(text) as RouteAnswer;

/** A request with a body, sent as the current client sends its writes. */
const sent = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json", [CLIENT_PROTOCOL_HEADER]: CLIENT_PROTOCOL },
  body: JSON.stringify(body),
});

/**
 * One request to each route GitHub's PRs and local changes share (the neutral handlers), for
 * the change whose head is `head` on `base`: each must answer from the change's own session, never
 * as unserved. `check` reads what only that route answers.
 */
const changeRouteRequests = (
  head: string,
  base: string,
  blob: string,
): {
  route: string;
  tail: string;
  init?: RequestInit;
  status?: number;
  check?: (body: RouteAnswer) => void;
}[] => [
  {
    route: "GET diff",
    tail: "/diff?path=a.ts",
    check: (body) => assert.match(JSON.stringify(body), /export const a = 2;/),
  },
  {
    route: "GET patch",
    tail: "/patch?path=a.ts",
    check: (body) => assert.match(JSON.stringify(body), /\+export const a = 2;/),
  },
  {
    route: "GET shape",
    tail: "/shape",
    check: (body) => assert.match(JSON.stringify(body), /a\.ts/),
  },
  {
    route: "GET same-edits",
    tail: "/same-edits?path=a.ts",
    check: (body) => assert.match(JSON.stringify(body), /"swaps":\[\]/),
  },
  {
    route: "POST diff/bulk",
    tail: "/diff/bulk",
    init: sent("POST", { paths: ["a.ts"], context: 3 }),
    check: (body) => assert.equal(body.diffs?.length, 1),
  },
  {
    route: "GET moves",
    tail: "/moves",
    check: (body) => assert.ok(Array.isArray(body.moves)),
  },
  // No move has this id: the route's own answer, never an unserved one.
  {
    route: "GET moves/compare",
    tail: `/moves/compare?id=none&base=${base}&head=${head}`,
    status: 404,
  },
  {
    route: "GET moves/since-review",
    tail: "/moves/since-review",
    check: (body) => assert.ok(Array.isArray(body.moves)),
  },
  {
    route: "GET moves/since-review/compare",
    tail: "/moves/since-review/compare?id=none",
    status: 404,
  },
  {
    route: "GET range",
    tail: `/range?from=${head}&to=${head}`,
    check: (body) => assert.match(JSON.stringify(body), /a\.ts/),
  },
  {
    route: "GET blame",
    tail: "/blame?path=a.ts&rev=head&all=true",
    check: (body) => assert.match(JSON.stringify(body), new RegExp(head)),
  },
  {
    route: "GET linemap",
    tail: "/linemap?from=base&fromPath=a.ts&to=head&toPath=a.ts",
    check: (body) => assert.ok(body),
  },
  {
    route: "GET lines",
    tail: "/lines?path=a.ts&rev=head&from=1&to=1",
    check: (body) => assert.match(JSON.stringify(body), /export const a = 2;/),
  },
  {
    route: "GET highlight",
    tail: `/highlight?path=a.ts&rev=${head}`,
    check: (body) => assert.ok(body),
  },
  {
    route: "POST highlight/bulk",
    tail: "/highlight/bulk",
    init: sent("POST", { sides: [{ rev: head, path: "a.ts" }] }),
    check: (body) => assert.equal(body.sides?.length, 1),
  },
  {
    route: "POST highlight/snippets",
    tail: "/highlight/snippets",
    init: sent("POST", { snippets: [{ language: "typescript", text: "const a = 1;" }] }),
    check: (body) => assert.equal(body.snippets?.length, 1),
  },
  { route: "GET symbols", tail: "/symbols?path=a.ts", check: (body) => assert.ok(body) },
  {
    route: "GET definition",
    tail: "/definition?path=a.ts&line=1&column=14",
    check: (body) => assert.ok(body),
  },
  {
    route: "GET definitions",
    tail: "/definitions?path=a.ts&from=1&to=100",
    check: (body) => assert.ok(body),
  },
  {
    route: "GET rabbit-hole",
    tail: "/rabbit-hole?path=a.ts&line=1&column=14",
    check: (body) => assert.ok(body),
  },
  {
    route: "GET history",
    tail: "/history?path=a.ts&rev=head",
    check: (body) => assert.match(JSON.stringify(body), new RegExp(head)),
  },
  {
    route: "GET blob",
    tail: `/blob?path=a.ts&rev=${head}`,
    check: (body) => {
      assert.equal(body.content, "export const a = 2;\n");
      // Shown as the change's own rows show it, never as a GitHub repository.
      assert.deepEqual([body.owner, body.repo], ["local", "sandbox"]);
    },
  },
  {
    route: "GET commit",
    tail: `/commit?oid=${head}`,
    check: (body) => assert.match(JSON.stringify(body), /change a/),
  },
  {
    route: "GET commit/next",
    tail: `/commit/next?oid=${head}`,
    check: (body) => assert.equal(body.next, null),
  },
  {
    route: "GET commit/diff",
    tail: `/commit/diff?oid=${head}`,
    check: (body) => assert.match(JSON.stringify(body), /export const a = 2;/),
  },
  {
    route: "GET search",
    tail: "/search?q=export&mode=diff",
    check: (body) => assert.match(JSON.stringify(body), /a\.ts/),
  },
  {
    route: "GET dependencies",
    tail: "/dependencies",
    check: (body) => assert.deepEqual(body.items, []),
  },
  // An invalid query is refused by the route itself, before any registry is asked.
  {
    route: "GET dependency-insight",
    tail: "/dependency-insight?ecosystem=none&name=",
    status: 400,
  },
  {
    route: "POST dependency-screen",
    tail: "/dependency-screen",
    init: sent("POST", { items: [] }),
    check: (body) => assert.deepEqual(body.screens, []),
  },
  {
    route: "GET notes",
    tail: "/notes",
    check: (body) => assert.deepEqual(body.notes, []),
  },
  {
    route: "POST notes",
    tail: "/notes",
    init: sent("POST", { blobSha: blob, line: 1, side: "RIGHT", name: "a note" }),
    check: (body) => assert.match(JSON.stringify(body), /a note/),
  },
  {
    route: "GET marks",
    tail: "/marks?scope=head",
    check: (body) => assert.equal(body.head, head),
  },
  {
    route: "GET checks",
    tail: "/checks",
    check: (body) => assert.equal(body.prState, "OPEN"),
  },
];

void test("every change route answers a local change from its own session, with no GitHub path, lease or account read", async (t) => {
  const w = await world(t);
  const origin = localOriginDir(TEST_PROVIDER, "sandbox");
  const base = builderGit("-C", origin, "rev-parse", "main");
  const blob = builderGit("-C", origin, "rev-parse", `${w.head}:a.ts`);
  await w.mark();
  for (const { route, tail, init, status = 200, check } of changeRouteRequests(
    w.head,
    base,
    blob,
  )) {
    const res = await fetch(`${w.base}${PATH}${tail}`, init);
    const text = await res.text();
    assert.equal(res.status, status, `${route}: ${text}`);
    assert.equal(res.headers.get("x-purr-account"), null, route);
    const body = routeAnswer(text);
    assert.notEqual(body.code, UNSUPPORTED_CODE, route);
    check?.(body);
  }
  // A note is edited and removed by its id, as GitHub's notes are.
  const notes = routeAnswer(await (await fetch(`${w.base}${PATH}/notes`)).text()).notes ?? [];
  const id = notes[0]?.id ?? "";
  const renamed = await fetch(`${w.base}${PATH}/notes/${id}`, sent("PATCH", { name: "renamed" }));
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.match(await renamed.text(), /renamed/);
  const removed = await fetch(`${w.base}${PATH}/notes/${id}`, sent("DELETE", {}));
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.deepEqual(routeAnswer(await removed.text()).notes, []);
  await w.assertUntouched();
});

void test("a local change's move comparison is cached in its own namespace, never purr's shared moves cache", async (t) => {
  const w = await world(t);
  const origin = localOriginDir(TEST_PROVIDER, "sandbox");
  const base = builderGit("-C", origin, "rev-parse", "main");
  const res = await fetch(`${w.base}${PATH}/moves/compare?id=none&base=${base}&head=${w.head}`);
  // No move has this id: the comparison's own answer, once the change's moves are read.
  assert.equal(res.status, 404, await res.text());
  const own = join(localChangeDir("cache", TEST_PROVIDER, "sandbox", 1), "moves");
  const shared = join(process.env.PURR_CACHE_DIR ?? "", "moves");
  const deadline = Date.now() + 5000;
  while (!existsSync(own) && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- waiting for the cache write to land
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(existsSync(own), "the change's own moves cache");
  assert.equal(existsSync(shared), false, "nothing in the shared moves cache");
});

void test("a local change's bulk diff builds its commit views once, however many files it asks for", async (t) => {
  const w = await world(t);
  const origin = localOriginDir(TEST_PROVIDER, "sandbox");
  const paths = Array.from({ length: 15 }, (_, i) => `f${String(i)}.ts`);
  for (const path of paths)
    writeFileSync(join(origin, path), `export const f${path.length} = 1;\n`);
  builderGit("-C", origin, "add", ...paths);
  builderGit("-C", origin, "commit", "-q", "-m", "fifteen files");
  const session = await fetch(`${w.base}${PATH}/session`);
  assert.equal(session.status, 200, await session.clone().text());
  const runner = "bun:test";
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Bun's test module, untyped here
  const { spyOn } = (await import(runner)) as {
    spyOn: (on: object, name: string) => { mock: { calls: unknown[] }; mockRestore: () => void };
  };
  const built = spyOn(reviewModule, "commitViews");
  t.after(() => built.mockRestore());
  const res = await fetch(`${w.base}${PATH}/diff/bulk`, sent("POST", { paths, context: 3 }));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(routeAnswer(await res.text()).diffs?.length, paths.length);
  assert.equal(built.mock.calls.length, 1);
});
