// When a change counts as closed in purr: its answers stop, and a week later what was asked about
// it goes. Windows say what is open by the tabs they send and the changes they lease; another purr
// is one more server on the same folders, and purr started again is one after the first.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BINDING_INCARNATION_HEADER,
  type AiConversationsPayload,
  type AiDeletedPayload,
  type AiStarted,
} from "@purr/api-types";
import { z } from "zod";

import { defineFeature, type Feature } from "../src/ai/features/feature.ts";
import { stateDir } from "../src/hostStorage.ts";
import { tryLock } from "../src/prLock.ts";
import { createPrOwners, type PrOwners } from "../src/prOwners.ts";
import { localOriginDir } from "../src/providers/local/namespace.ts";
import { startServer, type PurrServer } from "../src/server.ts";
import {
  aiOf,
  hello,
  newStart,
  ok,
  pageOf,
  recordsOf,
  refusedAs,
  talksUntilStopped,
} from "./helpers/aiPage.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeAi, lineFeature, says, type Script } from "./helpers/fakeAi.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import {
  createLocalProvider,
  LOCAL_TEST_COLUMN,
  localRegistration,
  TEST_PROVIDER,
} from "./helpers/localProvider.ts";
import { eventually, startWith } from "./helpers/multiAccountServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

const DAY = 24 * 60 * 60_000;
const ONE = "testlocal:local:sandbox#1";
const TWO = "testlocal:local:sandbox#2";

/** A folder of state, with a repository two local changes are of, and a clock. */
const place = (t: TestContext) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-ai-closed-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-ai-closed-cache-"),
    PURR_GC: "0",
  });
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  builderGit("init", "-q", "-b", "main", dir);
  for (const content of ["line1\n", "line1\nline2\n"]) {
    writeFileSync(join(dir, "file.txt"), content);
    builderGit("-C", dir, "add", "-A");
    builderGit("-C", dir, "commit", "-qm", "change");
    if (content === "line1\n") builderGit("-C", dir, "checkout", "-q", "-b", "feature");
  }
  return { dir, clock: { now: Date.parse("2026-12-01T00:00:00Z") } };
};

const closing = (server: Server): Promise<void> =>
  new Promise((resolve) => void server.close(() => resolve()));

/** A purr there: `desktop` has a tab list of its own. */
const purr = async (
  t: TestContext,
  { dir, clock }: ReturnType<typeof place>,
  options: {
    scripts?: Script[];
    features?: Feature[];
    shell?: "desktop";
    owners?: PrOwners;
  } = {},
) => {
  const gh = fakeGitHub(t, {});
  await gh.account.ready;
  await gh.account.signOut();
  const ai = fakeAi(...(options.scripts ?? [hello]));
  const provider = createLocalProvider({
    repo: dir,
    viewer: "sandbox-reviewer",
    now: () => "2026-12-01T00:00:00Z",
    capabilities: LOCAL_TEST_COLUMN,
  });
  const change = (number: number) => ({
    number,
    title: "Change",
    body: "",
    author: "hubot",
    baseBranch: "main",
    headBranch: "feature",
  });
  const server: PurrServer = await startServer({
    initial: null,
    port: 0,
    open: false,
    shell: options.shell,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    owners: options.owners,
    providers: new Map([
      [TEST_PROVIDER, localRegistration(provider, { sandbox: [change(1), change(2)] })],
    ]),
    ai: { ...aiOf(ai), features: options.features ?? [lineFeature()], now: () => clock.now },
  });
  t.after(() => closing(server));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${String(address.port)}`;
  const put = async (path: string, body: unknown): Promise<void> => {
    const response = await fetch(`${origin}/api/${path}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
  };
  let seq = 0;
  return {
    ai,
    origin,
    page: (locator = ONE) => pageOf(`${origin}/api/pr/${encodeURIComponent(locator)}`, server),
    /** A window sends its tabs. */
    tabs: (...locators: string[]) =>
      put("ui-state/session", { tabs: locators.map((locator) => ({ locator })) }),
    /** Window `window` says what it shows. */
    shows: (window: string, ...prs: string[]) => put("presence", { window, seq: (seq += 1), prs }),
    /** Opens window `window`'s event stream; answers how to drop it. */
    connects: async (window: string): Promise<() => void> => {
      const leaving = new AbortController();
      const { signal } = leaving;
      const stream = await fetch(`${origin}/api/events?window=${window}`, { signal });
      // Read all along: a response nobody holds is collected, and its connection closed.
      void stream.text().catch(() => {});
      return () => leaving.abort();
    },
    tidy: server.tidyConversations,
    quit: () => closing(server),
  };
};

