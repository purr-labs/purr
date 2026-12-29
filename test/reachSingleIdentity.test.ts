// One identity does no reach or repo-involvement work (PR 4c-1, Task 1; spec §12). Recorded on
// the base (`feat/routing`), with `reachRefresh: true`, before reach exists, and run unchanged
// by every later task: with one identity, boot, `GET /api/hosts/<host>`, `GET …/acting`, `GET …/session`,
// `PUT /api/presence` (sending exact `{ window, seq, prs }`), and `POST /api/lists/browse`
// send zero reach or search-count requests (`/user/orgs`, `/user/teams`, `/user/repos`,
// `/organizations/`, `/search/issues`) and make zero `identity-reach.json` filesystem calls.
// The same holds with a second stored identity in `needs-sign-in`, with a directory at
// `identity-reach.json`'s path on disk, and on a legacy `gh` install whose user is not known yet.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PresenceBody } from "@purr/api-types";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { IDENTITY_REACH_FILE } from "../src/reach.ts";
import { asPresenceBody } from "../src/installRoutes.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import type { PurrServer } from "../src/server.ts";
import {
  asHubot,
  hubot,
  startSingleIdentity,
  startWith,
  type SingleIdentity,
} from "./helpers/multiAccountServer.ts";
import { authOf, browseOf } from "./helpers/serverReads.ts";

/** The open tab's PR as the wire names it: by its locator. */
const SMOKE_1 = "github:github.com:octo/smoke#1";

const REACH_OR_SEARCH_PATHS = [
  "/user/orgs",
  "/user/teams",
  "/user/repos",
  "/organizations/",
  "/search/issues",
] as const;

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
  server: PurrServer;
  /** Every use of the server's remembered identity choices. */
  choicesCalls: string[];
  /** Every fs call naming `identity-choices.json` through the injected `JsonFileSystem`. */
  choicesFsCalls: string[];
  /** Every use of the server's persisted identity reach store. */
  reachCalls: string[];
  /** Every fs call naming `identity-reach.json` through the injected `JsonFileSystem`. */
  reachFsCalls: string[];
}

const queryText = (body: unknown): string =>
  typeof body === "object" && body !== null && "query" in body && typeof body.query === "string"
    ? body.query
    : JSON.stringify(body);

/** A request as its operation: a GraphQL operation name, else the first field it selects, else REST method + path. */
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
 * No request so far is a reach, search-count, routing, or permission read, and neither
 * `identity-reach.json` nor `identity-choices.json` was touched.
 */
const assertNoReachWork = ({
  gh,
  choicesCalls,
  choicesFsCalls,
  reachCalls,
  reachFsCalls,
}: Started): void => {
  assert.deepEqual(reachCalls, [], "the reach store was used");
  assert.deepEqual(reachFsCalls, [], "the reach file was touched on disk");
  assert.deepEqual(choicesCalls, [], "the remembered choices were used");
  assert.deepEqual(choicesFsCalls, [], "the choices file was touched on disk");
  for (const request of gh.requests()) {
    for (const prefix of REACH_OR_SEARCH_PATHS) {
      assert.ok(
        !request.path.startsWith(prefix),
        `a reach or search request: ${operationOf(request)}`,
      );
    }
    const text = queryText(request.body);
    assert.ok(!text.includes("PurrPullRequestRouting"), `a routing read: ${operationOf(request)}`);
    assert.ok(!text.includes("PurrRepoPermission"), `a permission read: ${operationOf(request)}`);
  }
};

/** Every path under `dir` named `name`, files and directories alike. */
const findNamed = (dir: string, name: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
        (path) => path === name || path.endsWith(`/${name}`),
      )
    : [];

/** Captures the next raw JSON body received by `server` at `method` + `pathname`. */
const nextRequestBody = (
  server: PurrServer,
  method: string,
  pathname: string,
): Promise<unknown> => {
  const captured = Promise.withResolvers<unknown>();
  const listener = (req: import("node:http").IncomingMessage): void => {
    if (req.method !== method || new URL(req.url ?? "/", "http://x").pathname !== pathname) return;
    server.off("request", listener);
    let raw = "";
    req.on("data", (chunk: Buffer | string) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      try {
        captured.resolve(JSON.parse(raw));
      } catch (err) {
        captured.reject(err);
      }
    });
  };
  server.on("request", listener);
  return captured.promise;
};

