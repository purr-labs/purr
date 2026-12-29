// One server of two hosts, github.com and an Enterprise server, each with its own fake GitHub,
// account and bare origin. Both have the same `octo/smoke#1`: one repository mirrored to the
// other, down to the commits and node ids, and one user id on both. Nothing a request or a file
// says tells them apart but the host, so whatever is kept without one meets the other's.
//
// `close` ends the server and checks every API request (REST and GraphQL) either host was ever
// sent: each carried that host's own token, for that host's account. git and image fetches never
// reach the fakes, the origins being local directories: twoEngines.test.ts checks which URLs an
// account gives its token to. `untouched` checks that acting on one host left the
// other as it was: its files, its requests and its events.

import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { prApiPath } from "@purr/api-types";

import { fingerprint } from "../../src/account/fingerprints.ts";
import { createDisposerScope } from "../../src/cache.ts";
import type { EngineOptions } from "../../src/engine.ts";
import { slotOf, type HostSource } from "../../src/hostSource.ts";
import { storageRoot } from "../../src/hostStorage.ts";
import type { LaunchOutcome } from "../../src/launchTarget.ts";
import { resetReplayForTests } from "../../src/outbox.ts";
import { PROVIDERS_DIR } from "../../src/providers/local/namespace.ts";
import { createPrOwners, type PrOwners } from "../../src/prOwners.ts";
import { resetForTests as resetUndo } from "../../src/reviewUndo.ts";
import {
  slotsOf,
  startServerWith,
  type PurrServer,
  type TopLayerOptions,
} from "../../src/server.ts";
import { createStorageJanitor, type StorageJanitor } from "../../src/storage.ts";
import { resetForTests as resetViewedSync } from "../../src/viewedSync.ts";
import { loadWhitespaceMode } from "../../src/whitespaceMode.ts";
import { builtLocator } from "./builtKeys.ts";
import { withEnv } from "./env.ts";
import { fakeGitHub, type FakeGitHub, type FakeGitHubOptions } from "./fakeGitHub.ts";
import type { FakeRecordedRequest } from "./fakeGitHubEngine.ts";
import {
  answerReviews,
  answerRoutingByDefault,
  prReadAnswer,
  pullRequest,
  reviewReadAnswer,
  statusAnswer,
} from "./multiAccountServer.ts";
import { commitFile, initRepo } from "./prServer.ts";
import { builderGit } from "./fixtureGit.ts";
import { openEvents, type SseClient } from "./sseClient.ts";
import { processTmpDir, tmpDir } from "./tmp.ts";

export const HOSTS = ["github.com", "ghe.example.com"] as const;
export type Host = (typeof HOSTS)[number];

/** `make`'s value for each host. */
const eachHost = <T>(make: (host: Host) => T): Record<Host, T> => ({
  "github.com": make("github.com"),
  "ghe.example.com": make("ghe.example.com"),
});

/** The host that is not `host`. */
export const otherThan = (host: Host): Host =>
  host === "github.com" ? "ghe.example.com" : "github.com";

/** The PR numbers of `octo/smoke` on each host, all at the same head. */
const PR_NUMBERS = [1, 2, 3] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** The one repository both hosts have: its bare form, and its commits. */
interface Mirror {
  readonly bare: string;
  /** A commit below `base`, for a review of long ago. */
  readonly older: string;
  readonly base: string;
  readonly head: string;
}

let mirror: Mirror | null = null;

/** Built once per test process, and copied to each server's origins. */
const mirrorOf = (t: TestContext): Mirror => {
  if (mirror !== null) return mirror;
  const clone = initRepo(t, "purr-two-engines-build-");
  const older = commitFile(clone, "file.txt", "line1\n", "add file.txt").oid;
  commitFile(clone, "a.ts", "export const a = 1;\n", "add a.ts");
  const base = commitFile(clone, "spaced.txt", "one\ntwo\n", "add spaced.txt").oid;
  commitFile(clone, "file.txt", "line1\nline2\n", "change file.txt");
  commitFile(clone, "a.ts", "export const a = 2;\n", "change a.ts");
  // One line changed, and one that only whitespace changed.
  const head = commitFile(clone, "spaced.txt", "  one\nTWO\n", "change spaced.txt").oid;
  const bare = join(processTmpDir("purr-two-engines-mirror-"), "smoke.git");
  builderGit("clone", "-q", "--bare", clone, bare);
  builderGit("-C", bare, "update-ref", "refs/heads/main", base);
  for (const number of PR_NUMBERS) {
    builderGit("-C", bare, "update-ref", `refs/pull/${number}/head`, head);
  }
  return (mirror = { bare, older, base, head });
};

