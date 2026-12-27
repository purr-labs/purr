// A local change shown as `octo/smoke#1` beside GitHub's PR `octo/smoke#1`: the same owner, repo
// and number, two changes. Each keeps its own session, stamps, Undo, UI state, batch entries and
// event target, and a local change is never answered with a `github:` locator.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDisposerScope } from "../src/cache.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { createPrOwners } from "../src/prOwners.ts";
import {
  createChangeDispatch,
  githubChangeRef,
  type LocalChangeId,
  type LocalProviders,
} from "../src/providers/dispatch.ts";
import { createLocalSessions } from "../src/providers/localSessions.ts";
import { nextReviewRevision } from "../src/processStamps.ts";
import { resetForTests as resetUndo, undoTop } from "../src/reviewUndo.ts";
import { applyReviewWrite, reviewKey } from "../src/reviewWrites.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import {
  createLocalProvider,
  LOCAL_TEST_COLUMN,
  localRegistration,
  TEST_PROVIDER,
} from "./helpers/localProvider.ts";
import { withEnv } from "./helpers/env.ts";
import { localOriginDir } from "../src/providers/local/namespace.ts";
import { commitFile, initRepo, sessionFor, startPrServer } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

const LOCATOR = "testlocal:local:smoke#1";
const ENCODED = encodeURIComponent(LOCATOR);
const GITHUB_KEY = "github:github.com:octo/smoke#1";
const LOCAL_REF = {
  locator: LOCATOR,
  repoPath: "octo/smoke",
  repoName: "smoke",
  repoOwner: "octo",
  number: 1,
  needsAccount: false,
  subjectsKey: "testlocal",
  webLinks: false,
  capabilities: LOCAL_TEST_COLUMN,
  providerName: TEST_PROVIDER,
};
const GITHUB_REF = {
  locator: GITHUB_KEY,
  repoPath: "octo/smoke",
  repoName: "smoke",
  repoOwner: "octo",
  number: 1,
  needsAccount: true,
  subjectsKey: "github",
  webLinks: true,
  capabilities: PROVIDER_COLUMNS.github,
  providerName: "GitHub",
};

/**
 * A local provider's repository, its origin for `smoke` in the local provider namespace (under
 * the test's own state and cache dirs): `main`, and `feature` one commit ahead.
 */