type Page = Awaited<ReturnType<typeof pageOf>>;

const listOf = async (page: Page) =>
  (await ok<AiConversationsPayload>(await page.send("GET", ""))).conversations;

/** Asks, and waits for the answer. */
const answeredOn = async (page: Page): Promise<AiStarted> => {
  const started = await page.start();
  await recordsOf(await page.stream(started));
  return started;
};

/** How a turn ends, once it has. */
const endOf = async (page: Page, started: AiStarted): Promise<unknown> =>
  (await recordsOf(await page.stream(started))).at(-1);

const STOPPED = { seq: 2, kind: "end", outcome: "stopped" };

/** Whether the turn still runs a while after what could have stopped it. */
const goesOn = async (page: Page, { turn }: AiStarted): Promise<void> => {
  await sleep(60);
  assert.ok((await listOf(page)).some(({ running }) => running === turn));
};

/** A question that is never ready to be asked, and when it began to be. */
const neverReady = () => {
  const reading = Promise.withResolvers<void>();
  const feature = defineFeature({
    id: "slow",
    subject: z.unknown(),
    begin: () => {
      reading.resolve();
      return new Promise<never>(() => {});
    },
    unwatched: "runs-on",
  });
  return { feature, reading: reading.promise };
};

void test("closing the last session of a PR stops its answers", async (t) => {
  const here = await purr(t, place(t), { scripts: [talksUntilStopped] });
  await here.tabs(ONE, TWO);
  const page = await here.page();
  const other = await here.page(TWO);
  const started = await page.start();
  const elsewhere = await other.start();
  const ended = endOf(page, started);
  await sleep(20);
  await here.tabs(TWO);
  assert.deepEqual(await ended, STOPPED);
  await eventually(() => here.ai.closed === 1, "its model let go");
  const [kept] = await listOf(page);
  assert.deepEqual([kept?.id, kept?.last, kept?.isNew], [started.conversation, "stopped", false]);
  await goesOn(other, elsewhere);
});

void test("an answer goes on while another window of this purr still shows its PR", async (t) => {
  const here = await purr(t, place(t), { scripts: [talksUntilStopped] });
  await here.tabs(ONE);
  await here.shows("a", ONE);
  await here.shows("b", ONE);
  const page = await here.page();
  const started = await page.start();
  const ended = endOf(page, started);
  await here.shows("a");
  await here.tabs();
  await goesOn(page, started);
  await here.shows("b");
  assert.deepEqual(await ended, STOPPED);
});

void test("a list that never had the PR stops nothing", async (t) => {
  const owners = createPrOwners({ leaseGraceMs: 5000 });
  const here = await purr(t, place(t), { owners, scripts: [talksUntilStopped] });
  const page = await here.page();
  const started = await page.start();
  await here.tabs(TWO);
  await here.shows("a", TWO);
  await goesOn(page, started);
  // A reload: the window's stream drops, and the new page has sent only its tabs.
  await here.shows("a", ONE, TWO);
  const drop = await here.connects("a");
  drop();
  await here.tabs(TWO);
  await goesOn(page, started);
});

