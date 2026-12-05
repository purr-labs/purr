// One identity does no routing work (PR 4b, Task 1; spec §12). Recorded on the base (PR 4a),
// before routing exists, and run unchanged by every later task: with one identity, a new
// tab, a row identity (`?via=`), the launch PR and a browse page send exactly the GitHub
// requests they send today, and nothing reads or writes `identity-choices.json`. The same
// holds with a second stored identity that cannot act (its keychain entry is gone), with a
// choices file left by an earlier two-identity period, and on a legacy gh install whose user
// is not known yet.
//
// Each step logs:
//   - github: every fake-GitHub request, as its operation (GraphQL operation name, else the
//     first field under `pullRequest`, else the REST method and path) and the login sent as;
//   - secretReads: keychain reads in the step, per key;
//   - answers: each purr route's status, and for `GET …/acting` its body without the
//     revision (compared with `account.revision()` instead: `rev=current` / `rev=stale`),
//     for the browse page its keys, rows and viewer.
// And every test checks the server's remembered-choices spy (`choicesCalls`, from
// `startPrServer`): nothing opened, looked up, remembered or forgotten, so even a read whose
// failure would not show is caught.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { IDENTITY_CHOICES_FILE } from "../src/identityChoices.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import {
  asHubot,
  hubot,
  startSingleIdentity,
  startWith,
  type SingleIdentity,
} from "./helpers/multiAccountServer.ts";

/** octocat's identity key, as a browse row names it in `?via=`. */
const OCTOCAT_KEY = "github:github.com:U_octocat";

interface StepLog {
  step: string;
  github: string[];
  secretReads: Record<string, number>;
  answers: string[];
}

/** What a step needs of a started server. */
interface Started {
  pr: string;
  gh: FakeGitHub;
  /** Every use of the server's remembered identity choices. */
  choicesCalls: string[];
  /** Every fs call naming `IDENTITY_CHOICES_FILE` through the injected `JsonFileSystem`. */
  choicesFsCalls: string[];
}

const queryText = (body: unknown): string =>
  typeof body === "object" && body !== null && "query" in body && typeof body.query === "string"
    ? body.query
    : JSON.stringify(body);