/**
 * Logs the steps of one run from boot (`requestsSeen = 0`, `readsSeen = {}`): GitHub requests,
 * keychain reads, and purr route answers.
 */
const recorder = (s: Started) => {
  const log: StepLog[] = [];
  const origin = new URL(s.pr).origin;
  let requestsSeen = 0;
  let readsSeen: Record<string, number> = {};
  let answers: string[] = [];
  let lastActing: Record<string, unknown> | null = null;

  const get = async (label: string, path: string): Promise<void> => {
    const res = await fetch(path.startsWith("/api/") ? `${origin}${path}` : `${s.pr}${path}`);
    const body = asRecord(await res.text());
    const rev = res.headers.get("x-purr-account") === s.gh.account.revision() ? "current" : "stale";
    if (label === "GET acting") {
      lastActing = body;
      const { revision, ...rest } = body;
      const revisionIs = revision === s.gh.account.revision() ? "current" : "stale";
      answers.push(
        `${label} → ${res.status} ${JSON.stringify(rest)} revision=${revisionIs} rev=${rev}`,
      );
    } else {
      const code = typeof body.code === "string" ? ` ${body.code}` : "";
      answers.push(`${label} → ${res.status}${code} rev=${rev}`);
    }
  };

  /** The server's accounts, of which only the default has been read as. */
  const auth = async (): Promise<void> => {
    const { revision, identities, ...rest } = await authOf(origin);
    const current = s.gh.account.revision();
    const listed = identities.map(({ revision: _revision, ...identity }) => identity);
    answers.push(
      `GET auth → 200 ${JSON.stringify({ ...rest, identities: listed })} revision=${revision === current ? "current" : "stale"}`,
    );
  };

  /** One page of what involves the user, and the account it is stamped with. */
  const browse = async (): Promise<void> => {
    const { rows, sources, stamps, ...rest } = await browseOf(origin);
    const as = stamps.map(({ revision }) =>
      revision === s.gh.account.revision() ? "current" : "stale",
    );
    const shown = rows.map(({ repoPath, number }) => `${repoPath}#${number}`);
    answers.push(
      `POST browse → 200 keys=${Object.keys(rest).toSorted().join(",")} rows=${shown.join(",")} sources=${sources.length} rev=${as.join(",")}`,
    );
  };

  /**
   * Sends `PUT /api/presence` for open tab `octo/smoke#1` (by its locator) after `GET acting`, asserting exact
   * `{ window, seq, prs }` on the client payload, wire request body, and `asPresenceBody`.
   */
  const putPresence = async (): Promise<void> => {
    const choices = Array.isArray(lastActing?.choices) ? lastActing.choices : [];
    const hasChoices = choices.length > 0 && typeof lastActing?.identityKey === "string";
    const presenceBody: Record<string, unknown> = hasChoices
      ? {
          window: "w1",
          seq: 1,
          prs: [SMOKE_1],
          acting: { [SMOKE_1]: lastActing?.identityKey },
        }
      : ({ window: "w1", seq: 1, prs: [SMOKE_1] } satisfies PresenceBody);
    const expectedPresence: PresenceBody = { window: "w1", seq: 1, prs: [SMOKE_1] };
    assert.deepEqual(presenceBody, expectedPresence);
    assert.deepEqual(asPresenceBody(presenceBody), expectedPresence);

    const wireBody = nextRequestBody(s.server, "PUT", "/api/presence");
    const res = await fetch(`${origin}/api/presence`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-purr-account": s.gh.account.revision(),
      },
      body: JSON.stringify(presenceBody),
    });
    assert.deepEqual(await wireBody, expectedPresence);
    const body = asRecord(await res.text());
    const rev = res.headers.get("x-purr-account") === s.gh.account.revision() ? "current" : "stale";
    answers.push(`PUT presence → ${res.status} ${JSON.stringify(body)} rev=${rev}`);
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

  return { log, auth, get, browse, putPresence, step };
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