void test("the tabs saved before purr started count until a window sends its own", async (t) => {
  const there = place(t);
  const before = await purr(t, there);
  await before.tabs(ONE);
  await before.quit();
  const here = await purr(t, there, { scripts: [talksUntilStopped] });
  await here.shows("a", ONE);
  const page = await here.page();
  const started = await page.start();
  await here.shows("a");
  await goesOn(page, started);
  const ended = endOf(page, started);
  await here.tabs(TWO);
  assert.deepEqual(await ended, STOPPED);
});

void test("a window that lost its connection", async (t) => {
  const owners = createPrOwners({ leaseGraceMs: 300 });
  const here = await purr(t, place(t), { owners, scripts: [talksUntilStopped] });
  const drop = await here.connects("a");
  await here.shows("a", ONE);
  const page = await here.page();
  const started = await page.start();
  const ended = endOf(page, started);
  await sleep(400);
  assert.equal((await listOf(page))[0]?.running, started.turn, "its stream keeps the lease");
  drop();
  assert.deepEqual(await ended, STOPPED);
});

void test("an answer without a limit goes on only while a window has its PR", async (t) => {
  const looksOn: Script = async function* ({ call, signal }) {
    yield says("So far.");
    while (!signal.aborted) await call("list_dir", { side: "after" });
  };
  const here = await purr(t, place(t), {
    owners: createPrOwners({ leaseGraceMs: 300 }),
    scripts: [looksOn, talksUntilStopped, looksOn, talksUntilStopped],
    features: [lineFeature({ limits: { steps: 1 } })],
  });
  const drop = await here.connects("a");
  await here.shows("a", ONE);
  // Its tab stays in the list of those to open again, as when only the browser is closed.
  await here.tabs(ONE);
  const page = await here.page();
  const goOn = ({ conversation, turn }: AiStarted) =>
    page.send("POST", `/${conversation}/turns`, { start: newStart(), goOn: turn });
  const first = await answeredOn(page);
  const more = await ok<AiStarted>(await goOn(first));
  const ended = endOf(page, more);
  const second = await answeredOn(page);
  const bounded = await page.start();
  await sleep(400);
  await goesOn(page, more);
  drop();
  assert.deepEqual(await ended, { seq: 2, kind: "end", outcome: "unwatched" });
  // Nor does one begin by then.
  await refusedAs(await goOn(second), 409, "ai-interrupted");
  assert.equal(here.ai.prompts.length, 4);
  // One with limits ends by itself.
  await goesOn(page, bounded);
});

void test("a question still being prepared when the PR is closed is never asked", async (t) => {
  const { feature, reading } = neverReady();
  const here = await purr(t, place(t), { features: [lineFeature(), feature] });
  await here.tabs(ONE);
  const page = await here.page();
  const starting = page.send("POST", page.at, page.asking({ feature: "slow" }));
  await reading;
  await here.tabs();
  await refusedAs(await starting, 409, "ai-interrupted");
  assert.deepEqual(here.ai.prompts, []);
});

void test("what is closed while its answer still ends goes on when it is asked more", async (t) => {
  const letGo = Promise.withResolvers<void>();
  const here = await purr(t, place(t), {
    scripts: [
      async function* (turn) {
        yield* talksUntilStopped(turn);
        await letGo.promise;
      },
      talksUntilStopped,
    ],
  });
  await here.tabs(ONE);
  const page = await here.page();
  const started = await page.start();
  const ended = endOf(page, started);
  await sleep(20);
  await here.tabs();
  await here.tabs(ONE);
  letGo.resolve();
  assert.deepEqual(await ended, STOPPED);
  const more = { start: "start-more-1", text: "And?" };
  const reply = await ok<AiStarted>(
    await page.send("POST", `/${started.conversation}/turns`, more),
  );
  await goesOn(page, reply);
});

