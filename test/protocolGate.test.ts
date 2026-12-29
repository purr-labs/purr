// A page loaded before the client protocol changed must not write: it would store the shapes it
// knows (owner/repo keys, bare user ids) into state the current client reads by locator and
// identity key. Its writes to ui-state, presence and PR routes answer 409 `client-outdated`
// before anything changes, as do its cleanups of storage and every retired owner/repo/number PR
// route. Reads still answer, and the current client (which sends `X-Purr-Client`) writes as
// before. What an outdated page saved in its time is there for the current one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CLIENT_OUTDATED, CLIENT_PROTOCOL_HEADER } from "@purr/api-types";

import { isGatedWrite } from "../src/server.ts";
import { isRecord } from "../src/moveService.ts";
import { instanceKey } from "../src/uiState.ts";
import { makeIdleSlot } from "./helpers/bareSlot.ts";
import { fetchWithoutClient } from "./helpers/currentClient.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";
import { HOSTS, startTwoEngines } from "./helpers/twoEngines.ts";
import { scopesOf } from "./helpers/wireKeys.ts";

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
  // A cleanup names clones by an id, which an outdated page doesn't know.
  assert.equal(isGatedWrite("POST", "/api/storage/cleanup", false), true);
  assert.equal(isGatedWrite("GET", "/api/pr/x/session", true), false);
  assert.equal(isGatedWrite("GET", "/api/ui-state", false), false);
  assert.equal(isGatedWrite("HEAD", "/api/presence", false), false);
  assert.equal(isGatedWrite("GET", "/api/storage", false), false);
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

void test("a page that speaks protocol 2 changes nothing on disk", async (t) => {
  const [host] = HOSTS;
  const two = await startTwoEngines(t, { hosts: [host] });
  await two.open(host);
  const locator = two.locator(host);
  // What it asks to change: a strip, a draft, and a clone that no page has open.
  const tabs = [{ locator, repoPath: "octo/smoke", number: 1 }];
  const drafts = { "line|a.ts|RIGHT:1": "half a thought" };
  const bucket = `/api/ui-state/pr/${encodeURIComponent(locator)}`;
  for (const [path, body] of [
    ["/api/ui-state/session", { tabs, activeTab: locator }],
    [bucket, { drafts }],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- the current page's own, one after the other
    assert.equal((await fetch(two.base + path, put("", body))).status, 200);
  }
  const idle = makeIdleSlot(host);
  const cleanUp = async (body: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(`${two.base}/api/storage/cleanup`, {
      ...put("", body),
      method: "POST",
    });
    const answer: unknown = await res.json();
    assert.ok(isRecord(answer) && res.status === 200, JSON.stringify(answer));
    return answer;
  };
  const { evicted } = await cleanUp({ dryRun: true });
  assert.ok(Array.isArray(evicted) && evicted.length === 1 && isRecord(evicted[0]));
  const ids = [evicted[0].id];

  const saved = uiStateBytes(two.stateDir);
  const before = await two.record(host);
  for (const [method, path, body] of [
    ["PUT", "/api/ui-state/session", { tabs: [], activeTab: null }],
    ["PUT", "/api/ui-state/global", { theme: "dark" }],
    ["PUT", bucket, { drafts: {} }],
    ["POST", "/api/storage/cleanup", { dryRun: false, ids }],
    ["POST", "/api/storage/gc", { dryRun: false, all: true }],
    ["POST", "/api/storage/gc", { dryRun: false, repos: ["idle/clone"] }],
  ] as const) {
    const init = { ...put("", body, { [CLIENT_PROTOCOL_HEADER]: "2" }), method };
    // oxlint-disable-next-line no-await-in-loop -- one write at a time
    const res = await fetch(two.base + path, init);
    // oxlint-disable-next-line no-await-in-loop -- one write at a time
    assert.deepEqual([res.status, await codeOf(res)], [409, CLIENT_OUTDATED], `${method} ${path}`);
  }
  assert.equal(uiStateBytes(two.stateDir), saved);
  assert.ok(existsSync(join(idle, "HEAD")), "the clone is still there");
  await two.untouched(before);

  // The page once reloaded asks the same, and has it.
  await cleanUp({ dryRun: false, ids });
  assert.ok(!existsSync(idle));
  await two.close();
});

void test("the tabs and drafts a protocol 2 page saved are there for the current one", async (t) => {
  const s = await start(t);
  const locator = decodeURIComponent(new URL(s.pr).pathname.split("/").at(-1) ?? "");
  const tab = { locator, repoPath: "octo/smoke", number: 1, title: "Smoke", identityKey: "k" };
  const drafts = { "line|a|RIGHT:1": "half a thought", "review-body|k": "the rest" };
  const draftMeta = { "review-body|k": { owner: "k" } };
  mkdirSync(join(s.stateDirectory, "ui"), { recursive: true });
  // As a page that spoke protocol 2 left it: a tab says its server only in its locator.
  writeFileSync(
    join(s.stateDirectory, "ui", "ui-state.v2.json"),
    JSON.stringify({
      version: 2,
      global: { theme: "dark" },
      prs: { [locator]: { drafts, draftMeta } },
      sessions: { [instanceKey(undefined)]: { tabs: [tab], activeTab: locator } },
      touched: {},
      sessionTouched: {},
    }),
  );
  const read = async (): Promise<unknown> =>
    JSON.parse(await (await fetch(`${s.origin}/api/ui-state`)).text());
  const answer = await read();
  assert.ok(isRecord(answer));
  assert.deepEqual(answer.session, {
    tabs: [{ ...tab, host: "github.com", scopes: scopesOf("octo", "smoke") }],
    activeTab: locator,
  });
  assert.deepEqual(answer.prs, { [locator]: { drafts, draftMeta } });

  // Nor does the current page's first write cost any of it.
  const wrote = await fetch(`${s.origin}/api/ui-state/global`, put("", { theme: "light" }));
  assert.equal(wrote.status, 200);
  assert.deepEqual(await read(), { ...answer, global: { theme: "light" } });
});
