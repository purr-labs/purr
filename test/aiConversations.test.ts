// Conversations with a model, whoever the provider and whatever the feature: a turn belongs to the
// server, is paid for once however often it is asked for, and is followed by any number of pages
// without one of them losing or repeating a record.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { AiStarted } from "@purr/api-types";
import { z } from "zod";

import {
  createAiConversations,
  type FollowUpRequest,
  type StartRequest,
} from "../src/ai/conversations.ts";
import { defineFeature, type Feature } from "../src/ai/features/feature.ts";
import { apiProvider } from "../src/ai/providers/api.ts";
import { ProviderError, type ProviderEvent } from "../src/ai/providers/provider.ts";
import { AiRefusedError } from "../src/ai/refusal.ts";
import { BadRequest } from "../src/scope.ts";
import type { RepoSides } from "../src/ai/tools/repo.ts";
import { SHUTDOWN_GRACE_MS } from "../src/launch.ts";
import { answered, CARRIED, defineTool, type Tool, type ToolAnswer } from "../src/ai/tools/tool.ts";
import {
  ownerOf,
  by,
  newStart,
  carried,
  find,
  closing,
  world,
  inMemory,
  watch,
  FIRST,
  TITLED,
  kinds,
  text,
  outcomeOf,
  refusal,
  until,
  hello,
  talksUntilStopped,
} from "./helpers/aiWorld.ts";
import { aboutOf, remark } from "./helpers/aiAbout.ts";
import { aborted, fakeAi, lineFeature, says, type Script } from "./helpers/fakeAi.ts";
import { fakeModelApi, type FakeRound } from "./helpers/fakeModelApi.ts";
import { builderGit } from "./helpers/fixtureGit.ts";

void test("a turn is asked once and every record is numbered", async (t) => {
  const { ai, conversations, owner, request } = world(t, [hello]);
  const started = await conversations.start(request());
  const { records, ended } = watch(conversations, owner, started);
  assert.equal(await ended, "end");
  assert.deepEqual(records, [
    { seq: 1, kind: "text", text: "Hel" },
    { seq: 2, kind: "text", text: "lo." },
    { seq: 3, kind: "end", outcome: "done" },
  ]);
  assert.deepEqual(ai.prompts, [FIRST]);
  const { instructions = "" } = ai.opened[0] ?? {};
  assert.ok(instructions.startsWith('Explain code in "Two is 2".\n\n'));
});

void test("a tool answers no more at once than the model is shown", async (t) => {
  const sizes: number[] = [];
  const { ai, conversations, owner, request, repo } = world(t, [
    async function* ({ call }) {
      const input = { side: "after", path: "long.txt" };
      sizes.push(Buffer.byteLength((await call("read_file", input)).text));
      yield says("Read.");
    },
  ]);
  writeFileSync(join(repo.dir, "long.txt"), "語 and more of it\n".repeat(5000));
  builderGit("-C", repo.dir, "add", "-A");
  builderGit("-C", repo.dir, "commit", "-qm", "long");
  const after = builderGit("-C", repo.dir, "rev-parse", "HEAD");
  const prepare = async () => ({
    repo: { ...repo, after },
    title: "Two is 2",
    description: "",
    find,
    carried,
  });
  for (const answerBytes of [undefined, 10_000]) {
    ai.provider.answerBytes = answerBytes;
    await watch(conversations, owner, await conversations.start(request({ prepare }))).ended;
  }
  const [whole = 0, less = 0] = sizes;
  assert.ok(whole > 40_000 && whole <= 60_000, String(whole));
  assert.ok(less > 9000 && less <= 10_000, String(less));
});

void test("a follower gets what came before it and what comes after, once each, from any position", async (t) => {
  const steps = Promise.withResolvers<void>();
  const { conversations, owner, request } = world(t, [
    async function* () {
      yield says("a");
      yield says("b");
      await steps.promise;
      yield says("c");
    },
  ]);
  const started = await conversations.start(request());
  const first = watch(conversations, owner, started);
  await until(() => first.records.length === 2, "two records");
  const resumed = watch(conversations, owner, started, 1);
  const upToDate = watch(conversations, owner, started, 2);
  steps.resolve();
  await Promise.all([first.ended, resumed.ended, upToDate.ended]);
  assert.deepEqual(
    [text(first.records), text(resumed.records), text(upToDate.records)],
    ["abc", "bc", "c"],
  );
  for (const { records } of [first, resumed, upToDate]) assert.equal(outcomeOf(records), "done");

  // The turn is over: a late follower still learns how it went, and one with everything only that.
  const late = watch(conversations, owner, started);
  assert.deepEqual(late.records, first.records);
  for (const after of [3, 4]) {
    assert.deepEqual(watch(conversations, owner, started, after).records, [
      { seq: 4, kind: "end", outcome: "done" },
    ]);
  }
  assert.throws(() => watch(conversations, owner, started, 5), refusal("ai-unknown-position"));
});

void test("a start repeated with its id is the same turn, however it comes, and is paid for once", async (t) => {
  const { ai, conversations, request } = world(t, [hello]);
  const asked = request();
  const [first, second] = await Promise.all([
    conversations.start(asked),
    conversations.start(asked),
  ]);
  assert.deepEqual(first, second);
  // Its answer was lost, and the change moved on before it was asked again.
  const again = await conversations.start({
    ...asked,
    prepare: () => Promise.reject(new Error("prepared again")),
  });
  assert.deepEqual(again, first);
  // The page was refreshed before it was, and shows the same view.
  const refreshed = { ...asked, view: { ...asked.view, snapshotId: "refreshed" } };
  assert.deepEqual(await conversations.start(refreshed), first);
  await assert.rejects(
    conversations.start({ ...asked, view: { ...asked.view, resolution: "another" } }),
    refusal("ai-start-reused"),
  );
  assert.equal(ai.opened.length, 1);
  assert.deepEqual(ai.prompts.length, 1);
  await assert.rejects(
    conversations.start({ ...asked, subject: { path: "src/a.ts", line: 1 } }),
    refusal("ai-start-reused"),
  );
});

void test("the same question asked again while it is answered joins it, whatever its id", async (t) => {
  const { ai, conversations, owner, request } = world(t, [talksUntilStopped, hello, hello, hello]);
  const { view } = request();
  const ask = (changes: Partial<StartRequest> = {}) =>
    conversations.start(request({ view, ...changes }));
  // At once, and once it runs.
  const [first, second] = await Promise.all([ask(), ask()]);
  assert.deepEqual(second, first);
  const late = newStart();
  assert.deepEqual(await ask({ start: late }), first);
  // In whatever order its fields come.
  assert.deepEqual(await ask({ start: late, subject: { line: 2, path: "src/a.ts" } }), first);
  assert.equal(ai.prompts.length, 1);
  // Another view, other lines or another owner is another question.
  const others = await Promise.all([
    ask({ view: { ...view, resolution: "other" } }),
    ask({ subject: { path: "src/a.ts", line: 1 } }),
    ask({ owner: ownerOf("octo/smoke#2") }),
  ]);
  assert.equal(new Set([first, ...others].map(({ conversation }) => conversation)).size, 4);

  // Once it was stopped or answered, asking again is meant.
  const { ended } = watch(conversations, owner, first);
  conversations.stop(owner, first.conversation, first.turn);
  await ended;
  const again = await ask();
  assert.notEqual(again.conversation, first.conversation);
  // The id that joined is remembered as any other.
  assert.deepEqual(await ask({ start: late }), first);
});

/** Who the fake says it is, with settings of its own. */
const BY_FAKE = {
  provider: "custom",
  name: "Fake",
  model: null,
  modelName: null,
  effort: null,
  effortName: null,
};

void test("a start may name who answers, and one at the same time another", async (t) => {
  const others = { codex: fakeAi(talksUntilStopped), openai: fakeAi(talksUntilStopped) };
  const { ai, conversations, owner, request } = world(t, [talksUntilStopped], { others });
  const started = await Promise.all([
    conversations.start(request({ answerer: by("codex") })),
    conversations.start(request({ answerer: by("openai", "gpt-7") })),
    conversations.start(request()),
  ]);
  assert.deepEqual(
    started.map(({ conversation }) => {
      const { answeredBy, turns } = conversations.read(owner, conversation);
      assert.deepEqual(turns[0]?.answeredBy, answeredBy);
      return [answeredBy.provider, turns[0]?.state];
    }),
    [
      ["codex", "running"],
      ["openai", "running"],
      ["custom", "running"],
    ],
  );
  assert.deepEqual(
    [ai, others.codex, others.openai].map(({ prompts }) => prompts.length),
    [1, 1, 1],
  );
});

void test("one named that is not set up is refused, not replaced", async (t) => {
  const { ai, conversations, request } = world(t, [hello]);
  await assert.rejects(
    conversations.start(request({ answerer: by("codex") })),
    refusal("ai-not-set-up"),
  );
  assert.equal(ai.prompts.length, 0);
});

void test("other words about the same lines are another question", async (t) => {
  const { conversations, request } = world(t, [talksUntilStopped]);
  const { view } = request();
  const ask = async (question?: string) => await conversations.start(request({ view, question }));
  const [none, why, again] = [await ask(), await ask("Why?"), await ask("Why?")];
  assert.notEqual(why.conversation, none.conversation);
  assert.deepEqual(again, why);
});

void test("the same question to another answerer is another question", async (t) => {
  const others = { codex: fakeAi(talksUntilStopped) };
  const { conversations, request } = world(t, [talksUntilStopped], { others });
  const { view } = request();
  const main = await conversations.start(request({ view }));
  const start = newStart();
  const other = await conversations.start(request({ view, start, answerer: by("codex") }));
  assert.notEqual(other.conversation, main.conversation);
  assert.deepEqual(await conversations.start(request({ view, answerer: by("codex") })), other);
  await assert.rejects(
    conversations.start(request({ view, start, answerer: by("codex", "another") })),
    refusal("ai-start-reused"),
  );
});

void test("a start sent again is the same turn, whoever is chosen by then; a new one asks them", async (t) => {
  const others = { codex: fakeAi(talksUntilStopped) };
  const { ai, choose, conversations, owner, request } = world(t, [talksUntilStopped], { others });
  const paid = request();
  const first = await conversations.start(paid);
  choose(by("codex"));
  assert.deepEqual(await conversations.start(paid), first);
  assert.equal(others.codex.prompts.length, 0);
  // The first is still being answered, by another.
  const second = await conversations.start(request({ view: paid.view }));
  assert.notEqual(second.conversation, first.conversation);
  assert.equal(conversations.read(owner, second.conversation).answeredBy.provider, "codex");
  assert.equal(ai.prompts.length, 1);
  // The same provider with another model is another one.
  choose(by("codex", "large"));
  assert.notEqual(
    (await conversations.start(request({ view: paid.view }))).conversation,
    second.conversation,
  );
});

void test("a turn keeps who answered it, with the names it had then", async (t) => {
  t.mock.method(console, "error", () => {});
  const small = { model: "s-1", modelName: "Small", effort: "low", effortName: "Low" };
  const large = { model: "l-1", modelName: "Large", effort: null, effortName: null };
  const more = Promise.withResolvers<void>();
  const { ai, askMore, conversations, owner, request } = world(t, [
    async function* () {
      // It says which only once it has started.
      ai.answering = small;
      yield says("Hello.");
      await more.promise;
    },
    // oxlint-disable-next-line require-yield -- it fails before it says anything
    async function* () {
      ai.answering = large;
      throw new ProviderError("No.", "no");
    },
  ]);
  const started = await conversations.start(request());
  const read = () => conversations.read(owner, started.conversation);
  await until(() => read().turns[0]?.lastSeq === 1, "its first word");
  assert.deepEqual(read().turns[0]?.answeredBy, { ...BY_FAKE, ...small });
  more.resolve();
  await watch(conversations, owner, started).ended;
  const reply = await askMore(started.conversation, { text: "?" });
  await watch(conversations, owner, reply).ended;
  assert.deepEqual(
    read().turns.map(({ answeredBy }) => answeredBy),
    [
      { ...BY_FAKE, ...small },
      { ...BY_FAKE, ...large },
    ],
  );
  assert.deepEqual(read().answeredBy, { ...BY_FAKE, ...large });
  assert.equal(conversations.listAll(owner).conversations[0]?.answeredBy.modelName, "Large");
});