void test("reopening within the week keeps the questions, and a week after closing they are gone", async (t) => {
  const there = place(t);
  const { clock } = there;
  const first = await purr(t, there);
  await first.tabs(ONE);
  await answeredOn(await first.page());
  await first.tabs();
  await first.tidy();
  await first.quit();

  clock.now += 6 * DAY;
  const second = await purr(t, there);
  await second.tidy();
  // Marked as open before that is answered, not only when purr tidies next: purr may be killed.
  const lock = await tryLock(join(stateDir(), "ai", "conversations", "marks.lock"));
  assert.ok(lock);
  let isAnswered = false;
  const listing = second.tabs(TWO, ONE).then(() => (isAnswered = true));
  await sleep(100);
  assert.equal(isAnswered, false);
  lock.close();
  await listing;
  clock.now += 2 * DAY;
  await second.tabs(TWO);
  await second.tidy();
  assert.equal((await listOf(await second.page())).length, 1);

  clock.now += 7 * DAY - 1;
  await second.tidy();
  assert.equal((await listOf(await second.page())).length, 1);
  clock.now += 1;
  await second.tidy();
  assert.deepEqual(await listOf(await second.page()), []);
});

void test("purr that did not run for a month deletes nothing it has not seen closed for a week", async (t) => {
  const there = place(t);
  const first = await purr(t, there);
  await first.tabs(ONE);
  await answeredOn(await first.page());
  await first.tabs();
  await first.quit();
  there.clock.now += 30 * DAY;
  const second = await purr(t, there);
  await second.tidy();
  assert.equal((await listOf(await second.page())).length, 1);
  there.clock.now += 7 * DAY;
  await second.tidy();
  assert.deepEqual(await listOf(await second.page()), []);
});

void test("what is idle in memory goes with its files, and what is being asked keeps them", async (t) => {
  const there = place(t);
  const here = await purr(t, there, { scripts: [hello, talksUntilStopped] });
  const idle = await here.page();
  await answeredOn(idle);
  const asked = await here.page(TWO);
  const started = await asked.start();
  await here.tidy();
  there.clock.now += 8 * DAY;
  await here.tidy();
  assert.deepEqual(await listOf(idle), []);
  assert.equal((await listOf(asked)).length, 1);
  const ended = endOf(asked, started);
  await here.tidy();
  await ok(await asked.send("POST", `/${started.conversation}/turns/${started.turn}/stop`, {}));
  await ended;
  await here.quit();
  const again = await purr(t, there);
  assert.deepEqual(await listOf(await again.page()), []);
  assert.equal((await listOf(await again.page(TWO))).length, 1);
});

const uiStateFile = (): string => join(stateDir(), "ui", "ui-state.v2.json");

void test("a tab lost from ui-state.json deletes nothing", async (t) => {
  const there = place(t);
  const { clock } = there;
  const here = await purr(t, there);
  await here.tabs(ONE);
  await answeredOn(await here.page());
  await here.tabs();
  await here.tidy();
  const other = await purr(t, there, { shell: "desktop" });
  clock.now += 6 * DAY;
  await here.tabs(ONE);
  await sleep(50);
  // Written by a purr that read it before that.
  const { sessions, ...rest } = z
    .looseObject({ sessions: z.record(z.string(), z.unknown()) })
    .parse(JSON.parse(readFileSync(uiStateFile(), "utf8")));
  assert.equal(JSON.stringify(sessions).includes(ONE), true);
  writeFileSync(uiStateFile(), JSON.stringify({ ...rest, sessions: {} }));
  for (const days of [1, 5]) {
    clock.now += days * DAY;
    await other.tidy();
    await here.tidy();
    assert.equal((await listOf(await here.page())).length, 1, `${String(days)} days on`);
  }
});

