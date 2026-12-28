// Windows lease the PRs they show through their event stream and
// `PUT /api/presence` (review-revision spec §2.5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { tryLock } from "../src/prLock.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { githubKey } from "./helpers/changeKeys.ts";

const SMOKE_1 = builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 });

const serve = async (t: import("node:test").TestContext) => {
  const repo = initRepo(t, "purr-presence-");
  const base = commitFile(repo, "a.txt", "1\n", "base");
  const head = commitFile(repo, "a.txt", "2\n", "head");
  let clock = 1_000_000;
  const owners = createPrOwners({ tryLock, now: () => clock });
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    owners,
  });
  const origin = new URL(server.pr).origin;
  const stream = async (window: string): Promise<() => Promise<void>> => {
    const abort = new AbortController();
    const res = await fetch(`${origin}/api/events?window=${window}`, { signal: abort.signal });
    assert.equal(res.status, 200);
    return async () => {
      abort.abort();
      await res.body?.cancel().catch(() => {});
      // The server sees the socket close on its next turn.
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
  };
  const presence = (body: unknown) =>
    fetch(`${origin}/api/presence`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { owners, stream, presence, advance: (ms: number) => (clock += ms) };
};

void test("a window's stream and presence lease its PRs until a minute after the stream drops", async (t) => {
  const { owners, stream, presence, advance } = await serve(t);
  const close = await stream("w1");
  assert.equal((await presence({ window: "w1", seq: 1, prs: [SMOKE_1] })).status, 200);
  assert.ok(owners.leased(githubKey("octo/smoke#1")));
  await close();
  advance(59_000);
  assert.ok(owners.leased(githubKey("octo/smoke#1")), "within the minute");
  advance(2_000);
  assert.equal(owners.leased(githubKey("octo/smoke#1")), false);
});

void test("a reload's new stream keeps the lease through the old stream's close", async (t) => {
  const { owners, stream, presence, advance } = await serve(t);
  const old = await stream("w1");
  await presence({ window: "w1", seq: 1, prs: [SMOKE_1] });
  const next = await stream("w1");
  await old();
  advance(120_000);
  assert.ok(owners.leased(githubKey("octo/smoke#1")));
  await next();
});

void test("a malformed presence body is refused", async (t) => {
  const { presence } = await serve(t);
  for (const body of [
    {},
    { window: "", seq: 1, prs: [] },
    { window: "w", seq: -1, prs: [] },
    { window: "w", seq: 1, prs: [1] },
  ]) {
    assert.equal((await presence(body)).status, 400, JSON.stringify(body));
  }
});