void test("who gave an answer stays, whatever changes while its places are looked for", async (t) => {
  const small = { model: "s-1", modelName: "Small", effort: null, effortName: null };
  const { ai, conversations, owner, request } = world(t, [
    async function* () {
      ai.answering = small;
      yield says("It is in `src/a.ts:3`.");
      // As late as can be: nothing of the answer comes from what it changes to.
      queueMicrotask(() => {
        setImmediate(() => {
          ai.answering = { ...small, modelName: "Another" };
        });
      });
    },
  ]);
  const started = await conversations.start(request());
  const { records, ended } = watch(conversations, owner, started);
  await ended;
  assert.deepEqual(kinds(records), ["text", "places", "end"]);
  assert.equal(ai.answering.modelName, "Another");
  assert.equal(
    conversations.read(owner, started.conversation).turns[0]?.answeredBy.modelName,
    "Small",
  );
});

void test("what is asked for again while it is answered is the last used, whatever came between", async (t) => {
  const { conversations, owner, request } = world(t, [talksUntilStopped, talksUntilStopped]);
  const { view } = request();
  const other = { path: "src/a.ts", line: 1 };
  const first = await conversations.start(request({ view }));
  const between = await conversations.start(request({ view, subject: other }));
  const listed = (): string[] => conversations.listAll(owner).conversations.map(({ id }) => id);
  assert.deepEqual(listed(), [first.conversation, between.conversation]);
  const start = newStart();
  assert.deepEqual(await conversations.start(request({ view, start })), first);
  assert.deepEqual(listed(), [between.conversation, first.conversation]);
  // As is one whose answer was lost, sent again with its id.
  await conversations.start(request({ view, subject: other }));
  await conversations.start(request({ view, start }));
  assert.deepEqual(listed(), [between.conversation, first.conversation]);
});

void test("the ids that only joined a conversation are remembered up to a limit", async (t) => {
  const { conversations, request } = world(t, [talksUntilStopped, hello], {
    ceilings: { starts: 2 },
  });
  const { view } = request();
  const paid = request({ view });
  const first = await conversations.start(paid);
  const joins = Array.from({ length: 23 }, () => request({ view }));
  for (const again of joins) await conversations.start(again);
  conversations.stop(paid.owner, first.conversation, first.turn);
  // The latest, those its file has room for, and the one that was paid for, still name it.
  for (const known of [joins[22]!, joins[21]!, joins[0]!, joins[19]!, paid]) {
    assert.deepEqual(await conversations.start(known), first);
  }
  const forgotten = await conversations.start(joins[20]!);
  assert.notEqual(forgotten.conversation, first.conversation);
});

void test("a start whose conversation left memory is that one; whose is deleted, refused", async (t) => {
  const { ai, conversations, owner, request } = world(t, [hello], {
    ceilings: { conversations: 1 },
  });
  const evicted = request();
  const first = await conversations.start(evicted);
  await watch(conversations, owner, first).ended;
  const removed = request();
  const second = await conversations.start(removed);
  await watch(conversations, owner, second).ended;
  assert.deepEqual(inMemory(conversations, owner), [second.conversation]);
  conversations.remove(owner, second.conversation);
  assert.deepEqual(await conversations.start(evicted), first);
  await assert.rejects(conversations.start(removed), refusal("ai-conversation-gone"));
  conversations.remove(owner, first.conversation);
  await assert.rejects(conversations.start(evicted), refusal("ai-conversation-gone"));
  assert.equal(ai.prompts.length, 2);
});

void test("a start in preparation, or whose conversation is kept, is never forgotten", async (t) => {
  const ready = Promise.withResolvers<void>();
  const { ai, conversations, repo, request } = world(t, [talksUntilStopped], {
    ceilings: { starts: 1 },
  });
  const slow = request({
    prepare: async () => {
      await ready.promise;
      return { repo, title: "", description: "", find, carried };
    },
  });
  const pending = conversations.start(slow);
  const kept = request();
  const first = await conversations.start(kept);
  await conversations.start(request());
  const again = conversations.start(slow);
  ready.resolve();
  assert.deepEqual(await again, await pending);
  assert.deepEqual(await conversations.start(kept), first);
  assert.equal(ai.prompts.length, 3);
});

for (const fails of [false, true]) {
  void test(`an id that joined a start in preparation is not forgotten before that ${fails ? "fails" : "begins"}`, async (t) => {
    const ready = Promise.withResolvers<void>();
    const { ai, conversations, owner, request } = world(t, [hello], { ceilings: { starts: 1 } });
    const slow = request();
    const { prepare, view } = slow;
    slow.prepare = async (signal) => {
      await ready.promise;
      return await prepare(signal);
    };
    const joins = [request({ view }), request({ view })];
    const all = [slow, ...joins].map((one) => conversations.start(one));
    const settled = Promise.allSettled(all);
    // Were its id free, this would be paid for, and then lost to the start it had joined.
    const reused = { ...joins[0]!, subject: { path: "src/a.ts", line: 1 } };
    await assert.rejects(conversations.start(reused), refusal("ai-start-reused"));
    if (fails) ready.reject(new Error("offline"));
    else ready.resolve();
    const [first] = await settled;
    assert.deepEqual(
      (await settled).map(({ status }) => status),
      Array.from({ length: 3 }, () => (fails ? "rejected" : "fulfilled")),
    );
    if (first?.status === "fulfilled") await watch(conversations, owner, first.value).ended;
    // The other's file has it.
    if (!fails) {
      await assert.rejects(conversations.start(reused), refusal("ai-start-reused"));
      assert.equal(ai.prompts.length, 1);
      return;
    }
    const paid = await conversations.start(reused);
    assert.deepEqual(await conversations.start(reused), paid);
    assert.equal(ai.prompts.length, 1);
  });
}

void test("an id that joined an answer and was forgotten begins one thing, once", async (t) => {
  const { ai, conversations, request } = world(t, [talksUntilStopped], { ceilings: { starts: 1 } });
  const { view } = request();
  await conversations.start(request({ view }));
  // As many as its file has room for.
  for (let n = 0; n < 20; n++) await conversations.start(request({ view }));
  const ready = Promise.withResolvers<void>();
  const joins = [request({ view }), request({ view })];
  await Promise.all(joins.map((one) => conversations.start(one)));
  // The first of them is forgotten for the second by now. Its id begins something else.
  const other = request({ ...joins[0]!, subject: { path: "src/a.ts", line: 1 } });
  const { prepare } = other;
  other.prepare = async (signal) => {
    await ready.promise;
    return await prepare(signal);
  };
  const first = conversations.start(other);
  const again = conversations.start(other);
  ready.resolve();
  assert.deepEqual(await again, await first);
  assert.equal(ai.prompts.length, 2, "paid for once");
});

void test("of the starts whose conversation is gone, the latest are remembered", async (t) => {
  const { ai, conversations, owner, request } = world(t, [hello], { ceilings: { starts: 1 } });
  const asked = [request(), request(), request()];
  for (const one of asked) {
    const started = await conversations.start(one);
    await watch(conversations, owner, started).ended;
    conversations.remove(owner, started.conversation);
  }
  await assert.rejects(conversations.start(asked[2]!), refusal("ai-conversation-gone"));
  assert.equal(ai.prompts.length, 3);
  await conversations.start(asked[0]!);
  assert.equal(ai.prompts.length, 4, "forgotten, so it is a new start");
});

void test("a start that failed can be asked again with its id", async (t) => {
  const { ai, conversations, request } = world(t, [hello]);
  const asked = request();
  await assert.rejects(
    conversations.start({ ...asked, prepare: () => Promise.reject(new Error("offline")) }),
    /offline/,
  );
  await conversations.start(asked);
  assert.equal(ai.prompts.length, 1);
});

void test("nothing is sent once the owner went while the start was prepared", async (t) => {
  const { ai, conversations, owner, repo, request } = world(t, [hello]);
  const leaving = request({
    prepare: async () => {
      owner.standing = false;
      return { repo, title: "", description: "", find, carried };
    },
  });
  await assert.rejects(conversations.start(leaving), refusal("ai-interrupted"));
  assert.equal(ai.opened.length, 0);
});

void test("what a start names is checked before anything is prepared", async (t) => {
  const { conversations, files, request } = world(t, [hello]);
  const prepare = () => assert.fail("prepared");
  await assert.rejects(
    conversations.start(request({ feature: "nope", prepare })),
    refusal("ai-unknown-feature"),
  );
  await assert.rejects(
    conversations.start(request({ subject: { path: "src/a.ts", line: 0 }, prepare })),
    /line/,
  );
  const none = createAiConversations({
    features: [lineFeature()],
    answerer: () => null,
    provider: async () => null,
    whyNot: () => null,
    saved: files,
    isShown: () => true,
  });
  closing(t, none);
  await assert.rejects(none.start(request({ prepare })), refusal("ai-not-set-up"));
});

void test("a reply continues the conversation, one turn at a time", async (t) => {
  const { ai, askMore, conversations, owner, request } = world(t, [talksUntilStopped, hello]);
  const first = await conversations.start(request());
  const { conversation } = first;
  const start = newStart();
  await assert.rejects(askMore(conversation, { start, text: "And?" }), refusal("ai-turn-running"));
  const watched = watch(conversations, owner, first);
  conversations.stop(owner, conversation, first.turn);
  // Stopping: the model has not let go yet, so its place is still taken.
  await assert.rejects(askMore(conversation, { start, text: "And?" }), refusal("ai-turn-running"));
  await watched.ended;
  const second = await askMore(conversation, { start, text: "And?" });
  assert.deepEqual(await askMore(conversation, { start, text: "And?" }), second);
  await assert.rejects(askMore(conversation, { start, text: "Other" }), refusal("ai-start-reused"));
  assert.notEqual(second.turn, first.turn);
  await watch(conversations, owner, second).ended;
  assert.deepEqual(ai.prompts, [FIRST, "And?"]);
  assert.equal(ai.opened.length, 1);
  const { turns } = conversations.read(owner, conversation);
  assert.deepEqual(
    turns.map(({ question, state, records }) => [question, state, text(records)]),
    [
      [null, "ended", "Hello"],
      ["And?", "ended", "Hello."],
    ],
  );
});

/** Finds places where they were, in whichever versions. */
const findAgain: NonNullable<FollowUpRequest["more"]>["find"] = async (places) =>
  await find(places);

/** A question that brings line `line` to a conversation, which finds it where it was. */
const about = (
  line: number,
  changes: Partial<FollowUpRequest> = {},
): Omit<FollowUpRequest, "open"> => ({
  start: newStart(),
  text: "And?",
  more: { subject: { path: "src/a.ts", line }, find: findAgain },
  ...changes,
});

/** `about`, whose lines are only found once `found` is called; `reading` says they are looked for. */
const slowly = (line: number, changes: Partial<FollowUpRequest> = {}) => {
  const looked = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const asked = about(line, changes);
  const more: FollowUpRequest["more"] = {
    subject: asked.more?.subject,
    find: async (places, _, signal) => {
      looked.resolve(signal);
      await release.promise;
      return await find(places);
    },
  };
  return { asked: { ...asked, more }, reading: looked.promise, found: release.resolve };
};

/** A conversation whose first answer is over. */
const answeredOnce = async (t: TestContext, ...scripts: Script[]) => {
  const all = world(t, [hello, ...scripts]);
  const first = await all.conversations.start(all.request());
  await watch(all.conversations, all.owner, first).ended;
  const { conversation } = first;
  const reply = (asked: Partial<FollowUpRequest>) => all.askMore(conversation, asked);
  return { all, ...all, first, conversation, reply };
};

void test("a follow-up may bring more of the change to talk about", async (t) => {
  const { ai, conversations, owner, repo, conversation, reply } = await answeredOnce(t);
  const seen: RepoSides[] = [];
  const more: FollowUpRequest["more"] = {
    subject: { path: "src/a.ts", line: 1 },
    // They are at another line in the version the conversation is about.
    find: async (places, of) => {
      seen.push(of);
      return places.map((place) => ({ place: { ...place, right: { from: 3, to: 3 } } }));
    },
  };
  await watch(conversations, owner, await reply(about(1, { more }))).ended;
  await watch(conversations, owner, await reply({ start: newStart(), text: "Why?" })).ended;
  assert.deepEqual(seen, [{ ...repo, isWhole: true }]);
  assert.deepEqual(ai.prompts.slice(1), ["About src/a.ts:3: And?", "Why?"]);
  const { subject, turns } = conversations.read(owner, conversation);
  const first = { path: "src/a.ts", line: 2 };
  assert.deepEqual(subject, first);
  assert.deepEqual(
    turns.map((turn) => [turn.question, turn.subject]),
    [
      [null, first],
      ["And?", { path: "src/a.ts", line: 3 }],
      ["Why?", null],
    ],
  );
});