for (const isLeaseLast of [true, false]) {
  const order = isLeaseLast ? "its tab, then its window" : "its window, then its tab";
  void test(`purr that quits right after a change is closed (${order}) resets its week`, async (t) => {
    const there = place(t);
    const { clock } = there;
    const here = await purr(t, there);
    await here.tabs(ONE);
    await here.shows("a", ONE);
    await answeredOn(await here.page());
    const other = await purr(t, there, { shell: "desktop" });
    writeFileSync(uiStateFile(), JSON.stringify({ version: 2, sessions: {} }));
    await other.tidy();
    clock.now += 6 * DAY;
    if (isLeaseLast) await here.tabs();
    else await here.shows("a");
    const lock = await tryLock(join(stateDir(), "ai", "conversations", "marks.lock"));
    assert.ok(lock);
    // What closes it is under way when purr quits, and its mark waits for the lock.
    const closed = isLeaseLast ? here.shows("a") : here.tabs().catch(() => {});
    await sleep(30);
    const quitting = here.quit();
    await sleep(50);
    lock.close();
    await Promise.all([closed, quitting]);
    clock.now += 2 * DAY;
    await other.tidy();
    await other.tidy();
    assert.equal((await listOf(await other.page())).length, 1);
  });
}

void test("the week begins when a change is closed, whoever took it for closed before", async (t) => {
  const there = place(t);
  const { clock } = there;
  const here = await purr(t, there);
  await here.tabs(ONE);
  await answeredOn(await here.page());
  const other = await purr(t, there, { shell: "desktop" });
  // Another purr finds the tab of this one gone from the file.
  const uiState = join(stateDir(), "ui", "ui-state.v2.json");
  writeFileSync(uiState, JSON.stringify({ version: 2, sessions: {} }));
  await other.tidy();
  clock.now += 6 * DAY;
  await here.tabs();
  await here.quit();
  clock.now += 6 * DAY;
  await other.tidy();
  assert.equal((await listOf(await other.page())).length, 1, "closed for six days");
  await other.quit();

  const again = await purr(t, there);
  await again.tabs(ONE);
  await again.page();
  const third = await purr(t, there, { shell: "desktop" });
  writeFileSync(uiState, JSON.stringify({ version: 2, sessions: {} }));
  await third.tidy();
  clock.now += 6 * DAY;
  await again.quit();
  clock.now += 6 * DAY;
  await third.tidy();
  assert.equal((await listOf(await third.page())).length, 1, "open when that purr quit");
});

void test("an unreadable ui-state.json deletes nothing", async (t) => {
  const there = place(t);
  const here = await purr(t, there);
  await here.tabs(ONE);
  await answeredOn(await here.page());
  await here.tabs();
  await here.tidy();
  there.clock.now += 30 * DAY;
  mkdirSync(dirname(uiStateFile()), { recursive: true });
  const whole = readFileSync(uiStateFile(), "utf8");
  for (const broken of [whole.slice(0, -5), "[]", '{"version":2}', ""]) {
    writeFileSync(uiStateFile(), broken);
    await here.tidy();
    assert.equal((await listOf(await here.page())).length, 1, broken);
  }
  writeFileSync(uiStateFile(), whole);
  await here.tidy();
  assert.deepEqual(await listOf(await here.page()), []);
});

const everything = async (page: Page, origin: string): Promise<Response> =>
  await fetch(`${origin}/api/ai/conversations`, { method: "DELETE", headers: page.headers });

void test("delete all for this PR leaves other PRs", async (t) => {
  const { feature, reading } = neverReady();
  const here = await purr(t, place(t), {
    scripts: [hello, hello, talksUntilStopped],
    features: [lineFeature(), feature],
  });
  const page = await here.page();
  const other = await here.page(TWO);
  await answeredOn(other);
  await answeredOn(page);
  const running = await page.start({ subject: { path: "file.txt", line: 1 } });
  const following = await page.stream(running);
  const starting = page.send("POST", page.at, page.asking({ feature: "slow" }));
  await reading;
  await ok(await page.send("DELETE", ""));
  await refusedAs(await starting, 409, "ai-interrupted");
  assert.equal((await following.text().catch(() => "")).includes('"end"'), false);
  assert.deepEqual(await listOf(page), []);
  assert.equal((await listOf(other)).length, 1);
  await eventually(() => here.ai.closed === 2, "both models let go");
  assert.deepEqual(await listOf(page), [], "nor does it come back once its model let go");
});