const sandbox = (t: TestContext, ownStorage: boolean): { dir: string; head: string } => {
  if (ownStorage) {
    withEnv(t, {
      PURR_STATE_DIR: tmpDir(t, "purr-local-isolation-state-"),
      PURR_CACHE_DIR: tmpDir(t, "purr-local-isolation-cache-"),
    });
  }
  const dir = localOriginDir(TEST_PROVIDER, "smoke");
  builderGit("init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  builderGit("-C", dir, "add", "a.ts");
  builderGit("-C", dir, "commit", "-q", "-m", "base");
  builderGit("-C", dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
  builderGit("-C", dir, "commit", "-q", "-am", "change a");
  return { dir, head: builderGit("-C", dir, "rev-parse", "HEAD") };
};

/** `smoke#1` of the test provider, shown as GitHub's `octo/smoke`. */
const providersOf = (
  t: TestContext,
  ownStorage = true,
): { providers: LocalProviders; head: string } => {
  const { dir, head } = sandbox(t, ownStorage);
  const provider = createLocalProvider({
    repo: dir,
    name: "smoke",
    viewer: "octocat",
    now: () => "2026-12-01T00:00:00Z",
  });
  const seed = {
    number: 1,
    title: "Local smoke",
    body: "",
    author: "hubot",
    baseBranch: "main",
    headBranch: "feature",
  };
  return {
    providers: new Map([
      [
        TEST_PROVIDER,
        localRegistration(
          provider,
          { smoke: [seed] },
          { display: { owner: "octo", repo: "smoke" } },
        ),
      ],
    ]),
    head,
  };
};

interface Entry {
  title?: string;
  ref?: unknown;
  lastSeen?: number;
}
interface Answer {
  ref?: unknown;
  head?: string;
  identities?: Record<string, Entry>;
  prs?: Record<string, Entry>;
}
const read = async (res: Response): Promise<Answer & Record<string, Entry>> => {
  const text = await res.text();
  assert.equal(res.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  return JSON.parse(text) as Answer & Record<string, Entry>;
};

void test("a local change and GitHub's PR with the same owner, repo and number keep apart over HTTP", async (t) => {
  const root = initRepo(t, "purr-local-isolation-gh-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  // The provider is made once the server has its state directory, whose namespace keeps the
  // provider's origin; the server's registration reaches it from then on.
  let local: { providers: LocalProviders; head: string } | undefined;
  const deferred: LocalProviders = new Map([
    [
      TEST_PROVIDER,
      {
        capabilities: LOCAL_TEST_COLUMN,
        lookup: (name: string, number: number) => {
          const registration = local?.providers.get(TEST_PROVIDER);
          assert.ok(registration, "the provider is made before its change is named");
          return registration.lookup(name, number);
        },
      },
    ],
  ]);
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
    local: { providers: deferred },
  });
  local = providersOf(t, false);
  const localPath = `${srv.base}/api/pr/${ENCODED}`;
  // GitHub's identity batch answers the PR's title.
  srv.gh.respondAlways(
    "PrIdentityFields",
    JSON.stringify({
      data: {
        p0: {
          pullRequest: {
            title: "Smoke on GitHub",
            headRefOid: c1.oid,
            isDraft: false,
            state: "OPEN",
            updatedAt: "2026-09-01T00:09:00Z",
            headRefName: "feature",
            baseRefName: "main",
            author: { login: "author", __typename: "User" },
          },
        },
        rateLimit: { cost: 1, remaining: 4996, resetAt: "2099-01-01T01:00:00Z" },
      },
    }),
  );

  // Sessions: each its own, each named by its own locator.
  const github = await read(await fetch(`${srv.pr}/session`));
  const own = await read(await fetch(`${localPath}/session`));
  assert.deepEqual(github.ref, GITHUB_REF);
  assert.deepEqual(own.ref, LOCAL_REF);
  assert.equal(github.head, c1.oid);
  assert.equal(own.head, local.head);

  // Batches, mixed in both orders and all local: each entry answers for its own change.
  const both = [
    `${encodeURIComponent(GITHUB_KEY)},${ENCODED}`,
    `${ENCODED},${encodeURIComponent(GITHUB_KEY)}`,
  ];
  for (const prs of both) {
    for (const active of [ENCODED, encodeURIComponent(GITHUB_KEY)]) {
      const activity = await read(
        await fetch(`${srv.base}/api/activity?prs=${prs}&active=${active}`),
      );
      assert.deepEqual(activity[LOCATOR]?.ref, LOCAL_REF, prs);
      assert.equal(activity[LOCATOR]?.title, "Local smoke");
      assert.deepEqual(activity[GITHUB_KEY]?.ref, GITHUB_REF, prs);
    }
    const identity = await read(await fetch(`${srv.base}/api/prs/identity?prs=${prs}`));
    assert.equal(identity.identities?.[LOCATOR]?.title, "Local smoke", prs);
    assert.deepEqual(identity.identities?.[LOCATOR]?.ref, LOCAL_REF, prs);
    assert.equal(identity.identities?.[GITHUB_KEY]?.title, "Smoke on GitHub", prs);
    assert.deepEqual(identity.identities?.[GITHUB_KEY]?.ref, GITHUB_REF, prs);
  }
  // GitHub's PR named by its locator and by text references in another case: each requested key
  // gets its answer.
  const refs = ["Octo/Smoke#1", "octo/smoke#1"];
  const named = await read(
    await fetch(
      `${srv.base}/api/prs/identity?prs=${[GITHUB_REF.locator, LOCATOR].map((key) => encodeURIComponent(key)).join(",")}&refs=${refs.map((key) => encodeURIComponent(key)).join(",")}`,
    ),
  );
  assert.deepEqual(named.identities?.[GITHUB_REF.locator]?.ref, GITHUB_REF);
  for (const key of [GITHUB_REF.locator, ...refs]) {
    assert.equal(named.identities?.[key]?.title, "Smoke on GitHub", key);
  }
  assert.equal(named.identities?.[LOCATOR]?.title, "Local smoke");

  const allLocal = await read(
    await fetch(`${srv.base}/api/activity?prs=${ENCODED}&active=${ENCODED}`),
  );
  assert.deepEqual(Object.keys(allLocal), [LOCATOR]);
  assert.deepEqual(allLocal[LOCATOR]?.ref, LOCAL_REF);

  // UI state: one bucket each.
  const put = (path: string, lastSeen: number): Promise<Response> =>
    fetch(path, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lastSeen }),
    });
  await read(await put(`${srv.base}/api/ui-state/pr/${ENCODED}`, 1));
  await read(await put(`${srv.base}/api/ui-state/pr/${encodeURIComponent(GITHUB_KEY)}`, 2));
  const ui = await read(await fetch(`${srv.base}/api/ui-state`));
  assert.equal(ui.prs?.[LOCATOR]?.lastSeen, 1);
  assert.equal(ui.prs?.[GITHUB_KEY]?.lastSeen, 2);
});