/** The number of the PR a GraphQL read names. */
const numberOf = ({ body }: FakeRecordedRequest): number => {
  const text = JSON.stringify(body ?? "");
  return Number(/"number":(\d+)/.exec(text)?.[1] ?? /PR_smoke(\d+)/.exec(text)?.[1] ?? 1);
};

/** The aliases of a batch document (`q0: … pullRequest(number:1)`), each with its PR's number. */
const aliasesOf = ({ body }: FakeRecordedRequest): [alias: string, number: number][] => {
  const query = isRecord(body) && typeof body.query === "string" ? body.query : "";
  return [...query.matchAll(/(\w+): repository\([^)]*\)\{ pullRequest\(number:(\d+)\)/g)].map(
    ([, alias, number]) => [alias ?? "", Number(number)],
  );
};

/** Every alias's PR as a batch reads it, none of them queued, stacked or merging by itself. */
const batchAnswer = (request: FakeRecordedRequest, head: string): string =>
  JSON.stringify({
    data: Object.fromEntries(
      aliasesOf(request).map(([alias, number]) => [
        alias,
        {
          pullRequest: {
            title: `PR ${number}`,
            isDraft: false,
            state: "OPEN",
            updatedAt: "2026-09-01T00:09:00Z",
            headRefOid: head,
            headRefName: `feature-${number}`,
            baseRefName: "main",
            additions: 2,
            deletions: 0,
            changedFiles: 2,
            reviewDecision: null,
            mergeStateStatus: "CLEAN",
            mergeable: "MERGEABLE",
            isInMergeQueue: false,
            mergeQueueEntry: null,
            autoMergeRequest: null,
            author: { login: "author", __typename: "User" },
            latestReviews: { nodes: [] },
            commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
            stackEntry: null,
            stack: null,
          },
        },
      ]),
    ),
  });

/** The login each host's account has unless a test gives both the same. */
const LOGINS: Record<Host, string> = { "github.com": "octocat", "ghe.example.com": "octo-ent" };

/** The token of `host`'s account. */
export const tokenOn = (host: Host): string => `token_of_${host}`;

/** `host`'s GitHub: it answers a PR's every read, and refuses any write no test registered. */
export const githubOn = (
  t: TestContext | undefined,
  host: Host,
  head: string,
  login: string = LOGINS[host],
  options: Partial<FakeGitHubOptions> = {},
): FakeGitHub => {
  const gh = fakeGitHub(t, { host, login, token: tokenOn(host), ...options, defaultDeny: true });
  answerReviews(gh);
  gh.respondAlways("viewer{login}", reviewReadAnswer(login));
  answerRoutingByDefault(gh);
  gh.respondAlways("viewer { id login }", () => {
    const { userId, login: now } =
      gh.account.state().kind === "signed-out"
        ? { userId: "U_octocat", login }
        : (gh.account.identities()[0] ?? { userId: "U_octocat", login });
    return JSON.stringify({ data: { viewer: { id: userId, login: now } } });
  });
  gh.respondAlways("PurrPullRequestStatus", (request) => statusAnswer(numberOf(request), head));
  gh.respondAlways("query PurrPullRequest(", (request) =>
    prReadAnswer(numberOf(request), head, "author", { host }),
  );
  for (const batch of ["PrIdentityFields", "isInMergeQueue"]) {
    gh.respondAlways(batch, (request) => batchAnswer(request, head));
  }
  gh.respondAlways("MergeBoxQueue", JSON.stringify({ data: { repository: { mergeQueue: null } } }));
  gh.respondAlways(
    "commits(first:100,after:$endCursor)",
    pullRequest({
      commits: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    }),
  );
  gh.respondAlways("node(id:", (request) =>
    JSON.stringify({
      data: {
        node: { number: numberOf(request), repository: { nameWithOwner: "octo/smoke" } },
      },
    }),
  );
  return gh;
};

