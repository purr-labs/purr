// A change its own provider serves, served by the server: dispatched on its provider before any
// identity is chosen, so no route reaches GitHub or leases an account for it.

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
import { createLocalProvider } from "./helpers/localProvider.ts";
import { tmpDir } from "./helpers/tmp.ts";

const VIEWER = "octocat";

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

void test("a change its own provider serves reaches no GitHub path: no request, no lease", async (t) => {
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
    openFn: async (_ref, ledger) =>
      openSessionFor({
        repo: "local/sandbox",
        number: 1,
        dir: clone,
        ledger,
        deps: { account: gh.account, scope: gh.github.scope, youLogins: () => undefined },
        capabilities: source.operations.capabilities,
        located: {
          repo: "local/sandbox",
          opened: { pr: await source.operations.open(), source },
        },
      }),
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const pr = `http://127.0.0.1:${address.port}/api/pr/local/sandbox/1`;

  // What the server does at startup for its own account is before the count.
  await gh.idle();
  const before = gh.requests().length;
  let leases = 0;
  const lease = gh.account.lease.bind(gh.account);
  gh.account.lease = (...args) => {
    leases += 1;
    return lease(...args);
  };

  // The first open builds the session with its provider's fetch.
  const session = await fetch(`${pr}/session`);
  assert.equal(session.status, 200, await session.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  const payload = (await session.json()) as { head: string; capabilities: unknown };
  assert.equal(payload.head, head);
  // The session reports its own provider's column, never its GitHub host's.
  assert.deepEqual(payload.capabilities, source.operations.capabilities);

  // GitHub's own features answer that this provider does not offer them.
  const write = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
  for (const [path, init] of [
    ["sync-status", undefined],
    ["annotations?scope=head", undefined],
    ["merge", undefined],
    ["merge/rebase-stack", write],
    ["review/viewed", write],
  ] as const) {
    const res = await fetch(`${pr}/${path}`, init);
    assert.equal(res.status, 404, `${path}: ${await res.clone().text()}`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
    assert.equal(((await res.json()) as { code: string }).code, UNSUPPORTED_CODE, path);
  }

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