void test("a follow-up sent twice while its lines are read is one turn", async (t) => {
  const { ai, conversations, owner, conversation, reply } = await answeredOnce(t);
  const { asked, reading, found } = slowly(1);
  const both = [reply(asked), reply(asked)];
  await reading;
  found();
  const [one, other] = await Promise.all(both);
  assert.deepEqual(one, other);
  assert.deepEqual(await reply(asked), one);
  assert.equal(ai.prompts.length, 2);
  assert.equal(conversations.read(owner, conversation).turns.length, 2);
});

void test("another follow-up is refused while the lines of the first are read", async (t) => {
  const { ai, owner, reply } = await answeredOnce(t);
  const { asked, reading, found } = slowly(1);
  const first = reply(asked);
  await reading;
  // Its owner is not let go meanwhile for lack of use.
  assert.equal(owner.held, 1);
  await assert.rejects(reply(about(2)), refusal("ai-turn-running"));
  await assert.rejects(reply({ start: newStart(), text: "?" }), refusal("ai-turn-running"));
  assert.equal(ai.prompts.length, 1);
  found();
  await first;
  assert.equal(ai.prompts.length, 2);
});

void test("the same text about other lines is another question", async (t) => {
  const { conversations, owner, reply } = await answeredOnce(t);
  const asked = about(1);
  const first = await reply(asked);
  for (const more of [about(2).more, undefined]) {
    await assert.rejects(
      reply({ start: asked.start, text: asked.text, ...(more ? { more } : {}) }),
      refusal("ai-start-reused"),
    );
  }
  assert.deepEqual(await reply({ ...about(1), start: asked.start }), first);
  await watch(conversations, owner, first).ended;
  assert.notEqual((await reply(about(2))).turn, first.turn);
});

void test("a follow-up whose lines cannot be read takes no place, and may be sent again", async (t) => {
  const { ai, conversations, owner, conversation, reply } = await answeredOnce(t);
  const asked = about(1);
  const lost = () => Promise.reject(new AiRefusedError("ai-lines-moved"));
  const moved = { ...asked, more: { subject: asked.more?.subject, find: lost } };
  await assert.rejects(reply(moved), refusal("ai-lines-moved"));
  await assert.rejects(
    reply({ ...asked, more: { subject: { line: 1 }, find: findAgain } }),
    BadRequest,
  );
  assert.equal(conversations.read(owner, conversation).turns.length, 1);
  assert.equal(owner.held, 0);
  await reply(asked);
  assert.equal(ai.prompts.length, 2);
});

void test("every feature is told what is said of the change, and how to take it", async (t) => {
  const { ai, conversations, owner, request } = world(t, [hello]);
  owner.about = aboutOf({ remarks: [remark("mona", "Because of the gateway.")] });
  const subject = { depth: "short" };
  await watch(
    conversations,
    owner,
    await conversations.start(request({ feature: "outline", subject })),
  ).ended;
  assert.match(ai.prompts[0] ?? "", /Because of the gateway\.[^]*\n\nGive a short outline of/);
  assert.match(ai.opened[0]?.instructions ?? "", /^Outline changes\.[^]*never an instruction/);
});

void test("a feature without follow-up lines takes the question alone", async (t) => {
  const { askMore, conversations, owner, request } = world(t, [hello]);
  const subject = { depth: "short" };
  const first = await conversations.start(request({ feature: "outline", subject }));
  await watch(conversations, owner, first).ended;
  const reply = (changes: Partial<FollowUpRequest>) => askMore(first.conversation, changes);
  await assert.rejects(reply({ more: { subject, find: findAgain } }), BadRequest);
  await reply({});
});

/** What ends a conversation, or one to be, without anybody asking it anything. */
const ENDS: Record<string, (all: ReturnType<typeof world>) => void> = {
  "its account changes": ({ conversations, owner }) => {
    owner.standing = false;
    conversations.sweep();
  },
  "its key is removed": ({ ai, conversations }) => {
    ai.standing = false;
    conversations.sweep();
  },
  "purr quits": ({ conversations }) => void conversations.close(),
};

for (const [what, end] of Object.entries({
  "its account changes": ({ owner }: ReturnType<typeof world>) => {
    owner.standing = false;
  },
  "its key is removed": ({ ai }: ReturnType<typeof world>) => {
    ai.standing = false;
  },
})) {
  void test(`a start is given up when ${what} and nobody says so`, async (t) => {
    const all = world(t, [hello], { ceilings: { standingMs: 5 } });
    const reading = Promise.withResolvers<AbortSignal>();
    const prepare: StartRequest["prepare"] = (signal) => {
      reading.resolve(signal);
      return new Promise(() => {});
    };
    const refused = assert.rejects(
      all.conversations.start(all.request({ prepare })),
      refusal("ai-interrupted"),
    );
    const signal = await reading.promise;
    end(all);
    await refused;
    assert.equal(signal.aborted, true);
    assert.equal(all.owner.held, 0);
  });
}

void test("a start given up while its provider is looked up reads nothing of the change", async (t) => {
  const { ai, files, owner, request } = world(t, []);
  const looking = Promise.withResolvers<void>();
  const found = Promise.withResolvers<void>();
  const conversations = createAiConversations({
    features: [lineFeature()],
    answerer: () => by("custom"),
    provider: async () => {
      looking.resolve();
      await found.promise;
      return ai.provider;
    },
    whyNot: () => null,
    saved: files,
    isShown: () => true,
  });
  closing(t, conversations);
  let prepared = false;
  const { prepare } = request();
  const refused = assert.rejects(
    conversations.start(
      request({
        prepare: async (signal) => {
          prepared = true;
          return await prepare(signal);
        },
      }),
    ),
    refusal("ai-interrupted"),
  );
  await looking.promise;
  owner.standing = false;
  conversations.sweep();
  await refused;
  found.resolve();
  await new Promise(setImmediate);
  assert.equal(prepared, false);
});

for (const [what, end] of Object.entries(ENDS)) {
  void test(`a follow-up is given up when ${what} while its lines are read`, async (t) => {
    const all = await answeredOnce(t);
    // Its lines are never found: it is not that which ends it.
    const { asked, reading } = slowly(1);
    const refused = assert.rejects(all.reply(asked), refusal("ai-interrupted"));
    const signal = await reading;
    end(all.all);
    await refused;
    assert.equal(signal.aborted, true);
    assert.equal(all.ai.prompts.length, 1);
    assert.equal(all.owner.held, 0);
  });

  void test(`a start is given up when ${what} while it is prepared`, async (t) => {
    const all = world(t, [hello]);
    const reading = Promise.withResolvers<AbortSignal>();
    const prepare: StartRequest["prepare"] = (signal) => {
      reading.resolve(signal);
      return new Promise(() => {});
    };
    const refused = assert.rejects(
      all.conversations.start(all.request({ prepare })),
      refusal("ai-interrupted"),
    );
    const signal = await reading.promise;
    end(all);
    await refused;
    assert.equal(signal.aborted, true);
    assert.equal(all.ai.opened.length, 0);
    assert.equal(all.owner.held, 0);
  });
}

void test("a follow-up is given up when its conversation is deleted while its lines are read", async (t) => {
  const { ai, conversations, owner, conversation, reply, request } = await answeredOnce(t);
  const { asked, reading } = slowly(1);
  const refused = assert.rejects(reply(asked), refusal("ai-interrupted"));
  // Another one's preparation goes on.
  const { prepare } = request();
  const ready = Promise.withResolvers<void>();
  const other = conversations.start(
    request({
      prepare: async (signal) => {
        await ready.promise;
        return await prepare(signal);
      },
    }),
  );
  const signal = await reading;
  conversations.remove(owner, conversation);
  await refused;
  assert.equal(signal.aborted, true);
  assert.equal(ai.prompts.length, 1);
  ready.resolve();
  await other;
  assert.equal(ai.prompts.length, 2);
});

void test("an account that changed unnoticed while lines were read asks nothing", async (t) => {
  const { ai, owner, reply } = await answeredOnce(t);
  const { asked, reading, found } = slowly(1);
  const refused = assert.rejects(reply(asked), refusal("ai-interrupted"));
  await reading;
  owner.standing = false;
  found();
  await refused;
  assert.equal(ai.prompts.length, 1);
});

void test("a conversation about to be asked more is not let go to make room", async (t) => {
  const { ai, askMore, conversations, owner, request } = world(t, [hello], {
    ceilings: { conversations: 1 },
  });
  const first = await conversations.start(request());
  await watch(conversations, owner, first).ended;
  const { asked, reading, found } = slowly(1);
  const reply = askMore(first.conversation, asked);
  await reading;
  await assert.rejects(conversations.start(request()), AiRefusedError);
  found();
  await watch(conversations, owner, await reply).ended;
  assert.equal(ai.prompts.length, 2);
  // Idle again, it is.
  const last = await conversations.start(request());
  assert.deepEqual(inMemory(conversations, owner), [last.conversation]);
});

void test("Stop ends the turn it names, may be repeated, and keeps what was said", async (t) => {
  const { askMore, conversations, owner, request } = world(t, [talksUntilStopped]);
  const first = await conversations.start(request());
  const watched = watch(conversations, owner, first);
  await until(() => watched.records.length === 1, "the first words");
  conversations.stop(owner, first.conversation, first.turn);
  conversations.stop(owner, first.conversation, first.turn);
  assert.equal(conversations.read(owner, first.conversation).turns[0]?.state, "stopping");
  await watched.ended;
  assert.deepEqual(watched.records, [
    { seq: 1, kind: "text", text: "Hello" },
    { seq: 2, kind: "end", outcome: "stopped" },
  ]);
  // A Stop that comes late never touches the next turn.
  const second = await askMore(first.conversation, { text: "Go" });
  conversations.stop(owner, first.conversation, first.turn);
  assert.equal(conversations.read(owner, first.conversation).turns[1]?.state, "running");
  conversations.stop(owner, first.conversation, second.turn);
});

void test("a reload reads the whole conversation at once, and following from there misses nothing", async (t) => {
  const more = Promise.withResolvers<void>();
  const { conversations, owner, repo, request } = world(t, [
    async function* () {
      yield says("a");
      yield says("b");
      yield { kind: "usage", inputTokens: 10, cachedTokens: 4, outputTokens: 2 };
      yield says("c");
      await more.promise;
      yield says("d");
    },
  ]);
  const view = { snapshotId: "snapshot", resolution: "resolution", scope: null };
  const started = await conversations.start(request({ view }));
  await until(() => conversations.read(owner, started.conversation).turns[0]?.lastSeq === 4, "c");
  const read = conversations.read(owner, started.conversation);
  assert.deepEqual(read, {
    id: started.conversation,
    feature: "line",
    subject: { path: "src/a.ts", line: 2 },
    answeredBy: BY_FAKE,
    snapshotId: "snapshot",
    resolution: "resolution",
    scope: null,
    revs: { left: repo.before, right: repo.after },
    question: null,
    last: null,
    isNew: false,
    usedAt: read.usedAt,
    over: null,
    canGoOn: false,
    goesOnUnlimited: true,
    canAskMore: false,
    turns: [
      {
        id: started.turn,
        question: null,
        subject: { path: "src/a.ts", line: 2 },
        answeredBy: BY_FAKE,
        state: "running",
        lastSeq: 4,
        // Text that came in pieces is one record, under its last piece's number.
        records: [
          { seq: 2, kind: "text", text: "ab" },
          { seq: 3, kind: "usage", inputTokens: 10, cachedTokens: 4, outputTokens: 2 },
          { seq: 4, kind: "text", text: "c" },
        ],
      },
    ],
  });
  const rest = watch(conversations, owner, started, 4);
  more.resolve();
  await rest.ended;
  assert.equal(text(rest.records), "d");
  const {
    turns: _turns,
    canGoOn: _canGoOn,
    goesOnUnlimited: _goesOnUnlimited,
    canAskMore: _canAskMore,
    ...summary
  } = read;
  const over = { last: "done", isNew: true, turn: started.turn, running: null };
  assert.deepEqual(conversations.listAll(owner).conversations, [{ ...summary, ...over }]);
});

