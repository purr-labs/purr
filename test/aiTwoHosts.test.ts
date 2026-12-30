// Questions on a server of two hosts, the same `octo/smoke#1` on both: what is asked of one host's
// pull request is never the other's, whichever engine is first, and an account another purr changes
// on one host ends that host's answer alone.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { AiConversation, AiConversationsPayload } from "@purr/api-types";

import { setActive, withoutIdentity } from "../src/account/settings.ts";
import { createSavedConversations } from "../src/ai/saved.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createStorageJanitor, type StorageUser } from "../src/storage.ts";
import {
  aiOf,
  hello,
  newStart,
  ok,
  pageOf,
  recordsOf,
  refusedAs,
  talksUntilStopped,
  text,
} from "./helpers/aiPage.ts";
import { fakeAi, says, type Script } from "./helpers/fakeAi.ts";
import { eventually } from "./helpers/multiAccountServer.ts";
import { HOSTS, startTwoEngines, type Host } from "./helpers/twoEngines.ts";

const [DOTCOM, GHE] = HOSTS;
const DAY = 24 * 60 * 60_000;
/** What a model says of each host's pull request. */
const SAID: Record<Host, string> = { [DOTCOM]: "Of github.com.", [GHE]: "Of the other one." };
const saying = (host: Host): Script =>
  async function* () {
    yield says(SAID[host]);
  };
/** An answer nobody stopped would be waited for without end. */
const soon = (): RequestInit => ({ signal: AbortSignal.timeout(10_000) });

