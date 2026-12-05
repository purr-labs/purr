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
// and a refetch would hide a broken cache, so the test asserts no PR read and no fetch.
//
// It also checks `test/fixtures/installs/<name>/migrated.json`: what the server answers
// right after the upgrade. The web suite's hydration test feeds that file to the real
// store (`web/src/upgradeHydration.test.ts`). PURR_WRITE_MIGRATED=1 rewrites it.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Viewer } from "../src/account/account.ts";
import {
  buildInstallRepo,
  copyInstall,
  ghWorld,
  INSTALLS_DIR,
  type InstallRepo,
  type InstallServer,
  readJson,
  startInstallServer,
} from "./helpers/installServer.ts";
import { GHE_HOST, HUBOT, MONALISA, OCTOCAT, unreachableFor } from "./helpers/installGitHub.ts";
import {
  type Acting,
  actingOf,
  type AuthPayload,
  authWhen,
  call,
  GHE_PR,
  GHE_PR_KEY,
  PR1,
  PR1_KEY,
  PR2,
  PR2_KEY,
  PR3,
  PR3_KEY,
  prHeaders,
  prPath,
  QUEUED_BODY,
  register,
  stepOneGitHub,
  UNSAVED_REVIEW_BODY,
} from "./helpers/installRecordings.ts";
import { tmpDir } from "./helpers/tmp.ts";

type Pr = { owner: string; repo: string; number: number };

interface Journey {
  name: string;
  root: string;
  state: string;
  cache: string;
  repo: InstallRepo;
  /** The desktop app's instance (F1), else a CLI purr run in the checkout (F0). */
  desktop: boolean;
}

const setUp = (t: TestContext, name: string, desktop: boolean): Journey => {
  const root = tmpDir(t, `purr-upgrade-${name}-`);
  const { state, cache } = copyInstall(name, root);
  return { name, root, state, cache, repo: buildInstallRepo(root), desktop };
};

/** Tokens GitHub knows besides gh's: the accounts added with a token. */
const TOKEN_VIEWERS = [HUBOT, MONALISA].map((viewer) => ({
  token: `token_${viewer.login}`,
  viewer,
}));

/** This build's server on the journey's directories, octocat signed in to gh. */
const launch = async (j: Journey): Promise<InstallServer> => {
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
  // F0's queued comment cannot reach GitHub until the journey says it can.
  await register(server, [
    ...stepOneGitHub(j.repo, [OCTOCAT, HUBOT, MONALISA]),
    unreachableFor(QUEUED_BODY),
  ]);
  return server;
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

const bodyOf = (body: unknown): string => JSON.stringify(body);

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
    `${prPath(PR1)}/marks?scope=head`,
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
    `${prPath(PR1)}/notes`,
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
  const review = await call<ReviewAnswer>(server, "GET", `${prPath(PR1)}/review`);
  assert.deepEqual(
    review.threads.flatMap((th) => th.comments.map((c) => [c.body, c.local === true])),
    [[QUEUED_BODY, true]],
    "the queued comment shows in the review, still local",
  );
};

/** When the clone last fetched (FETCH_HEAD's mtime), or null: never. */
const lastFetch = (j: Journey): number | null => {
  const path = join(j.repo.clone, ".git", "FETCH_HEAD");
  return existsSync(path) ? statSync(path).mtimeMs : null;
};

/** The first open of PR 1 comes from the session cache: no PR read and no fetch. */
const assertOpensFromCache = async (
  server: InstallServer,
  j: Journey,
  snapshotId: unknown,
): Promise<void> => {
  const fetched = lastFetch(j);
  const session = await call<{ snapshotId: string; head: string }>(
    server,
    "GET",
    `${prPath(PR1)}/session`,
  );
  assert.equal(session.snapshotId, snapshotId, "the cached session restored");
  assert.equal(session.head, j.repo.pr1.at(-1));
  const reads = (await server.requests()).filter((r) =>
    bodyOf(r.body).includes("query PurrPullRequest("),
  );
  assert.equal(reads.length, 0, "no PR read on the first open");
  assert.equal(lastFetch(j), fetched, "no fetch");
};