/** A request as its operation: a GraphQL operation name, else the first field it selects. */
const operationOf = (request: FakeRecordedRequest): string => {
  if (request.endpoint !== "graphql") return `${request.method} ${request.path}`;
  const query = queryText(request.body);
  const named = /^\s*(query|mutation)\s+(\w+)/.exec(query);
  if (named) return `${named[1]} ${named[2]}`;
  const field = /pullRequest\([^)]*\)\s*\{\s*(\w+)/.exec(query);
  if (field) return `query pullRequest.${field[1]}`;
  const top = /^\s*(?:query\b[^{]*)?\{\s*(\w+)/.exec(query);
  return top ? `query ${top[1]}` : `query ${query.replace(/\s+/g, " ")}`;
};

const asRecord = (text: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? { ...value } : {};
  } catch {
    return {};
  }
};

/**
 * No request so far is a routing or write-access read (the names routing gives them), and
 * the remembered choices were never used.
 */
const assertNoRoutingWork = ({ gh, choicesCalls, choicesFsCalls }: Started): void => {
  assert.deepEqual(choicesCalls, [], "the remembered choices were used");
  assert.deepEqual(choicesFsCalls, [], "the choices file was touched on disk");
  for (const request of gh.requests()) {
    const text = queryText(request.body);
    assert.ok(!text.includes("PurrPullRequestRouting"), `a routing read: ${operationOf(request)}`);
    assert.ok(!text.includes("PurrRepoPermission"), `a permission read: ${operationOf(request)}`);
  }
};

/** Every path under `dir` named `name`, files and directories alike. */
const findNamed = (dir: string, name: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
    (path) => path === name || path.endsWith(`/${name}`),
  );

/** Logs the steps of one run: the requests, keychain reads and answers since the last step. */
const recorder = (s: Started) => {
  const log: StepLog[] = [];
  const origin = new URL(s.pr).origin;
  let requestsSeen = s.gh.requests().length;
  let readsSeen = s.gh.account.secretReads();
  let answers: string[] = [];

  /** `path`: under the PR (`/session`) or the whole app (`/api/prs/browse`). No identity named. */
  const get = async (label: string, path: string): Promise<void> => {
    const res = await fetch(path.startsWith("/api/") ? `${origin}${path}` : `${s.pr}${path}`);
    const body = asRecord(await res.text());
    const rev = res.headers.get("x-purr-account") === s.gh.account.revision() ? "current" : "stale";
    if (label === "GET acting") {
      const { revision, ...rest } = body;
      const revisionIs = revision === s.gh.account.revision() ? "current" : "stale";
      answers.push(
        `${label} → ${res.status} ${JSON.stringify(rest)} revision=${revisionIs} rev=${rev}`,
      );
    } else if (label === "GET browse") {
      const rows = Array.isArray(body.rows) ? body.rows : [];
      const keys = Object.keys(body).toSorted().join(",");
      const shown = rows.map((row: unknown) => {
        const { repoPath, number } = asRecord(JSON.stringify(row));
        return `${String(repoPath)}#${String(number)}`;
      });
      answers.push(
        `${label} → ${res.status} keys=${keys} rows=${shown.join(",")} viewer=${String(body.viewer)} rev=${rev}`,
      );
    } else {
      const code = typeof body.code === "string" ? ` ${body.code}` : "";
      answers.push(`${label} → ${res.status}${code} rev=${rev}`);
    }
  };

  const step = async (name: string): Promise<void> => {
    await s.gh.idle();
    const requests = s.gh.requests().slice(requestsSeen);
    requestsSeen += requests.length;
    const reads = s.gh.account.secretReads();
    const readDelta: Record<string, number> = {};
    for (const [key, count] of Object.entries(reads)) {
      const delta = count - (readsSeen[key] ?? 0);
      if (delta !== 0) readDelta[key] = delta;
    }
    readsSeen = reads;
    log.push({
      step: name,
      github: requests.map((r) => `${operationOf(r)} as ${r.login ?? "unverified"}`),
      secretReads: readDelta,
      answers,
    });
    answers = [];
  };

  return { log, get, step };
};

const searchAnswer = JSON.stringify({
  data: {
    search: {
      issueCount: 1,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          __typename: "PullRequest",
          number: 1,
          title: "PR 1",
          repository: { nameWithOwner: "octo/smoke" },
          commits: { nodes: [] },
        },
      ],
    },
    rateLimit: { cost: 1, remaining: 4900, resetAt: "2026-09-02T01:00:00Z" },
  },
});

/**
 * A new tab on PR 1, as the web client opens one: its acting read naming no identity
 * (`?via=` when `via`, as a browse row would send it), then its session read; then one
 * browse page of involvement.
 */
const openNewTab = async (s: Started, { via }: { via?: string } = {}): Promise<StepLog[]> => {
  const rec = recorder(s);
  await rec.get(
    "GET acting",
    via === undefined ? "/acting" : `/acting?via=${encodeURIComponent(via)}`,
  );
  await rec.step("acting");
  await rec.get("GET session", "/session");
  await rec.step("session");
  s.gh.respondWhen("search(query:$q", searchAnswer);
  await rec.get("GET browse", "/api/prs/browse?filter=involves");
  await rec.step("browse");
  return rec.log;
};

// `viewer=author`: the fake's build answer to the viewer read, which the session build
// leaves unused, answers the browse page's.
const EXPECTED_NEW_TAB: StepLog[] = [
  {
    step: "acting",
    github: [],
    secretReads: {},
    answers: [
      'GET acting → 200 {"login":"octocat","label":null,"color":"purple","scopes":{"repo":{"key":"octo/smoke","label":"octo/smoke"},"owner":{"key":"octo","label":"octo"}},"identityKey":"github:github.com:U_octocat","notice":null,"choices":[]} revision=current rev=current',
    ],
  },
  {
    step: "session",
    github: [
      "query PurrPullRequest as octocat",
      "query pullRequest.baseRef as octocat",
      "query pullRequest.commits as octocat",
      "query pullRequest.files as octocat",
      "query PurrPullRequestStatus as octocat",
      "query pullRequest.baseRefName as octocat",
    ],
    secretReads: {},
    answers: ["GET session → 200 rev=current"],
  },
  {
    step: "browse",
    github: ["query search as octocat", "query viewer as octocat"],
    secretReads: {},
    answers: [
      "GET browse → 200 keys=remote,rows,total,viewer rows=octo/smoke#1 viewer=author rev=current",
    ],
  },
];