const originOf = (root: string, host: Host): string =>
  join(root, "origins", host, "octo", "smoke.git");

/** The engine of `host` in the test under `root`, over its fake GitHub and its own origin. */
export const engineOn = (root: string, host: Host, gh: FakeGitHub): EngineOptions => ({
  github: gh.github,
  connectivity: gh.connectivity,
  account: gh.account,
  identities: gh.identities,
  reachRefresh: false,
  cloneRemoteUrl: () => originOf(root, host),
  sleep: async () => {},
});

/** Waits until every host of `server` is ready. */
export const allReady = async (server: PurrServer): Promise<void> => {
  const slots = slotsOf(server);
  assert.ok(slots);
  await Promise.all(slots.names().map((host) => slots.whenReady(host)));
};

/** Fails unless every request `gh` was sent carried one of `allowed`, for `gh`'s account. */
export const checkTokensOf = (
  host: Host,
  gh: FakeGitHub,
  allowed: ReadonlySet<string> = new Set([fingerprint(tokenOn(host))]),
): void => {
  for (const request of gh.requests()) {
    const what = `${request.method} ${request.path} of ${host}`;
    assert.ok(allowed.has(request.authFingerprint), `${what} carried a foreign token`);
    assert.equal(request.accountKey, gh.account.key(), `${what} was another account's`);
  }
};

/** What `untouched` compares: a host's files and requests, and where the event stream was. */
export interface HostRecord {
  readonly host: Host;
  readonly files: ReadonlyMap<string, string>;
  readonly requests: number;
  readonly events: number;
}

export interface TwoEnginesOptions {
  /** How many PR locks the process holds at most, the two hosts together. */
  budget?: number;
  /** Which host's engine is first: `HOSTS`' order, or the other. */
  order?: "as-listed" | "reversed";
  /** One login on both hosts, as well as the one user id. */
  sameLogin?: boolean;
  /** The accounts a host has beside its first, which `checkTokens` knows nothing of. */
  github?: Partial<Record<Host, Partial<FakeGitHubOptions>>>;
  /** `PURR_POLL_INTERVAL_MS`: ten minutes by default, so nothing polls by itself. */
  pollIntervalMs?: number;
  /** The hosts the server has an engine for: both by default. */
  hosts?: readonly Host[];
  /** What the server is given beside its engines, asked once its directories are set. */
  top?: () => TopLayerOptions;
  /** What `host`'s engine is given beside its client. */
  engine?: (host: Host, gh: FakeGitHub) => Partial<EngineOptions>;
  /**
   * What `host`'s slot is filled by, given what would fill it: one held or failing, say. The
   * server is then answered as it listens; without it, once every host is ready.
   */
  source?: (host: Host, source: HostSource) => HostSource;
}

