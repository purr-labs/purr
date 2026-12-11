// A page loaded before the client protocol changed must not write: it would store the shapes it
// knows (owner/repo keys, bare user ids) into state the current client reads by locator and
// identity key. Its writes to ui-state, presence and PR routes answer 409 `client-outdated`
// before anything changes, and so does every retired owner/repo/number PR route. Reads still
// answer, and the current client (which sends `X-Purr-Client`) writes as before.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { CLIENT_OUTDATED, CLIENT_PROTOCOL_HEADER } from "@purr/api-types";

import { isGatedWrite } from "../src/server.ts";
import { isRecord } from "../src/moveService.ts";
import { fetchWithoutClient } from "./helpers/currentClient.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";

const start = async (t: Parameters<typeof initRepo>[0]) => {
  const root = initRepo(t, "purr-protocol-gate-");
  const base = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
  });
  t.after(() => s.close());
  return { ...s, origin: new URL(s.pr).origin };
};

const put = (url: string, body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "PUT",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

const codeOf = async (res: Response): Promise<unknown> => {
  const value: unknown = JSON.parse(await res.text());
  return isRecord(value) ? value.code : undefined;
};

/** The v2 ui-state file's bytes, or null while none was written. */
const uiStateBytes = (stateDirectory: string): string | null => {
  const file = join(stateDirectory, "ui", "ui-state.v2.json");
  return existsSync(file) ? readFileSync(file, "utf8") : null;
};

void test("the gate covers ui-state, presence and PR-scoped writes, never a read", () => {
  assert.equal(isGatedWrite("PUT", "/api/ui-state/session", false), true);
  assert.equal(isGatedWrite("PUT", "/api/ui-state/global", false), true);
  assert.equal(isGatedWrite("PUT", "/api/ui-state/pr/L1", false), true);
  assert.equal(isGatedWrite("PUT", "/api/presence", false), true);
  assert.equal(isGatedWrite("POST", "/api/pr/x/refresh", true), true);
  assert.equal(isGatedWrite("DELETE", "/api/pr/x/notes/1", true), true);
  assert.equal(isGatedWrite("GET", "/api/pr/x/session", true), false);
  assert.equal(isGatedWrite("GET", "/api/ui-state", false), false);
  assert.equal(isGatedWrite("HEAD", "/api/presence", false), false);
  // Writes that hold no client-shaped state (sign-in, resolving text) are not the gate's.
  assert.equal(isGatedWrite("POST", "/api/prs/resolve", false), false);
});

void test("an outdated page's writes are refused before anything is stored", async (t) => {
  const s = await start(t);
  const before = uiStateBytes(s.stateDirectory);

  const writes: [string, RequestInit][] = [
    [`${s.origin}/api/ui-state/session`, put("", { tabs: [] })],
    [`${s.origin}/api/ui-state/global`, put("", { theme: "dark" })],
    [s.pr.replace("/api/pr/", "/api/ui-state/pr/"), put("", { context: 3 })],
    [`${s.origin}/api/presence`, put("", { window: "w1", seq: 1, prs: [] })],
    [`${s.pr}/refresh`, { method: "POST" }],
  ];
  for (const [url, init] of writes) {
    const res = await fetchWithoutClient(url, init);
    assert.equal(res.status, 409, `${init.method} ${url}`);
    assert.equal(await codeOf(res), CLIENT_OUTDATED, `${init.method} ${url}`);
  }
  // An older protocol version is outdated too, not only a missing header.
  const older = await fetchWithoutClient(
    `${s.origin}/api/ui-state/session`,
    put("", { tabs: [] }, { [CLIENT_PROTOCOL_HEADER]: "1" }),
  );
  assert.equal(older.status, 409);
  assert.equal(await codeOf(older), CLIENT_OUTDATED);

  assert.equal(uiStateBytes(s.stateDirectory), before, "no refused write reached ui-state");
});

void test("an outdated page still reads", async (t) => {
  const s = await start(t);
  const uiState = await fetchWithoutClient(`${s.origin}/api/ui-state`);
  assert.equal(uiState.status, 200);
  s.answerOpen();
  const session = await fetchWithoutClient(`${s.pr}/session`);
  assert.equal(session.status, 200);
});

void test("the retired owner/repo/number routes answer client-outdated, reads included", async (t) => {
  const s = await start(t);
  const retired: [string, RequestInit][] = [
    [`${s.origin}/api/pr/octo/smoke/1/session`, { method: "GET" }],
    [`${s.origin}/api/pr/octo/smoke/1`, { method: "GET" }],
    [`${s.origin}/api/pr/octo/smoke/1/refresh`, { method: "POST" }],
    [`${s.origin}/api/ui-state/pr/octo/smoke/1`, put("", { context: 3 })],
  ];
  // The current client's header does not make a retired route serve.
  for (const [url, init] of retired) {
    const res = await fetch(url, init);
    assert.equal(res.status, 409, `${init.method} ${url}`);
    assert.equal(await codeOf(res), CLIENT_OUTDATED, `${init.method} ${url}`);
  }
});

void test("the current client writes ui-state as before", async (t) => {
  const s = await start(t);
  const res = await fetch(`${s.origin}/api/ui-state/global`, put("", { theme: "dark" }));
  assert.equal(res.status, 200);
  const stored = uiStateBytes(s.stateDirectory);
  assert.ok(stored !== null && stored.includes('"theme": "dark"'), String(stored));
});
