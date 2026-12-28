// One process owns a PR (review-revision spec §2.5), seen through the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { tryLock } from "../src/prLock.ts";
import { NotOwnerError } from "../src/ledger.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";

const fixture = (t: import("node:test").TestContext) => {
  const repo = initRepo(t, "purr-own-");
  const base = commitFile(repo, "a.txt", "1\n", "base");
  const head = commitFile(repo, "a.txt", "2\n", "head");
  return {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  };
};

const epochOf = (stateDirectory: string): unknown => {
  const parsed: unknown = JSON.parse(
    readFileSync(join(stateDirectory, "octo__smoke__1.json"), "utf8"),
  );
  return typeof parsed === "object" && parsed !== null && "epoch" in parsed
    ? parsed.epoch
    : undefined;
};

void test("a second server on the same state directory is refused the PR, naming the first", async (t) => {
  const opts = fixture(t);
  const first = await startPrServer(t, opts);
  assert.equal((await fetch(`${first.pr}/session`)).status, 200);
  const second = await startPrServer(t, { ...opts, stateDirectory: first.stateDirectory });
  const refused = await fetch(`${second.pr}/session`);
  assert.equal(refused.status, 409);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await refused.json()) as { code: string; owner: { port: number } };
  assert.equal(body.code, "owned_elsewhere");
  assert.equal(body.owner.port, Number(new URL(first.pr).port));
});

void test("closing a server releases its PRs: a server started after it owns them with a higher epoch", async (t) => {
  const opts = fixture(t);
  const first = await startPrServer(t, opts);
  assert.equal((await fetch(`${first.pr}/session`)).status, 200);
  const epoch = epochOf(first.stateDirectory);
  await first.close();
  const second = await startPrServer(t, { ...opts, stateDirectory: first.stateDirectory });
  assert.equal((await fetch(`${second.pr}/session`)).status, 200);
  assert.equal(epochOf(second.stateDirectory), Number(epoch) + 1);
});

void test("a request for a PR being released answers owner_changed; once released the next request owns it again", async (t) => {
  const owners = createPrOwners({ tryLock });
  const server = await startPrServer(t, { ...fixture(t), owners });
  assert.equal((await fetch(`${server.pr}/session`)).status, 200);
  const ledger = owners.forHost("github.com").get("octo/smoke", 1);
  assert.ok(ledger);
  const running = ledger.admit(); // a request still being answered
  const releasing = owners.release(ledger.key);
  const refused = await fetch(`${server.pr}/session`);
  assert.equal(refused.status, 409);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const answer = (await refused.json()) as { code: string; error: string };
  assert.equal(answer.code, "owner_changed");
  assert.equal(
    answer.error,
    "this purr process is no longer serving octo/smoke#1; read it again",
    "a message names the PR without its host",
  );
  assert.deepEqual(owners.held(), ["octo/smoke#1"], "the release waits for the running request");
  running();
  await releasing;
  server.answerOpen();
  assert.throws(() => ledger.persist(), NotOwnerError, "a save by the released owner is refused");
  assert.equal((await fetch(`${server.pr}/session`)).status, 200);
  assert.equal(epochOf(server.stateDirectory), ledger.epoch + 1);
});

void test("a note saved after its PR was released is refused and leaves the next owner's state intact", async (t) => {
  const owners = createPrOwners({ tryLock });
  const server = await startPrServer(t, { ...fixture(t), owners });
  assert.equal((await fetch(`${server.pr}/session`)).status, 200);
  const stale = owners.forHost("github.com").get("octo/smoke", 1)!;
  await owners.release(stale.key);
  server.answerOpen();
  assert.equal((await fetch(`${server.pr}/session`)).status, 200);
  stale.state.notes.push({ id: "n", blobSha: "b", line: 1, side: "RIGHT", name: "late" });
  assert.throws(() => stale.persist(), NotOwnerError);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const onDisk = JSON.parse(
    readFileSync(join(server.stateDirectory, "octo__smoke__1.json"), "utf8"),
  ) as { notes: unknown[]; epoch: number };
  assert.deepEqual(onDisk.notes, []);
  assert.equal(onDisk.epoch, stale.epoch + 1);
});

void test("a launch on a PR another process owns still serves, and the PR names its owner", async (t) => {
  const opts = fixture(t);
  const first = await startPrServer(t, opts);
  assert.equal((await fetch(`${first.pr}/session`)).status, 200);
  const gh = fakeGitHub(t, { defaultDeny: true });
  const server = await startServer({
    initial: { owner: "octo", repo: "smoke", number: 1 },
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const refused = await fetch(
    `http://127.0.0.1:${address.port}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }) })}/session`,
  );
  assert.equal(refused.status, 409);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  assert.equal(((await refused.json()) as { code: string }).code, "owned_elsewhere");
});

void test("a request abandoned while its PR is opening is not left admitted", async (t) => {
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const owners = createPrOwners({
    tryLock: async (path) => {
      reached.resolve();
      await gate.promise;
      return tryLock(path);
    },
  });
  const server = await startPrServer(t, { ...fixture(t), owners });
  const abort = new AbortController();
  const asked = fetch(`${server.pr}/session`, { signal: abort.signal }).catch(() => null);
  await reached.promise; // the open is waiting for the PR's lock
  abort.abort();
  await asked;
  await new Promise((resolve) => setTimeout(resolve, 50));
  gate.resolve();
  for (let i = 0; i < 100 && owners.forHost("github.com").get("octo/smoke", 1) === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // The build (which holds its own admission) finishes, then nothing should be left.
  const ledger = owners.forHost("github.com").get("octo/smoke", 1);
  const admitted = (): number => ledger?.admitted ?? 0;
  for (let i = 0; i < 100 && admitted() > 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(ledger?.admitted, 0);
  await server.close();
});