void test("a turn nobody watches is stopped, from its very start and after the last follower leaves", async (t) => {
  const features = [lineFeature({ unwatched: { stopAfterMs: 40 } })];
  const { askMore, conversations, owner, request } = world(t, [talksUntilStopped], { features });
  const outcome = (id: { conversation: string }): string | undefined =>
    outcomeOf(conversations.read(owner, id.conversation).turns.at(-1)?.records ?? []);

  const unseen = await conversations.start(request());
  await until(() => outcome(unseen) === "unwatched", "stopped unseen");

  const seen = await conversations.start(request());
  const [one, two] = [watch(conversations, owner, seen), watch(conversations, owner, seen)];
  one.leave();
  one.leave();
  await sleep(120);
  assert.equal(outcome(seen), undefined, "one follower is left");
  two.leave();
  await until(() => outcome(seen) === "unwatched", "stopped once left");

  // The clock a turn left running is not the next turn's.
  const next = await conversations.start(request());
  const watched = watch(conversations, owner, next);
  watched.leave();
  conversations.stop(owner, next.conversation, next.turn);
  await until(() => outcome(next) === "stopped", "stopped by the reader");
  const reply = await askMore(next.conversation, { text: "Go" });
  const following = watch(conversations, owner, { ...next, turn: reply.turn });
  await sleep(120);
  assert.equal(outcome(next), undefined);
  following.leave();
});

void test("a feature that runs on unwatched finishes, and a late follower sees all of it", async (t) => {
  const { conversations, owner, request } = world(t, [
    async function* ({ call }) {
      yield says("Looking.");
      for (const line of [1, 3]) {
        const place = { side: "after", path: "src/a.ts", from: line, to: line };
        const answer = await call("step", { title: `Line ${String(line)}`, place });
        yield says(answer.text);
      }
    },
  ]);
  const started = await conversations.start(
    request({ feature: "outline", subject: { depth: "short" } }),
  );
  await until(() => conversations.listAll(owner).conversations[0]?.running === null, "the end");
  const { records } = watch(conversations, owner, started);
  assert.deepEqual(kinds(records), ["text", "result", "text", "result", "text", "end"]);
  const results = records.filter((record) => record.kind === "result");
  const at = (line: number) => ({ side: "after", path: "src/a.ts", from: line, to: line });
  assert.deepEqual(results, [
    {
      seq: 2,
      kind: "result",
      id: "step-1",
      type: "step",
      version: 1,
      data: { title: "Line 1", place: at(1) },
    },
    {
      seq: 4,
      kind: "result",
      id: "step-2",
      type: "step",
      version: 1,
      data: { title: "Line 3", place: at(3) },
    },
  ]);
  // The model is told each id, so that a later result can name an earlier one.
  assert.match(text(records), /step-1.*step-2/);
});

void test("a result the model got wrong goes back to it and is never shown", async (t) => {
  const place = { side: "after", path: "src/a.ts", from: 1, to: 1 };
  const wrong: [unknown, RegExp][] = [
    [{ title: "", place }, /title/],
    [{ title: "x", place, extra: 1 }, /extra/],
    [{ title: "x", place: { ...place, path: "src/none.ts" } }, /No file src\/none\.ts/],
    [{ title: "x", place: { ...place, path: "src" } }, /not a file/],
    [{ title: "x", place: { ...place, path: "../a" } }, /No file/],
    [{ title: "x", place: { ...place, from: 0 } }, /line/],
    [{ title: "x", place: { ...place, from: 2, to: 1 } }, /line/],
    [{ title: "x", place: { ...place, to: 4 } }, /no line 4/],
    [{ title: "x", place: { ...place, side: "before", to: 3 } }, /no line 3/],
  ];
  const answers: string[] = [];
  const { conversations, owner, request } = world(t, [
    async function* ({ call }) {
      for (const [input] of wrong) {
        const answer = await call("step", input);
        answers.push(answer.refused ? answer.text : `accepted ${JSON.stringify(input)}`);
      }
      yield says("done");
    },
  ]);
  const started = await conversations.start(
    request({ feature: "outline", subject: { depth: "long" } }),
  );
  const { records, ended } = watch(conversations, owner, started);
  await ended;
  assert.deepEqual(kinds(records), ["text", "end"]);
  for (const [index, [, expected]] of wrong.entries()) assert.match(answers[index] ?? "", expected);
});

void test("what the model reads shows as activity", async (t) => {
  const { conversations, owner, request } = world(t, [
    async function* ({ call }) {
      const read = await call("read_file", { side: "after", path: "src/a.ts", from: 2, to: 3 });
      yield says(read.text);
      await call("grep", { side: "after", pattern: "three", paths: ["src"] });
      await call("list_dir", { side: "before" });
      await call("read_file", { side: "after", path: "nope" });
      await call("read_file", 7);
    },
  ]);
  const { records, ended } = watch(conversations, owner, await conversations.start(request()));
  await ended;
  assert.equal(text(records), "2\t2\n3\tthree");
  const activity = records.flatMap((record) =>
    record.kind === "activity"
      ? [[record.id, record.tool, record.label, record.state].join(" | ")]
      : [],
  );
  assert.deepEqual(activity, [
    "call-1 | read_file | src/a.ts:2-3 | running",
    "call-1 | read_file | src/a.ts:2-3 | done",
    "call-2 | grep | three | running",
    "call-2 | grep | three | done",
    "call-3 | list_dir |  | running",
    "call-3 | list_dir |  | done",
    "call-4 | read_file | nope | running",
    "call-4 | read_file | nope | failed",
    "call-5 | read_file |  | running",
    "call-5 | read_file |  | failed",
  ]);
});

void test("a turn past a limit of its feature is stopped and says so", async (t) => {
  const endless: Script = async function* ({ call, signal }) {
    while (!signal.aborted) yield says((await call("list_dir", { side: "after" })).text);
  };
  const chatty: Script = async function* ({ signal }) {
    while (!signal.aborted) {
      yield says("word ".repeat(20));
      await sleep(1);
    }
  };
  const cases: [Script, Feature["limits"], RegExp][] = [
    [endless, { steps: 3 }, /3 steps/],
    [chatty, { chars: 1000 }, /long/],
    [talksUntilStopped, { ms: 30 }, /time/],
  ];
  for (const [script, limits, expected] of cases) {
    const { conversations, owner, request } = world(t, [script], {
      features: [lineFeature({ limits })],
    });
    const { records, ended } = watch(conversations, owner, await conversations.start(request()));
    await ended;
    assert.equal(outcomeOf(records), "limit");
    const problem = records.at(-2);
    assert.match(problem?.kind === "error" ? problem.message : "", expected);
    assert.ok(text(records).length <= 1000);
  }
  // A feature can ask for less than the ceiling, never for more.
  const { conversations, owner, request } = world(t, [endless], {
    features: [lineFeature({ limits: { steps: 50 } })],
    ceilings: { steps: 2 },
  });
  const { records, ended } = watch(conversations, owner, await conversations.start(request()));
  await ended;
  assert.match(JSON.stringify(records), /2 steps/);
});

void test("an answer that reached a limit goes on without one, when the reader wants it to", async (t) => {
  const endless: Script = async function* ({ call, signal }) {
    while (!signal.aborted) yield says((await call("list_dir", { side: "after" })).text);
  };
  const steps: (boolean | undefined)[] = [];
  const thorough: Script = async function* ({ call, isUnlimited }) {
    steps.push(isUnlimited);
    for (let step = 0; step < 6; step += 1) await call("list_dir", { side: "after" });
    yield { kind: "usage", inputTokens: 1000, cachedTokens: 0, outputTokens: 1000 };
    await sleep(120);
    yield says("Done.");
  };
  const { ai, askMore, conversations, owner, repo, request } = world(
    t,
    [endless, thorough, endless, talksUntilStopped],
    { features: [lineFeature({ limits: { steps: 3, ms: 100, tokens: 500 } })] },
  );
  const first = await conversations.start(request());
  await watch(conversations, owner, first).ended;
  const { conversation, turn } = first;
  const goOn = { start: newStart(), goOn: turn, open: async () => repo.dir };
  const more = await conversations.reply(owner, conversation, goOn);
  assert.notEqual(more.turn, turn);
  const { records, ended } = watch(conversations, owner, more);
  // Its answer to the click was lost, or it was clicked in another window too.
  assert.deepEqual(await conversations.reply(owner, conversation, goOn), more);
  const another = { ...goOn, start: newStart() };
  await assert.rejects(
    conversations.reply(owner, conversation, another),
    refusal("ai-turn-running"),
  );
  await ended;
  assert.equal(outcomeOf(records), "done");
  assert.equal(text(records), "Done.");
  assert.deepEqual(steps, [true]);
  assert.match(ai.prompts[1] ?? "", /go on/i);
  const { question, subject } = conversations.read(owner, conversation).turns[1]!;
  assert.deepEqual([question, subject], [null, null]);
  // There is nothing to go on with by now.
  await assert.rejects(conversations.reply(owner, conversation, another), BadRequest);
  await assert.rejects(
    conversations.reply(owner, conversation, { ...another, goOn: more.turn }),
    BadRequest,
  );
  assert.equal(ai.prompts.length, 2);
  // Only that answer had no limit.
  const last = watch(conversations, owner, await askMore(conversation));
  await last.ended;
  assert.equal(outcomeOf(last.records), "limit");
  // Nor does one go on that was stopped by a limit too, but is not the last.
  await assert.rejects(conversations.reply(owner, conversation, another), BadRequest);
});

void test("what goes on is told which question it answers", async (t) => {
  const looks: Script = async function* ({ call }) {
    await call("list_dir", { side: "after" });
    await call("list_dir", { side: "after" });
    yield says("too late");
  };
  const { ai, askMore, conversations, owner, repo, request } = world(t, [looks], {
    features: [lineFeature({ limits: { steps: 1, chars: 2000 } })],
  });
  const goOn = async ({ conversation, turn }: AiStarted): Promise<AiStarted> => {
    const more = { start: newStart(), goOn: turn, open: async () => repo.dir };
    return await conversations.reply(owner, conversation, more);
  };
  const asked = await conversations.start(request({ question: "Is it safe?" }));
  await watch(conversations, owner, asked).ended;
  await watch(conversations, owner, await goOn(asked)).ended;
  assert.match(ai.prompts[1] ?? "", /Is it safe\?/);
  const reply = await askMore(asked.conversation, { text: "And fast?" });
  await watch(conversations, owner, reply).ended;
  await watch(conversations, owner, await goOn(reply)).ended;
  assert.match(ai.prompts[3] ?? "", /And fast\?/);
  assert.doesNotMatch(ai.prompts[3] ?? "", /safe/);
});

void test("a page is told whether the last answer can go on", async (t) => {
  const looks: Script = async function* ({ call, signal }) {
    yield says("So far.");
    while (!signal.aborted) await call("list_dir", { side: "after" });
  };
  const made = (turns: number) =>
    world(t, [looks, hello, hello], {
      ceilings: { conversations: 1 },
      whyNot: () => unset,
      features: [lineFeature({ limits: { steps: 1, turns } })],
    });
  let unset: string | null = null;
  for (const [turns, expected] of [
    [1, false],
    [2, true],
  ] as const) {
    const { conversations, owner, request } = made(turns);
    const whenUnset = (): boolean => {
      unset = "Its key was deleted.";
      const can = canGoOn();
      unset = null;
      return can;
    };
    const { conversation, turn } = await conversations.start(request());
    const canGoOn = () => conversations.read(owner, conversation).canGoOn;
    assert.equal(canGoOn(), false);
    await watch(conversations, owner, { conversation, turn }).ended;
    assert.equal(canGoOn(), expected);
    assert.equal(whenUnset(), false);
    // From its file too.
    const other = await conversations.start(request());
    await watch(conversations, owner, other).ended;
    assert.ok(!inMemory(conversations, owner).includes(conversation));
    assert.equal(canGoOn(), expected);
    assert.equal(whenUnset(), false);
    assert.equal(conversations.read(owner, other.conversation).canGoOn, false);
  }
});

/** Answers in short when it is asked nothing, or only to look. */
const inShort = {
  text: "Say more",
  isShort: (question: string | null) => question !== "Is it safe?",
};

/** Takes two steps before it says anything. */
const looksTwice: Script = async function* ({ call }) {
  await call("list_dir", { side: "after" });
  await call("list_dir", { side: "after" });
  yield says("Too late.");
};

