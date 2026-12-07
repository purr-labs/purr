// A change a local provider serves, registered with the server: every request naming it (its
// path, a `?prs=` list, a `?pr=`, a presence body) is decided for its provider at the entry,
// cold or warm, so none reaches GitHub, chooses an identity or leases an account.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { UNSUPPORTED_CODE } from "@purr/api-types";
import { startServer } from "../src/server.ts";
import { openSessionFor } from "../src/review.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { withEnv } from "./helpers/env.ts";
import { emptyReviewState, testLedger } from "./helpers/ledger.ts";
import { createLocalProvider } from "./helpers/localProvider.ts";
import { tmpDir } from "./helpers/tmp.ts";

const VIEWER = "octocat";
const KEY = "local/sandbox#1";
const ENCODED = encodeURIComponent(KEY);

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
  { path: "/api/pr/local/sandbox/1/review", status: 404, unsupported: true },
  { path: "/api/pr/local/sandbox/1/review/ops/op-1", status: 404, unsupported: true },
  { path: "/api/pr/local/sandbox/1/sync-status", status: 404, unsupported: true },
  { path: "/api/pr/local/sandbox/1/annotations?scope=head", status: 404, unsupported: true },
  { path: "/api/pr/local/sandbox/1/merge", status: 404, unsupported: true },
  {
    path: "/api/pr/local/sandbox/1/merge/rebase-stack",
    init: post,
    status: 404,
    unsupported: true,
  },
  { path: "/api/pr/local/sandbox/1/review/viewed", init: post, status: 404, unsupported: true },
  // A tab naming another identity: no identity is resolved for a local change at all.
  {
    path: "/api/pr/local/sandbox/1/session",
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
      body: JSON.stringify({ window: "w1", seq: 1, prs: [KEY], acting: { [KEY]: "U_octocat" } }),
    },
    status: 200,
  },
];

/** The server's own JSON answer: an error's code, or the identity batch. */
const parsed = (text: string): { code?: string; identities?: object } =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  JSON.parse(text) as { code?: string; identities?: object };

void test("a registered local change reaches no GitHub path, cold or warm: no request, no lease", async (t) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-local-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-local-cache-"),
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
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    localChanges: new Map([
      [
        KEY,
        {
          open: async () =>
            openSessionFor({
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
            }),
        },
      ],
    ]),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  // What the server does at startup for its own account is before the count.
  await gh.idle();
  const before = gh.requests().length;
  let leases = 0;
  const lease = gh.account.lease.bind(gh.account);
  gh.account.lease = (...args) => {
    leases += 1;
    return lease(...args);
  };

  const sendAll = async (when: string): Promise<void> => {
    for (const { path, init, status, unsupported } of REQUESTS) {
      const res = await fetch(`${base}${path}`, init);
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
  const session = await fetch(`${base}/api/pr/local/sandbox/1/session`);
  const text = await session.text();
  assert.equal(session.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  const payload = JSON.parse(text) as { head: string; capabilities: unknown };
  assert.equal(payload.head, head);
  // The session reports its own provider's column, never its GitHub host's.
  assert.deepEqual(payload.capabilities, source.operations.capabilities);
  // Warm: the session is built.
  await sendAll("warm");

  await gh.idle();
  assert.deepEqual(
    gh
      .requests()
      .slice(before)
      .map((request) => `${request.path} ${JSON.stringify(request.body ?? "").slice(0, 80)}`),
    [],
  );
  assert.equal(leases, 0);
});
