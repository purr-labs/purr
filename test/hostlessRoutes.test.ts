// What every route that names no pull request in its path answers, signed in and signed out:
// its status, the shape of its body (each key path and the JSON type at it), the values that say
// which host, identity and setting it answered for (`RECORDED_VALUES`), whose account revision
// it carries, and, for a refusal, its `code` and `error`. Compared with
// test/fixtures/hostlessRoutes.json. The fixture is what clients already read: never record it
// again to make a change pass.
//
// Each request has a server, an account, a GitHub and state and cache directories of its own,
// so a route that signs out or writes a preference cannot show in another's answer. They run
// one after another: the directories are named by the environment, which the process shares.
//
// A route of one server is asked of github.com. The server lists no other route, so the
// fixture's list is checked against the route keys written anywhere under src/
// (`routesInSources`) and `HOST_ROUTES`.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { createDeviceFlow } from "../src/account/deviceFlow.ts";
import { createDisposerScope } from "../src/cache.ts";
import { HOST_ROUTES } from "../src/hostRouteTable.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { startServer } from "../src/server.ts";
import { createStorageJanitor } from "../src/storage.ts";
import { resetForTests as resetViewedSync } from "../src/viewedSync.ts";
import { createInMemorySecretStore } from "./helpers/accountFakes.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { builderGitInit, builderGitQuiet } from "./helpers/fixtureGit.ts";
import { answerRoutingByDefault, hubot } from "./helpers/multiAccountServer.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { tmpDir } from "./helpers/tmp.ts";

const GOLDEN = fileURLToPath(new URL("fixtures/hostlessRoutes.json", import.meta.url));
const SOURCES = fileURLToPath(new URL("../src/", import.meta.url));

const CLIENT_ID = "client_purr";
const ENTERPRISE = "ghe.example.com";

/**
 * The paths whose values are recorded, matched at the end of a path. They are the same on every
 * run and machine; the rest (times, ids, directories, the OS) is not, or only its shape matters.
 */
const RECORDED_VALUES = [
  "host",
  "login",
  "viewer",
  "state",
  "source",
  "mode",
  "optOut",
  "effective.reason",
  "remote.status",
  "remote.code",
  "identities[].identityKey",
  "identities[].status",
  "payload.identities[].handle",
  "ref.locator",
  "sources[].identityKey",
  // What "Check again" found.
  "needsAuthorising[].org",
  "needsAuthorising[].url",
  "subjects.github[]",
  "you[]",
];

/**
 * Who the server serves. "signed in" and "signed out" are asked of every route; the other two
 * of the routes that only answer with something to say there.
 */
type AccountState = "signed in" | "signed out" | "two identities" | "signed in on Enterprise";

interface Ask {
  /** Names the case in the fixture and in a failure. */
  name: string;
  query?: string;
  /** Sent as JSON; omitted, the request has no body. */
  body?: unknown;
}

interface Answer {
  status: number;
  /** `X-Purr-Account`: not sent, the serving account's revision after the answer, or other. */
  accountRevision: "absent" | "the account's" | "another";
  contentType?: string;
  cacheControl?: string | null;
  /** Each key path of the JSON body, with the JSON types found there. */
  body?: Record<string, string>;
  /** The values at `RECORDED_VALUES`, in the order the body holds them. */
  values?: Record<string, unknown[]>;
  code?: unknown;
  error?: unknown;
}

type Answers = Record<string, Partial<Record<AccountState, Record<string, Answer>>>>;

interface Golden {
  routes: string[];
  answers: Answers;
}

const hostOf = (state: AccountState): string =>
  state === "signed in on Enterprise" ? ENTERPRISE : "github.com";

const query = (params: Record<string, string>): string => `?${new URLSearchParams(params)}`;

/**
 * The requests each route is asked, with the account in `state`. A route that writes gets its
 * smallest valid body and, separately, `{}`.
 */