export interface TwoEngines {
  server: PurrServer;
  /** `StartedServer.opened`. */
  opened: Promise<LaunchOutcome>;
  gh: Record<Host, FakeGitHub>;
  /** The URL of `/api/pr/<locator>` of octo/smoke#1 on that host. */
  pr: Record<Host, string>;
  /** That PR's locator, or another number's. */
  locator: (host: Host, number?: number) => string;
  /** `pr`, for another number. */
  prUrl: (host: Host, number: number) => string;
  /** The test's own directory, with everything purr keeps and both hosts' origins in it. */
  root: string;
  events: SseClient;
  /** The server's address: `http://127.0.0.1:<port>`. */
  base: string;
  /** The PRs' head and base commits, the same on both hosts. */
  head: string;
  baseOid: string;
  /** A commit below them both. */
  older: string;
  owners: PrOwners;
  storage: StorageJanitor;
  stateDir: string;
  cacheDir: string;
  /** Where that host's records of octo/smoke#1 are: `fileOf(host, ".json")` is its review state. */
  fileOf: (host: Host, suffix: string) => string;
  /** Where that host's clone of octo/smoke is. */
  cloneOf: (host: Host) => string;
  /** The bare repository that host's octo/smoke is fetched from. */
  originOf: (host: Host) => string;
  /** Lets `host`'s account send `token` from now on: a sign-in or a switch gave it that one. */
  allowToken: (host: Host, token: string) => void;
  /** Opens the PR's session on each of `hosts` (both by default). */
  open: (...hosts: Host[]) => Promise<void>;
  /** Waits until nothing `host` has changes any more, then notes it. */
  record: (host: Host) => Promise<HostRecord>;
  /** Fails unless `before`'s host has the same files and requests, and no event named it. */
  untouched: (before: HostRecord) => Promise<void>;
  /** Fails if a request was ever sent with a token that is not its host's own. */
  checkTokens: () => void;
  close(): Promise<void>;
}

/** Every file under `dir`, but not inside `except`, by its path from `root`, with its hash. */
const filesUnder = (
  root: string,
  dir: string,
  except: readonly string[],
  into: Map<string, string>,
): void => {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (except.includes(path)) continue;
    if (entry.isDirectory()) filesUnder(root, path, except, into);
    else
      into.set(relative(root, path), createHash("sha256").update(readFileSync(path)).digest("hex"));
  }
};

/**
 * What the state and the cache directory hold that is the install's, and neither host's own: the
 * reader's settings, the local changes, and what is read from a file's or a commit's own content,
 * whichever host it came from. twoEngines.test.ts checks that a host writes nothing else there.
 */
export const SHARED = {
  state: [PROVIDERS_DIR, "storage.json", "ui", "whitespace-mode.json"],
  cache: [PROVIDERS_DIR, "blocks", "dependencies", "formatting", "highlight", "moves", "outline"],
} as const;

/** Whether an event is `host`'s: it names a locator of that host. */
export const namesHost = (event: { data: unknown }, host: Host): boolean =>
  isRecord(event.data) &&
  typeof event.data.locator === "string" &&
  event.data.locator.startsWith(`github:${host}:`);