/** The answers right after the upgrade, against the committed copy the web suite reads. */
const checkMigrated = (name: string, answers: unknown): void => {
  const file = join(INSTALLS_DIR, name, "migrated.json");
  if (process.env.PURR_WRITE_MIGRATED === "1") {
    writeFileSync(file, `${JSON.stringify(answers, null, 2)}\n`);
  }
  assert.ok(existsSync(file), `${file} exists (PURR_WRITE_MIGRATED=1 writes it)`);
  assert.deepEqual(
    JSON.parse(readFileSync(file, "utf8")),
    JSON.parse(JSON.stringify(answers)),
    "the migrated answers match the committed copy",
  );
};

/** An acting answer without its per-process revision. */
const actingView = ({ revision: _revision, ...rest }: Acting) => rest;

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
    "/api/auth/token",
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
    "/api/auth/identities/activate",
    { userId: OCTOCAT.id },
    accountHeaders(auth),
  );
  assert.equal(auth.login, "octocat");
  assert.equal(json(join(j.state, "settings.json")).activeUserId, OCTOCAT.id);

  // 3. Comment as octocat: it posts, as octocat.
  await call(server, "GET", `${prPath(opts.commentOn)}/session`);
  const commenter = await actingOf(server, opts.commentOn);
  assert.equal(commenter.userId, OCTOCAT.id);
  const before = (await server.requests()).length;
  const commentBody = `Posted after the upgrade (${j.name})`;
  await call(
    server,
    "POST",
    `${prPath(opts.commentOn)}/review/comments`,
    { subjectType: "FILE", path: "README.md", body: commentBody, mode: "review" },
    prHeaders(commenter),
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
  await call(server, "GET", `${prPath(opts.switchPr)}/session`);
  const current = await actingOf(server, opts.switchPr);
  const switched = await call<Acting>(
    server,
    "PUT",
    `${prPath(opts.switchPr)}/acting`,
    { userId: added.id },
    prHeaders(current),
  );
  assert.equal(switched.userId, added.id);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the session bucket's tabActing
  const tabActing = (opts.session.tabActing ?? {}) as Record<string, string>;
  await call(server, "PUT", "/api/ui-state/session", {
    tabActing: { ...tabActing, [opts.switchKey]: added.id },
  });
  const reread = await actingOf(server, opts.switchPr);
  assert.equal(reread.userId, added.id, "the tab is served as the new account");

  // 5. Remove the new account: its credential goes, and the tab falls back to octocat.
  auth = await call<AuthPayload>(
    server,
    "POST",
    "/api/auth/identities/remove",
    { userId: added.id },
    accountHeaders(auth),
  );
  assert.deepEqual(
    auth.identities?.map((i) => i.login).toSorted(),
    opts.before.logins,
    "the account is gone",
  );
  assert.deepEqual(credentialNames(j), opts.before.credentials, "its credential is gone");
  assert.deepEqual(settingsLogins(j), opts.before.logins);
  const fallback = await actingOf(server, opts.switchPr);
  assert.equal(fallback.userId, OCTOCAT.id, "the tab falls back to octocat");
  // The client drops a removed identity from its remembered tab identities.
  await call(server, "PUT", "/api/ui-state/session", { tabActing });
  return auth;
};