const asksOf = (state: AccountState): Record<string, Ask[]> => {
  const host = hostOf(state);
  const target = state === "two identities" ? hubot.userId : "U_octocat";
  const identityKey = builtIdentityKey(host, target);
  const pr = builtLocator(host, { owner: "octo", repo: "smoke", number: 1 });

  const get: Ask[] = [{ name: "no query" }];
  const empty: Ask = { name: "{}", body: {} };
  const write = (valid?: unknown): Ask[] => [
    valid === undefined ? { name: "no body" } : { name: "valid body", body: valid },
    empty,
  ];

  // The AI routes answer only a page that purr opened, and these requests come from none. What such
  // a page reads is the AI tests' to say.
  const unopened: Ask[] = [{ name: "from no page of purr's" }];

  return {
    "GET /api/launch": get,
    "GET /api/hosts": get,
    "POST /api/hosts/github.com/auth/keychain-retry": write(),
    "POST /api/hosts/github.com/auth/device": write(),
    "DELETE /api/hosts/github.com/auth/device": write(),
    "GET /api/hosts/github.com/auth/gh-accounts": get,
    "POST /api/hosts/github.com/auth/gh": write({ ghAccount: "octocat" }),
    "POST /api/hosts/github.com/auth/token": write({ token: "token_octocat" }),
    "POST /api/hosts/github.com/auth/identities/activate": write({ identityKey }),
    "POST /api/hosts/github.com/auth/identities/remove": write({ identityKey }),
    "POST /api/hosts/github.com/auth/identities/reach-refresh": write({ identityKey }),
    "POST /api/hosts/github.com/auth/identities/load": write({ identityKey }),
    "POST /api/hosts/github.com/auth/identities/profile": write({ identityKey }),
    "POST /api/hosts/github.com/auth/confirm": write({ identityKey }),
    "POST /api/hosts/github.com/auth/sign-out": write(),
    "GET /api/mermaid-frame": [{ name: "built" }, { name: "not built" }],
    "GET /api/events": get,
    "PUT /api/presence": [
      ...write({ window: "w1", seq: 1, prs: [] }),
      { name: "one PR", body: { window: "w1", seq: 1, prs: [pr] } },
    ],
    "GET /api/ui-state": get,
    "GET /api/whitespace-mode": get,
    "PUT /api/whitespace-mode": write({ mode: "hidden" }),
    "PUT /api/ui-state/global": write({ theme: "dark" }),
    "PUT /api/ui-state/session": write({ activeTab: null }),
    "POST /api/lists/browse": write({
      scope: "all",
      filter: "involves",
      state: "open",
      sort: "updated-desc",
    }),
    "POST /api/lists/search": write({ q: "widgets", scope: "all" }),
    "GET /api/lists/recent": get,
    "GET /api/lists/activity": [...get, { name: "one PR", query: query({ prs: pr, active: pr }) }],
    "POST /api/lists/identity": write({
      prs: [pr],
      refs: [{ host, texts: ["octo/smoke#2"] }],
    }),
    "POST /api/pr/open": write({ ref: "octo/smoke#1" }),
    "POST /api/prs/resolve": write({ text: "octo/smoke#1" }),
    "POST /api/scopes/resolve": [
      { name: "a scope saved without a server", body: { saved: "user:octo" } },
      empty,
    ],
    "GET /api/storage": get,
    "PUT /api/storage/policy": write({ idleDays: 0, maxBytes: 0 }),
    "POST /api/storage/cleanup": write({ dryRun: true }),
    "GET /api/usage": get,
    "PUT /api/usage": write({ optOut: true }),
    "POST /api/usage/notice": write(),
    "GET /api/ai/provider": unopened,
    "GET /api/ai/settings": unopened,
    "PUT /api/ai/settings": unopened,
    "PUT /api/ai/key": unopened,
    "DELETE /api/ai/key": unopened,
    "POST /api/ai/options": unopened,
    "POST /api/ai/test": unopened,
    "DELETE /api/ai/conversations": unopened,
  };
};

/** The routes also asked with an account other than the one signed in or out on github.com. */
const EXTRA_STATES: Partial<Record<AccountState, readonly string[]>> = {
  "two identities": [
    "GET /api/hosts",
    "POST /api/hosts/github.com/auth/identities/activate",
    "POST /api/hosts/github.com/auth/identities/remove",
    "POST /api/hosts/github.com/auth/identities/reach-refresh",
    "POST /api/hosts/github.com/auth/identities/load",
    "POST /api/hosts/github.com/auth/identities/profile",
    "POST /api/hosts/github.com/auth/confirm",
    "POST /api/lists/browse",
    "POST /api/lists/search",
    "GET /api/lists/activity",
    "POST /api/lists/identity",
  ],
  "signed in on Enterprise": ["GET /api/storage"],
};

