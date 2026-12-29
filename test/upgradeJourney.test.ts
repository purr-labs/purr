// The upgrade journey: an install written by an older purr (a recorded fixture, see
// `test/helpers/installRecordings.ts`) launched on this build. The real server runs in
// its own process with settings, fingerprints and credentials on disk (a file
// keychain) and a fake GitHub, and is driven over HTTP the way the web app drives it.
// The journey keeps the marks, notes, tabs, drafts and queued comments it found, adds
// an account, comments, switches a tab's identity, removes the account, and restarts
// as a new process on the same directories. Each step checks the disk and the wire.
//
// The first open after the upgrade must come from the cache: the session cache names
// the commits of the fixture repository (rebuilt from `test/fixtures/installs/repo.fi`),
// and a refetch would hide a broken cache. So GitHub refuses every PR read until the
// first session and review are open, every git command that reaches a remote is
// recorded (none may run), and PR 1's pending review and last review, which only the
// recording's GitHub reported, must come back from the cache's viewer part.
//
// It also checks `test/fixtures/installs/<name>/migrated.json`: what the server answers
// right after the upgrade. The web suite's hydration test feeds that file to the real
// store (`web/src/upgradeHydration.test.ts`). PURR_WRITE_MIGRATED=1 rewrites it.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { prApiPath, type AuthPayload } from "@purr/api-types";

import type { Viewer } from "../src/account/account.ts";
import {
  buildInstallRepo,
  copyInstall,
  ghWorld,
  gitTransports,
  INSTALLS_DIR,
  type InstallRepo,
  type InstallServer,
  readJson,
  ROOT_TOKEN,
  startInstallServer,
} from "./helpers/installServer.ts";
import type { ChildRequest } from "./helpers/installServerChild.ts";
import {
  GHE_HOST,
  HUBOT,
  MERGE_UUID,
  MONALISA,
  OCTOCAT,
  pendingBody,
  unreachableFor,
} from "./helpers/installGitHub.ts";
import {
  call,
  GHE_OCTOCAT,
  GHE_PR,
  GHE_PR_KEY,
  OWNERLESS_REVIEW_BODY,
  PR1,
  PR1_KEY,
  PR2,
  PR2_KEY,
  PR3,
  PR3_KEY,
  QUEUED_BODY,
  register,
  REPLY_DRAFT,
  REPLY_DRAFT_KEY,
  SECOND_DIR,
  SECOND_STRIP,
  multiIdentityGitHub,
  UNSAVED_REVIEW_BODY,
} from "./helpers/installRecordings.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import { keyed, located, scopesOf } from "./helpers/wireKeys.ts";
import {
  activityOf,
  authOf,
  browseOf,
  connectivityOf,
  identitiesOf,
} from "./helpers/serverReads.ts";

type Pr = { owner: string; repo: string; number: number };

// This build names PRs and identities on the wire by key: a PR by its locator, an identity by its
// identity key, each on its host. What the journey asks with is built by the server's own
// builders (`builtKeys`); what it expects back is spelled out on its own (`wireKeys`), so the
// journey pins the spelling too. The recordings' own helpers speak the recorded builds' shapes.
const HOST = "github.com";
/** A tab as this build stores it: the ref's wire fields, without `needsAccount`. */
const tabOf = (pr: Pr, host = HOST) => {
  const { locator, repoPath, repoName, repoOwner, number } = located(pr, host);
  return { locator, repoPath, repoName, repoOwner, number };
};
/** The same tab as it is served: with its server and scopes beside what is stored. */
const servedTab = (pr: Pr, host = HOST) => ({
  ...tabOf(pr, host),
  host,
  scopes: scopesOf(pr.owner, pr.repo, host),
});
/** `userId`'s identity key as an answer names it. */
const keyOf = (userId: string, host = HOST): string => keyed({ userId }, host).identityKey;
/** `userId`'s identity key as a request names it. */
const askAs = (userId: string, host = HOST): string => builtIdentityKey(host, userId);
const routeOf = (pr: Pr, host = HOST): string => prApiPath({ locator: builtLocator(host, pr) });
/** `record` with every key `from` names moved to `to`'s. */
const rekeyed = (record: unknown, keys: [string, string][]): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(record ?? {}).map(([key, value]) => [
      keys.find(([from]) => from === key)?.[1] ?? key,
      value,
    ]),
  );

interface WireActing {
  identityKey: string | null;
  login: string | null;
  revision: string;
}

/** A PR write's headers, as a tab sends them: its identity and that identity's revision. */
const headersOf = (acting: WireActing): Record<string, string> => ({
  "X-Purr-Account": acting.revision,
  ...(acting.identityKey === null ? {} : { "X-Purr-Identity": acting.identityKey }),
});

const P1 = located(PR1).locator;
const P2 = located(PR2).locator;
const P3 = located(PR3).locator;
const GHE_P = located(GHE_PR, GHE_HOST).locator;
/** The recorded builds' keys of the same PRs, as v1 ui-state holds them. */
const LEGACY_KEYS: [string, string][] = [
  [PR1_KEY, P1],
  [PR2_KEY, P2],
  [PR3_KEY, P3],
  [GHE_PR_KEY, GHE_P],
];

const actingNow = (server: InstallServer, pr: Pr, headers: Record<string, string> = {}) =>
  call<WireActing>(server, "GET", `${routeOf(pr)}/acting`, undefined, headers);

interface Journey {
  name: string;
  root: string;
  state: string;
  cache: string;
  repo: InstallRepo;
  /** The desktop app's instance (F1), else a CLI purr run in the checkout (F0). */
  desktop: boolean;
  /**
   * How many git transports the trace held when the current offline phase began,
   * before its server started: nothing past it may reach a remote until `reachable`.
   */
  offlineFrom: number;
}