/** Runs auth, tab open (`acting` + `session`), `presence`, and `browse` on `rec`. */
const runRoutes = async (
  s: Started,
  rec: ReturnType<typeof recorder>,
  { via }: { via?: string } = {},
): Promise<void> => {
  await rec.auth();
  await rec.step("auth");
  await rec.get(
    "GET acting",
    via === undefined ? "/acting" : `/acting?via=${encodeURIComponent(via)}`,
  );
  await rec.step("acting");
  await rec.get("GET session", "/session");
  await rec.step("session");
  await rec.putPresence();
  await rec.step("presence");
  s.gh.respondWhen("search(query:$q", searchAnswer);
  await rec.browse();
  await rec.step("browse");
};

const exercise = async (s: Started): Promise<StepLog[]> => {
  const rec = recorder(s);
  await rec.step("boot");
  await runRoutes(s, rec);
  return rec.log;
};

const EXPECTED_TAIL: StepLog[] = [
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
    step: "presence",
    github: [],
    secretReads: {},
    answers: ['PUT presence → 200 {"ok":true} rev=current'],
  },
  {
    step: "browse",
    github: ["query search as octocat", "query viewer as octocat"],
    secretReads: {},
    answers: ["POST browse → 200 keys=hosts,total rows=octo/smoke#1 sources=0 rev=current"],
  },
];

const EXPECTED_SINGLE: StepLog[] = [
  {
    step: "boot",
    github: [],
    secretReads: { "github.com:U_octocat": 1 },
    answers: [],
  },
  {
    step: "auth",
    github: [],
    secretReads: {},
    answers: [
      'GET auth → 200 {"state":"signed-in","reason":null,"source":"app","host":"github.com","webOrigin":"https://github.com","login":"octocat","credentialStorage":"keychain","device":null,"appAvailable":true,"capabilities":{"reviewedFiles":true,"merge":true,"batchedReview":true,"mergeQueue":true,"autoMerge":true,"nativeStacks":true,"ciAnnotations":true,"reactions":true,"updateFromBase":true,"draftState":true,"draftEdits":true,"closeReopen":true,"attachments":true,"reviewRequests":true,"assignees":true,"reviewEdits":true,"commitChecks":true,"people":true,"artifacts":true},"confirmed":true,"identities":[{"login":"octocat","source":"app","status":"active","confirmed":true,"color":"purple","label":null,"identityKey":"github:github.com:U_octocat"}]} revision=current',
    ],
  },
  ...EXPECTED_TAIL,
];