/**
 * The same steps with a second stored identity that cannot act: the same requests, and the
 * browse answer lists both stored identities in `sources`.
 */
const EXPECTED_NEW_TAB_TWO_STORED: StepLog[] = EXPECTED_NEW_TAB.map((step) =>
  step.step === "browse"
    ? {
        ...step,
        answers: step.answers.map((answer) =>
          answer.replace("keys=remote,rows,total,viewer", "keys=remote,rows,sources,total,viewer"),
        ),
      }
    : step,
);

void test("one identity opens a new tab with no routing request", async (t) => {
  const s = await startSingleIdentity(t, "purr-routing-single-");
  const log = await openNewTab(s);
  assert.deepEqual(log, EXPECTED_NEW_TAB);
  assertNoRoutingWork(s);
});

void test("one identity ignores a row identity", async (t) => {
  const s = await startSingleIdentity(t, "purr-routing-single-via-");
  const log = await openNewTab(s, { via: OCTOCAT_KEY });
  assert.deepEqual(log, EXPECTED_NEW_TAB);
  assertNoRoutingWork(s);
});

const EXPECTED_LAUNCH: StepLog[] = [
  {
    step: "launch",
    github: [
      "query PurrPullRequest as octocat",
      "query pullRequest.baseRef as octocat",
      "query pullRequest.commits as octocat",
      "query pullRequest.files as octocat",
    ],
    secretReads: { "github.com:U_octocat": 1 },
    answers: [],
  },
  {
    step: "acting",
    github: [],
    secretReads: {},
    answers: [
      'GET acting → 200 {"login":"octocat","label":null,"color":"purple","scopes":{"repo":{"key":"octo/smoke","label":"octo/smoke"},"owner":{"key":"octo","label":"octo"}},"identityKey":"github:github.com:U_octocat","notice":null,"choices":[]} revision=current rev=current',
    ],
  },
  {
    step: "session",
    github: ["query PurrPullRequestStatus as octocat", "query pullRequest.baseRefName as octocat"],
    secretReads: {},
    answers: ["GET session → 200 rev=current"],
  },
];

void test("one identity routes nothing for the launch PR", async (t) => {
  const s = await startSingleIdentity(t, "purr-routing-single-launch-", { launch: true });
  // The launch pre-open ran before the server listened: its requests, from boot on.
  await s.gh.idle();
  const rec = recorder(s);
  const boot: StepLog = {
    step: "launch",
    github: s.gh.requests().map((r) => `${operationOf(r)} as ${r.login ?? "unverified"}`),
    secretReads: s.gh.account.secretReads(),
    answers: [],
  };
  await rec.get("GET acting", "/acting");
  await rec.step("acting");
  await rec.get("GET session", "/session");
  await rec.step("session");
  assert.deepEqual([boot, ...rec.log], EXPECTED_LAUNCH);
  assertNoRoutingWork(s);
});

/** Stores hubot through purr's app with no keychain entry, and loads it: it needs sign-in. */
const addHubotNeedingSignIn = async (s: SingleIdentity): Promise<void> => {
  const saved = s.gh.account.settings.get();
  s.gh.account.settings.set({
    ...saved,
    identities: [
      ...(saved.identities ?? []),
      {
        userId: hubot.userId,
        login: hubot.login,
        source: "app",
        confirmed: true,
        addedAt: new Date(0).toISOString(),
        color: "teal",
      },
    ],
  });
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal(hubotCtx.account.state().kind, "signed-out");
  assert.equal(s.identities.canActNow(hubot.userId, "not-signed-out"), false);
};