/**
 * The fixture copied into a fresh root, reached through a symlink the way a symlinked
 * TMPDIR reaches it: the install must relocate to the real path a server resolves.
 * `prepare` edits the copied state before anything reads it.
 */
const setUp = (
  t: TestContext,
  name: string,
  desktop: boolean,
  prepare?: (state: string) => void,
): Journey => {
  const real = tmpDir(t, `purr-upgrade-${name}-`);
  const link = join(tmpDir(t, `purr-upgrade-${name}-link-`), "root");
  symlinkSync(real, link);
  const { root, state, cache } = copyInstall(name, link);
  assert.equal(root, realpathSync(real), "the install relocates to the real path");
  prepare?.(state);
  return { name, root, state, cache, repo: buildInstallRepo(root), desktop, offlineFrom: 0 };
};

/** Tokens GitHub knows besides gh's: the accounts added with a token. */
const TOKEN_VIEWERS = [HUBOT, MONALISA].map((viewer) => ({
  token: `token_${viewer.login}`,
  viewer,
}));

const VIEWERS = [OCTOCAT, HUBOT, MONALISA];

/** Every PR read GitHub is asked for: GraphQL on a repository, and REST under it. */
const PR_READS = ["repository(", "/repos/"];

/**
 * No git process reached for a remote since this offline phase began, startup,
 * sign-in and ui-state restore included.
 */
const assertStayedOffline = (j: Journey): void => {
  assert.deepEqual(
    gitTransports(j.root).slice(j.offlineFrom),
    [],
    "no git command reached a remote while offline",
  );
};

/** Where an origin waits while it is unreachable. */
const away = (origin: string): string => `${origin}.unreachable`;

/** The fixture remotes, moved away: any git transport to them fails, however it is run. */
const originsUnreachable = (j: Journey): void => {
  for (const origin of [j.repo.origin, j.repo.gheOrigin]) {
    if (existsSync(origin)) renameSync(origin, away(origin));
  }
};

const originsReachable = (j: Journey): void => {
  for (const origin of [j.repo.origin, j.repo.gheOrigin]) {
    if (existsSync(away(origin))) renameSync(away(origin), origin);
  }
};

/**
 * This build's server on the journey's directories, octocat signed in to gh. Until
 * `reachable`, GitHub refuses every PR read (as if unreachable) and the git remotes
 * are gone; F0's queued comment is refused until then too.
 */
const launch = async (j: Journey): Promise<InstallServer> => {
  originsUnreachable(j);
  j.offlineFrom = gitTransports(j.root).length;
  const server = await startInstallServer({
    cwd: j.repo.clone,
    state: j.state,
    cache: j.cache,
    home: j.root,
    config: {
      ...ghWorld("github.com", [OCTOCAT], "octocat", TOKEN_VIEWERS),
      ...(j.desktop ? { shell: "desktop" as const } : {}),
    },
  });
  await register(server, [
    ...multiIdentityGitHub(j.repo, VIEWERS, { seeded: false }),
    unreachableFor(QUEUED_BODY),
    ...PR_READS.map(unreachableFor),
  ]);
  return server;
};

/**
 * GitHub answers again (newer rules win), F0's queued comment included, and the server
 * notices: going online replays the outbox.
 */
const reachable = async (server: InstallServer, j: Journey): Promise<void> => {
  assertStayedOffline(j);
  originsReachable(j);
  await register(server, multiIdentityGitHub(j.repo, VIEWERS, { seeded: false }));
  await browseOf(server.base);
  await eventually(
    async () => (await connectivityOf(server.base)).online,
    "the server to be online",
  );
};

