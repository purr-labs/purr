import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import {
  currentWhitespaceMode,
  loadWhitespaceMode,
  setWhitespaceMode,
} from "../src/whitespaceMode.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { connectSse } from "./helpers/sse.ts";

void test("the mode defaults to shown and persists a toggle", async (t) => {
  const dir = tmpDir(t, "purr-wsmode-");
  loadWhitespaceMode(dir);
  assert.equal(currentWhitespaceMode(), "shown");
  await setWhitespaceMode("hidden", dir);
  assert.equal(currentWhitespaceMode(), "hidden");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "whitespace-mode.json"), "utf8")), {
    mode: "hidden",
  });
  loadWhitespaceMode(dir);
  assert.equal(currentWhitespaceMode(), "hidden");
});

void test("an unreadable file reads as shown", (t) => {
  const dir = tmpDir(t, "purr-wsmode-bad-");
  // no file at all
  loadWhitespaceMode(dir);
  assert.equal(currentWhitespaceMode(), "shown");
});

void test("whitespace-mode route gets, puts, broadcasts, and rejects invalid mode", async (t: TestContext) => {
  const repo = initRepo(t, "purr-wsmode-route-");
  const base = commitFile(repo, "a.txt", "1\n", "base");
  const head = commitFile(repo, "a.txt", "2\n", "head");
  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  const origin = new URL(server.pr).origin;

  const client = await connectSse(origin);
  t.after(() => client.close());
  await client.waitFor((chunks) => chunks.some((c) => c.includes(": connected\n\n")));

  const putRes = await fetch(`${origin}/api/whitespace-mode`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "hidden" }),
  });
  assert.equal(putRes.status, 200);
  assert.deepEqual(await putRes.json(), { mode: "hidden" });

  const getRes = await fetch(`${origin}/api/whitespace-mode`);
  assert.equal(getRes.status, 200);
  assert.deepEqual(await getRes.json(), { mode: "hidden" });

  const raw = await client.waitFor((chunks) =>
    chunks.some((c) => c.includes("event: whitespace-mode\n")),
  );
  assert.ok(raw.includes(`event: whitespace-mode\ndata: {"mode":"hidden"}\n\n`));

  const badRes = await fetch(`${origin}/api/whitespace-mode`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "sideways" }),
  });
  assert.equal(badRes.status, 400);
  assert.deepEqual(await badRes.json(), { error: 'mode must be "shown" or "hidden"' });
});

void test("boots with persisted whitespace mode from state directory", async (t: TestContext) => {
  const repo = initRepo(t, "purr-wsmode-boot-");
  const base = commitFile(repo, "a.txt", "1\n", "base");
  const head = commitFile(repo, "a.txt", "2\n", "head");
  const stateDir = join(tmpDir(t, "purr-wsmode-boot-state-"), "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "whitespace-mode.json"), JSON.stringify({ mode: "hidden" }));
  writeFileSync(
    join(stateDir, "octo__smoke__1.json"),
    JSON.stringify({
      collapsed: [],
      notes: [],
      marks: [],
      repoPath: repo,
    }),
  );
  loadWhitespaceMode(tmpDir(t, "purr-wsmode-empty-"));
  assert.equal(currentWhitespaceMode(), "shown");

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    stateDirectory: stateDir,
  });
  const origin = new URL(server.pr).origin;

  const getRes = await fetch(`${origin}/api/whitespace-mode`);
  assert.equal(getRes.status, 200);
  assert.deepEqual(await getRes.json(), { mode: "hidden" });
});

import { chmodSync } from "node:fs";

void test("PUT whitespace-mode succeeds even if persistence fails", async (t: TestContext) => {
  const repo = initRepo(t, "purr-wsmode-persist-fail-");
  const base = commitFile(repo, "a.txt", "1\n", "base");
  const head = commitFile(repo, "a.txt", "2\n", "head");

  const stateDir = tmpDir(t, "purr-wsmode-unwritable-");
  const unwritableDir = join(stateDir, "state");
  mkdirSync(unwritableDir, { recursive: true });
  chmodSync(unwritableDir, 0o555); // Read-only

  const server = await startPrServer(t, {
    repoDir: repo,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    stateDirectory: unwritableDir,
  });
  const origin = new URL(server.pr).origin;

  const putRes = await fetch(`${origin}/api/whitespace-mode`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "hidden" }),
  });

  assert.equal(putRes.status, 200, "Must return 200 despite failing to write to disk");
  assert.deepEqual(await putRes.json(), { mode: "hidden" });
  assert.equal(currentWhitespaceMode(), "hidden", "In-memory mode must be updated");
});