/** The two hosts' server with a model that follows `scripts`, and a page on each pull request. */
const asking = async (t: TestContext, order: "as-listed" | "reversed", ...scripts: Script[]) => {
  const users: StorageUser[] = [];
  const ai = fakeAi(...scripts);
  const clock = { now: Date.parse("2026-12-01T00:00:00Z") };
  const two = await startTwoEngines(t, {
    order,
    sameLogin: true,
    top: () => {
      const scope = createDisposerScope();
      t.after(() => scope.dispose());
      const storage = createStorageJanitor({ scope });
      const addUser = (user: StorageUser): (() => void) => {
        users.push(user);
        return storage.addUser(user);
      };
      return {
        ai: { ...aiOf(ai), now: () => clock.now },
        storage: { ...storage, addUser },
      };
    },
  });
  const show = {
    [DOTCOM]: await pageOf(two.pr[DOTCOM], two.server),
    [GHE]: await pageOf(two.pr[GHE], two.server),
  };
  let seq = 0;
  const put = async (path: string, body: unknown): Promise<void> => {
    const response = await fetch(`${two.base}/api/${path}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
  };
  return {
    two,
    show,
    ai,
    clock,
    listed: async (host: Host): Promise<string[]> => {
      const { conversations } = await ok<AiConversationsPayload>(await show[host].send("GET", ""));
      return conversations.map(({ id }) => id);
    },
    /** The clones kept for what a model reads. */
    kept: () => users.find(({ host }) => host === "AI")?.protectedDirs(),
    /** Says that a window has a tab of the pull request on each of `hosts`, and of no other. */
    leaseOn: (...hosts: Host[]) =>
      put("presence", { window: "w1", seq: ++seq, prs: hosts.map((host) => two.locator(host)) }),
    /** Sends the tabs there are: the pull request on each of `hosts`. */
    tabsOn: (...hosts: Host[]) =>
      put("ui-state/session", { tabs: hosts.map((host) => ({ locator: two.locator(host) })) }),
  };
};

for (const order of ["as-listed", "reversed"] as const) {
  const first = order === "as-listed" ? DOTCOM : GHE;

  void test(`each host's pull request has its own questions (${first} first)`, async (t) => {
    const { two, show, listed, kept } = await asking(t, order, hello, hello);
    const here = await show[DOTCOM].start();
    await recordsOf(await show[DOTCOM].stream(here));
    assert.deepEqual([await listed(DOTCOM), await listed(GHE)], [[here.conversation], []]);
    assert.deepEqual(kept(), new Set([two.cloneOf(DOTCOM)]));

    const there = await show[GHE].start();
    await recordsOf(await show[GHE].stream(there));
    assert.deepEqual(kept(), new Set([two.cloneOf(DOTCOM), two.cloneOf(GHE)]));
    // The other host's page does not reach it by its id either.
    assert.equal((await show[DOTCOM].send("GET", `/${there.conversation}`)).status, 404);
    await ok(await show[DOTCOM].send("DELETE", ""));
    assert.deepEqual([await listed(DOTCOM), await listed(GHE)], [[], [there.conversation]]);
    await two.close();
  });

  void test(`closing one host's pull request stops its answer alone (${first} first)`, async (t) => {
    const { two, show, leaseOn } = await asking(t, order, talksUntilStopped, talksUntilStopped);
    await leaseOn(DOTCOM, GHE);
    const here = await show[DOTCOM].start();
    const there = await show[GHE].start();
    const ended = show[DOTCOM].stream(here, 0, soon()).then(recordsOf);
    let isOver = false;
    const other = show[GHE]
      .stream(there)
      .then(recordsOf)
      .finally(() => (isOver = true));
    await leaseOn(GHE);
    assert.partialDeepStrictEqual((await ended).at(-1), { kind: "end", outcome: "stopped" });
    assert.equal(isOver, false, "the other host's goes on");
    await leaseOn();
    assert.partialDeepStrictEqual((await other).at(-1), { kind: "end", outcome: "stopped" });
    await two.close();
  });

  void test(`one start id on both hosts asks twice, and each answer is its host's (${first} first)`, async (t) => {
    const { two, show, listed } = await asking(t, order, saying(DOTCOM), saying(GHE));
    const start = newStart();
    const ids: Partial<Record<Host, string>> = {};
    for (const [line, host] of [DOTCOM, GHE].entries()) {
      const from = two.events.events.length;
      const asked = await show[host].start({ start, subject: { path: "a.ts", line: line + 1 } });
      ids[host] = asked.conversation;
      assert.equal(text(await recordsOf(await show[host].stream(asked))), SAID[host]);
      const told = () => two.events.events.slice(from).filter(({ name }) => name === "ai-changed");
      // As it began, and as it ended.
      await eventually(() => told().length >= 2, "the pages hear of the answer");
      for (const { data } of told()) assert.deepEqual(data, { locator: two.locator(host) });
    }
    assert.notEqual(ids[DOTCOM], ids[GHE]);
    for (const [line, host] of [DOTCOM, GHE].entries()) {
      assert.deepEqual(await listed(host), [ids[host]]);
      const read = await ok<AiConversation>(await show[host].send("GET", `/${ids[host]}`));
      assert.deepEqual(read.subject, { path: "a.ts", line: line + 1 });
      assert.equal(text(read.turns[0]?.records ?? []), SAID[host]);
    }
    await two.close();
    // Nor do their files meet, whose user has the same id on both.
    const saved = createSavedConversations({
      features: [],
      exclusively: async () => false,
      setDown: () => false,
    });
    for (const host of HOSTS) {
      const owner = { change: two.locator(host), account: two.gh[host].account.storedUserId() };
      assert.deepEqual(
        saved.list(owner).map(({ id }) => id),
        [ids[host]],
      );
    }
  });

  void test(`a week after one host's pull request is closed only its questions go (${first} first)`, async (t) => {
    const { two, show, clock, listed, tabsOn } = await asking(t, order, hello, hello, hello);
    const { tidyConversations } = two.server;
    await tabsOn(DOTCOM, GHE);
    const asked = { [DOTCOM]: "", [GHE]: "" };
    for (const host of HOSTS) {
      const started = await show[host].start();
      await recordsOf(await show[host].stream(started));
      asked[host] = started.conversation;
    }
    await tabsOn(GHE);
    await tidyConversations();
    clock.now += 6 * DAY;
    await tidyConversations();
    assert.deepEqual(await listed(DOTCOM), [asked[DOTCOM]]);
    clock.now += 2 * DAY;
    await tidyConversations();
    assert.deepEqual([await listed(DOTCOM), await listed(GHE)], [[], [asked[GHE]]]);
    // The other way round: what is asked anew here stays while the other's week passes.
    await tabsOn(DOTCOM);
    const again = await show[DOTCOM].start();
    await recordsOf(await show[DOTCOM].stream(again));
    await tidyConversations();
    clock.now += 8 * DAY;
    await tidyConversations();
    assert.deepEqual([await listed(DOTCOM), await listed(GHE)], [[again.conversation], []]);
    await two.close();
  });

  void test(`signing out of one host ends its answer alone (${first} first)`, async (t) => {
    const { two, show, ai } = await asking(t, order, talksUntilStopped, talksUntilStopped);
    const running = async (host: Host): Promise<(string | null)[]> => {
      const { conversations } = await ok<AiConversationsPayload>(await show[host].send("GET", ""));
      return conversations.map((one) => one.running);
    };
    const here = await show[DOTCOM].start();
    const there = await show[GHE].start();
    assert.deepEqual([await running(DOTCOM), await running(GHE)], [[here.turn], [there.turn]]);
    await two.gh[DOTCOM].account.signOut();
    // Without anybody asking for anything.
    await eventually(() => ai.closed === 1, "its model let go");
    assert.deepEqual(await running(GHE), [there.turn]);
    assert.equal(ai.closed, 1, "the other host's goes on");
    await two.close();
  });
}