void test("a second identity that needs sign-in adds no routing work", async (t) => {
  const s = await startSingleIdentity(t, "purr-routing-single-hubot-");
  await addHubotNeedingSignIn(s);
  const log = await openNewTab(s);
  assert.deepEqual(log, EXPECTED_NEW_TAB_TWO_STORED);
  assertNoRoutingWork(s);
  assert.equal(s.identities.live().length, 2, "no context was built beyond hubot's own");
});

void test("one identity never creates the remembered-choices file", async (t) => {
  const s = await startSingleIdentity(t, "purr-routing-single-nofile-");
  await addHubotNeedingSignIn(s);
  await openNewTab(s);
  await openNewTab(s, { via: OCTOCAT_KEY });
  assertNoRoutingWork(s);
  assert.deepEqual(findNamed(s.stateDirectory, IDENTITY_CHOICES_FILE), []);
});

void test("one identity never reads an existing identity-choices.json", async (t) => {
  const s = await startSingleIdentity(t, "purr-routing-single-oldfile-");
  // Left by an earlier two-identity period. A directory at the file's path: any read of it
  // fails (even as root), so an answer or a request would change if anything read it.
  const path = join(s.stateDirectory, IDENTITY_CHOICES_FILE);
  mkdirSync(path);
  const log = await openNewTab(s);
  assert.deepEqual(log, EXPECTED_NEW_TAB);
  assertNoRoutingWork(s);
  assert.ok(existsSync(path));
  assert.deepEqual(readdirSync(path), [], "nothing was written into it");
});

void test("one identity touches no choices file on the server's default wiring", async (t) => {
  const s = await startSingleIdentity(t, "purr-routing-single-default-choices-", {
    defaultIdentityChoices: true,
  });
  // A choices file left on disk at the exact host state path `startServer` builds by default.
  writeFileSync(
    join(s.stateDirectory, IDENTITY_CHOICES_FILE),
    JSON.stringify({ version: 1, repos: { "octo/smoke": hubot.userId }, owners: {} }),
  );
  const log = await openNewTab(s);
  assert.deepEqual(log, EXPECTED_NEW_TAB);
  assertNoRoutingWork(s);
});

const EXPECTED_LEGACY: StepLog[] = [
  {
    step: "acting",
    github: [],
    secretReads: {},
    answers: [
      'GET acting → 200 {"login":null,"label":null,"color":null,"scopes":{"repo":{"key":"octo/smoke","label":"octo/smoke"},"owner":{"key":"octo","label":"octo"}},"identityKey":null,"notice":null,"choices":[]} revision=current rev=current',
    ],
  },
  {
    step: "session",
    github: [
      "query PurrPullRequest as unverified",
      "query pullRequest.baseRef as unverified",
      "query pullRequest.commits as unverified",
      "query pullRequest.files as unverified",
      "query PurrPullRequestStatus as unverified",
      "query pullRequest.baseRefName as unverified",
    ],
    secretReads: {},
    answers: ["GET session → 200 rev=current"],
  },
  {
    step: "browse",
    github: ["query search as unverified"],
    secretReads: {},
    answers: [
      "GET browse → 200 keys=remote,rows,total,viewer rows=octo/smoke#1 viewer=null rev=current",
    ],
  },
];

void test("a legacy install with one stored identity adds no routing work", async (t) => {
  // A legacy gh install booting offline: its user is not known yet, so PRs stay unbound;
  // hubot is stored (through gh) but not active.
  const s = await startWith(t, "purr-routing-single-legacy-", {
    others: [hubot],
    fingerprintKnown: false,
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      identities: [
        {
          userId: hubot.userId,
          login: hubot.login,
          ghAccount: hubot.login,
          source: "gh",
          confirmed: true,
          addedAt: new Date(0).toISOString(),
        },
      ],
    }),
    fetchViewer: async () => {
      throw new Error("network down: dial tcp 140.82.121.4:443: i/o timeout");
    },
  });
  assert.equal(s.gh.account.state().kind, "unverified");
  assert.equal(s.gh.account.storedUserId(), null);
  const log = await openNewTab(s);
  assert.deepEqual(log, EXPECTED_LEGACY);
  assertNoRoutingWork(s);
  assert.deepEqual(findNamed(s.stateDirectory, IDENTITY_CHOICES_FILE), []);
});