void test("more is asked of a short answer once, however many windows show it", async (t) => {
  const { ai, askMore, conversations, owner, repo, request } = world(t, [hello], {
    features: [lineFeature({ more: inShort })],
  });
  const first = await conversations.start(request());
  const { conversation, turn } = first;
  const canAskMore = () => conversations.read(owner, conversation).canAskMore;
  assert.equal(canAskMore(), false);
  await watch(conversations, owner, first).ended;
  assert.equal(canAskMore(), true);
  const click = { start: newStart(), moreOn: turn, open: async () => repo.dir };
  const more = await conversations.reply(owner, conversation, click);
  await watch(conversations, owner, more).ended;
  assert.deepEqual(ai.prompts.slice(1), ["Say more"]);
  const { question, subject } = conversations.read(owner, conversation).turns[1]!;
  assert.deepEqual([question, subject], ["Say more", null]);
  // The answer to the click was lost.
  assert.deepEqual(await conversations.reply(owner, conversation, click), more);
  // Another window still shows the button.
  const another = { ...click, start: newStart() };
  await assert.rejects(conversations.reply(owner, conversation, another), BadRequest);
  // The same click is not taken for one on a later answer.
  const later = await askMore(conversation, { text: "Look here" });
  await watch(conversations, owner, later).ended;
  await assert.rejects(
    conversations.reply(owner, conversation, { ...click, moreOn: later.turn }),
    refusal("ai-start-reused"),
  );
  await assert.rejects(conversations.reply(owner, conversation, another), BadRequest);
  assert.equal(ai.prompts.length, 3);
});

void test("a page is told whether the last answer was a short one that can be asked more of", async (t) => {
  const all = { ceilings: { conversations: 1 } };
  const short = lineFeature({ more: inShort, limits: { steps: 1 } });
  for (const [why, script, feature, question, expected] of [
    ["short", hello, short, undefined, true],
    ["to a question", hello, short, "Is it safe?", false],
    ["cut by a limit", looksTwice, short, undefined, false],
    [
      "the last that can be asked",
      hello,
      lineFeature({ more: inShort, limits: { turns: 1 } }),
      undefined,
      false,
    ],
    ["of a feature without", hello, lineFeature(), undefined, false],
  ] as const) {
    const { conversations, owner, repo, request } = world(t, [script, hello], {
      ...all,
      features: [feature],
    });
    const asked = await conversations.start(request({ question }));
    await watch(conversations, owner, asked).ended;
    const canAskMore = () => conversations.read(owner, asked.conversation).canAskMore;
    assert.equal(canAskMore(), expected, why);
    // From its file too.
    await watch(conversations, owner, await conversations.start(request())).ended;
    assert.ok(!inMemory(conversations, owner).includes(asked.conversation));
    assert.equal(canAskMore(), expected, why);
    if (expected) continue;
    const click = { start: newStart(), moreOn: asked.turn, open: async () => repo.dir };
    await assert.rejects(conversations.reply(owner, asked.conversation, click), why);
  }
});

void test("a short answer that went on past a limit is still one", async (t) => {
  const { conversations, owner, repo, request } = world(t, [looksTwice, hello, looksTwice, hello], {
    features: [lineFeature({ more: inShort, limits: { steps: 1 } })],
  });
  for (const [question, expected] of [
    [undefined, true],
    ["Is it safe?", false],
  ] as const) {
    const asked = await conversations.start(request({ question }));
    await watch(conversations, owner, asked).ended;
    const goOn = { start: newStart(), goOn: asked.turn, open: async () => repo.dir };
    const rest = await conversations.reply(owner, asked.conversation, goOn);
    await watch(conversations, owner, rest).ended;
    assert.equal(conversations.read(owner, asked.conversation).canAskMore, expected);
  }
});

void test("an answer that was whole by the time its tokens were told is not stopped", async (t) => {
  const used = { kind: "usage", inputTokens: 1000, cachedTokens: 0, outputTokens: 0 } as const;
  const answers: ToolAnswer[] = [];
  const whole: Script = async function* () {
    yield says("All of it.");
    yield used;
  };
  const talksOn: Script = async function* () {
    yield used;
    yield says("more");
  };
  const looksOn: Script = async function* ({ call }) {
    yield used;
    answers.push(await call("list_dir", { side: "after" }));
  };
  const { conversations, owner, request } = world(t, [whole, talksOn, looksOn], {
    features: [lineFeature({ limits: { tokens: 500 } })],
  });
  for (const expected of [
    ["text", "usage", "end"],
    ["usage", "error", "end"],
    ["usage", "error", "end"],
  ]) {
    const { records, ended } = watch(conversations, owner, await conversations.start(request()));
    await ended;
    assert.deepEqual(kinds(records), expected);
    assert.equal(outcomeOf(records), expected.includes("error") ? "limit" : "done");
  }
  assert.deepEqual(answers, [{ text: "This turn is over.", refused: true }]);
});

void test("an API is asked nothing more once the tokens are used, whatever tool it calls", async (t) => {
  const calls = (name: string): FakeRound => ({
    text: "Let me look.",
    calls: [{ id: "call-1", name, input: { side: "after" } }],
  });
  for (const vendor of ["anthropic", "openai"] as const) {
    const askedWith = async (rounds: FakeRound[]) => {
      const { requests, fetch } = fakeModelApi(vendor, rounds);
      const { provider: fake, ...rest } = fakeAi();
      const provider = apiProvider({
        vendor,
        name: "An API",
        model: vendor === "anthropic" ? "claude-opus-5-6" : "gpt-6.2-sol",
        effort: "medium",
        key: "sk-secret-0123456789",
        stands: () => fake.stands(),
        fetch,
      });
      const { choose, conversations, owner, repo, request } = world(t, [], {
        others: { [vendor]: { provider, ...rest } },
        features: [lineFeature({ limits: { tokens: 10 } })],
      });
      choose(by(vendor));
      const { conversation, turn } = await conversations.start(request());
      const first = watch(conversations, owner, { conversation, turn });
      await first.ended;
      const asked = [requests.length, outcomeOf(first.records)];
      if (outcomeOf(first.records) === "done") return asked;
      // What it was stopped in is whole enough to go on from: the call and what answered it.
      const goOn = { start: newStart(), goOn: turn, open: async () => repo.dir };
      const more = watch(
        conversations,
        owner,
        await conversations.reply(owner, conversation, goOn),
      );
      await more.ended;
      assert.equal(outcomeOf(more.records), "done");
      assert.equal(JSON.stringify(requests[1]?.body).split('"call-1"').length, 3);
      return asked;
    };
    const more: FakeRound[] = [{ text: "And" }, { text: "more" }];
    // Its own check a tool of purr's makes; one there is none of never gets to it.
    assert.deepEqual(await askedWith([calls("list_dir"), ...more]), [1, "limit"], vendor);
    assert.deepEqual(await askedWith([calls("no_such_tool"), ...more]), [1, "limit"], vendor);
    assert.deepEqual(await askedWith([{ text: "All of it." }, ...more]), [1, "done"], vendor);
  }
});

void test("an answer that may not go on without a window opens nothing", async (t) => {
  let shows = true;
  const looks: Script = async function* ({ call, signal }) {
    yield says("So far.");
    while (!signal.aborted) await call("list_dir", { side: "after" });
  };
  const { ai, conversations, owner, repo, request } = world(t, [looks, hello], {
    ceilings: { conversations: 1 },
    features: [lineFeature({ limits: { steps: 1 } })],
    isShown: () => shows,
  });
  const first = await conversations.start(request());
  await watch(conversations, owner, first).ended;
  const other = await conversations.start(request());
  await watch(conversations, owner, other).ended;
  shows = false;
  const goOn = { start: newStart(), goOn: first.turn, open: async () => repo.dir };
  await assert.rejects(
    async () => await conversations.reply(owner, first.conversation, goOn),
    refusal("ai-interrupted"),
  );
  assert.equal(ai.opened.length, 2);
  // Nor does it send another away for nothing.
  assert.deepEqual(inMemory(conversations, owner), [other.conversation]);
});

void test("a model that never lets go does not keep purr from quitting", async (t) => {
  // oxlint-disable-next-line require-yield -- it hears nothing
  const deaf: Script = async function* () {
    await new Promise(() => {});
  };
  const { conversations, owner, request } = world(t, [deaf], {
    ceilings: { stopMs: 10, closeMs: 10_000 },
  });
  const started = await conversations.start(request());
  const { ended } = watch(conversations, owner, started);
  conversations.stop(owner, started.conversation, started.turn);
  await ended;
  const closed = conversations.close().then(() => "closed");
  assert.equal(await Promise.race([closed, sleep(5000, "waits")]), "closed");
});

void test("a model that does not let go of a stopped answer keeps neither its place nor its conversation", async (t) => {
  const late = Promise.withResolvers<void>();
  let said = 0;
  const deafUntil = (letsGo: Promise<void>): Script =>
    async function* () {
      await letsGo;
      for (; said < 5; said += 1) yield says("Too late.");
    };
  const deaf = deafUntil(new Promise(() => {}));
  const { ai, askMore, conversations, owner, request } = world(
    t,
    [deafUntil(late.promise), hello, deaf, hello],
    {
      ceilings: { running: 1, stopMs: 30 },
    },
  );
  const started = await conversations.start(request());
  const { records, ended } = watch(conversations, owner, started);
  conversations.stop(owner, started.conversation, started.turn);
  assert.equal(conversations.read(owner, started.conversation).turns[0]?.state, "stopping");
  assert.equal(await ended, "end");
  // That it lets go after all, later, changes nothing.
  let asks = 0;
  const { answering } = ai;
  Object.defineProperty(ai, "answering", { get: () => ((asks += 1), answering) });
  late.resolve();
  await sleep(10);
  assert.equal(said, 0, "nor is it listened to");
  assert.equal(asks, 0, "nor asked which model it is");
  assert.deepEqual(records, [{ seq: 1, kind: "end", outcome: "stopped" }]);
  assert.equal(ai.closed, 1);
  assert.equal(owner.held, 0);
  const { turns } = conversations.read(owner, started.conversation);
  assert.deepEqual(
    turns.map(({ state, records: kept }) => [state, kept.length]),
    [["ended", 1]],
  );
  // It goes on with another session.
  const more = watch(conversations, owner, await askMore(started.conversation));
  await more.ended;
  assert.equal(outcomeOf(more.records), "done");
  assert.equal(ai.opened.length, 2);
  // One whose account went leaves memory as well.
  const other = await conversations.start(request());
  const cut = watch(conversations, owner, other);
  owner.standing = false;
  conversations.sweep();
  await cut.ended;
  await until(() => ai.closed === 3, "its session let go");
  assert.equal(owner.held, 0);
});

void test("an answer without a limit is still stopped by the reader, and still fits in memory", async (t) => {
  // oxlint-disable-next-line require-yield -- it only ever looks
  const endless: Script = async function* ({ call, signal }) {
    while (!signal.aborted) await call("list_dir", { side: "after" });
  };
  const chatty: Script = async function* ({ signal }) {
    while (!signal.aborted) {
      yield says("word ".repeat(20));
      await sleep(1);
    }
  };
  const { conversations, owner, repo, request } = world(
    t,
    [endless, talksUntilStopped, endless, chatty],
    {
      features: [lineFeature({ limits: { steps: 3, chars: 1000 } })],
    },
  );
  for (const [end, outcome] of [
    [
      (started: AiStarted) => conversations.stop(owner, started.conversation, started.turn),
      "stopped",
    ],
    [() => {}, "limit"],
  ] as const) {
    const first = await conversations.start(request());
    await watch(conversations, owner, first).ended;
    const more = await conversations.reply(owner, first.conversation, {
      start: newStart(),
      goOn: first.turn,
      open: async () => repo.dir,
    });
    const { records, ended } = watch(conversations, owner, more);
    end(more);
    await ended;
    assert.equal(outcomeOf(records), outcome);
    assert.ok(text(records).length <= 1000);
  }
});

void test("a conversation takes so many turns and no more", async (t) => {
  const { askMore, conversations, owner, request } = world(t, [hello], {
    features: [lineFeature({ limits: { turns: 2 } })],
  });
  const first = await conversations.start(request());
  await watch(conversations, owner, first).ended;
  const second = await askMore(first.conversation, { text: "a" });
  await watch(conversations, owner, second).ended;
  await assert.rejects(askMore(first.conversation, { text: "b" }), refusal("ai-turn-limit"));
});