void test("a local change and GitHub's PR with the same owner, repo and number keep their own Undo, stamps and event target", async (t) => {
  resetUndo();
  const root = initRepo(t, "purr-local-isolation-undo-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, "purr-local-isolation-state-");
  t.after(() => {
    process.env.PURR_STATE_DIR = prev;
  });
  const githubSession = sessionFor(root, [base.oid, c1.oid], {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
  });

  const { providers, head } = providersOf(t);
  const dispatch = createChangeDispatch({
    providers,
    host: () => "github.com",
    origin: () => "https://github.com",
  });
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const published: LocalChangeId[] = [];
  const owners = createPrOwners();
  t.after(() => owners.closeAll());
  const sessions = createLocalSessions({
    dispatch,
    owners,
    scope,
    onPublish: (id) => published.push(id),
  });
  const resolution = await dispatch.resolveLocator(LOCATOR);
  assert.ok("id" in resolution && resolution.id.kind === "local");
  const id = resolution.id;
  const localSession = await sessions.open(id);
  assert.equal(localSession.repo, githubSession.repo);
  assert.equal(localSession.pr.number, githubSession.pr.number);
  assert.notEqual(reviewKey(localSession), reviewKey(githubSession));

  // A write on the local change: its Undo, never the PR's.
  const result = await applyReviewWrite(localSession, {
    mode: "shown",
    scope: "head",
    expectedHead: head,
    changes: [],
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.ok(result.response.undoTop);
  assert.deepEqual(undoTop(reviewKey(localSession)), result.response.undoTop);
  assert.equal(undoTop(reviewKey(githubSession)), null);
  // Its publication names the local change: no tab of GitHub's PR takes it for its own.
  assert.deepEqual(published, [id]);

  // Review stamps count per change.
  const before = nextReviewRevision(id);
  nextReviewRevision(githubChangeRef("github.com", { owner: "octo", repo: "smoke", number: 1 }));
  nextReviewRevision(githubChangeRef("github.com", { owner: "octo", repo: "smoke", number: 1 }));
  assert.equal(nextReviewRevision(id), before + 1);
});

void test("a local change's artifacts are cached whatever becomes of GitHub's account while they are read", async (t) => {
  const root = initRepo(t, "purr-local-isolation-artifacts-");
  const base = commitFile(root, "a.ts", "1\n", "base");
  const c1 = commitFile(root, "a.ts", "1\n2\n", "c1");
  let reads = 0;
  /** Settles once the provider is asked for its artifacts; its answer waits for `answer`. */
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  let local: LocalProviders | undefined;
  const capabilities = { ...LOCAL_TEST_COLUMN, artifacts: true };
  const deferred: LocalProviders = new Map([
    [
      TEST_PROVIDER,
      {
        capabilities,
        lookup: async (name: string, number: number) => {
          const handle = await local?.get(TEST_PROVIDER)?.lookup(name, number);
          if (!handle) return null;
          return {
            ...handle,
            open: async () => {
              const source = await handle.open();
              const artifactsPage: typeof source.operations.artifactsPage = async () => {
                reads++;
                asked.resolve();
                await answer.promise;
                return { kind: "page", items: [], hasNext: false, validator: null };
              };
              return {
                ...source,
                operations: { ...source.operations, capabilities, artifactsPage },
              };
            },
          };
        },
      },
    ],
  ]);
  const srv = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: c1.oid,
    commits: [{ oid: c1.oid, headline: "c1" }],
    local: { providers: deferred },
  });
  local = providersOf(t, false).providers;
  const newest = async (): Promise<void> => {
    await read(await fetch(`${srv.base}/api/pr/${ENCODED}/artifacts/newest`));
  };

  const first = newest();
  await asked.promise;
  const { account } = srv.gh;
  const before = account.generation();
  await account.switchUser("token_hubot", { id: "U_hubot", login: "hubot" });
  assert.notEqual(account.generation(), before, "GitHub's account changed during the read");
  answer.resolve();
  await first;
  await newest();
  assert.equal(reads, 1, "the second read is answered from the first");
});
