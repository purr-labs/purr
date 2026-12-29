// Questions on a server of two hosts, the same `octo/smoke#1` on both: what is asked of one host's
// pull request is never the other's, whichever engine is first.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { AiConversationsPayload } from "@purr/api-types";

import { createDisposerScope } from "../src/cache.ts";
import { createStorageJanitor, type StorageUser } from "../src/storage.ts";
import { aiOf, hello, ok, pageOf, recordsOf, talksUntilStopped } from "./helpers/aiPage.ts";
import { fakeAi, type Script } from "./helpers/fakeAi.ts";
import { HOSTS, startTwoEngines, type Host } from "./helpers/twoEngines.ts";

const [DOTCOM, GHE] = HOSTS;
/** An answer nobody stopped would be waited for without end. */
const soon = (): RequestInit => ({ signal: AbortSignal.timeout(10_000) });

/** The two hosts' server with a model that follows `scripts`, and a page on each pull request. */
const asking = async (t: TestContext, order: "as-listed" | "reversed", ...scripts: Script[]) => {
  const users: StorageUser[] = [];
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
      return { ai: aiOf(fakeAi(...scripts)), storage: { ...storage, addUser } };
    },
  });
  const show = {
    [DOTCOM]: await pageOf(two.pr[DOTCOM], two.server),
    [GHE]: await pageOf(two.pr[GHE], two.server),
  };
  let seq = 0;
  return {
    two,
    show,
    listed: async (host: Host): Promise<string[]> => {
      const { conversations } = await ok<AiConversationsPayload>(await show[host].send("GET", ""));
      return conversations.map(({ id }) => id);
    },
    /** The clones kept for what a model reads. */
    kept: () => users.find(({ host }) => host === "AI")?.protectedDirs(),
    /** Says that a window has a tab of the pull request on each of `hosts`, and of no other. */
    leaseOn: async (...hosts: Host[]): Promise<void> => {
      const response = await fetch(`${two.base}/api/presence`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          window: "w1",
          seq: ++seq,
          prs: hosts.map((host) => two.locator(host)),
        }),
      });
      assert.equal(response.status, 200, await response.clone().text());
    },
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
}