void test("one identity with reachRefresh enabled makes no reach or search request across boot, auth, tab open, presence and browse", async (t) => {
  const s = await startSingleIdentity(t, "purr-reach-single-");
  const log = await exercise(s);
  assert.deepEqual(log, EXPECTED_SINGLE);
  assertNoReachWork(s);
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

const EXPECTED_SECOND_NEEDS_SIGN_IN: StepLog[] = [
  {
    step: "boot",
    github: [],
    secretReads: { "github.com:U_octocat": 1 },
    answers: [],
  },
  {
    step: "hubot needs sign-in",
    github: [],
    secretReads: { "github.com:U_hubot": 1 },
    answers: [],
  },
  {
    step: "auth",
    github: [],
    secretReads: {},
    answers: [
      'GET auth → 200 {"state":"signed-in","reason":null,"source":"app","host":"github.com","webOrigin":"https://github.com","login":"octocat","credentialStorage":"keychain","device":null,"appAvailable":true,"capabilities":{"reviewedFiles":true,"merge":true,"batchedReview":true,"mergeQueue":true,"autoMerge":true,"nativeStacks":true,"ciAnnotations":true,"reactions":true,"updateFromBase":true,"draftState":true,"draftEdits":true,"closeReopen":true,"attachments":true,"reviewRequests":true,"assignees":true,"reviewEdits":true,"commitChecks":true,"people":true,"artifacts":true},"confirmed":true,"anyCanAct":true,"you":["octocat","hubot"],"subjects":{"github":["octocat","hubot"]},"identities":[{"login":"octocat","source":"app","status":"active","confirmed":true,"color":"purple","label":null,"identityKey":"github:github.com:U_octocat"},{"login":"hubot","source":"app","status":"needs-sign-in","confirmed":true,"color":"teal","label":null,"identityKey":"github:github.com:U_hubot"}]} revision=current',
    ],
  },
  // The same requests; the browse answer lists both stored identities in `sources`.
  ...EXPECTED_TAIL.map((step) => ({
    ...step,
    answers: step.answers.map((answer) => answer.replace("sources=0", "sources=2")),
  })),
];

void test("a second identity that needs sign-in adds no reach or search work", async (t) => {
  const s = await startSingleIdentity(t, "purr-reach-single-hubot-");
  const rec = recorder(s);
  await rec.step("boot");
  await addHubotNeedingSignIn(s);
  await rec.step("hubot needs sign-in");
  await runRoutes(s, rec);
  assert.deepEqual(rec.log, EXPECTED_SECOND_NEEDS_SIGN_IN);
  assertNoReachWork(s);
  assert.equal(s.identities.live().length, 2, "no context was built beyond hubot's own");
});

void test("one identity never creates identity-reach.json", async (t) => {
  const s = await startSingleIdentity(t, "purr-reach-single-nofile-");
  const rec = recorder(s);
  await rec.step("boot");
  await addHubotNeedingSignIn(s);
  await rec.step("hubot needs sign-in");
  await runRoutes(s, rec);
  await runRoutes(s, rec, { via: "github:github.com:U_octocat" });
  assertNoReachWork(s);
  assert.deepEqual(findNamed(s.stateDirectory, IDENTITY_REACH_FILE), []);
  assert.deepEqual(findNamed(s.cacheDirectory, IDENTITY_REACH_FILE), []);
});

void test("one identity never reads an existing identity-reach.json", async (t) => {
  let reachPath = "";
  const s = await startSingleIdentity(t, "purr-reach-single-oldfile-", {
    beforeStart: (stateDirectory) => {
      // Left by an earlier two-identity period. A directory at the file's path before boot:
      // any file read or write (even as root, or bypassing `jsonFs`) fails with `EISDIR`.
      reachPath = join(stateDirectory, IDENTITY_REACH_FILE);
      mkdirSync(reachPath, { recursive: true });
    },
  });
  const log = await exercise(s);
  assert.deepEqual(log, EXPECTED_SINGLE);
  assertNoReachWork(s);
  assert.ok(statSync(reachPath).isDirectory());
  assert.deepEqual(readdirSync(reachPath), [], "nothing was written into it");
});

const EXPECTED_LEGACY: StepLog[] = [
  {
    step: "boot",
    github: [],
    secretReads: {},
    answers: [],
  },
  {
    step: "auth",
    github: [],
    secretReads: {},
    answers: [
      'GET auth → 200 {"state":"unverified","reason":null,"source":"gh","host":"github.com","webOrigin":"https://github.com","login":null,"credentialStorage":null,"device":null,"appAvailable":true,"capabilities":{"reviewedFiles":true,"merge":true,"batchedReview":true,"mergeQueue":true,"autoMerge":true,"nativeStacks":true,"ciAnnotations":true,"reactions":true,"updateFromBase":true,"draftState":true,"draftEdits":true,"closeReopen":true,"attachments":true,"reviewRequests":true,"assignees":true,"reviewEdits":true,"commitChecks":true,"people":true,"artifacts":true},"confirmed":false,"identities":[{"login":"hubot","source":"gh","status":"available","confirmed":true,"color":"purple","label":null,"identityKey":"github:github.com:U_hubot"}]} revision=current',
    ],
  },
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
    step: "presence",
    github: [],
    secretReads: {},
    answers: ['PUT presence → 200 {"ok":true} rev=current'],
  },
  {
    step: "browse",
    github: ["query search as unverified"],
    secretReads: {},
    answers: ["POST browse → 200 keys=hosts,total rows=octo/smoke#1 sources=0 rev=current"],
  },
];

void test("a legacy gh install with one stored identity adds no reach or search work", async (t) => {
  // A legacy gh install booting offline with `reachRefresh: true`: its user is not known yet,
  // so PRs stay unbound; hubot is stored (through gh) but not active.
  const s = await startWith(
    t,
    "purr-reach-single-legacy-",
    {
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
    },
    { reachRefresh: true },
  );
  assert.equal(s.gh.account.state().kind, "unverified");
  assert.equal(s.gh.account.storedUserId(), null);
  const log = await exercise(s);
  assert.deepEqual(log, EXPECTED_LEGACY);
  assertNoReachWork(s);
  assert.deepEqual(findNamed(s.stateDirectory, IDENTITY_REACH_FILE), []);
  assert.deepEqual(findNamed(s.cacheDirectory, IDENTITY_REACH_FILE), []);
});