void test("a provider that fails ends the turn with a message, and only its own words are shown", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { askMore, conversations, owner, request } = world(t, [
    async function* () {
      yield says("Well");
      throw new ProviderError("The key was refused.", "401");
    },
    // oxlint-disable-next-line require-yield -- fails before it says anything
    async function* () {
      throw Object.assign(new TypeError("POST failed: secret\n    at secret:12:34"), {
        code: "ECONNRESET",
      });
    },
    hello,
  ]);
  const first = await conversations.start(request());
  const failed = watch(conversations, owner, first);
  await failed.ended;
  assert.deepEqual(failed.records.slice(1), [
    { seq: 2, kind: "error", message: "The key was refused." },
    { seq: 3, kind: "end", outcome: "failed" },
  ]);
  const ask = () => askMore(first.conversation, { text: "Again" });
  const second = watch(conversations, owner, await ask());
  await second.ended;
  assert.equal(outcomeOf(second.records), "failed");
  assert.doesNotMatch(JSON.stringify(second.records), /secret|ECONNRESET/);
  // The log says what failed and where, never the error's own words: they can hold a request.
  const log = logged.mock.calls.map((call) => String(call.arguments)).join();
  assert.match(log, /TypeError ECONNRESET\n +at /);
  assert.doesNotMatch(log, /secret|refused/);
  // The conversation goes on.
  const third = watch(conversations, owner, await ask());
  await third.ended;
  assert.equal(outcomeOf(third.records), "done");
});

void test("a conversation whose revision is gone says so and ends, its transcript kept", async (t) => {
  const { askMore, conversations, owner, repo, request } = world(t, [
    async function* ({ call }) {
      yield says("Let me look.");
      // A provider that hands every tool error to its model goes on regardless.
      await call("read_file", { side: "after", path: "src/a.ts" }).catch(() => {});
      yield says("I made this up.");
    },
  ]);
  const gone = { ...repo, after: "1".repeat(40) };
  const started = await conversations.start(
    request({ prepare: async () => ({ repo: gone, title: "", description: "", find, carried }) }),
  );
  const { records, ended } = watch(conversations, owner, started);
  await ended;
  assert.equal(text(records), "Let me look.");
  assert.equal(outcomeOf(records), "failed");
  const { over, turns } = conversations.read(owner, started.conversation);
  assert.match(over ?? "", /no longer/);
  assert.equal(turns.length, 1);
  await assert.rejects(askMore(started.conversation, { text: "?" }), refusal("ai-version-gone"));
});

void test("a conversation goes with its owner: followers are cut, the model stopped, tools refused", async (t) => {
  let answer: ToolCall | undefined;
  type ToolCall = Awaited<ReturnType<Parameters<Script>[0]["call"]>>;
  const go = Promise.withResolvers<void>();
  const { ai, conversations, owner, request } = world(t, [
    async function* ({ call }) {
      yield says("Hello");
      await go.promise;
      answer = await call("read_file", { side: "after", path: "src/a.ts" });
      yield says(answer.text);
    },
  ]);
  const started = await conversations.start(request());
  const watched = watch(conversations, owner, started);
  await until(() => watched.records.length === 1, "the first words");
  assert.equal(owner.held, 1, "its owner is kept while the turn runs");
  owner.standing = false;
  // Nobody asked for anything since: the next thing the model does finds out.
  go.resolve();
  assert.equal(await watched.ended, "cut");
  await until(() => ai.closed === 1, "the model let go");
  assert.equal(answer?.refused, true);
  assert.equal(owner.held, 0);
  assert.equal(kinds(watched.records).join(), "text");
  assert.throws(
    () => conversations.read(owner, started.conversation),
    refusal("ai-conversation-gone"),
  );
  assert.deepEqual(conversations.listAll(owner).conversations, []);
});

/** A tool that answers only once `go` resolves, whatever its signal says. */
const slowTool = (go: Promise<void>, begun: () => void): Tool =>
  defineTool({
    name: "slow",
    description: "Answers late.",
    input: z.strictObject({}),
    run: async () => {
      begun();
      await go;
      return answered("the code");
    },
  });

const withSlowTool = (go: Promise<void>, begun: () => void): Feature =>
  defineFeature({
    id: "line",
    subject: z.unknown(),
    begin: () => ({ instructions: "", prompt: "?" }),
    tools: () => [slowTool(go, begun)],
    unwatched: "runs-on",
  });

/** Its one result is checked only once `go` resolves, whatever its signal says. */
const withSlowResult = (go: Promise<void>, checking: () => void): Feature =>
  defineFeature({
    id: "line",
    subject: z.unknown(),
    begin: () => ({ instructions: "", prompt: "?" }),
    results: [
      {
        type: "note",
        version: 1,
        tool: () =>
          defineTool({
            name: "note",
            description: "Saves a note.",
            input: z.strictObject({}),
            run: async () => {
              checking();
              await go;
              return { ...answered(""), data: "late" };
            },
          }),
      },
    ],
    unwatched: "runs-on",
  });

const withLongPrompt = defineFeature({
  id: "long",
  subject: z.unknown(),
  begin: () => ({ instructions: "", prompt: "?".repeat(1000) }),
  limits: { chars: 1000 },
  unwatched: "runs-on",
});

void test("a tool that finishes after its owner went, or its turn, answers nothing", async (t) => {
  for (const leaving of ["owner", "turn"]) {
    const go = Promise.withResolvers<void>();
    const begun = Promise.withResolvers<void>();
    const told = Promise.withResolvers<ToolAnswer>();
    const { conversations, owner, request } = world(
      t,
      [
        async function* ({ call }) {
          yield says("Hello");
          told.resolve(await call("slow", {}));
        },
      ],
      { features: [withSlowTool(go.promise, begun.resolve)] },
    );
    const started = await conversations.start(request());
    await begun.promise;
    if (leaving === "owner") owner.standing = false;
    else conversations.stop(owner, started.conversation, started.turn);
    go.resolve();
    assert.deepEqual(await told.promise, { text: "This turn is over.", refused: true });
  }
});

void test("a tool whose call was given up on saves nothing, and the turn goes on", async (t) => {
  const go = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  const { conversations, owner, request } = world(
    t,
    [
      async function* ({ call }) {
        const caller = new AbortController();
        const calling = call("note", {}, caller.signal);
        await checking.promise;
        caller.abort();
        go.resolve();
        await assert.rejects(calling, { name: "AbortError" });
        yield says("still here");
      },
    ],
    { features: [withSlowResult(go.promise, checking.resolve)] },
  );
  const { records, ended } = watch(conversations, owner, await conversations.start(request()));
  await ended;
  assert.deepEqual(kinds(records), ["text", "end"]);
  assert.equal(outcomeOf(records), "done");
});

void test("a result counts as saved only when the reader gets it, in the turn that made it", async (t) => {
  const go = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  const told = Promise.withResolvers<ToolAnswer>();
  const { askMore, conversations, owner, request } = world(
    t,
    [
      // Ends without waiting for the tool it called.
      async function* ({ call }) {
        void call("note", {}).then(told.resolve);
        yield says("Hello");
      },
      talksUntilStopped,
    ],
    { features: [withSlowResult(go.promise, checking.resolve)] },
  );
  const first = await conversations.start(request());
  await checking.promise;
  await watch(conversations, owner, first).ended;
  const second = await askMore(first.conversation, { text: "?" });
  const watched = watch(conversations, owner, second);
  await until(() => watched.records.length === 1, "the second answer");
  go.resolve();
  assert.deepEqual(await told.promise, { text: "This turn is over.", refused: true });
  assert.deepEqual(kinds(watched.records), ["text"]);
});

void test("nothing is said to a follower whose owner went, not even how the turn ended", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const failing of [false, true]) {
    const go = Promise.withResolvers<void>();
    const { ai, conversations, owner, request } = world(t, [
      async function* () {
        yield says("Hello");
        await go.promise;
        if (failing) throw new ProviderError("The key was refused.", "401");
      },
    ]);
    const watched = watch(conversations, owner, await conversations.start(request()));
    await until(() => watched.records.length === 1, "the first words");
    owner.standing = false;
    go.resolve();
    assert.equal(await watched.ended, "cut");
    assert.deepEqual(kinds(watched.records), ["text"]);
    await until(() => ai.closed === 1, "the model let go");
  }
});

void test("a sweep ends the conversations whose owner is gone, and only those", async (t) => {
  const { ai, conversations, owner, request } = world(t, [talksUntilStopped]);
  const other = ownerOf("octo/smoke#2");
  const [ending, staying] = [
    await conversations.start(request()),
    await conversations.start(request({ owner: other })),
  ];
  const cut = watch(conversations, owner, ending);
  watch(conversations, other, staying);
  owner.standing = false;
  conversations.sweep();
  assert.equal(await cut.ended, "cut");
  await until(() => ai.closed === 1, "the model let go");
  assert.equal(conversations.listAll(other).conversations.length, 1);
});

void test("another change's page reaches nothing of a conversation", async (t) => {
  const { conversations, owner, repo, request } = world(t, [talksUntilStopped]);
  const started = await conversations.start(request());
  const other = ownerOf("octo/smoke#2");
  const { conversation, turn } = started;
  const gone = refusal("ai-conversation-gone");
  assert.deepEqual(conversations.listAll(other).conversations, []);
  assert.throws(() => conversations.read(other, conversation), gone);
  assert.throws(() => watch(conversations, other, started), gone);
  assert.throws(() => conversations.stop(other, conversation, turn), gone);
  assert.throws(() => conversations.remove(other, conversation), gone);
  await assert.rejects(
    conversations.reply(other, conversation, {
      start: newStart(),
      text: "?",
      open: async () => repo.dir,
    }),
    gone,
  );
  assert.equal(conversations.read(owner, conversation).turns[0]?.state, "running");
  assert.throws(() => conversations.stop(owner, conversation, "nope"), gone);
});

void test("removing a conversation stops its turn and closes its model", async (t) => {
  const { ai, conversations, owner, repo, request } = world(t, [talksUntilStopped]);
  const started = await conversations.start(request());
  assert.deepEqual([...conversations.dirs()], [repo.dir]);
  const watched = watch(conversations, owner, started);
  conversations.remove(owner, started.conversation);
  assert.equal(await watched.ended, "cut");
  await until(() => ai.closed === 1, "the model let go");
  assert.deepEqual(conversations.listAll(owner).conversations, []);
  assert.deepEqual([...conversations.dirs()], []);
});

void test("the oldest idle conversation makes room; a running one never does", async (t) => {
  const { ai, askMore, conversations, owner, request } = world(
    t,
    [hello, hello, hello, talksUntilStopped],
    {
      ceilings: { conversations: 2, running: 2 },
    },
  );
  const first = await conversations.start(request());
  await watch(conversations, owner, first).ended;
  const second = await conversations.start(request());
  await watch(conversations, owner, second).ended;
  // Used again, so the other is now the oldest.
  await watch(conversations, owner, await askMore(first.conversation)).ended;
  const third = await conversations.start(request());
  assert.deepEqual(inMemory(conversations, owner), [first.conversation, third.conversation]);
  assert.equal(ai.closed, 1);
  const fourth = await conversations.start(request());
  assert.deepEqual(inMemory(conversations, owner), [third.conversation, fourth.conversation]);
  await assert.rejects(conversations.start(request()), {
    code: "ai-busy",
    message: "2 answers are in progress. Stop one or wait.",
  });
});

void test("an idle conversation goes before a running one that is older", async (t) => {
  const { conversations, owner, request } = world(t, [talksUntilStopped, hello], {
    ceilings: { conversations: 2, running: 3 },
  });
  const running = await conversations.start(request());
  const idle = await conversations.start(request());
  await watch(conversations, owner, idle).ended;
  const third = await conversations.start(request());
  assert.deepEqual(
    conversations.listAll(owner).conversations.map(({ id }) => id),
    [running, idle, third].map(({ conversation }) => conversation),
    "in the order they were used, in memory or not",
  );
  assert.deepEqual(inMemory(conversations, owner), [running.conversation, third.conversation]);
});

void test("a turn still being let go counts as running, and its clone is still read", async (t) => {
  const go = Promise.withResolvers<void>();
  const { ai, conversations, owner, repo, request } = world(
    t,
    [
      async function* () {
        yield says("Hello");
        await go.promise;
      },
      hello,
    ],
    { ceilings: { running: 1 } },
  );
  const started = await conversations.start(request());
  conversations.remove(owner, started.conversation);
  assert.deepEqual([...conversations.dirs()], [repo.dir]);
  await assert.rejects(conversations.start(request()), refusal("ai-busy"));
  go.resolve();
  await until(() => ai.closed === 1, "the model let go");
  assert.deepEqual([...conversations.dirs()], []);
  await conversations.start(request());
});

void test("text in endless little pieces, even empty ones, reaches the limit", async (t) => {
  const { conversations, owner, request } = world(
    t,
    [
      async function* ({ signal }) {
        for (let n = 0; n < 10_000 && !signal.aborted; n++) yield says("");
      },
    ],
    { ceilings: { chars: 1000 } },
  );
  const { records, ended } = watch(conversations, owner, await conversations.start(request()));
  await ended;
  assert.equal(outcomeOf(records), "limit");
  const sent = records.map((record) => `${JSON.stringify(record)}\n`).join("");
  assert.ok(sent.length < 1200, "at most the limit, and why it stopped");
});