/** GitHub's answers to the reads these routes make: one pull request in every list. */
const answerReads = (gh: FakeGitHub): void => {
  const rateLimit = { cost: 1, remaining: 4900, resetAt: "2099-01-01T00:00:00Z" };
  const row = {
    __typename: "PullRequest",
    number: 1,
    title: "Add widgets",
    headRefOid: "1111111111111111111111111111111111111111",
    isDraft: false,
    state: "OPEN",
    updatedAt: "2026-09-02T10:00:00Z",
    headRefName: "feature",
    baseRefName: "main",
    author: { login: "alice", __typename: "User" },
    repository: { nameWithOwner: "octo/smoke" },
    commits: { nodes: [] },
  };
  const identity = { pullRequest: row };
  gh.github.budget.record("graphql", rateLimit);
  answerRoutingByDefault(gh);
  gh.respondAlways("viewer { id login }", ({ login }) =>
    JSON.stringify({ data: { viewer: { id: `U_${login}`, login } } }),
  );
  gh.respondAlways("viewer{login", ({ login }) =>
    JSON.stringify({ data: { viewer: { login }, rateLimit } }),
  );
  gh.respondAlways(
    "nameWithOwner",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );
  gh.respondAlways(
    "search(query:$q",
    JSON.stringify({
      data: {
        search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [row] },
        rateLimit,
      },
    }),
  );
  gh.respondAlways(
    "pullRequests(",
    JSON.stringify({
      data: {
        repository: {
          pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [row] },
        },
        rateLimit,
      },
    }),
  );
  gh.respondAlways(
    "PrIdentityFields",
    JSON.stringify({ data: { p0: identity, p1: identity, rateLimit } }),
  );
};

/**
 * What GitHub lists as hubot's reach: a team, and an organisation whose SAML sign-on withholds
 * its repositories. octocat's lists stay empty, so a refresh of its own, whenever it lands,
 * shows in no answer.
 */
const answerHubotReach = (gh: FakeGitHub): void => {
  const as = { as: hubot.login };
  gh.respondAlways(
    "/user/orgs",
    { status: 200, headers: { "x-github-sso": "partial-results; organizations=101" }, body: [] },
    as,
  );
  gh.respondAlways("/organizations/101", JSON.stringify({ login: "walled" }), as);
  gh.respondAlways(
    "/user/teams",
    JSON.stringify([{ slug: "core", organization: { login: "octo" } }]),
    as,
  );
};