export const startTwoEngines = async (
  t: TestContext,
  {
    budget,
    order = "as-listed",
    sameLogin = false,
    github,
    pollIntervalMs = 600_000,
    hosts = HOSTS,
    top,
    engine,
    source,
  }: TwoEnginesOptions = {},
): Promise<TwoEngines> => {
  let closed: Promise<void> | null = null;
  let end = async (): Promise<void> => {};
  let gh: Record<Host, FakeGitHub> | null = null;
  // First of all, as hooks run in the order they are given: the server of a test that failed ends
  // while its directories, its environment and the requests it waits for are still there.
  t.after(async () => {
    for (const host of HOSTS) gh?.[host].engine.dispose();
    await (closed ??= end());
  });
  const { bare, older, base: baseOid, head } = mirrorOf(t);
  const root = tmpDir(t, "purr-two-engines-");
  const stateDir = join(root, "state");
  const cacheDir = join(root, "cache");
  withEnv(t, {
    PURR_STATE_DIR: stateDir,
    PURR_CACHE_DIR: cacheDir,
    PURR_POLL_INTERVAL_MS: String(pollIntervalMs),
    PURR_VIEWED_DEBOUNCE_MS: "0",
    PURR_NO_MERGE: undefined,
  });
  const resetProcess = (): void => {
    resetUndo();
    resetReplayForTests();
    resetViewedSync();
    loadWhitespaceMode(join(root, "no-mode-saved"));
  };
  resetProcess();

  for (const host of HOSTS) cpSync(bare, originOf(root, host), { recursive: true });
  const fakes = eachHost((host) =>
    githubOn(t, host, head, sameLogin ? "octocat" : undefined, github?.[host]),
  );
  gh = fakes;
  const scope = createDisposerScope();
  const storage = createStorageJanitor({ scope });
  const owners = createPrOwners(budget === undefined ? {} : { budget });
  const servers = (order === "reversed" ? hosts.toReversed() : hosts).map((host): HostSource => {
    const given = slotOf({
      ...engineOn(root, host, fakes[host]),
      ...engine?.(host, fakes[host]),
    });
    return source?.(host, given) ?? given;
  });
  const { server, opened } = await startServerWith({
    port: 0,
    storage,
    owners,
    ...top?.(),
    servers,
  });
  let events: SseClient | null = null;
  end = async () => {
    events?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    scope.dispose();
    resetProcess();
  };
  if (source === undefined) {
    await opened;
    await allReady(server);
  }
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const stream = await openEvents(base);
  events = stream;

  const locator = (host: Host, number = 1): string =>
    builtLocator(host, { owner: "octo", repo: "smoke", number });
  const prUrl = (host: Host, number: number): string =>
    `${base}${prApiPath({ locator: locator(host, number) })}`;

  // oxlint-disable-next-line purr/no-adhoc-state -- test harness: the tokens each host may be sent
  const allowed = eachHost((host) => new Set([fingerprint(tokenOn(host))]));
  const checkTokens = (): void => {
    for (const host of HOSTS) checkTokensOf(host, fakes[host], allowed[host]);
  };

  /** A host's own files, by their path from the test's directory. */
  const filesOf = (host: Host): Map<string, string> => {
    const files = new Map<string, string>();
    const other = otherThan(host);
    // github.com's directories hold the other host's, and what is shared.
    const except =
      host === "github.com"
        ? [
            ...(["state", "cache", "repos"] as const).map((kind) => storageRoot(kind, other)),
            ...SHARED.state.map((name) => join(stateDir, name)),
            ...SHARED.cache.map((name) => join(cacheDir, name)),
          ]
        : [];
    for (const kind of ["state", "cache", "repos"] as const) {
      filesUnder(root, storageRoot(kind, host), except, files);
    }
    return files;
  };
  const settledFiles = async (host: Host): Promise<Map<string, string>> => {
    let last = filesOf(host);
    for (let quiet = 0; quiet < 3;) {
      await fakes[host].idle();
      await new Promise((resolve) => setTimeout(resolve, 15));
      const now = filesOf(host);
      const same =
        now.size === last.size && [...now].every(([path, hash]) => last.get(path) === hash);
      quiet = same ? quiet + 1 : 0;
      last = now;
    }
    return last;
  };
  const byPath = (files: ReadonlyMap<string, string>) => Object.fromEntries(files);

  return {
    server,
    opened,
    gh: fakes,
    pr: eachHost((host) => prUrl(host, 1)),
    locator,
    prUrl,
    root,
    events: stream,
    base,
    head,
    baseOid,
    older,
    owners,
    storage,
    stateDir,
    cacheDir,
    fileOf: (host, suffix) => join(storageRoot("state", host), `octo__smoke__1${suffix}`),
    cloneOf: (host) => join(storageRoot("repos", host), "octo", "smoke"),
    originOf: (host) => originOf(root, host),
    allowToken: (host, token) => void allowed[host].add(fingerprint(token)),
    open: async (...named) => {
      for (const host of named.length > 0 ? named : hosts) {
        const res = await fetch(`${prUrl(host, 1)}/session`);
        assert.equal(res.status, 200, await res.text());
      }
    },
    record: async (host) => {
      const files = await settledFiles(host);
      return {
        host,
        files,
        requests: fakes[host].requests().length,
        events: stream.events.length,
      };
    },
    untouched: async (before) => {
      const { host } = before;
      const files = await settledFiles(host);
      assert.deepEqual(byPath(files), byPath(before.files), `${host}'s files`);
      assert.deepEqual(
        fakes[host]
          .requests()
          .slice(before.requests)
          .map(({ method, path, body }) => ({ method, path, body })),
        [],
        `${host} was asked something`,
      );
      assert.deepEqual(
        stream.events.slice(before.events).filter((event) => namesHost(event, host)),
        [],
        `an event named ${host}`,
      );
    },
    checkTokens,
    close: async () => {
      await (closed ??= end());
      checkTokens();
    },
  };
};