void test("an install from before identities upgrades and keeps everything (F0)", async (t) => {
  const j = setUp(t, "F0", false);
  const recordedCache = json(join(j.cache, "sessions", "octo__smoke__1.json"));
  assert.equal(recordedCache.version, 2, "the fixture holds a v2 session cache");
  assert.equal(existsSync(join(j.state, "settings.json")), false, "and no settings file");

  // 1. Launch on this build.
  let server = await launch(j);
  t.after(() => server.stop());
  let auth = await authWhen(server, (a) => a.state === "signed-in");
  assert.equal(auth.login, "octocat");
  assert.deepEqual(
    auth.identities?.map((i) => [i.login, i.source]),
    [["octocat", "gh"]],
    "the legacy auto install became one gh identity",
  );
  const settings = json(join(j.state, "settings.json"));
  assert.deepEqual(settings.mode, { source: "gh" });
  assert.equal(settings.activeUserId, OCTOCAT.id);

  // The strip saved in the shared global bucket is this instance's now.
  const ui = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(ui.session.tabs, [PR1, PR2], "both tabs are back");
  assert.equal(ui.session.activeTab, PR1_KEY);
  assert.equal(ui.global.tabs, undefined);
  assert.equal(ui.global.theme, "dark");
  assert.deepEqual(ui.prs[PR1_KEY]?.drafts, {
    "file|src/widget.ts": "Half-written thought about the widget",
  });

  assert.equal(lastFetch(j), null, "the rebuilt clone has never fetched");
  await assertOpensFromCache(server, j, recordedCache.snapshotId);
  await assertMarkKept(server, j);
  await assertNoteKept(server);
  await assertQueuedKept(server, j);
  checkMigrated("F0", {
    uiState: ui,
    identities: auth.identities,
    acting: { [PR1_KEY]: actingView(await actingOf(server, PR1)) },
  });

  // The carried-over gh account asks to be confirmed before it writes; the user confirms.
  auth = await call<AuthPayload>(
    server,
    "POST",
    "/api/auth/confirm",
    { userId: OCTOCAT.id },
    accountHeaders(auth),
  );
  assert.deepEqual(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the settings file's identities
    (json(join(j.state, "settings.json")).identities as { confirmed: boolean }[]).map(
      (i) => i.confirmed,
    ),
    [true],
  );

  // GitHub is reachable again; opening the dashboard notices, and the comment queued
  // before the upgrade posts, once, as octocat.
  const queuedAttempts = async () =>
    (await server.requests()).filter((r) => bodyOf(r.body).includes(QUEUED_BODY));
  const refused = (await queuedAttempts()).length;
  assert.ok(refused > 0, "the queued comment was tried, and refused, while GitHub was unreachable");
  await server.command({
    op: "respondAlways",
    match: QUEUED_BODY,
    payload: JSON.stringify({
      data: { addPullRequestReview: { pullRequestReview: { id: "PRR_queued", body: "" } } },
    }),
  });
  await call(server, "GET", "/api/prs/browse");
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

  const session = (await call<UiState>(server, "GET", "/api/ui-state")).session;
  auth = await addCommentSwitchRemove(server, j, auth, {
    added: HUBOT,
    before: { credentials: [], logins: ["octocat"] },
    commentOn: PR2,
    switchPr: PR2,
    switchKey: PR2_KEY,
    session,
  });

  // 6. Restart: a new process on the same directories.
  await server.stop();
  server = await launch(j);
  auth = await authWhen(server, (a) => a.state === "signed-in");
  assert.deepEqual(
    auth.identities?.map((i) => [i.login, i.source]),
    [["octocat", "gh"]],
  );
  const after = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(after.session.tabs, [PR1, PR2]);
  assert.equal(after.session.activeTab, PR1_KEY);
  assert.deepEqual(after.prs[PR1_KEY]?.drafts, ui.prs[PR1_KEY]?.drafts);
  assert.equal(after.global.theme, "dark");
  const converted = json(join(j.cache, "sessions", "octo__smoke__1.json"));
  assert.equal(converted.version, 3, "the session cache was converted to v3");
  await assertOpensFromCache(server, j, recordedCache.snapshotId);
  await assertMarkKept(server, j);
  await assertNoteKept(server);
  assert.equal(
    existsSync(join(j.state, "octo__smoke__1.outbox.json")),
    false,
    "nothing was queued again",
  );
});