/** A device flow over a fake OAuth endpoint, its poll never due. */
const fakeDeviceFlow = (gh: FakeGitHub) =>
  createDeviceFlow({
    account: gh.account,
    clientId: CLIENT_ID,
    now: gh.account.now,
    fetch: async () =>
      new Response(
        JSON.stringify({
          device_code: "dev_code",
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
    sleep: (_ms, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  });

/** Starts a server for one request: its own directories, holding one reviewed PR and its clone. */
const startOwnServer = async (t: TestContext, route: string, state: AccountState, ask: Ask) => {
  const root = tmpDir(t, "purr-hostless-");
  withEnv(t, {
    PURR_STATE_DIR: join(root, "state"),
    PURR_CACHE_DIR: join(root, "cache"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
  });
  const host = hostOf(state);
  mkdirSync(storageRoot("state", host), { recursive: true });
  writeStateFile(storageRoot("state", host), "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    marks: [],
  });
  const clone = join(root, "cache", "repos", "octo", "smoke.git");
  mkdirSync(clone, { recursive: true });
  writeFileSync(join(clone, "HEAD"), "ref: refs/heads/main\n");
  resetViewedSync();

  const gh = fakeGitHub(t, {
    host,
    clientId: CLIENT_ID,
    secrets: createInMemorySecretStore(),
    defaultDeny: true,
    ...(state === "two identities" ? { others: [hubot] } : {}),
  });
  answerReads(gh);
  // "Check again" reads nothing with reach off, so its one real case has it on.
  const reach =
    route === "POST /api/hosts/github.com/auth/identities/reach-refresh" &&
    state === "two identities";
  if (reach) answerHubotReach(gh);
  await gh.account.ready;
  if (state === "signed out") await gh.account.signOut();
  assert.equal(gh.account.state().kind, state === "signed out" ? "signed-out" : "signed-in");

  const scope = createDisposerScope();
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    identities: gh.identities,
    deviceFlow: fakeDeviceFlow(gh),
    storage: createStorageJanitor({ scope }),
    reachRefresh: reach,
    mermaidFrameScript: async () => (ask.name === "not built" ? null : "/* renderer */"),
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    scope.dispose();
  });
  // The clone's remotes, which the server waits for no more than a page does: read by now.
  await gh.github.readRemoteRepo();
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { base: `http://127.0.0.1:${address.port}`, account: gh.account };
};

const jsonType = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

/** A key that names a PR or an identity, rather than a field. */
const isMapKey = (key: string): boolean => /[:#/]/.test(key);

/**
 * Each key path of `value` with the JSON types at it (a leaf, an empty array or an empty
 * object), and the values at the `RECORDED_VALUES` paths. Array indexes are `[]` and map keys
 * `*`, so paths of several entries merge.
 */
const read = (value: unknown): Required<Pick<Answer, "body" | "values">> => {
  const types = new Map<string, Set<string>>();
  const values = new Map<string, unknown[]>();
  const walk = (at: unknown, path: string): void => {
    const entries: [string, unknown][] = Array.isArray(at)
      ? at.map((item) => [`${path}[]`, item])
      : typeof at === "object" && at !== null
        ? Object.entries(at).map(([key, item]) => {
            const name = isMapKey(key) ? "*" : key;
            return [path === "" ? name : `${path}.${name}`, item];
          })
        : [];
    if (entries.length > 0) {
      for (const [next, item] of entries) walk(item, next);
      return;
    }
    types.set(path, (types.get(path) ?? new Set<string>()).add(jsonType(at)));
    const recorded = RECORDED_VALUES.some((end) => path === end || path.endsWith(`.${end}`));
    // An empty container has no value to record; its shape says it is empty.
    if (recorded && (typeof at !== "object" || at === null)) {
      values.set(path, [...(values.get(path) ?? []), at]);
    }
  };
  walk(value, "");
  const byPath = <T>(found: Map<string, T>): [string, T][] =>
    [...found].toSorted(([a], [b]) => (a < b ? -1 : 1));
  return {
    body: Object.fromEntries(
      byPath(types).map(([path, found]) => [path, [...found].toSorted().join("|")]),
    ),
    values: Object.fromEntries(byPath(values)),
  };
};

const answerTo = async (
  { base, account }: { base: string; account: FakeGitHub["account"] },
  route: string,
  ask: Ask,
): Promise<Answer> => {
  const [method, path] = route.split(" ");
  const leave = new AbortController();
  const response = await fetch(`${base}${path}${ask.query ?? ""}`, {
    method,
    signal: leave.signal,
    ...(ask.body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(ask.body) }),
  });
  const revision = response.headers.get("x-purr-account");
  const head: Pick<Answer, "status" | "accountRevision"> = {
    status: response.status,
    accountRevision:
      revision === null ? "absent" : revision === account.revision() ? "the account's" : "another",
  };
  const contentType = response.headers.get("content-type") ?? "";
  if (route === "GET /api/events") {
    // A stream that never ends: its headers are the answer.
    leave.abort();
    return { ...head, contentType, cacheControl: response.headers.get("cache-control") };
  }
  if (!contentType.startsWith("application/json")) {
    await response.arrayBuffer();
    return { ...head, contentType };
  }
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const body = (await response.json()) as Record<string, unknown>;
  return {
    ...head,
    ...read(body),
    ...(response.ok ? {} : { code: body.code ?? null, error: body.error ?? null }),
  };
};

const recordHostlessRoutes = async (t: TestContext): Promise<Answers> => {
  const answers: Answers = {};
  const states: AccountState[] = [
    "signed in",
    "signed out",
    "two identities",
    "signed in on Enterprise",
  ];
  for (const state of states) {
    for (const [route, asks] of Object.entries(asksOf(state))) {
      if (EXTRA_STATES[state]?.includes(route) === false) continue;
      for (const ask of asks) {
        // A subtest of its own, so its server, directories and environment end with it.
        await t.test(`${route}, ${state}, ${ask.name}`, async (request) => {
          const server = await startOwnServer(request, route, state, ask);
          ((answers[route] ??= {})[state] ??= {})[ask.name] = await answerTo(server, route, ask);
        });
      }
    }
  }
  return answers;
};

/**
 * The route keys (`"GET /api/…":`) written in any source file, so a route may move file, and
 * those of one host. A key holding `:` or `*` is a pattern, naming a change in its path: not one
 * of these routes.
 */
const routesInSources = (): string[] => {
  const keys = readdirSync(SOURCES, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => [
      ...readFileSync(join(SOURCES, file), "utf8").matchAll(
        /^\s*"((?:GET|POST|PUT|PATCH|DELETE) \/api\/[^"]*)":/gm,
      ),
    ])
    .map((match) => match[1]!)
    .filter((key) => !/[:*]/.test(key));
  const ofOneHost = HOST_ROUTES.map((key) => key.replace(" ", " /api/hosts/github.com/"));
  return [...new Set([...keys, ...ofOneHost])].toSorted();
};