// Another purr, sharing the settings, changes github.com's account --------------------------------

const octocat = { login: "octocat", userId: "U_octocat" };
const hubot = { login: "hubot", userId: "U_hubot" };

/** An answer that runs on each host, read as `reader`: octocat is active, hubot beside. */
const answering = async (t: TestContext, reader: typeof hubot) => {
  const ai = fakeAi(talksUntilStopped);
  const others = [hubot];
  const two = await startTwoEngines(t, {
    sameLogin: true,
    github: { [DOTCOM]: { others }, [GHE]: { others } },
    top: () => ({ ai: aiOf(ai) }),
  });
  const open = async (host: Host) => {
    const identity = `github:${host}:${reader.userId}`;
    const page = await pageOf(two.pr[host], two.server, identity);
    assert.equal(page.headers["X-Purr-Identity"], identity);
    return { page, asked: await page.start() };
  };
  const [here, there] = [await open(DOTCOM), await open(GHE)];
  await eventually(() => ai.prompts.length === 2, "both are answered");
  return {
    here,
    settings: two.gh[DOTCOM].account.settings,
    /** Nobody asks for anything: the answer is looked at by itself. */
    isCutAlone: async (): Promise<void> => {
      await eventually(() => ai.closed === 1, "its model is let go", 8_000);
      const { conversations } = await ok<AiConversationsPayload>(await there.page.send("GET", ""));
      assert.deepEqual(
        conversations.map(({ running }) => running),
        [there.asked.turn],
      );
      assert.equal(ai.closed, 1, "the other host's goes on");
    },
  };
};

void test("another user made active by another purr ends the answer, and the old page asks no more", async (t) => {
  const { here, settings, isCutAlone } = await answering(t, octocat);
  settings.set(setActive(settings.get(), hubot.userId));
  await isCutAlone();
  const { page, asked } = here;
  const reply = { start: newStart(), text: "And then?" };
  const refused = await page.send("POST", `/${asked.conversation}/turns`, reply);
  await refusedAs(refused, 409, "binding-gone");
  await refusedAs(await page.send("DELETE", ""), 409, "binding-gone");
});

for (const [who, reader, left] of [
  ["the active account", octocat, hubot],
  ["an account beside it", hubot, octocat],
] as const) {
  void test(`${who} removed by another purr ends its answer alone`, async (t) => {
    const { settings, isCutAlone } = await answering(t, reader);
    settings.set(setActive(withoutIdentity(settings.get(), reader.userId), left.userId));
    await isCutAlone();
  });
}
