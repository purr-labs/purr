// Owed-Viewed records through a running server: a reviewed toggle's push keeps the PR owned
// until it is pushed or owed on disk, an unconfirmed unmark is owed on disk before the debounce,
// and a server that owns a PR again reads the record another owner wrote meanwhile.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { prApiPath, type PrRefPayload } from "@purr/api-types";

import { getOrCreateAppDispatch } from "../src/appDispatch.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { createViewedSync } from "../src/viewedSync.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { startWith } from "./helpers/multiAccountServer.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";
import { viewedTarget } from "./helpers/viewedTarget.ts";
import { githubKey } from "./helpers/changeKeys.ts";

const RECORD = "octo__smoke__1.viewed.json";

const withDebounce = (t: TestContext, ms: number): void => {
  const prior = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = String(ms);
  t.after(() => {
    if (prior === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prior;
  });
};

const viewedAnswer = (viewed: boolean): string =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          files: {
            nodes: [{ path: "file.txt", viewerViewedState: viewed ? "VIEWED" : "UNVIEWED" }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  });

/** One server, octocat confirmed or not, with PR 1 open; its owners are the test's. */
const open = async (t: TestContext, prefix: string, confirmed: boolean) => {
  const owners = createPrOwners();
  const s = await startWith(
    t,
    prefix,
    {
      settings: createInMemorySettingsStore({
        mode: { source: "gh" },
        activeUserId: "U_octocat",
        identities: [ghIdentity("octocat", { confirmed })],
      }),
    },
    { owners },
  );
  s.gh.respondAlways("viewerViewedState", viewedAnswer(false));
  s.gh.respondAlways("$input: MarkFileAsViewedInput!", "{}");
  const stateDir = process.env.PURR_STATE_DIR ?? "";
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());
  const toggle = async (reviewed: boolean, pr = s.pr): Promise<void> => {
    const res = await fetch(`${pr}/reviewed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "file.txt",
        commit: "head",
        reviewed,
        expectedHead: s.head.oid,
        mode: "shown",
      }),
    });
    assert.equal(res.status, 200, await res.text());
  };
  const record = (): unknown =>
    existsSync(join(stateDir, RECORD))
      ? JSON.parse(readFileSync(join(stateDir, RECORD), "utf8"))
      : null;
  return { s, owners, stateDir, toggle, record };
};

void test("an unconfirmed unmark is owed on disk before the debounce, so a shutdown keeps it", async (t) => {
  withDebounce(t, 60_000);
  const { s, toggle, record } = await open(t, "purr-viewed-srv-shutdown-", false);
  await toggle(true);
  await toggle(false);
  // A normal shutdown well inside the debounce window.
  await s.close();
  assert.deepEqual(record(), { version: 2, owner: "U_octocat", paths: ["file.txt"] });
});

void test("a reviewed toggle's failing push keeps the PR owned until its failure is owed on disk", async (t) => {
  withDebounce(t, 0);
  const { s, owners, toggle, record } = await open(t, "purr-viewed-srv-admit-", true);
  const unmark = s.gh.respondWhenGated("UnmarkFileAsViewedInput!", {
    status: 502,
    body: "bad gateway",
  });
  await toggle(true);
  await toggle(false);
  await unmark.reached();

  // The tab closes and the PR is let go while the unmark is out.
  let released = false;
  const releasing = owners.release(githubKey(legacyKey(s.ref))).then(() => {
    released = true;
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(released, false, "the PR stays owned while its push is out");

  unmark.release();
  await releasing;
  assert.deepEqual(record(), { version: 2, owner: "U_octocat", paths: ["file.txt"] });
});

void test("a server that owns a PR again reads the owed record another owner wrote meanwhile", async (t) => {
  withDebounce(t, 0);
  const { s, owners, record } = await open(t, "purr-viewed-srv-handoff-", true);
  const key = legacyKey(s.ref);
  const github = s.identities.default.github;
  // The server already built this dispatch; `owns` only matters on creation.
  const served = getOrCreateAppDispatch(github, s.gh.connectivity, { owns: () => true });
  served.viewedSync.loadOwed(key);
  assert.equal(record(), null, "nothing owed yet");
  await owners.release(githubKey(key));

  // Another owner owes a sync for other.ts.
  const other = createPrOwners();
  t.after(() => other.closeAll());
  await other.forHost("github.com").acquire("octo/smoke", 1);
  const elsewhere = createViewedSync({ github, owns: (k) => other.holds(githubKey(k)) });
  t.after(() => elsewhere.stop());
  await elsewhere.pushViewedChanges(
    key,
    viewedTarget("PR_1"),
    [{ path: "other.ts", reviewed: false }],
    () => Promise.reject(new Error("offline")),
  );
  await other.release(githubKey(key));
  assert.deepEqual(record(), { version: 2, owner: "U_octocat", paths: ["other.ts"] });

  // The server owns the PR again: its controller reads the record anew.
  await owners.forHost("github.com").acquire("octo/smoke", 1);
  served.viewedSync.loadOwed(key);
  assert.equal(served.viewedSync.keepsLocalDecision(key, "other.ts"), true);
});

void test("a mixed-case PR's owed unmark is written under its canonical name", async (t) => {
  withDebounce(t, 60_000);
  const { s, toggle, record } = await open(t, "purr-viewed-srv-mixed-", false);
  // The other spelling enters as text; the server answers the PR's one locator.
  const origin = new URL(s.pr).origin;
  const opened = await fetch(`${origin}/api/pr/open`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ref: "Octo/Smoke#1" }),
  });
  assert.equal(opened.status, 200, await opened.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const { ref } = (await opened.json()) as { ref: PrRefPayload };
  const mixed = `${origin}${prApiPath(ref)}`;
  assert.equal(mixed, s.pr, "the other spelling names the PR by the same locator");
  await toggle(true, mixed);
  await toggle(false, mixed);
  await s.close();
  assert.deepEqual(record(), { version: 2, owner: "U_octocat", paths: ["file.txt"] });
});

void test("a failed Viewed push owes its record under the key as the controller spells it", async (t) => {
  // The record's name is the controller's key with its delimiters replaced, verbatim: a key
  // the controller holds in another spelling is not folded or reparsed.
  withDebounce(t, 0);
  const { s, stateDir } = await open(t, "purr-viewed-srv-verbatim-", true);
  const sync = createViewedSync({ github: s.identities.default.github, owns: () => true });
  t.after(() => sync.stop());
  await sync.pushViewedChanges(
    "Octo/Smoke#0007",
    viewedTarget("PR_1"),
    [{ path: "a.ts", reviewed: false }],
    () => Promise.reject(new Error("offline")),
  );
  assert.deepEqual(
    JSON.parse(readFileSync(join(stateDir, "Octo__Smoke__0007.viewed.json"), "utf8")),
    {
      version: 2,
      owner: "U_octocat",
      paths: ["a.ts"],
    },
  );
});