void test("a step-1 install with two identities and two instances upgrades (F1)", async (t) => {
  const j = setUp(t, "F1", true);
  const recordedCache = json(join(j.cache, "sessions", "octo__smoke__1.json"));
  assert.equal(recordedCache.version, 3);
  const recordedUi = json(join(j.state, "ui", "ui-state.json"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the ui-state file's sessions
  const recordedSessions = recordedUi.sessions as Record<string, unknown>;
  const cliKey = join(j.root, "work");
  mkdirSync(cliKey);
  assert.deepEqual(Object.keys(recordedSessions).toSorted(), [cliKey, "desktop"].toSorted());

  // 1. Launch the desktop app on this build.
  let server = await launch(j);
  t.after(() => server.stop());
  let auth = await authWhen(server, (a) => a.state === "signed-in");
  assert.equal(auth.login, "octocat");
  assert.deepEqual(
    auth.identities?.map((i) => [i.login, i.source]),
    [
      ["octocat", "gh"],
      ["hubot", "token"],
    ],
    "both identities are back, hubot's from the file keychain",
  );

  const ui = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(ui.session.tabs, [PR1, PR2, PR3]);
  assert.equal(ui.session.activeTab, PR1_KEY);
  assert.deepEqual(ui.session.tabActing, {
    [PR1_KEY]: OCTOCAT.id,
    [PR2_KEY]: HUBOT.id,
    [PR3_KEY]: OCTOCAT.id,
  });
  assert.deepEqual(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the session bucket's groups
    (ui.session.tabGroups as { name: string; keys: string[] }[]).map((g) => [g.name, g.keys]),
    [["Widget work", [PR1_KEY, PR2_KEY]]],
  );
  assert.deepEqual(
    Object.keys(ui.session.tabIdentities ?? {}).toSorted(),
    [PR1_KEY, PR2_KEY, PR3_KEY],
    "every tab's identity snapshot is back",
  );
  assert.deepEqual(ui.global.browseIdentities, [HUBOT.id]);
  assert.deepEqual(ui.prs[PR2_KEY]?.drafts, {
    [`review-body|${HUBOT.id}`]: UNSAVED_REVIEW_BODY,
  });

  assert.equal(lastFetch(j), null, "the rebuilt clone has never fetched");
  await assertOpensFromCache(server, j, recordedCache.snapshotId);
  await assertMarkKept(server, j);

  // A restored tab names its remembered identity on its first acting request.
  const acting2 = await call<Acting>(server, "GET", `${prPath(PR2)}/acting`, undefined, {
    "X-Purr-Identity": HUBOT.id,
  });
  assert.equal(acting2.userId, HUBOT.id, "PR 2 is still hubot's");
  const acting1 = await actingOf(server, PR1);
  assert.equal(acting1.userId, OCTOCAT.id);

  // The merge operation PR 3 recorded is still known.
  const ops = await call<{ operations: unknown[] }>(
    server,
    "GET",
    `${prPath(PR3)}/merge/operations`,
  );
  assert.equal(ops.operations.length, 1, "the merge operation is kept");
  checkMigrated("F1", {
    uiState: ui,
    identities: auth.identities,
    acting: { [PR1_KEY]: actingView(acting1), [PR2_KEY]: actingView(acting2) },
  });

  auth = await addCommentSwitchRemove(server, j, auth, {
    added: MONALISA,
    before: { credentials: [`github.com:${HUBOT.id}`], logins: ["hubot", "octocat"] },
    commentOn: PR1,
    switchPr: PR1,
    switchKey: PR1_KEY,
    session: ui.session,
  });
  // hubot was not touched: PR 2 is still its.
  const stillHubot = await call<Acting>(server, "GET", `${prPath(PR2)}/acting`, undefined, {
    "X-Purr-Identity": HUBOT.id,
  });
  assert.equal(stillHubot.userId, HUBOT.id);

  // 6. Restart: a new process on the same directories.
  await server.stop();
  server = await launch(j);
  auth = await authWhen(server, (a) => a.state === "signed-in");
  assert.deepEqual(
    auth.identities?.map((i) => i.login),
    ["octocat", "hubot"],
  );
  const after = await call<UiState>(server, "GET", "/api/ui-state");
  assert.deepEqual(after.session.tabs, ui.session.tabs);
  assert.deepEqual(after.session.tabActing, ui.session.tabActing);
  assert.deepEqual(after.session.tabGroups, ui.session.tabGroups);
  assert.deepEqual(after.session.tabIdentities, ui.session.tabIdentities);
  assert.deepEqual(after.prs[PR2_KEY]?.drafts, ui.prs[PR2_KEY]?.drafts);
  assert.deepEqual(after.global.browseIdentities, [HUBOT.id]);
  await assertOpensFromCache(server, j, recordedCache.snapshotId);
  await assertMarkKept(server, j);
  const afterOps = await call<{ operations: unknown[] }>(
    server,
    "GET",
    `${prPath(PR3)}/merge/operations`,
  );
  assert.equal(afterOps.operations.length, 1);
  await server.stop();

  // The CLI instance's strip on the Enterprise host survived every write of the desktop app.
  const cli = await startInstallServer({
    cwd: cliKey,
    state: j.state,
    cache: j.cache,
    home: j.root,
    config: ghWorld(GHE_HOST, [{ id: "U_ghe_octocat", login: "octocat" }], "octocat"),
  });
  t.after(() => cli.stop());
  const cliAuth = await authWhen(cli, (a) => a.state === "signed-in");
  assert.equal(cliAuth.login, "octocat");
  const cliUi = await call<UiState>(cli, "GET", "/api/ui-state");
  assert.deepEqual(cliUi.session.tabs, [GHE_PR]);
  assert.equal(cliUi.session.activeTab, GHE_PR_KEY);
  assert.deepEqual(cliUi.global.browseIdentities, [HUBOT.id], "and shares the global bucket");
});