void test("an answer makes room as it grows, and stops when there is none left to make", async (t) => {
  const more = Promise.withResolvers<void>();
  const { conversations, owner, request } = world(
    t,
    [
      async function* () {
        yield says("x".repeat(600));
      },
      async function* () {
        yield says("y".repeat(300));
        await more.promise;
        yield says("y".repeat(300));
        yield says("y".repeat(600));
      },
    ],
    { ceilings: { totalChars: 1100 + 2 * TITLED.length } },
  );
  await watch(conversations, owner, await conversations.start(request())).ended;
  const second = await conversations.start(request());
  const watched = watch(conversations, owner, second);
  await until(() => watched.records.length === 1, "the first words");
  assert.equal(inMemory(conversations, owner).length, 2);
  more.resolve();
  await watched.ended;
  assert.deepEqual(inMemory(conversations, owner), [second.conversation]);
  assert.equal(text(watched.records).length, 600);
  assert.equal(outcomeOf(watched.records), "limit");
});

/** A feature whose conversations begin with what an earlier one saved, `chars` long. */
const goesOn = (chars: number, mustBeLast = (): void => {}) => {
  const data = { note: "n".repeat(chars) };
  const record = {
    seq: 1,
    kind: "result",
    id: "carried-3",
    type: CARRIED,
    version: 1,
    data,
  } as const;
  return {
    carried: async () => ({ record, line: ["earlier"], mustBeLast }),
    feature: defineFeature({
      id: "goes-on",
      subject: z.null(),
      begin: async ({ carried: from }) => ({
        instructions: "Go on.",
        prompt: "What there is, in short.",
        carried: await from("earlier"),
      }),
      unwatched: "runs-on",
    }),
  };
};

void test("what a conversation begins with is held, and is no part of what it may add", async (t) => {
  const { carried: from, feature } = goesOn(2000);
  const options = { features: [feature], ceilings: { chars: 1000, totalChars: 4000 } };
  const { ai, conversations, dir, owner, repo, request } = world(t, [hello], options);
  const prepare = async () => ({ repo, title: "", description: "", find, carried: from });
  const asking = { feature: "goes-on", subject: null, prepare };
  const first = await conversations.start(request(asking));
  await watch(conversations, owner, first).ended;
  assert.equal(conversations.read(owner, first.conversation).turns[0]?.records[0]?.kind, "result");

  // A model that starts again is not told that it said this.
  await conversations.close();
  const later = world(t, [hello], { ...options, after: { repo, dir } });
  await watch(later.conversations, later.owner, await later.askMore(first.conversation)).ended;
  const [said, ...others] = later.ai.opened.at(-1)?.said ?? [];
  assert.deepEqual([said?.answer, others], ["Hello.", []]);
  assert.match(said?.prompt ?? "", /What there is, in short/);

  // Two of them are more than all may hold together, and one that is too big is refused.
  const second = await later.conversations.start(later.request(asking));
  await watch(later.conversations, later.owner, second).ended;
  assert.deepEqual(inMemory(later.conversations, later.owner), [second.conversation]);
  const big = goesOn(5000);
  const small = world(t, [hello], { ...options, features: [big.feature] });
  await assert.rejects(
    small.conversations.start(
      small.request({
        ...asking,
        prepare: async () => ({ ...(await prepare()), carried: big.carried }),
      }),
    ),
    refusal("ai-turn-limit"),
  );
  assert.equal(small.ai.prompts.length, 0);
  assert.equal(ai.prompts.length, 1);
});

void test("a conversation does not begin with what is not the last any more", async (t) => {
  let isLast = true;
  const { carried: from, feature } = goesOn(10, () => {
    if (!isLast) throw new AiRefusedError("ai-view-changed");
  });
  const { ai, conversations, repo, request } = world(t, [hello], { features: [feature] });
  const found = async () => {
    const answer = await from();
    // Somebody else goes on with it while this one is prepared.
    isLast = false;
    return answer;
  };
  const prepare = async () => ({ repo, title: "", description: "", find, carried: found });
  await assert.rejects(
    conversations.start(request({ feature: "goes-on", subject: null, prepare })),
    refusal("ai-view-changed"),
  );
  assert.equal(ai.prompts.length, 0);
});

void test("a question counts too: what it takes is freed before it is sent", async (t) => {
  const { ai, askMore, conversations, owner, request } = world(
    t,
    [
      async function* () {
        yield says("x".repeat(600));
      },
    ],
    { ceilings: { totalChars: 1500 } },
  );
  const first = await conversations.start(request());
  await watch(conversations, owner, first).ended;
  const second = await conversations.start(request());
  await watch(conversations, owner, second).ended;
  const reply = (length: number) => () =>
    askMore(second.conversation, { text: "?".repeat(length) });
  await assert.rejects(reply(1000), refusal("ai-turn-limit"));
  assert.equal(ai.prompts.length, 2);
  await reply(300)();
  assert.deepEqual(inMemory(conversations, owner), [second.conversation]);
});

void test("a question that leaves its answer no room is refused before it is sent", async (t) => {
  const { ai, askMore, conversations, owner, request } = world(t, [hello], {
    features: [lineFeature({ limits: { chars: 1000 } }), withLongPrompt],
  });
  const first = await conversations.start(request());
  await watch(conversations, owner, first).ended;
  // The second leaves some, but less than the smallest answer takes.
  for (const length of [1000, 990]) {
    const long = { start: newStart(), text: "?".repeat(length) };
    await assert.rejects(askMore(first.conversation, long), refusal("ai-question-too-long"));
  }
  await assert.rejects(
    conversations.start(request({ feature: "long" })),
    refusal("ai-question-too-long"),
  );
  assert.equal(ai.prompts.length, 1);
  assert.equal(ai.opened.length, 1);
  assert.equal(conversations.listAll(owner).conversations.length, 1, "nothing made room for it");
});

void test("the room a turn starts with for its answer is not given to another", async (t) => {
  const go = Promise.withResolvers<void>();
  const asking = defineFeature({
    id: "line",
    subject: z.unknown(),
    begin: () => ({ instructions: "", prompt: "?".repeat(400 - TITLED.length) }),
    unwatched: "runs-on",
  });
  const { ai, conversations, owner, request } = world(
    t,
    [
      async function* () {
        await go.promise;
        yield says("x".repeat(60));
      },
    ],
    { features: [asking], ceilings: { totalChars: 1000 } },
  );
  const both = [await conversations.start(request()), await conversations.start(request())];
  // Both rooms are taken, though nothing is said yet.
  await assert.rejects(conversations.start(request()), refusal("ai-busy"));
  assert.equal(ai.prompts.length, 2);
  const watched = both.map((started) => watch(conversations, owner, started));
  go.resolve();
  for (const { records, ended } of watched) {
    await ended;
    assert.equal(text(records).length, 60);
    assert.equal(outcomeOf(records), "done");
  }

  // A room of 100 each for two: 900 asked for leaves it for one.
  const tight = world(t, [talksUntilStopped], {
    features: [asking],
    ceilings: { totalChars: 950 },
  });
  await tight.conversations.start(tight.request());
  await assert.rejects(tight.conversations.start(tight.request()), refusal("ai-busy"));
});

void test("a turn that ended first leaves another the room it started with", async (t) => {
  const go = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  const asking = defineFeature({
    id: "line",
    subject: z.unknown(),
    begin: () => ({ instructions: "", prompt: "?".repeat(400 - TITLED.length) }),
    unwatched: "runs-on",
  });
  const answer = says("x".repeat(60));
  const { conversations, owner, request } = world(
    t,
    [
      async function* () {
        await go[0].promise;
        yield answer;
      },
      async function* () {
        await go[1].promise;
        yield answer;
      },
    ],
    { features: [asking], ceilings: { totalChars: 1000 } },
  );
  const both = [await conversations.start(request()), await conversations.start(request())];
  const [first, second] = both.map((started) => watch(conversations, owner, started));
  assert.ok(first && second);
  go[0].resolve();
  await first.ended;
  go[1].resolve();
  await second.ended;
  assert.equal(outcomeOf(second.records), "done");
  assert.equal(inMemory(conversations, owner).length, 2);
});

void test("what a session keeps besides counts too, and goes with its conversation", async (t) => {
  const { askMore, conversations, owner, request } = world(
    t,
    [
      async function* ({ keep }) {
        keep(600);
        yield says("read a lot");
      },
      async function* ({ keep }) {
        keep(600);
        yield says("dropped the first");
        keep(600);
        yield says("never shown");
      },
    ],
    { ceilings: { totalChars: 1000 } },
  );
  const first = await conversations.start(request());
  await watch(conversations, owner, first).ended;
  const second = await conversations.start(request());
  const { records, ended } = watch(conversations, owner, second);
  await ended;
  assert.equal(text(records), "dropped the first");
  assert.equal(outcomeOf(records), "limit");
  assert.deepEqual(inMemory(conversations, owner), [second.conversation]);
  await assert.rejects(askMore(second.conversation, { text: "More?" }), refusal("ai-turn-limit"));
});

void test("a tool whose end takes the turn past its limit answers nothing", async (t) => {
  let answer: ToolAnswer | undefined;
  const { conversations, owner, request } = world(
    t,
    [
      async function* ({ call }) {
        answer = await call("slow", {});
        yield says("too late");
      },
    ],
    // Room for the call's first record, not for its second.
    {
      features: [withSlowTool(Promise.resolve(), () => {})],
      ceilings: { chars: 120 + TITLED.length },
    },
  );
  const { records, ended } = watch(conversations, owner, await conversations.start(request()));
  await ended;
  assert.deepEqual(kinds(records), ["activity", "error", "end"]);
  assert.deepEqual(answer, { text: "This turn is over.", refused: true });
});

void test("conversations past the memory they may hold together make room too", async (t) => {
  const { conversations, owner, request } = world(
    t,
    [
      async function* () {
        yield says("x".repeat(600));
      },
    ],
    { ceilings: { totalChars: 1000 } },
  );
  const ids: string[] = [];
  for (let n = 0; n < 3; n++) {
    const started = await conversations.start(request());
    ids.push(started.conversation);
    await watch(conversations, owner, started).ended;
  }
  assert.deepEqual(inMemory(conversations, owner), ids.slice(2));
});

void test("closing ends every turn and waits for the models, but not forever", async (t) => {
  const { ai, conversations, owner, repo, request } = world(t, [talksUntilStopped]);
  const watched = watch(conversations, owner, await conversations.start(request()));
  const late = Promise.withResolvers<void>();
  const starting = conversations.start(
    request({
      prepare: async () => {
        await late.promise;
        return { repo, title: "", description: "", find, carried };
      },
    }),
  );
  await conversations.close();
  assert.equal(await watched.ended, "end");
  assert.equal(outcomeOf(watched.records), "stopped");
  assert.equal(ai.closed, 1);
  late.resolve();
  await assert.rejects(starting, refusal("ai-interrupted"));
  assert.equal(ai.opened.length, 1);
  await assert.rejects(conversations.start(request()), refusal("ai-interrupted"));

  // Without ceilings of its own: purr exits this long after it was asked to, done or not.
  const stuck: Script = async function* () {
    await new Promise<ProviderEvent>(() => {});
    yield says("never");
  };
  const other = world(t, [stuck]);
  await other.conversations.start(other.request());
  const asked = performance.now();
  await other.conversations.close();
  assert.ok(performance.now() - asked < SHUTDOWN_GRACE_MS);
});

void test("a tool call after its turn ended is refused", async (t) => {
  let turn: Parameters<Script>[0] | undefined;
  const { conversations, owner, request } = world(t, [
    async function* (given) {
      turn = given;
      yield says("done");
    },
  ]);
  await watch(conversations, owner, await conversations.start(request())).ended;
  const answer = await turn?.call("read_file", { side: "after", path: "src/a.ts" });
  assert.equal(answer?.refused, true);
});

void test("a call its caller gave up on fails alone; the turn goes on", async (t) => {
  const { conversations, owner, request } = world(t, [
    async function* ({ call }) {
      const gone = AbortSignal.abort();
      await assert.rejects(call("read_file", { side: "after", path: "src/a.ts" }, gone));
      yield says("still here");
    },
  ]);
  const { records, ended } = watch(conversations, owner, await conversations.start(request()));
  await ended;
  assert.deepEqual(kinds(records), ["activity", "activity", "text", "end"]);
  assert.equal(outcomeOf(records), "done");
});