const json = (path: string): Record<string, unknown> => {
  const value = readJson(path);
  assert.ok(typeof value === "object" && value !== null, `${path} holds an object`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked just above
  return value as Record<string, unknown>;
};

interface UiState {
  global: Record<string, unknown>;
  prs: Record<string, Record<string, unknown>>;
  session: Record<string, unknown>;
}

interface Mark {
  path: string;
  newRange: [number, number] | null;
}

interface ReviewAnswer {
  threads: { comments: { body: string; local?: boolean }[] }[];
}

/** Waits until `check` holds, or fails after ~5 s. */
const eventually = async (check: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 250; i++) {
    // oxlint-disable-next-line no-await-in-loop -- polling
    if (await check()) return;
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
};

/** This build's accounts once they are `ok`: it verifies its token at boot. */
const authWhen = async (
  server: InstallServer,
  ok: (auth: AuthPayload) => boolean,
  host?: string,
): Promise<AuthPayload> => {
  let last = await authOf(server.base, host);
  await eventually(
    async () => ok((last = await authOf(server.base, host))),
    "the account to settle",
  );
  return last;
};

const bodyOf = (body: unknown): string => JSON.stringify(body);

/** The accounts as they were stored: a revision is this run's own. */
const storedIn = ({ identities }: AuthPayload) =>
  identities.map((identity) => ({ ...identity, revision: undefined }));

const accountHeaders = (auth: AuthPayload): Record<string, string> => ({
  "X-Purr-Account": auth.revision,
});

/** PR 1's mark, on disk and on the wire. */
const assertMarkKept = async (server: InstallServer, j: Journey): Promise<void> => {
  const stateFile = json(join(j.state, "octo__smoke__1.json"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the review state file's marks
  const marks = stateFile.marks as Mark[];
  assert.deepEqual(
    marks.map((m) => `${m.path}:${m.newRange?.join("-")}`),
    ["src/widget.ts:5-6"],
    "the mark is on disk",
  );
  const coverage = await call<{ coverage: Record<string, { newLines: number[] }> }>(
    server,
    "GET",
    `${routeOf(PR1)}/marks?scope=head`,
  );
  assert.deepEqual(
    coverage.coverage["src/widget.ts"]?.newLines,
    [5, 6],
    "the mark covers its lines",
  );
};

/** F0's note on PR 1. */
const assertNoteKept = async (server: InstallServer): Promise<void> => {
  const notes = await call<{ notes: { name: string; note: string }[] }>(
    server,
    "GET",
    `${routeOf(PR1)}/notes`,
  );
  assert.deepEqual(
    notes.notes.map((n) => [n.name, n.note]),
    [["extra-flag", "Who reads extra?"]],
  );
};

/** F0's queued comment: still queued, octocat's, and shown in PR 1's review as local. */
const assertQueuedKept = async (server: InstallServer, j: Journey): Promise<void> => {
  const outbox = json(join(j.state, "octo__smoke__1.outbox.json"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the outbox file's entries
  const entries = outbox.entries as { comment?: { body: string }; owner?: { login: string } }[];
  assert.deepEqual(
    entries.map((e) => [e.comment?.body, e.owner?.login]),
    [[QUEUED_BODY, "octocat"]],
    "the queued comment is still queued, still octocat's",
  );
  const review = await call<ReviewAnswer>(server, "GET", `${routeOf(PR1)}/review`);
  assert.deepEqual(
    review.threads.flatMap((th) => th.comments.map((c) => [c.body, c.local === true])),
    [[QUEUED_BODY, true]],
    "the queued comment shows in the review, still local",
  );
};

interface SessionAnswer {
  snapshotId: string;
  head: string;
  lastReview: { reviewedOid: string } | null;
}

/**
 * The first open of PR 1 while GitHub refuses PR reads: the session and the review
 * come from the cache, with no git command reaching a remote. `seeded`: whose pending
 * review the recording left in the viewer part, and whether its last review is there
 * too; both must come back. Returns the session answer.
 */
const assertOpensFromCache = async (
  server: InstallServer,
  j: Journey,
  snapshotId: unknown,
  seeded: { login: string; lastReview: boolean } | null,
): Promise<SessionAnswer> => {
  const session = await call<SessionAnswer>(server, "GET", `${routeOf(PR1)}/session`);
  assert.equal(session.snapshotId, snapshotId, "the cached session restored");
  assert.equal(session.head, j.repo.pr1.at(-1));
  const review = await call<{ pending: { body: string } | null }>(
    server,
    "GET",
    `${routeOf(PR1)}/review`,
  );
  if (seeded?.lastReview) {
    assert.equal(
      session.lastReview?.reviewedOid,
      j.repo.pr1[0],
      "the last review came back from the viewer cache",
    );
  }
  if (seeded !== null) {
    assert.equal(
      review.pending?.body,
      pendingBody(seeded.login),
      "the pending review came back from the viewer cache",
    );
  }
  const reads = (await server.requests()).filter((r) =>
    bodyOf(r.body).includes("query PurrPullRequest("),
  );
  assert.equal(reads.length, 0, "no full PR read was even tried");
  assertStayedOffline(j);
  return session;
};

/** `value` with this run's root put back to the recorded token, as JSON. */
const tokenized = (j: Journey, value: unknown): unknown =>
  JSON.parse(JSON.stringify(value).split(j.root).join(ROOT_TOKEN));

/** A UTC date-time written with a `+00:00` offset. */
const ZERO_OFFSET = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)\+00:00$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A copy of `answers` with each session commit's `date` in UTC ending in `Z`. That date is git's
 * `%aI`, which prints UTC as `+00:00` before git 2.45 and as `Z` from 2.45 on. Every other value
 * keeps its spelling.
 */
const withCommitDatesInZ = (answers: unknown): unknown => {
  const copy: unknown = JSON.parse(JSON.stringify(answers));
  const sessions = isRecord(copy) && isRecord(copy.session) ? Object.values(copy.session) : [];
  for (const session of sessions) {
    const commits: unknown[] =
      isRecord(session) && Array.isArray(session.commits) ? session.commits : [];
    for (const commit of commits) {
      if (isRecord(commit) && typeof commit.date === "string") {
        commit.date = commit.date.replace(ZERO_OFFSET, "$1Z");
      }
    }
  }
  return copy;
};

/** The answers right after the upgrade, against the committed copy the web suite reads. */
const checkMigrated = (name: string, answers: unknown): void => {
  const file = join(INSTALLS_DIR, name, "migrated.json");
  if (process.env.PURR_WRITE_MIGRATED === "1") {
    writeFileSync(file, `${JSON.stringify(answers, null, 2)}\n`);
  }
  assert.ok(existsSync(file), `${file} exists (PURR_WRITE_MIGRATED=1 writes it)`);
  assert.deepEqual(
    withCommitDatesInZ(JSON.parse(readFileSync(file, "utf8"))),
    withCommitDatesInZ(answers),
    "the migrated answers match the committed copy",
  );
};

/** An acting answer without its per-process revision. */
const actingView = ({ revision: _revision, ...rest }: WireActing) => rest;

const credentialNames = (j: Journey): string[] => {
  const path = join(j.state, "credentials.json");
  return existsSync(path) ? Object.keys(json(path)).toSorted() : [];
};

const settingsLogins = (j: Journey): string[] => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the settings file's identities
  const ids = json(join(j.state, "settings.json")).identities as { login: string }[];
  return ids.map((i) => i.login).toSorted();
};

/**
 * Steps 2 to 5, the same on every fixture: add `added` with a token (kept in the file
 * keychain), comment on `commentOn` as octocat, switch `switchPr`'s tab to `added`, and
 * remove `added`. Returns the auth answer after the removal.
 */
const addCommentSwitchRemove = async (
  server: InstallServer,
  j: Journey,
  auth: AuthPayload,
  opts: {
    added: Viewer;
    before: { credentials: string[]; logins: string[] };
    commentOn: Pr;
    switchPr: Pr;
    switchKey: string;
    session: UiState["session"];
  },
): Promise<AuthPayload> => {
  const { added } = opts;
  // 2. Add an account: a token, kept in the file keychain. It becomes the active one;
  // the user goes back to octocat, and the new account stays signed in beside it.
  auth = await call<AuthPayload>(
    server,
    "POST",
    "/api/hosts/github.com/auth/token",
    { token: `token_${added.login}` },
    accountHeaders(auth),
  );
  assert.equal(auth.login, added.login);
  assert.deepEqual(
    credentialNames(j),
    [...opts.before.credentials, `github.com:${added.id}`].toSorted(),
    "the token is in the file keychain",
  );
  assert.deepEqual(settingsLogins(j), [...opts.before.logins, added.login].toSorted());
  auth = await call<AuthPayload>(
    server,
    "POST",
    "/api/hosts/github.com/auth/identities/activate",
    { identityKey: askAs(OCTOCAT.id) },
    accountHeaders(auth),
  );
  assert.equal(auth.login, "octocat");
  assert.equal(json(join(j.state, "settings.json")).activeUserId, OCTOCAT.id);

  // 3. Comment as octocat: it posts, as octocat.
  await call(server, "GET", `${routeOf(opts.commentOn)}/session`);
  const commenter = await actingNow(server, opts.commentOn);
  assert.equal(commenter.identityKey, keyOf(OCTOCAT.id));
  const before = (await server.requests()).length;
  const commentBody = `Posted after the upgrade (${j.name})`;
  await call(
    server,
    "POST",
    `${routeOf(opts.commentOn)}/review/comments`,
    { subjectType: "FILE", path: "README.md", body: commentBody, mode: "review" },
    headersOf(commenter),
  );
  const posts = async () =>
    (await server.requests()).slice(before).filter((r) => bodyOf(r.body).includes(commentBody));
  await eventually(async () => (await posts()).length > 0, "the comment to post");
  assert.deepEqual(
    (await posts()).map((r) => r.login),
    ["octocat"],
    "the comment posted once, as octocat",
  );

  // 4. Switch a tab to the new account; the client remembers it beside the strip.
  await call(server, "GET", `${routeOf(opts.switchPr)}/session`);
  const current = await actingNow(server, opts.switchPr);
  const switched = await call<WireActing>(
    server,
    "PUT",
    `${routeOf(opts.switchPr)}/acting`,
    { identityKey: askAs(added.id) },
    headersOf(current),
  );
  assert.equal(switched.identityKey, keyOf(added.id));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the session bucket's tabActing
  const tabActing = (opts.session.tabActing ?? {}) as Record<string, string>;
  await call(server, "PUT", "/api/ui-state/session", {
    tabActing: { ...tabActing, [opts.switchKey]: askAs(added.id) },
  });
  const reread = await actingNow(server, opts.switchPr);
  assert.equal(reread.identityKey, keyOf(added.id), "the tab is served as the new account");

  // 5. Remove the new account: its credential goes, and the tab falls back to octocat.
  auth = await call<AuthPayload>(
    server,
    "POST",
    "/api/hosts/github.com/auth/identities/remove",
    { identityKey: askAs(added.id) },
    accountHeaders(auth),
  );
  assert.deepEqual(
    auth.identities.map((i) => i.login).toSorted(),
    opts.before.logins,
    "the account is gone",
  );
  assert.deepEqual(credentialNames(j), opts.before.credentials, "its credential is gone");
  assert.deepEqual(settingsLogins(j), opts.before.logins);
  const fallback = await actingNow(server, opts.switchPr);
  assert.equal(fallback.identityKey, keyOf(OCTOCAT.id), "the tab falls back to octocat");
  // The client drops a removed identity from its remembered tab identities.
  await call(server, "PUT", "/api/ui-state/session", { tabActing });
  return auth;
};

/** The ui-state file as stored: every instance's session bucket. */
const storedSessions = (j: Journey): Record<string, Record<string, unknown>> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the ui-state file's sessions
  json(join(j.state, "ui", "ui-state.json")).sessions as Record<string, Record<string, unknown>>;

/** F0's second CLI instance's strip: on disk, as recorded, and served to that instance. */
const assertSecondStripKept = (j: Journey): void => {
  assert.deepEqual(
    storedSessions(j)[join(j.root, SECOND_DIR)],
    SECOND_STRIP,
    "the second instance's strip is on disk as it saved it, with no tab identities",
  );
};

void test("an install from before identities upgrades and keeps everything (F0)", async (t) => {
  const j = setUp(t, "F0", false);
  const recordedCache = json(join(j.cache, "sessions", "octo__smoke__1.json"));
  assert.equal(recordedCache.version, 2, "the fixture holds a v2 session cache");
  assert.equal(existsSync(join(j.state, "settings.json")), false, "and no settings file");

  // 1. Launch on this build, with GitHub refusing PR reads.
  let server = await launch(j);
  t.after(() => server.stop());
  let auth = await authWhen(server, (a) => a.state === "signed-in");
  assert.equal(auth.login, "octocat");
  assert.deepEqual(
    auth.identities.map((i) => [i.login, i.source]),
    [["octocat", "gh"]],
    "the legacy auto install became one gh identity",
  );
  const settings = json(join(j.state, "settings.json"));
  assert.deepEqual(settings.mode, { source: "gh" });
  assert.equal(settings.activeUserId, OCTOCAT.id);

  // The strip saved in the shared global bucket is this instance's now.
  const ui = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(ui.session.tabs, [servedTab(PR1), servedTab(PR2)], "both tabs are back");
  assert.equal(ui.session.activeTab, P1);
  assert.equal(ui.session.tabActing, undefined, "no tab identities were remembered then");
  assert.equal(ui.global.tabs, undefined);
  assert.equal(ui.global.theme, "dark");
  assert.deepEqual(ui.prs[P1]?.drafts, {
    "file|src/widget.ts": "Half-written thought about the widget",
  });
  assertSecondStripKept(j);

  const session = await assertOpensFromCache(server, j, recordedCache.snapshotId, {
    login: "octocat",
    lastReview: true,
  });
  await assertMarkKept(server, j);
  await assertNoteKept(server);
  await assertQueuedKept(server, j);

  // The carried-over gh account asks to be confirmed before it writes (the outbox
  // included); the user confirms.
  auth = await call<AuthPayload>(
    server,
    "POST",
    "/api/hosts/github.com/auth/confirm",
    { identityKey: askAs(OCTOCAT.id) },
    accountHeaders(auth),
  );
  assert.deepEqual(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the settings file's identities
    (json(join(j.state, "settings.json")).identities as { confirmed: boolean }[]).map(
      (i) => i.confirmed,
    ),
    [true],
  );

  // GitHub answers again, and the comment queued before the upgrade posts, once, as
  // octocat.
  const queuedAttempts = async () =>
    (await server.requests()).filter((r) => bodyOf(r.body).includes(QUEUED_BODY));
  const refused = (await queuedAttempts()).length;
  await reachable(server, j);
  await eventually(
    () => !existsSync(join(j.state, "octo__smoke__1.outbox.json")),
    "the queued comment to post",
  );
  const attempts = await queuedAttempts();
  assert.deepEqual(
    attempts.slice(refused).map((r) => r.login),
    ["octocat"],
    "posted once, as octocat",
  );
  assert.ok(
    attempts.every((r) => r.login === "octocat"),
    "every attempt was octocat's",
  );
  checkMigrated("F0", {
    uiState: ui,
    identities: storedIn(auth),
    acting: { [P1]: actingView(await actingNow(server, PR1)) },
    session: { [P1]: tokenized(j, session) },
  });

  const current = (await call<UiState>(server, "GET", "/api/ui-state")).session;
  auth = await addCommentSwitchRemove(server, j, auth, {
    added: HUBOT,
    before: { credentials: [], logins: ["octocat"] },
    commentOn: PR2,
    switchPr: PR2,
    switchKey: P2,
    session: current,
  });
  assert.ok(
    server.gitNetwork().some((line) => line.includes(" fetch ") && line.includes("pull/2/head")),
    "PR 2, never opened before, was fetched: the recorder sees fetches",
  );

  // 6. Restart: a new process on the same directories, GitHub refusing PR reads again.
  await server.stop();
  server = await launch(j);
  auth = await authWhen(server, (a) => a.state === "signed-in");
  assert.deepEqual(
    auth.identities.map((i) => [i.login, i.source]),
    [["octocat", "gh"]],
  );
  const after = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(after.session.tabs, [servedTab(PR1), servedTab(PR2)]);
  assert.equal(after.session.activeTab, P1);
  assert.deepEqual(after.prs[P1]?.drafts, ui.prs[P1]?.drafts);
  assert.equal(after.global.theme, "dark");
  const converted = json(join(j.cache, "sessions", "octo__smoke__1.json"));
  assert.equal(converted.version, 3, "the session cache was converted to v3");
  await assertOpensFromCache(server, j, recordedCache.snapshotId, null);
  await assertMarkKept(server, j);
  await assertNoteKept(server);
  assert.equal(
    existsSync(join(j.state, "octo__smoke__1.outbox.json")),
    false,
    "nothing was queued again",
  );
  assertStayedOffline(j);
  await server.stop();

  // The second instance, started again in its directory, gets its own strip back.
  assertSecondStripKept(j);
  mkdirSync(join(j.root, SECOND_DIR));
  const second = await startInstallServer({
    cwd: join(j.root, SECOND_DIR),
    state: j.state,
    cache: j.cache,
    home: j.root,
    config: ghWorld("github.com", [OCTOCAT], "octocat"),
  });
  t.after(() => second.stop());
  const secondUi = await call<UiState>(second, "GET", "/api/ui-state");
  assert.deepEqual(
    secondUi.session.tabs,
    SECOND_STRIP.tabs.map((pr) => servedTab(pr)),
  );
  assert.equal(secondUi.session.activeTab, P2);
  assert.deepEqual(
    secondUi.session.tabIdentities,
    rekeyed(SECOND_STRIP.tabIdentities, LEGACY_KEYS),
  );
  assert.equal(secondUi.session.tabActing, undefined);
  // Shutdown is part of the offline phase too.
  await second.stop();
  assertStayedOffline(j);
});

interface MergeOperation {
  opId: string;
  locator: string;
  number: number;
  clientToken: string;
  state: string;
  origin: string;
  target: string;
  requested: { action: string; method?: string; bypass: boolean };
}

/** The merge operation dir F1 recorded for PR 3. */
const mergeOpDir = (state: string): string => {
  const dir = join(state, "merge-ops", "octo__smoke__3");
  const [opId] = readdirSync(dir);
  assert.ok(opId !== undefined, "the fixture holds PR 3's merge operation");
  return join(dir, opId);
};

/**
 * PR 3's squash merge, as the recording submitted it: on the wire (who, what, where,
 * and the state its accepted submission leaves it in) and on disk (who started it, and
 * GitHub's answer to the submission).
 */
const assertMergeKept = async (server: InstallServer, j: Journey): Promise<void> => {
  const dir = mergeOpDir(j.state);
  const { operations } = await call<{ operations: MergeOperation[] }>(
    server,
    "GET",
    `${routeOf(PR3)}/merge/operations`,
  );
  assert.deepEqual(
    operations.map((op) => ({
      opId: op.opId,
      locator: op.locator,
      number: op.number,
      clientToken: op.clientToken,
      target: op.target,
      requested: op.requested,
      origin: op.origin,
      state: op.state,
    })),
    [
      {
        opId: dir.split("/").at(-1),
        locator: P3,
        number: 3,
        clientToken: "record-f1",
        target: "main",
        requested: { action: "merge", method: "SQUASH", bypass: false },
        origin: "ours",
        state: "pending",
      },
    ],
    "the merge operation is kept, still pending",
  );
  const claim = json(join(dir, "claim.json"));
  assert.deepEqual(claim.startedBy, { host: "github.com", userId: OCTOCAT.id });
  const submitted = json(join(dir, "submitted.json"));
  assert.deepEqual(
    [submitted.outcome, submitted.httpStatus, submitted.uuid],
    ["accepted", 202, MERGE_UUID],
    "GitHub's acceptance of the submission is kept",
  );
};

void test("an install with two identities and two instances upgrades (F1)", async (t) => {
  // A CLI instance's key must not come from the environment the tests run in.
  const inherited = process.env.PURR_INSTANCE_KEY;
  process.env.PURR_INSTANCE_KEY = "other";
  t.after(() => {
    if (inherited === undefined) delete process.env.PURR_INSTANCE_KEY;
    else process.env.PURR_INSTANCE_KEY = inherited;
  });
  const j = setUp(t, "F1", true);
  const recordedCache = json(join(j.cache, "sessions", "octo__smoke__1.json"));
  assert.equal(recordedCache.version, 3);
  const cliKey = j.repo.gheClone;
  assert.deepEqual(Object.keys(storedSessions(j)).toSorted(), [cliKey, "desktop"].toSorted());
  // As recorded, before anything on this build writes the file.
  const recordedCli = storedSessions(j)[cliKey]!;
  const recordedDesktop = storedSessions(j).desktop!;
  assert.deepEqual(Object.keys(recordedCli.tabIdentities ?? {}), [GHE_PR_KEY]);
  assert.ok(
    existsSync(join(j.state, GHE_HOST, "faux-org__widgets__7.json")),
    "the CLI instance's tab has its PR's state on its host",
  );

  // 1. Launch the desktop app on this build, with GitHub refusing PR reads.
  let server = await launch(j);
  t.after(() => server.stop());
  let auth = await authWhen(server, (a) => a.state === "signed-in");
  assert.equal(auth.login, "octocat");
  assert.deepEqual(
    auth.identities.map((i) => [i.login, i.source]),
    [
      ["octocat", "gh"],
      ["hubot", "token"],
    ],
    "both identities are back, hubot's from the file keychain",
  );

  const ui = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(ui.session.tabs, [servedTab(PR1), servedTab(PR2), servedTab(PR3)]);
  assert.equal(ui.session.activeTab, P1);
  assert.deepEqual(ui.session.tabActing, {
    [P1]: keyOf(OCTOCAT.id),
    [P2]: keyOf(HUBOT.id),
    [P3]: keyOf(OCTOCAT.id),
  });
  assert.deepEqual(ui.session.tabGroups, [
    {
      id: "group-widget-work",
      name: "Widget work",
      color: "blue",
      keys: [P1, P2],
      excluded: [P3],
    },
  ]);
  assert.deepEqual(
    ui.session.tabIdentities,
    rekeyed(recordedDesktop.tabIdentities, LEGACY_KEYS),
    "every tab's identity snapshot is back, title and time",
  );
  assert.deepEqual(Object.keys(ui.session.tabIdentities ?? {}).toSorted(), [P1, P2, P3]);
  assert.deepEqual(ui.global.browseIdentities, [keyOf(HUBOT.id)]);
  assert.deepEqual(ui.prs[P2]?.drafts, {
    [`review-body|${keyOf(HUBOT.id)}`]: UNSAVED_REVIEW_BODY,
    [REPLY_DRAFT_KEY]: REPLY_DRAFT,
  });
  assert.deepEqual(ui.prs[P2]?.draftMeta, { [REPLY_DRAFT_KEY]: { owner: keyOf(HUBOT.id) } });

  // F1's viewer file holds the pending review only: cef5c55 rewrites it after a review
  // read from a viewer read without the current login set, which drops the last-review
  // fields.
  const session = await assertOpensFromCache(server, j, recordedCache.snapshotId, {
    login: "octocat",
    lastReview: false,
  });
  await assertMarkKept(server, j);
  await assertMergeKept(server, j);

  // GitHub answers again. A restored tab names its remembered identity on its first
  // acting request.
  await reachable(server, j);
  const acting2 = await actingNow(server, PR2, { "X-Purr-Identity": askAs(HUBOT.id) });
  assert.equal(acting2.identityKey, keyOf(HUBOT.id), "PR 2 is still hubot's");
  const acting1 = await actingNow(server, PR1);
  assert.equal(acting1.identityKey, keyOf(OCTOCAT.id));
  checkMigrated("F1", {
    uiState: ui,
    identities: storedIn(auth),
    acting: { [P1]: actingView(acting1), [P2]: actingView(acting2) },
    session: { [P1]: tokenized(j, session) },
  });

  auth = await addCommentSwitchRemove(server, j, auth, {
    added: MONALISA,
    before: { credentials: [`github.com:${HUBOT.id}`], logins: ["hubot", "octocat"] },
    commentOn: PR1,
    switchPr: PR1,
    switchKey: P1,
    session: ui.session,
  });
  // hubot was not touched: PR 2 is still its.
  const stillHubot = await actingNow(server, PR2, { "X-Purr-Identity": askAs(HUBOT.id) });
  assert.equal(stillHubot.identityKey, keyOf(HUBOT.id));

  // 6. Restart: a new process on the same directories, GitHub refusing PR reads again.
  await server.stop();
  server = await launch(j);
  auth = await authWhen(server, (a) => a.state === "signed-in");
  assert.deepEqual(
    auth.identities.map((i) => i.login),
    ["octocat", "hubot"],
  );
  const after = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(after.session.tabs, ui.session.tabs);
  assert.deepEqual(after.session.tabActing, ui.session.tabActing);
  assert.deepEqual(after.session.tabGroups, ui.session.tabGroups);
  assert.deepEqual(after.session.tabIdentities, ui.session.tabIdentities);
  assert.deepEqual(after.prs[P2]?.drafts, ui.prs[P2]?.drafts);
  assert.deepEqual(after.prs[P2]?.draftMeta, ui.prs[P2]?.draftMeta);
  assert.deepEqual(after.global.browseIdentities, [keyOf(HUBOT.id)]);
  await assertOpensFromCache(server, j, recordedCache.snapshotId, null);
  await assertMarkKept(server, j);
  await assertMergeKept(server, j);
  assertStayedOffline(j);
  await server.stop();

  // The CLI instance's strip on the Enterprise host survived every write of the desktop app.
  const cli = await startInstallServer({
    cwd: cliKey,
    state: j.state,
    cache: j.cache,
    home: j.root,
    config: ghWorld(GHE_HOST, [GHE_OCTOCAT], "octocat"),
  });
  t.after(() => cli.stop());
  const cliAuth = await authWhen(cli, (a) => a.state === "signed-in", GHE_HOST);
  assert.equal(cliAuth.login, "octocat");
  const cliUi = await call<UiState>(cli, "GET", "/api/ui-state");
  assert.deepEqual(cliUi.session.tabs, [servedTab(GHE_PR, GHE_HOST)]);
  assert.equal(cliUi.session.activeTab, GHE_P);
  assert.deepEqual(cliUi.session.tabActing, { [GHE_P]: keyOf(GHE_OCTOCAT.id, GHE_HOST) });
  assert.deepEqual(
    cliUi.session.tabIdentities,
    rekeyed(recordedCli.tabIdentities, LEGACY_KEYS),
    "its tab's snapshot, title and time, as recorded",
  );
  assert.deepEqual(
    cliUi.global.browseIdentities,
    [keyOf(HUBOT.id)],
    "and shares the global bucket",
  );
  // Shutdown is part of the offline phase too.
  await cli.stop();
  assertStayedOffline(j);
});

void test("an install with locators and identity keys upgrades (F2)", async (t) => {
  const j = setUp(t, "F2", true);
  const recordedCache = json(join(j.cache, "sessions", "octo__smoke__1.json"));

  // 1. Launch the desktop app on this build, with GitHub refusing PR reads.
  let server = await launch(j);
  t.after(() => server.stop());
  let auth = await authWhen(server, (a) => a.state === "signed-in");
  assert.deepEqual(
    auth.identities.map((i) => [i.login, i.source]),
    [
      ["octocat", "gh"],
      ["hubot", "token"],
    ],
    "both identities are back, hubot's from the file keychain",
  );

  const ui = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(ui.session.tabs, [servedTab(PR1), servedTab(PR2)]);
  assert.equal(ui.session.activeTab, P2);
  assert.deepEqual(ui.session.tabActing, { [P1]: keyOf(OCTOCAT.id), [P2]: keyOf(HUBOT.id) });
  assert.deepEqual(ui.global.browseIdentities, [keyOf(OCTOCAT.id)]);
  assert.equal(ui.global.theme, "dark");
  // The review body saved with no identity is kept as it was; hubot's moves to its key.
  assert.deepEqual(ui.prs[P2]?.drafts, {
    "review-body|": OWNERLESS_REVIEW_BODY,
    [`review-body|${keyOf(HUBOT.id)}`]: UNSAVED_REVIEW_BODY,
    [REPLY_DRAFT_KEY]: REPLY_DRAFT,
  });
  assert.deepEqual(ui.prs[P2]?.draftMeta, {
    [REPLY_DRAFT_KEY]: { owner: keyOf(HUBOT.id) },
    "review-body|": { owner: null },
  });

  const session = await assertOpensFromCache(server, j, recordedCache.snapshotId, {
    login: "octocat",
    lastReview: false,
  });
  await assertMarkKept(server, j);

  // GitHub answers again. PR 2, switched by its locator, is still hubot's.
  await reachable(server, j);
  const acting2 = await actingNow(server, PR2, { "X-Purr-Identity": askAs(HUBOT.id) });
  assert.equal(acting2.identityKey, keyOf(HUBOT.id), "PR 2 is still hubot's");
  const acting1 = await actingNow(server, PR1);
  assert.equal(acting1.identityKey, keyOf(OCTOCAT.id));
  checkMigrated("F2", {
    uiState: ui,
    identities: storedIn(auth),
    acting: { [P1]: actingView(acting1), [P2]: actingView(acting2) },
    session: { [P1]: tokenized(j, session) },
  });

  // Restart: a new process on the same directories, GitHub refusing PR reads again.
  await server.stop();
  server = await launch(j);
  auth = await authWhen(server, (a) => a.state === "signed-in");
  assert.deepEqual(
    auth.identities.map((i) => i.login),
    ["octocat", "hubot"],
  );
  const after = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(after.session, ui.session);
  assert.deepEqual(after.prs[P2], ui.prs[P2]);
  assert.deepEqual(after.global, ui.global);
  await assertOpensFromCache(server, j, recordedCache.snapshotId, null);
  await assertMarkKept(server, j);
  assertStayedOffline(j);
  await server.stop();
});

/** The local change the mixed strip holds: change 1 of the test double's `sandbox`. */
const LOCAL = "testlocal:local:sandbox#1";
const LOCAL_ROUTE = prApiPath({ locator: LOCAL });
const LOCAL_TAB = {
  locator: LOCAL,
  repoPath: "octo/smoke",
  repoName: "smoke",
  repoOwner: "octo",
  number: 1,
};
const LOCAL_DRAFT = { "file|a.ts": "Pending on the local change: why 2?" };

interface RefAnswer {
  ref: { locator: string; needsAccount?: boolean; webLinks?: boolean } | null;
}

/**
 * The upgraded install's server with the local change registered beside GitHub's PRs, gh
 * holding no account (signed out until an account is added). GitHub answers as recorded.
 */
const launchMixed = async (j: Journey): Promise<InstallServer> => {
  const server = await startInstallServer({
    cwd: j.repo.clone,
    state: j.state,
    cache: j.cache,
    home: j.root,
    config: {
      ...ghWorld("github.com", [], null, TOKEN_VIEWERS),
      local: { name: "sandbox", viewer: "octocat", display: { owner: "octo", repo: "smoke" } },
    },
  });
  await register(server, multiIdentityGitHub(j.repo, VIEWERS, { seeded: false }));
  return server;
};

/** Every request GitHub was asked that named the local change: none may. */
const githubAskedOfLocal = async (server: InstallServer): Promise<ChildRequest[]> =>
  (await server.requests()).filter(
    (r) => r.path.includes("sandbox") || bodyOf(r.body).includes("sandbox"),
  );

/** The local change opens, is the server's own ref with no account, and its UI state is kept. */
const assertLocalKept = async (server: InstallServer): Promise<void> => {
  const ui = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(
    ui.session.tabs,
    [servedTab(PR1), servedTab(PR2), LOCAL_TAB],
    "the mixed strip is back",
  );
  assert.equal(ui.session.activeTab, LOCAL);
  assert.deepEqual(ui.prs[LOCAL]?.drafts, LOCAL_DRAFT, "the local change's pending comment");
  const resolved = await call<RefAnswer>(server, "POST", "/api/prs/resolve", { text: LOCAL });
  assert.equal(resolved.ref?.locator, LOCAL);
  assert.equal(resolved.ref?.needsAccount, false);
  assert.equal(resolved.ref?.webLinks, false);
  const session = await call<{ ref: { locator: string } }>(server, "GET", `${LOCAL_ROUTE}/session`);
  assert.equal(session.ref.locator, LOCAL);
  // The strip's batches answer the local change from its own provider, beside GitHub's PRs.
  const activity = await activityOf(server.base, [P1, P2, LOCAL]);
  assert.equal(activity[LOCAL]?.ref?.needsAccount, false);
  const { titles } = await identitiesOf(server.base, [P1, P2, LOCAL]);
  assert.equal(titles[LOCAL]?.ref?.needsAccount, false);
  assert.deepEqual(await githubAskedOfLocal(server), [], "GitHub never hears of the local change");
};

void test("a local change beside the upgraded install's PRs restores signed out and after an account switch (F0)", async (t) => {
  const j = setUp(t, "F0", false);

  // 1. Launch signed out, with the local change registered beside GitHub.
  let server = await launchMixed(j);
  t.after(() => server.stop());
  let auth = await authWhen(server, (a) => a.state === "signed-out");

  // 2. The local change opens with no account, and the client saves it into the strip
  // beside the upgraded tabs, with a pending comment on it.
  const resolved = await call<RefAnswer>(server, "POST", "/api/prs/resolve", { text: LOCAL });
  assert.equal(resolved.ref?.needsAccount, false, "the local change needs no account");
  await call(server, "GET", `${LOCAL_ROUTE}/session`);
  const ui = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(ui.session.tabs, [servedTab(PR1), servedTab(PR2)]);
  await call(server, "PUT", "/api/ui-state/session", {
    tabs: [tabOf(PR1), tabOf(PR2), LOCAL_TAB],
    activeTab: LOCAL,
  });
  await call(server, "PUT", `/api/ui-state/pr/${encodeURIComponent(LOCAL)}`, {
    drafts: LOCAL_DRAFT,
  });
  await assertLocalKept(server);

  // 3. Restart signed out: the strip, the local change and its pending comment come back.
  await server.stop();
  server = await launchMixed(j);
  auth = await authWhen(server, (a) => a.state === "signed-out");
  await assertLocalKept(server);

  // 4. Sign in with a token, add a second account, and switch back to the first: the local
  // change stays as it was, through every account change.
  auth = await call<AuthPayload>(
    server,
    "POST",
    "/api/hosts/github.com/auth/token",
    { token: `token_${HUBOT.login}` },
    accountHeaders(auth),
  );
  assert.equal(auth.login, HUBOT.login);
  await assertLocalKept(server);
  auth = await call<AuthPayload>(
    server,
    "POST",
    "/api/hosts/github.com/auth/token",
    { token: `token_${MONALISA.login}` },
    accountHeaders(auth),
  );
  assert.equal(auth.login, MONALISA.login);
  auth = await call<AuthPayload>(
    server,
    "POST",
    "/api/hosts/github.com/auth/identities/activate",
    { identityKey: keyOf(HUBOT.id) },
    accountHeaders(auth),
  );
  assert.equal(auth.login, HUBOT.login);
  await assertLocalKept(server);

  // 5. Restart signed in: the mixed strip is back once more.
  await server.stop();
  server = await launchMixed(j);
  await authWhen(server, (a) => a.state === "signed-in");
  await assertLocalKept(server);
  await server.stop();
});