void test("delete all saved questions stops and deletes everything", async (t) => {
  const { feature, reading } = neverReady();
  const there = place(t);
  const here = await purr(t, there, {
    scripts: [hello, talksUntilStopped],
    features: [lineFeature(), feature],
  });
  const page = await here.page();
  const other = await here.page(TWO);
  await answeredOn(page);
  await other.start();
  const starting = page.send("POST", page.at, page.asking({ feature: "slow" }));
  await reading;
  const deleted = await ok<AiDeletedPayload>(await everything(page, here.origin));
  assert.deepEqual(deleted, { left: 0, unread: 0 });
  await refusedAs(await starting, 409, "ai-interrupted");
  await eventually(() => here.ai.closed === 2, "both models let go");
  for (const one of [page, other]) assert.deepEqual(await listOf(one), []);
  await here.quit();
  const again = await purr(t, there);
  for (const locator of [ONE, TWO]) {
    assert.deepEqual(await listOf(await again.page(locator)), []);
  }
});

void test("delete all leaves the questions of a PR another purr has, and says so", async (t) => {
  const there = place(t);
  const here = await purr(t, there);
  const page = await here.page();
  await answeredOn(page);
  const other = await purr(t, there, { shell: "desktop" });
  const theirs = await other.page(TWO);
  await answeredOn(theirs);
  const deleted = await ok<AiDeletedPayload>(await everything(page, here.origin));
  assert.deepEqual(deleted, { left: 1, unread: 0 });
  assert.deepEqual(await listOf(page), []);
  assert.equal((await listOf(theirs)).length, 1);
});

void test("only a page of purr's own deletes, and one PR's only in its binding", async (t) => {
  const ai = fakeAi(hello);
  const s = await startWith(t, "purr-ai-delete-all-", {}, { ai: aiOf(ai) });
  const page = await pageOf(s.pr, s.server);
  await answeredOn(page);
  const { origin } = new URL(s.pr);
  const nobody = await fetch(`${origin}/api/ai/conversations`, { method: "DELETE" });
  assert.equal(nobody.status, 403, await nobody.text());
  assert.equal((await fetch(`${s.pr}/ai/conversations`, { method: "DELETE" })).status, 403);
  const elsewhere = { [BINDING_INCARNATION_HEADER]: "another" };
  assert.equal((await page.send("DELETE", "", undefined, elsewhere)).status, 409);
  assert.equal((await listOf(page)).length, 1);
  await ok(await page.send("DELETE", ""));
  assert.deepEqual(await listOf(page), []);
});

void test("pages are told of each start, end, look and deletion", async (t) => {
  const here = await purr(t, place(t));
  const leaving = new AbortController();
  const stream = await fetch(`${here.origin}/api/events`, { signal: leaving.signal });
  const told: string[] = [];
  const reading = (async () => {
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of stream.body ?? []) {
      text += decoder.decode(chunk, { stream: true });
      const events = text.split("\n\n");
      text = events.pop() ?? "";
      for (const event of events) {
        const [name, data = ""] = event.split("\n");
        if (name === "event: ai-changed") told.push(data);
      }
    }
  })().catch(() => {});
  const page = await here.page();
  const after = async (doing: () => Promise<unknown>, count: number): Promise<void> => {
    told.length = 0;
    await doing();
    await eventually(() => told.length >= count, `${String(count)} events`);
    await sleep(20);
    assert.deepEqual(
      told,
      Array.from({ length: count }, () => `data: {"locator":"${ONE}"}`),
    );
  };
  let started: AiStarted | undefined;
  await after(async () => {
    started = await answeredOn(page);
  }, 2);
  assert.ok(started);
  const { conversation, turn } = started;
  await after(async () => ok(await page.send("POST", `/${conversation}/seen`, { turn })), 1);
  await after(async () => ok(await page.send("DELETE", `/${conversation}`)), 1);
  await after(async () => ok(await page.send("DELETE", "")), 1);
  // Saved questions of an open change go too, though none is in memory.
  await here.tabs(ONE);
  await after(async () => ok(await everything(page, here.origin)), 1);
  leaving.abort();
  await reading;
});