/** An answer as one entry per field, body path and recorded path. */
const fieldsOf = (answer: Answer | undefined): Map<string, unknown> => {
  if (answer === undefined) return new Map([["answer", "none"]]);
  const { body = {}, values = {}, ...rest } = answer;
  return new Map<string, unknown>([
    ...Object.entries(rest),
    ...Object.entries(body).map(([path, type]): [string, unknown] => [`type of ${path}`, type]),
    ...Object.entries(values).map(([path, found]): [string, unknown] => [
      `value of ${path}`,
      found,
    ]),
  ]);
};

/** Each request whose answer differs from the recorded one, named, with the fields that differ. */
const differences = (got: Answers, want: Answers): string[] => {
  const flat = (answers: Answers): Map<string, Answer> =>
    new Map(
      Object.entries(answers).flatMap(([route, states]) =>
        Object.entries(states).flatMap(([state, asks]) =>
          Object.entries(asks).map(([name, answer]) => [`${route}, ${state}, ${name}`, answer]),
        ),
      ),
    );
  const [now, recorded] = [flat(got), flat(want)];
  return [...new Set([...recorded.keys(), ...now.keys()])]
    .filter((key) => !isDeepStrictEqual(now.get(key), recorded.get(key)))
    .map((key) => {
      const [before, after] = [fieldsOf(recorded.get(key)), fieldsOf(now.get(key))];
      const fields = [...new Set([...before.keys(), ...after.keys()])]
        .filter((field) => !isDeepStrictEqual(before.get(field), after.get(field)))
        .map(
          (field) =>
            `  ${field}: recorded ${JSON.stringify(before.get(field))}, answered ${JSON.stringify(after.get(field))}`,
        );
      return `${key}\n${fields.join("\n")}`;
    });
};

void test("every hostless route answers as recorded, signed in and signed out", async (t) => {
  // What the answers would otherwise take from the machine: the repository the server runs in,
  // gh's overrides of it, and the reasons telemetry is off.
  const repository = tmpDir(t, "purr-hostless-cwd-");
  builderGitInit("init", "-q", repository);
  builderGitQuiet("-C", repository, "remote", "add", "origin", "https://github.com/octo/smoke.git");
  const cwd = process.cwd();
  process.chdir(repository);
  t.after(() => process.chdir(cwd));
  withEnv(t, {
    CI: undefined,
    DO_NOT_TRACK: undefined,
    PURR_TELEMETRY: undefined,
    GH_HOST: undefined,
    GH_REPO: undefined,
    PURR_POLL_INTERVAL_MS: "600000",
  });

  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for its own fixture
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Golden;
  assert.deepEqual(routesInSources(), golden.routes, "the routes written under src/");
  assert.deepEqual(
    Object.keys(asksOf("signed in")).toSorted(),
    golden.routes,
    "the routes this test asks",
  );
  const answers = await recordHostlessRoutes(t);
  const changed = differences(answers, golden.answers);
  assert.equal(changed.length, 0, `answers differ from the fixture:\n${changed.join("\n")}`);
});