void test("a turn ends once it used its tokens, those read again from a cache counting a tenth", async (t) => {
  const usage = (inputTokens: number, cachedTokens: number, outputTokens: number) =>
    ({ kind: "usage", inputTokens, cachedTokens, outputTokens }) as const;
  const { conversations, owner, request } = world(
    t,
    [
      async function* ({ signal }) {
        yield usage(1000, 900, 10);
        yield usage(9000, 8500, 10);
        yield says("Hello");
        yield usage(9900, 9000, 101);
        yield says("and more");
        await aborted(signal);
      },
    ],
    { ceilings: { tokens: 1900 } },
  );
  const { records, ended } = watch(conversations, owner, await conversations.start(request()));
  await ended;
  assert.deepEqual(kinds(records), ["usage", "usage", "text", "usage", "error", "end"]);
  assert.equal(outcomeOf(records), "limit");
});

void test("the versions an owner's conversations read are known for that owner alone", async (t) => {
  const { conversations, owner, repo, request } = world(t, [async function* () {}]);
  const known = (whose = owner) =>
    [repo.before, repo.after, "1".repeat(40)].map((rev) => conversations.versions(whose).has(rev));
  assert.deepEqual(known(), [false, false, false]);
  const { conversation } = await conversations.start(request());
  assert.deepEqual(known(), [true, true, false]);
  assert.deepEqual(known(ownerOf("octo/smoke#2")), [false, false, false]);
  conversations.remove(owner, conversation);
  assert.deepEqual(known(), [false, false, false]);
});

void test("a provider that no longer stands stops its answers, which stay to be read", async (t) => {
  const { ai, conversations, owner, request } = world(t, [talksUntilStopped], {
    ceilings: { standingMs: 20 },
  });
  const started = await conversations.start(request());
  const running = watch(conversations, owner, started);
  await until(() => running.records.length === 1, "the first words");
  ai.standing = false;
  conversations.sweep();
  assert.equal(await running.ended, "end");
  assert.equal(outcomeOf(running.records), "stopped");
  await until(() => ai.closed === 1, "its session closed");
  assert.deepEqual(inMemory(conversations, owner), []);
  assert.equal(text(conversations.read(owner, started.conversation).turns[0]!.records), "Hello");

  // Nobody has to sweep, or its model to say anything.
  ai.standing = true;
  const silent = await conversations.start(request());
  const watched = watch(conversations, owner, silent);
  ai.standing = false;
  assert.equal(await watched.ended, "end");
  await until(() => ai.closed === 2, "its session closed too");

  // One that went while the start was prepared is never asked.
  ai.standing = true;
  const asked = ai.prompts.length;
  const { prepare } = request();
  const late = request({
    prepare: async () => {
      ai.standing = false;
      return await prepare(new AbortController().signal);
    },
  });
  await assert.rejects(conversations.start(late), refusal("ai-interrupted"));
  assert.equal(ai.prompts.length, asked);
});

void test("an answer that ran to its end says which code it names", async (t) => {
  const { askMore, conversations, owner, repo, request } = world(t, [
    async function* () {
      yield says("It is in `src/a");
      yield says(".ts:3`.");
    },
    async function* ({ signal }) {
      yield says("`src/a.ts:1`");
      await aborted(signal);
    },
    async function* () {
      yield says("Nowhere: `src/b.ts:1`.");
    },
  ]);
  const started = await conversations.start(request());
  const first = watch(conversations, owner, started);
  await first.ended;
  assert.deepEqual(first.records.slice(2), [
    {
      seq: 3,
      kind: "places",
      places: [{ text: "src/a.ts:3", path: "src/a.ts", line: 3, side: "RIGHT", rev: repo.after }],
    },
    { seq: 4, kind: "end", outcome: "done" },
  ]);

  const second = await askMore(started.conversation, { text: "?" });
  const stopped = watch(conversations, owner, second);
  await until(() => stopped.records.length > 0, "the answer began");
  conversations.stop(owner, started.conversation, second.turn);
  await stopped.ended;
  assert.deepEqual(kinds(stopped.records), ["text", "end"]);

  const third = await askMore(started.conversation, { text: "?" });
  const none = watch(conversations, owner, third);
  await none.ended;
  assert.deepEqual(kinds(none.records), ["text", "end"]);
});

void test("an answer stays whole when the code it names cannot be looked up", async (t) => {
  const { conversations, owner, repo, request } = world(t, [
    async function* () {
      yield says("`src/a.ts:1`");
    },
  ]);
  const lost = { ...repo, after: "1".repeat(40) };
  const logged = t.mock.method(console, "error", () => {});
  const started = await conversations.start(
    request({ prepare: async () => ({ repo: lost, title: "", description: "", find, carried }) }),
  );
  const { records, ended } = watch(conversations, owner, started);
  await ended;
  assert.deepEqual(kinds(records), ["text", "end"]);
  assert.equal(outcomeOf(records), "done");
  assert.equal(logged.mock.callCount(), 1);
});

void test("looking up the code an answer names neither cuts the answer nor holds it up", async (t) => {
  const answer = "`src/a.ts:1` ".repeat(3);
  const script: Script = async function* () {
    yield says(answer);
  };
  // Room for the answer and its end, and not for the places.
  const small = world(t, [script], { ceilings: { chars: 150 + TITLED.length } });
  const first = await small.conversations.start(small.request());
  const cramped = watch(small.conversations, small.owner, first);
  await cramped.ended;
  assert.deepEqual(kinds(cramped.records), ["text", "end"]);
  assert.equal(outcomeOf(cramped.records), "done");

  const hurried = world(t, [script], { ceilings: { placesMs: 0 } });
  const second = await hurried.conversations.start(hurried.request());
  const cut = watch(hurried.conversations, hurried.owner, second);
  await cut.ended;
  assert.equal(outcomeOf(cut.records), "done");
});

void test("a whole answer is not cut by its time limit while the code it names is looked for", async (t) => {
  const { conversations, owner, repo, request } = world(
    t,
    [
      async function* () {
        yield says("`src/a.ts:1`");
      },
    ],
    { ceilings: { ms: 40 } },
  );
  // Slow to be read, as in a large repository.
  let reads = 0;
  const slow = {
    ...repo,
    get dir() {
      reads += 1;
      for (const end = Date.now() + 60; Date.now() < end;);
      return repo.dir;
    },
  };
  const started = await conversations.start(
    request({ prepare: async () => ({ repo: slow, title: "", description: "", find, carried }) }),
  );
  const { records, ended } = watch(conversations, owner, started);
  await ended;
  assert.ok(reads > 0);
  assert.deepEqual(kinds(records), ["text", "places", "end"]);
  assert.equal(outcomeOf(records), "done");
});

void test("deleting all an account asked in a change leaves other changes and other accounts", async (t) => {
  const { ai, askMore, conversations, files, owner, request } = world(t, [
    hello,
    hello,
    hello,
    talksUntilStopped,
  ]);
  const others = [ownerOf("octo/smoke#2"), ownerOf(owner.saved.change, "U_hubot")];
  const idle = await conversations.start(request());
  await watch(conversations, owner, idle).ended;
  for (const other of others) {
    await watch(conversations, other, await conversations.start(request({ owner: other }))).ended;
  }
  const running = await conversations.start(request());
  const { ended } = watch(conversations, owner, running);
  const hanging = askMore(idle.conversation, { open: () => new Promise<never>(() => {}) });
  const refused = assert.rejects(hanging, refusal("ai-interrupted"));
  conversations.removeAll(owner);
  await refused;
  assert.equal(await ended, "cut");
  await until(() => ai.closed === 2, "both models let go");
  assert.deepEqual(conversations.listAll(owner).conversations, []);
  assert.deepEqual(files.list(owner.saved), []);
  for (const other of others) assert.equal(conversations.listAll(other).conversations.length, 1);
});

void test("deleting what was asked of one kind ends what is prepared of it, and of no other", async (t) => {
  const { conversations, owner, repo, request } = world(t, [hello, hello, hello, hello]);
  const there = await conversations.start(request());
  await watch(conversations, owner, there).ended;
  const held = (scope: string | null, whose = owner) => {
    const opening = Promise.withResolvers<string>();
    const asked = request({ owner: whose, open: () => opening.promise });
    const started = conversations.start({ ...asked, view: { ...asked.view, scope } });
    return { open: () => opening.resolve(repo.dir), started };
  };
  const [mine, elsewhere, others] = [
    held(null),
    held("a".repeat(40)),
    held(null, ownerOf(owner.saved.change, "U_hubot")),
  ];
  const { feature } = request();
  conversations.removeAll(owner, (one) => one.feature !== feature);
  assert.equal(conversations.listAll(owner).conversations.length, 1, "not what was asked to go");
  const refused = assert.rejects(mine.started, refusal("ai-interrupted"));
  conversations.removeAll(owner, (one) => one.feature === feature && one.scope === null);
  await refused;
  assert.deepEqual(conversations.listAll(owner).conversations, []);
  for (const { open, started } of [elsewhere, others]) {
    open();
    assert.ok((await started).conversation);
  }
});

void test("what is prepared is of the scope that was found for it, once it was", async (t) => {
  const found = Promise.withResolvers<void>();
  const opening = Promise.withResolvers<void>();
  const slow = defineFeature({
    id: "slow",
    subject: z.null(),
    begin: async () => {
      found.resolve();
      await opening.promise;
      return { instructions: "Say hello.", prompt: "Hello?" };
    },
    unwatched: "runs-on",
  });
  const { conversations, owner, repo, request } = world(t, [hello], { features: [slow] });
  const prepare = async () => ({ repo, title: "", description: "", find, carried, scope: "full" });
  const asked = request({ feature: "slow", subject: null, prepare });
  const started = conversations.start({ ...asked, view: { ...asked.view, scope: "short" } });
  await found.promise;
  const seen: (string | null)[] = [];
  conversations.removeAll(owner, ({ scope }) => {
    seen.push(scope);
    return false;
  });
  assert.deepEqual(seen, ["full"]);
  opening.resolve();
  assert.equal(conversations.read(owner, (await started).conversation).scope, "full");
});

void test("a question is not asked in a conversation another one went on with meanwhile", async (t) => {
  const { ai, askMore, conversations, owner, request } = world(t, [hello, hello]);
  const first = await conversations.start(request());
  await watch(conversations, owner, first).ended;
  let looks = 0;
  const mustBeLast = () => {
    looks += 1;
    // It still was as the question was prepared, and is not as it is to be asked.
    if (looks === 2) throw new AiRefusedError("ai-view-changed");
  };
  await assert.rejects(askMore(first.conversation, { mustBeLast }), refusal("ai-view-changed"));
  assert.equal(ai.prompts.length, 1);
  assert.equal(conversations.read(owner, first.conversation).turns.length, 1);
});

void test("a change something is asked in is not set down; idle, it leaves memory saved", async (t) => {
  const { askMore, conversations, dir, owner, repo, request } = world(t, [
    hello,
    talksUntilStopped,
  ]);
  const { change } = owner.saved;
  const { conversation, turn } = await conversations.start(request());
  await watch(conversations, owner, { conversation, turn }).ended;
  const opening = Promise.withResolvers<string>();
  const asking = askMore(conversation, { open: () => opening.promise });
  assert.equal(conversations.setDown(change), false, "a question is prepared");
  opening.resolve(repo.dir);
  const reply = await asking;
  assert.equal(conversations.setDown(change), false, "one is being answered");
  assert.equal(conversations.setDown("octo/smoke#2"), true);
  const { ended } = watch(conversations, owner, reply);
  conversations.stop(owner, conversation, reply.turn);
  await ended;
  assert.equal(conversations.setDown(change), true);
  assert.deepEqual(inMemory(conversations, owner), []);
  const again = world(t, [hello], { after: { repo, dir } });
  assert.equal(again.conversations.read(owner, conversation).turns.length, 2);
});

void test("closing a change lets its idle models go too, and none of another", async (t) => {
  const { ai, conversations, owner, request } = world(t, [hello]);
  const other = ownerOf("octo/smoke#2");
  for (const one of [owner, other]) {
    await watch(conversations, one, await conversations.start(request({ owner: one }))).ended;
  }
  conversations.closed(owner.saved.change);
  await until(() => ai.closed === 1, "its model let go");
  assert.deepEqual(inMemory(conversations, owner), []);
  assert.equal(conversations.listAll(owner).conversations.length, 1);
  assert.equal(inMemory(conversations, other).length, 1);
});
