// Conversations that outlive the purr they were had in. A second engine on the same folder is purr
// started again; a copy of the folder is what one that was killed left.
import assert from "node:assert/strict";
import { chmodSync, cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { AiProviderId, AiStarted } from "@purr/api-types";

import type { FollowUpRequest, StartRequest } from "../src/ai/conversations.ts";
import { ProviderError, type ProviderEvent } from "../src/ai/providers/provider.ts";
import { tryLock } from "../src/prLock.ts";
import type { SavedConversations } from "../src/ai/saved.ts";
import {
  FIRST,
  by,
  hello,
  inMemory,
  newStart,
  outcomeOf,
  ownerOf,
  refusal,
  talksUntilStopped,
  text,
  until,
  watch,
  world,
  find,
} from "./helpers/aiWorld.ts";
import { aborted, fakeAi, lineFeature, says, type FakeAi, type Script } from "./helpers/fakeAi.ts";
import { tmpDir } from "./helpers/tmp.ts";

type World = ReturnType<typeof world>;

/** What a purr that was killed now would leave behind. */
const killed = (t: TestContext, { repo, dir }: World) => {
  const copy = tmpDir(t, "purr-ai-killed-");
  cpSync(dir, copy, { recursive: true });
  return { repo, dir: copy };
};

/** A conversation whose first answer is over, in a purr that then quit. */
const quit = async (t: TestContext, options: Parameters<typeof world>[2] = {}) => {
  const first = world(t, [hello], options);
  const start = first.request();
  const started = await first.conversations.start(start);
  await watch(first.conversations, first.owner, started).ended;
  await first.conversations.close();
  return { ...first, start, started };
};

const turnsOf = ({ conversations, owner }: World, { conversation }: AiStarted) =>
  conversations
    .read(owner, conversation)
    .turns.map(({ question, state, records }) => [question, state, text(records)]);

void test("after a restart the questions are there, with their answers, and can be followed up", async (t) => {
  const before = await quit(t);
  const now = world(t, [hello], { after: before });
  const { ai, askMore, conversations, owner } = now;
  const { conversation } = before.started;
  const [listed, ...others] = conversations.listAll(owner).conversations;
  assert.equal(others.length, 0);
  assert.equal(listed?.id, conversation);
  assert.deepEqual([listed.running, listed.over, listed.last], [null, null, "done"]);
  const read = conversations.read(owner, conversation);
  assert.deepEqual(turnsOf(now, before.started), [[null, "ended", "Hello."]]);
  assert.deepEqual(read.subject, { path: "src/a.ts", line: 2 });
  assert.equal(read.turns[0]?.lastSeq, 3);
  assert.equal(ai.opened.length, 0, "reading starts no model");
  // Followed, it would have to be in memory: the page read how it ended.
  assert.throws(() => watch(conversations, owner, before.started), refusal("ai-conversation-gone"));

  const second = await askMore(conversation, { text: "And?" });
  assert.equal(second.conversation, conversation);
  await watch(conversations, owner, second).ended;
  assert.deepEqual(ai.prompts, ["And?"]);
  assert.match(ai.opened[0]?.instructions ?? "", /^Explain code in "Two is 2"\./);
  assert.deepEqual(ai.opened[0]?.said, [{ prompt: FIRST, answer: "Hello." }]);
  assert.deepEqual(turnsOf(now, second), [
    [null, "ended", "Hello."],
    ["And?", "ended", "Hello."],
  ]);
  // In memory by now, it is not opened again.
  await askMore(conversation);
  assert.equal(ai.opened.length, 1);
});

void test("an answer purr was killed in is cut off, with what was saved", async (t) => {
  const first = world(t, [talksUntilStopped], { ceilings: { savingMs: 5 } });
  const started = await first.conversations.start(first.request());
  const saved = () => first.files.read(first.owner.saved, started.conversation)?.turns[0]?.records;
  await until(() => text(saved() ?? []) === "Hello", "its first words saved");
  const now = world(t, [hello], { after: killed(t, first) });
  const { ai, conversations, owner, askMore } = now;
  assert.deepEqual(turnsOf(now, started), [[null, "ended", "Hello"]]);
  const [listed] = conversations.listAll(owner).conversations;
  assert.deepEqual([listed?.last, listed?.running], ["cut", null]);
  assert.equal(outcomeOf(conversations.read(owner, started.conversation).turns[0]!.records), "cut");
  assert.equal(ai.prompts.length, 0, "nothing is asked again by itself");
  await askMore(started.conversation);
  assert.deepEqual(ai.opened[0]?.said, [{ prompt: FIRST, answer: "Hello" }]);
});

void test("a running answer is saved now and then, and only when something was added", async (t) => {
  const more = Promise.withResolvers<void>();
  let writes = 0;
  const { conversations, owner, request } = world(
    t,
    [
      async function* ({ signal }) {
        yield says("a");
        yield says("b");
        yield says("c");
        await more.promise;
        yield says("d");
        await aborted(signal);
      },
    ],
    {
      ceilings: { savingMs: 30 },
      saved: (files) => ({
        ...files,
        write: (...given) => {
          writes += 1;
          files.write(...given);
        },
      }),
    },
  );
  const started = await conversations.start(request());
  assert.equal(writes, 1, "before it is asked");
  await sleep(150);
  assert.equal(writes, 2, "three pieces at once, then nothing");
  more.resolve();
  await until(() => writes === 3, "saved again");
  const { ended } = watch(conversations, owner, started);
  conversations.stop(owner, started.conversation, started.turn);
  await ended;
  assert.equal(writes, 4, "as it ends");
});

/** A store on a disk that is full while `isFull`. */
const onDisk = (): {
  isFull: boolean;
  saved: (files: SavedConversations) => SavedConversations;
} => {
  const disk = {
    isFull: false,
    saved: (files: SavedConversations): SavedConversations => ({
      ...files,
      write: (...given) => {
        if (disk.isFull) throw Object.assign(new Error("secret"), { code: "ENOSPC" });
        files.write(...given);
      },
    }),
  };
  return disk;
};

void test("a disk that takes nothing does not end an answer, and is logged once", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const more = Promise.withResolvers<void>();
  const disk = onDisk();
  const { askMore, conversations, files, owner, request } = world(
    t,
    [
      async function* () {
        yield says("a");
        await more.promise;
        yield says("b");
      },
      hello,
    ],
    { saved: disk.saved, ceilings: { savingMs: 10 } },
  );
  const started = await conversations.start(request());
  const { records, ended } = watch(conversations, owner, started);
  disk.isFull = true;
  await until(() => logged.mock.callCount() > 0, "a save that failed");
  more.resolve();
  await ended;
  assert.equal(outcomeOf(records), "done");
  assert.equal(logged.mock.callCount(), 1);
  assert.doesNotMatch(String(logged.mock.calls[0]?.arguments), /secret/);
  disk.isFull = false;
  await watch(conversations, owner, await askMore(started.conversation)).ended;
  assert.equal(files.read(owner.saved, started.conversation)?.turns.length, 2);
});

void test("what cannot be saved is not asked: it could be paid for again after a restart", async (t) => {
  t.mock.method(console, "error", () => {});
  const before = await quit(t);
  const { conversation } = before.started;
  const disk = onDisk();
  const { ai, askMore, conversations, files, owner, request } = world(t, [hello, hello, hello], {
    after: before,
    saved: disk.saved,
  });
  const refused = refusal("ai-not-saved");
  disk.isFull = true;
  const start = request();
  await assert.rejects(conversations.start(start), refused);
  // A follow-up of one that is in no memory, and then of one that is.
  const reply = { start: newStart(), text: "And?" };
  await assert.rejects(askMore(conversation, reply), refused);
  assert.equal(conversations.listAll(owner).conversations.length, 1);
  assert.equal(conversations.read(owner, conversation).turns.length, 1);
  await until(() => ai.closed === 2, "both models let go");
  disk.isFull = false;
  const followUp = await askMore(conversation, reply);
  await watch(conversations, owner, followUp).ended;
  assert.equal(ai.prompts.length, 1);
  const { usedAt } = conversations.read(owner, conversation);
  disk.isFull = true;
  const another = { start: newStart(), text: "Still?" };
  await assert.rejects(askMore(conversation, another), refused);
  const { turns, ...now } = conversations.read(owner, conversation);
  assert.deepEqual([turns.length, now.last, now.usedAt], [2, "done", usedAt]);
  assert.equal(ai.prompts.length, 1);
  // The same ids ask once there is room.
  disk.isFull = false;
  await watch(conversations, owner, await askMore(conversation, another)).ended;
  assert.equal(files.read(owner.saved, conversation)?.turns.length, 3);
  await watch(conversations, owner, await conversations.start(start)).ended;
  assert.equal(ai.prompts.length, 3);
});

void test("a click that joins a question is not taken when that cannot be saved", async (t) => {
  t.mock.method(console, "error", () => {});
  const disk = onDisk();
  const first = world(t, [talksUntilStopped], { saved: disk.saved });
  const { ai, conversations, request } = first;
  const asked = request();
  const started = await conversations.start(asked);
  const click = request({ view: asked.view });
  disk.isFull = true;
  await assert.rejects(conversations.start(click), refusal("ai-not-saved"));
  disk.isFull = false;
  assert.deepEqual(await conversations.start(click), started);
  assert.equal(ai.prompts.length, 1);
  // It is known by that id also when purr is killed now.
  const later = world(t, [hello], { after: killed(t, first) });
  assert.deepEqual(await later.conversations.start(click), started);
});

void test("a start whose conversation does not open for a while is not told that it is gone", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  t.mock.method(console, "error", () => {});
  const { ai, conversations, dir, owner, request } = world(t, [hello, hello], {
    ceilings: { conversations: 1 },
  });
  const asked = request();
  const started = await conversations.start(asked);
  await watch(conversations, owner, started).ended;
  // It leaves memory for another, and its head is not written yet.
  await watch(conversations, owner, await conversations.start(request())).ended;
  assert.deepEqual(inMemory(conversations, owner).includes(started.conversation), false);
  const paths = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => path.includes(started.conversation))
    .map((path) => join(dir, path));
  const file = paths.find((path) => !path.endsWith(".head.json"))!;
  rmSync(paths.find((path) => path.endsWith(".head.json"))!);
  chmodSync(file, 0);
  await assert.rejects(conversations.start(asked), /could not read a saved/);
  chmodSync(file, 0o600);
  const content = readFileSync(file, "utf8");
  writeFileSync(file, "damaged");
  await assert.rejects(conversations.start(asked), /could not read a saved/);
  writeFileSync(file, content);
  assert.deepEqual(await conversations.start(asked), started);
  assert.equal(ai.prompts.length, 2);
  conversations.remove(owner, started.conversation);
  await assert.rejects(conversations.start(asked), refusal("ai-conversation-gone"));
});

void test("a start sent again while its change is let go is not told that it is gone", async (t) => {
  const { ai, conversations, owner, repo, request } = world(t, [hello, hello], {
    ceilings: { conversations: 1, standingMs: 5 },
  });
  const asked = request();
  const started = await conversations.start(asked);
  await watch(conversations, owner, started).ended;
  await watch(conversations, owner, await conversations.start(request())).ended;
  assert.ok(!inMemory(conversations, owner).includes(started.conversation));
  const interrupted = refusal("ai-interrupted");
  const hanging = { ...asked, open: () => new Promise<never>(() => {}) };
  // The change goes to another purr, or is closed.
  let refused = assert.rejects(conversations.start(hanging), interrupted);
  await sleep(5);
  conversations.releasing(owner.saved.change);
  await refused;
  // Its binding is over while it opens, whatever that says of it, or was before.
  refused = assert.rejects(conversations.start(hanging), interrupted);
  await sleep(5);
  owner.standing = false;
  await refused;
  await assert.rejects(conversations.start(asked), interrupted);
  owner.standing = true;
  const lapses = async () => {
    owner.standing = false;
    return repo.dir;
  };
  const reply = { start: newStart(), text: "And?", open: lapses };
  await assert.rejects(conversations.reply(owner, started.conversation, reply), interrupted);
  await assert.rejects(conversations.reply(owner, started.conversation, reply), interrupted);
  owner.standing = true;
  assert.deepEqual(await conversations.start(asked), started);
  assert.equal(ai.prompts.length, 2);
});

void test("an answer that reached a limit goes on from its file too", async (t) => {
  const endless: Script = async function* ({ call, signal }) {
    yield says("So far.");
    while (!signal.aborted) await call("list_dir", { side: "after" });
  };
  const { ai, conversations, owner, repo, request } = world(t, [endless, hello, hello], {
    ceilings: { conversations: 1 },
    features: [lineFeature({ limits: { steps: 1 } })],
  });
  const { conversation, turn } = await conversations.start(request());
  await watch(conversations, owner, { conversation, turn }).ended;
  await watch(conversations, owner, await conversations.start(request())).ended;
  assert.ok(!inMemory(conversations, owner).includes(conversation));
  const goOn = { start: newStart(), goOn: turn, open: async () => repo.dir };
  const more = await conversations.reply(owner, conversation, goOn);
  const { records, ended } = watch(conversations, owner, more);
  await ended;
  assert.equal(outcomeOf(records), "done");
  // The new session is told what was said before.
  assert.equal(ai.opened.at(-1)?.said?.[0]?.answer, "So far.");
});

void test("a follow-up of a damaged conversation is not told that it is gone", async (t) => {
  t.mock.method(console, "error", () => {});
  const before = await quit(t);
  const { askMore, dir } = world(t, [hello], { after: before });
  const { conversation } = before.started;
  const name = readdirSync(dir, { recursive: true, encoding: "utf8" }).find((path) =>
    path.endsWith(`${conversation}.json`),
  );
  writeFileSync(join(dir, name!), "damaged");
  await assert.rejects(askMore(conversation), /could not read a saved/);
});

void test("of all that are deleted, one that cannot be keeps none of the others", async (t) => {
  let stuck = "";
  let isOnce = false;
  const { ai, conversations, files, owner, request } = world(
    t,
    [talksUntilStopped, talksUntilStopped],
    {
      saved: (kept) => {
        const remove: SavedConversations["remove"] = (by_, id) => {
          if (id === stuck) {
            if (isOnce) stuck = "";
            throw new Error("in use");
          }
          kept.remove(by_, id);
        };
        return {
          ...kept,
          remove,
          removeAll: (whose, but) => {
            for (const { id } of kept.list(whose)) if (!but?.has(id)) remove(whose, id);
          },
        };
      },
    },
  );
  const first = await conversations.start(request());
  const second = await conversations.start(request());
  stuck = first.conversation;
  assert.throws(() => conversations.removeAll(owner), /in use/);
  await until(() => ai.closed === 1, "the model of the one that went");
  await sleep(5);
  const left = [first.conversation];
  assert.deepEqual(
    files.list(owner.saved).map(({ id }) => id),
    left,
  );
  assert.deepEqual(
    conversations.listAll(owner).conversations.map(({ id }) => id),
    left,
  );
  assert.notEqual(second.conversation, stuck);
  // Nor is it deleted behind the back of its answer when it can be a moment later.
  isOnce = true;
  assert.throws(() => conversations.removeAll(owner), /in use/);
  assert.equal(stuck, "");
  assert.ok(files.read(owner.saved, first.conversation));
  assert.equal(conversations.read(owner, first.conversation).turns[0]?.state, "running");
  conversations.removeAll(owner);
  assert.deepEqual(files.list(owner.saved), []);
});

void test("another command answers the next question, told what was said to the one before", async (t) => {
  const first = world(t, [hello, talksUntilStopped]);
  const { ai, askMore, conversations, owner, request } = first;
  const { conversation } = await conversations.start(request());
  await until(() => conversations.listAll(owner).conversations[0]?.last === "done", "its answer");
  const running = await askMore(conversation, { text: "And?" });
  const { records, ended } = watch(conversations, owner, running);
  await until(() => records.length === 1, "the first words");
  // The one that answers from now on stands; what ran before does not.
  const old = ai.provider;
  let isOld = true;
  ai.provider = { ...old, stands: () => ai.standing };
  Object.assign(old, { stands: () => isOld });
  isOld = false;
  conversations.sweep();
  assert.equal(await ended, "end");
  assert.equal(outcomeOf(records), "stopped");
  await askMore(conversation, { text: "Still?" });
  assert.equal(ai.opened.length, 2);
  assert.deepEqual(ai.opened[1]?.said, [
    { prompt: FIRST, answer: "Hello." },
    { prompt: "And?", answer: "Hello" },
  ]);
  assert.equal(ai.prompts.at(-1), "Still?");
});

void test("a removed key keeps its conversations, which go on once there is one again", async (t) => {
  const before = await quit(t);
  let problem: string | null = "No API key is saved for Fake.";
  const { ai, askMore, conversations, owner } = world(t, [hello], {
    after: before,
    whyNot: (provider) => (provider === "custom" ? problem : null),
  });
  const { conversation } = before.started;
  assert.equal(conversations.listAll(owner).conversations[0]?.over, problem);
  assert.equal(conversations.read(owner, conversation).turns.length, 1);
  await assert.rejects(askMore(conversation), (error: unknown) => {
    assert.ok(refusal("ai-conversation-over")(error));
    assert.ok(error instanceof Error);
    assert.equal(error.message, problem);
    return true;
  });
  assert.equal(ai.opened.length, 0);
  problem = null;
  assert.equal(conversations.listAll(owner).conversations[0]?.over, null);
  await askMore(conversation);
  assert.equal(ai.prompts.length, 1);
});

void test("an answerer this purr does not know can be read, and not asked", async (t) => {
  const before = await quit(t);
  const { conversation } = before.started;
  const file = before.files.read(before.owner.saved, conversation);
  assert.ok(file);
  before.files.write(before.owner.saved, {
    ...file,
    answerer: { ...file.answerer, provider: "later" },
  });
  const { askMore, conversations, owner } = world(t, [hello], { after: before });
  assert.equal(conversations.read(owner, conversation).turns.length, 1);
  await assert.rejects(askMore(conversation), refusal("ai-not-set-up"));
});

void test("a model that is gone for good ends the conversation, also after a restart", async (t) => {
  t.mock.method(console, "error", () => {});
  const first = world(t, [
    // oxlint-disable-next-line require-yield -- it fails before it says anything
    async function* () {
      throw new ProviderError("Fake no longer has the model Large.", "no-model");
    },
  ]);
  const started = await first.conversations.start(first.request());
  await watch(first.conversations, first.owner, started).ended;
  await assert.rejects(first.askMore(started.conversation), refusal("ai-conversation-over"));
  await first.conversations.close();
  const { askMore, conversations, owner } = world(t, [hello], { after: first });
  assert.match(
    conversations.listAll(owner).conversations[0]?.over ?? "",
    /no longer has the model/,
  );
  await assert.rejects(askMore(started.conversation), refusal("ai-conversation-over"));
});

void test("another account sees none of them, and they are there when the first is back", async (t) => {
  const { askMore, conversations, owner, repo, request } = world(t, [talksUntilStopped]);
  const started = await conversations.start(request());
  const { records, ended } = watch(conversations, owner, started);
  await until(() => records.length === 1, "the first words");
  const other = ownerOf(owner.saved.change, "U_hubot");
  owner.standing = false;
  conversations.sweep();
  assert.equal(await ended, "cut");
  const { conversation } = started;
  const gone = refusal("ai-conversation-gone");
  assert.deepEqual(conversations.listAll(other).conversations, []);
  assert.throws(() => conversations.read(other, conversation), gone);
  assert.throws(() => conversations.remove(other, conversation), gone);
  assert.throws(() => conversations.seen(other, conversation, started.turn), gone);
  const open = async () => repo.dir;
  await assert.rejects(
    conversations.reply(other, conversation, { start: newStart(), text: "?", open }),
    gone,
  );
  // Nor does the first, through a binding that is over.
  assert.deepEqual(conversations.listAll(owner).conversations, []);
  assert.throws(() => conversations.read(owner, conversation), gone);
  await assert.rejects(askMore(conversation), refusal("ai-interrupted"));

  const back = ownerOf(owner.saved.change);
  await until(() => conversations.listAll(back).conversations[0]?.last === "stopped", "it stopped");
  assert.equal(text(conversations.read(back, conversation).turns[0]!.records), "Hello");
  const more = { start: newStart(), text: "?", open };
  assert.equal((await conversations.reply(back, conversation, more)).conversation, conversation);
});

void test("a start sent again after a restart is the same turn, a second click's too", async (t) => {
  const first = world(t, [talksUntilStopped]);
  const asked = first.request();
  const { view } = asked;
  const started = await first.conversations.start(asked);
  const clicks = Array.from({ length: 21 }, () => first.request({ view }));
  for (const click of clicks) assert.deepEqual(await first.conversations.start(click), started);
  // Killed as soon as the last was answered.
  const { ai, conversations, repo } = world(t, [hello], { after: killed(t, first) });
  let opened = 0;
  const again = async (one: StartRequest) =>
    await conversations.start({
      ...one,
      open: async () => {
        opened += 1;
        return repo.dir;
      },
      prepare: () => Promise.reject(new Error("prepared again")),
    });
  for (const one of [asked, clicks[0]!, clicks[19]!]) assert.deepEqual(await again(one), started);
  assert.equal(opened, 3, "its files are read once the change is open here");
  assert.equal(ai.prompts.length, 0);
  await assert.rejects(
    again({ ...asked, subject: { path: "src/a.ts", line: 1 } }),
    refusal("ai-start-reused"),
  );
  // Only so many are kept with it.
  await assert.rejects(again(clicks[20]!), /prepared again/);
});

void test("a start sent again after a restart is not the same question asked since", async (t) => {
  const before = await quit(t);
  const { ai, conversations, owner, repo, files } = world(t, [talksUntilStopped], {
    after: before,
  });
  const again = { ...before.start, start: newStart() };
  const since = await conversations.start(again);
  assert.notEqual(since.conversation, before.started.conversation);
  assert.deepEqual(await conversations.start(before.start), before.started);
  assert.deepEqual(files.read(owner.saved, since.conversation)?.turns[0]?.starts, [again.start]);
  conversations.stop(owner, since.conversation, since.turn);

  // Nor does the question wait for one that is only being looked for.
  const now = world(t, [talksUntilStopped], { after: killed(t, before) });
  const looking = Promise.withResolvers<string>();
  const first = now.conversations.start({ ...before.start, open: () => looking.promise });
  const asked = await now.conversations.start({ ...again, start: newStart() });
  assert.notEqual(asked.conversation, before.started.conversation);
  looking.resolve(repo.dir);
  assert.deepEqual(await first, before.started);
  assert.deepEqual([ai.prompts.length, now.ai.prompts.length], [1, 1]);
});

void test("two clicks that open the change together ask once", async (t) => {
  const { ai, conversations, repo, request } = world(t, [talksUntilStopped]);
  const opening = Promise.withResolvers<string>();
  const asked = request({ open: () => opening.promise });
  const both = [asked, { ...asked, start: newStart() }].map((one) => conversations.start(one));
  opening.resolve(repo.dir);
  const [one, other] = await Promise.all(both);
  assert.deepEqual(one, other);
  assert.equal(ai.prompts.length, 1);
});

void test("a question that may have been paid for is not asked again when its file does not open", async (t) => {
  const before = await quit(t);
  const { ai, askMore, conversations, dir } = world(t, [hello], { after: before });
  t.mock.method(console, "error", () => {});
  const { conversation } = before.started;
  const name = readdirSync(dir, { recursive: true, encoding: "utf8" }).find((path) =>
    path.endsWith(`${conversation}.json`),
  );
  const file = join(dir, name ?? assert.fail("it was not saved"));
  chmodSync(file, 0);
  await assert.rejects(conversations.start(before.start), /could not read/);
  await assert.rejects(askMore(conversation), /could not read/);
  assert.equal(ai.prompts.length, 0);
  chmodSync(file, 0o600);
  assert.deepEqual(await conversations.start(before.start), before.started);
});

void test("a change keeps only so many, but each that is answered or being asked more", async (t) => {
  const now = world(t, [talksUntilStopped, hello], { perChange: 3 });
  const { askMore, conversations, files, owner, repo, request } = now;
  const saved = () => files.list(owner.saved).map(({ id }) => id);
  const ask = async (): Promise<string> => {
    const started = await conversations.start(request());
    await watch(conversations, owner, started).ended;
    return started.conversation;
  };
  const running = await conversations.start(request());
  const asked = await ask();
  const opening = Promise.withResolvers<string>();
  const more = askMore(asked, { open: () => opening.promise });
  const others = [await ask(), await ask(), await ask()];
  assert.deepEqual(saved(), [running.conversation, asked, others[2]]);
  assert.deepEqual(inMemory(conversations, owner), saved(), "what went is not in memory either");
  opening.resolve(repo.dir);
  await watch(conversations, owner, await more).ended;
  conversations.stop(owner, running.conversation, running.turn);
  // The one used longest ago by now, whatever the files say of it: it was only looked at again.
  await until(() => conversations.listAll(owner).conversations[0]?.running === null, "it stopped");
  await conversations.start(request());
  assert.equal(saved().length, 3);
  assert.ok(!saved().includes(running.conversation));
  await conversations.close();
  assert.equal(saved().length, 3, "nothing comes back");
});

void test("one that was only shown again counts as used when the oldest goes", async (t) => {
  const { conversations, files, owner, request } = world(t, [hello], { perChange: 2 });
  const asked = [request(), request(), request()];
  const ids: string[] = [];
  for (const one of asked) {
    // The first is in memory, where alone it is known to be used again.
    if (ids.length === 2) await conversations.start(asked[0]!);
    const started = await conversations.start(one);
    await watch(conversations, owner, started).ended;
    ids.push(started.conversation);
  }
  assert.deepEqual(
    files.list(owner.saved).map(({ id }) => id),
    [ids[0], ids[2]],
  );
});

void test("a conversation that is asked more while all are deleted stays, whole", async (t) => {
  const before = await quit(t);
  const now = world(t, [hello], { after: before });
  const { askMore, conversations, dir, repo } = now;
  const { conversation } = before.started;
  // The deletion has begun, and waits.
  const lock = await tryLock(join(dir, "marks.lock"));
  assert.ok(lock);
  const deleting = conversations.removeEverything();
  await sleep(20);
  const opening = Promise.withResolvers<string>();
  const more = askMore(conversation, { open: () => opening.promise });
  lock.close();
  assert.deepEqual(await deleting, { left: 1, unread: 0 });
  opening.resolve(repo.dir);
  await watch(conversations, now.owner, await more).ended;
  assert.equal(turnsOf(now, before.started).length, 2);
  assert.deepEqual(await conversations.removeEverything(), { left: 0, unread: 0 });
  await assert.rejects(askMore(conversation), refusal("ai-conversation-gone"));
});

void test("a reply sent again after a restart is the same turn", async (t) => {
  const first = world(t, [hello]);
  const started = await first.conversations.start(first.request());
  await watch(first.conversations, first.owner, started).ended;
  const asked = { start: newStart(), text: "And?" };
  const reply = await first.askMore(started.conversation, asked);
  const { ai, askMore } = world(t, [hello], { after: killed(t, first) });
  assert.deepEqual(await askMore(started.conversation, asked), reply);
  assert.equal(ai.prompts.length, 0);
  await assert.rejects(
    askMore(started.conversation, { ...asked, text: "Other" }),
    refusal("ai-start-reused"),
  );
});

void test("a change is let go only once its answers are saved", async (t) => {
  const letGo = Promise.withResolvers<void>();
  const first = world(t, [
    async function* ({ signal }) {
      yield says("Hello");
      await aborted(signal);
      await letGo.promise;
    },
    hello,
  ]);
  const other = ownerOf("octo/smoke#2");
  const { conversations, owner, request } = first;
  const started = await conversations.start(request());
  const { records, ended } = watch(conversations, owner, started);
  const idle = await conversations.start(request({ owner: other }));
  await until(() => records.length === 1, "the first words");
  let released = false;
  const releasing = conversations.release(owner.saved.change).then(() => (released = true));
  await sleep(20);
  assert.equal(released, false, "its model has not let go");
  letGo.resolve();
  await releasing;
  assert.equal(await ended, "end");
  assert.equal(outcomeOf(records), "stopped");
  // Another purr has it from here on.
  const now = world(t, [hello], { after: first });
  assert.deepEqual(turnsOf(now, started), [[null, "ended", "Hello"]]);
  assert.equal(now.conversations.listAll(owner).conversations[0]?.last, "stopped");
  assert.equal(first.files.list(other.saved).length, 1);
  assert.deepEqual(inMemory(conversations, other), [idle.conversation], "nothing of another goes");
  assert.deepEqual(inMemory(conversations, owner), []);
});

void test("a model that never lets go keeps no change, and what it says later is not saved", async (t) => {
  const later = Promise.withResolvers<void>();
  const said = Promise.withResolvers<void>();
  const first = world(
    t,
    [
      async function* () {
        yield says("Hello");
        await later.promise;
        try {
          yield says(" too late");
        } finally {
          // Also once nobody listens to it any more, and it is told so.
          said.resolve();
        }
      },
    ],
    { ceilings: { closeMs: 30, savingMs: 5, running: 1 } },
  );
  const { conversations, files, owner } = first;
  const started = await conversations.start(first.request());
  const { records, ended } = watch(conversations, owner, started);
  await until(() => records.length === 1, "the first words");
  const inFile = () => files.read(owner.saved, started.conversation)?.turns[0]?.records ?? [];
  await until(() => text(inFile()) === "Hello", "all of it is saved");
  await conversations.release(owner.saved.change);
  assert.equal(await ended, "cut");
  assert.equal(outcomeOf(inFile()), "stopped", "not cut off: it was told to stop");
  // It takes no place any more, nor the clone.
  assert.equal(first.ai.closed, 1);
  assert.deepEqual([owner.held, conversations.dirs().size], [0, 0]);
  const elsewhere = ownerOf("octo/smoke#2");
  const next = await conversations.start(first.request({ owner: elsewhere }));
  conversations.remove(elsewhere, next.conversation);
  const now = world(t, [hello], { after: first });
  await watch(now.conversations, now.owner, await now.askMore(started.conversation)).ended;
  later.resolve();
  await said.promise;
  await sleep(5);
  assert.deepEqual([first.ai.closed, owner.held], [2, 0], "it and the next one, each once");
  assert.deepEqual(turnsOf(now, started), [
    [null, "ended", "Hello"],
    ["And?", "ended", "Hello."],
  ]);
  assert.equal(first.files.read(owner.saved, started.conversation)?.turns.length, 2);
  assert.equal(now.conversations.read(owner, started.conversation).turns[0]?.state, "ended");
});

void test("a question deleted while its model never lets go frees its place all the same", async (t) => {
  const never = async function* (): AsyncGenerator<ProviderEvent> {
    yield says("Hello");
    await new Promise<never>(() => {});
  };
  const deleted = async (closeMs: number) => {
    const here = world(t, [never, hello], { ceilings: { closeMs, running: 1 } });
    const { conversations, owner } = here;
    const started = await conversations.start(here.request());
    const { records } = watch(conversations, owner, started);
    await until(() => records.length === 1, "the first words");
    conversations.remove(owner, started.conversation);
    return here;
  };
  const isFree = async ({ ai, conversations, owner, request }: World): Promise<void> => {
    assert.deepEqual([ai.closed, owner.held, conversations.dirs().size], [1, 0, 0]);
    await watch(conversations, owner, await conversations.start(request())).ended;
    assert.equal(ai.closed, 1, "once");
  };
  // By itself, while the change stays open.
  const first = await deleted(30);
  assert.equal(first.owner.held, 1, "not at once: it may still let go");
  await until(() => first.ai.closed === 1, "its session is ended");
  await isFree(first);
  // Not later than the change is let go.
  const second = await deleted(150);
  await second.conversations.release(second.owner.saved.change);
  await isFree(second);
  await sleep(200);
  assert.equal(second.ai.closed, 1, "and not again");
});

void test("a new question writes nothing of an answer that runs", async (t) => {
  const { conversations, files, owner, request } = world(t, [talksUntilStopped, hello], {
    ceilings: { savingMs: 60_000 },
  });
  const started = await conversations.start(request());
  const { records } = watch(conversations, owner, started);
  await until(() => records.length === 1, "the first words");
  const saidIn = () => files.read(owner.saved, started.conversation)?.turns[0]?.records ?? [];
  assert.equal(text(saidIn()), "");
  const other = request({ subject: { path: "src/a.ts", line: 1 } });
  await watch(conversations, owner, await conversations.start(other)).ended;
  assert.equal(text(saidIn()), "");
});

void test("what is still prepared for a change is given up before that is let go", async (t) => {
  const { ai, askMore, conversations, owner, request } = world(t, [hello]);
  const { conversation, turn } = await conversations.start(request());
  await watch(conversations, owner, { conversation, turn }).ended;
  const other = ownerOf("octo/smoke#2");
  const ready = Promise.withResolvers<void>();
  const hanging = () => new Promise<never>(() => {});
  const { prepare } = request();
  const interrupted = refusal("ai-interrupted");
  const refused = [
    assert.rejects(askMore(conversation, { open: hanging }), interrupted),
    assert.rejects(conversations.start(request({ open: hanging })), interrupted),
    assert.rejects(conversations.start(request({ prepare: hanging })), interrupted),
  ];
  const others = conversations.start(
    request({
      owner: other,
      prepare: async (signal) => {
        await ready.promise;
        return await prepare(signal);
      },
    }),
  );
  await sleep(5);
  conversations.releasing(owner.saved.change);
  await Promise.all(refused);
  assert.equal(owner.held, 0);
  assert.equal(ai.prompts.length, 1);
  ready.resolve();
  await others;
});

void test("what was given up while the change opened reads none of its files after that", async (t) => {
  let reads = 0;
  const { askMore, conversations, owner, repo, request } = world(t, [hello], {
    saved: (files) => ({
      ...files,
      list: (whose) => {
        reads += 1;
        return files.list(whose);
      },
      read: (whose, id) => {
        reads += 1;
        return files.read(whose, id);
      },
    }),
  });
  const { conversation, turn } = await conversations.start(request());
  await watch(conversations, owner, { conversation, turn }).ended;
  const opened = Promise.withResolvers<string>();
  const open = () => opened.promise;
  const interrupted = refusal("ai-interrupted");
  const refused = [
    assert.rejects(askMore(conversation, { open }), interrupted),
    assert.rejects(conversations.start(request({ open })), interrupted),
  ];
  await conversations.release(owner.saved.change);
  await Promise.all(refused);
  reads = 0;
  // Another purr may have it by now.
  opened.resolve(repo.dir);
  await sleep(5);
  assert.equal(reads, 0);
});

void test("a version git no longer has leaves the answers, and takes no more questions", async (t) => {
  const before = await quit(t);
  const { conversation } = before.started;
  const file = before.files.read(before.owner.saved, conversation);
  assert.ok(file);
  for (const side of ["before", "after"] as const) {
    const sides = { ...file.sides, [side]: "1".repeat(40) };
    before.files.write(before.owner.saved, { ...file, sides });
    const { ai, askMore, conversations, owner } = world(t, [hello], { after: before });
    assert.equal(conversations.listAll(owner).conversations[0]?.over, null, "not known yet");
    await assert.rejects(askMore(conversation), refusal("ai-version-gone"));
    assert.equal(ai.opened.length, 0);
    const again = world(t, [hello], { after: before });
    assert.match(again.conversations.listAll(owner).conversations[0]?.over ?? "", /no longer/);
    assert.equal(again.conversations.read(owner, conversation).turns.length, 1);
    await assert.rejects(
      again.askMore(conversation, { open: async () => "/nowhere" }),
      refusal("ai-version-gone"),
    );
  }
});

void test("what left memory is still listed, read and asked more", async (t) => {
  const { ai, askMore, conversations, owner, request } = world(t, [hello], {
    ceilings: { conversations: 2 },
  });
  const all: AiStarted[] = [];
  for (let n = 0; n < 3; n++) {
    const started = await conversations.start(request());
    all.push(started);
    await watch(conversations, owner, started).ended;
  }
  const [first, second, third] = all.map(({ conversation }) => conversation);
  assert.deepEqual(
    conversations.listAll(owner).conversations.map(({ id }) => id),
    [first, second, third],
  );
  assert.deepEqual(inMemory(conversations, owner), [second, third]);
  assert.equal(ai.closed, 1);
  await watch(conversations, owner, await askMore(first!)).ended;
  assert.deepEqual(inMemory(conversations, owner), [third, first]);
  assert.deepEqual(
    conversations.listAll(owner).conversations.map(({ id }) => id),
    [second, third, first],
  );
  assert.deepEqual(ai.opened.at(-1)?.said, [{ prompt: FIRST, answer: "Hello." }]);
});

void test("what a conversation holds counts when it comes back to memory", async (t) => {
  const long: Script = async function* () {
    yield says("x".repeat(600));
  };
  const { askMore, conversations, owner, request } = world(t, [long, long, hello], {
    ceilings: { totalChars: 1000 },
  });
  const first = await conversations.start(request());
  await watch(conversations, owner, first).ended;
  const second = await conversations.start(request());
  await watch(conversations, owner, second).ended;
  assert.deepEqual(inMemory(conversations, owner), [second.conversation]);
  await watch(conversations, owner, await askMore(first.conversation)).ended;
  assert.deepEqual(inMemory(conversations, owner), [first.conversation]);
  await assert.rejects(
    askMore(second.conversation, { text: "?".repeat(400) }),
    refusal("ai-turn-limit"),
  );
  assert.equal(conversations.listAll(owner).conversations.length, 2);
});

void test("results go on being numbered, and turns counted, where they were", async (t) => {
  const step = (title: string): Script =>
    async function* ({ call }) {
      const place = { side: "after", path: "src/a.ts", from: 1, to: 1 };
      yield says((await call("step", { title, place })).text);
    };
  const outline = { feature: "outline", subject: { depth: "short" } };
  const first = world(t, [step("One")]);
  const started = await first.conversations.start(first.request(outline));
  await watch(first.conversations, first.owner, started).ended;
  await first.conversations.close();
  const { ai, askMore, conversations, owner } = world(t, [step("Two")], {
    after: first,
    features: [],
  });
  await assert.rejects(askMore(started.conversation), refusal("ai-unknown-feature"));
  assert.equal(conversations.read(owner, started.conversation).turns.length, 1);
  assert.equal(ai.opened.length, 0);
  const now = world(t, [step("Two")], { after: first });
  const { records, ended } = watch(
    now.conversations,
    now.owner,
    await now.askMore(started.conversation),
  );
  await ended;
  assert.equal(text(records), "Saved as step-2.");
  assert.match(now.ai.opened[0]?.said?.[0]?.answer ?? "", /\[Saved as step-1\. .*"One"/);

  const limited = [lineFeature({ limits: { turns: 1 } })];
  const full = await quit(t, { features: limited });
  const after = world(t, [hello], { after: full, features: limited });
  await assert.rejects(after.askMore(full.started.conversation), refusal("ai-turn-limit"));
});

void test("an answer is new until it was seen, and the next one again", async (t) => {
  const goOn = Promise.withResolvers<void>();
  const waits: Script = async function* () {
    yield says("Hello");
    await goOn.promise;
  };
  const { askMore, conversations, dir, owner, repo, request } = world(t, [hello, waits]);
  const { conversation, turn } = await conversations.start(request());
  const isNew = () => conversations.listAll(owner).conversations[0]?.isNew;
  await watch(conversations, owner, { conversation, turn }).ended;
  assert.equal(isNew(), true);
  conversations.seen(owner, conversation, turn);
  assert.equal(isNew(), false);
  const next = await askMore(conversation);
  conversations.seen(owner, conversation, next.turn);
  conversations.seen(owner, conversation, turn);
  assert.equal(isNew(), false, "nothing ended yet");
  const { ended } = watch(conversations, owner, next);
  goOn.resolve();
  await ended;
  assert.equal(isNew(), true, "what was seen was it running");
  await conversations.close();
  // The same from its file.
  const after = { repo, dir };
  const later = world(t, [hello], { after });
  assert.equal(later.conversations.listAll(owner).conversations[0]?.isNew, true);
  later.conversations.seen(owner, conversation, turn);
  assert.equal(later.conversations.listAll(owner).conversations[0]?.isNew, true, "an older one");
  later.conversations.seen(owner, conversation, next.turn);
  assert.equal(later.conversations.listAll(owner).conversations[0]?.isNew, false);
  later.conversations.seen(owner, conversation, turn);
  assert.equal(
    later.conversations.listAll(owner).conversations[0]?.isNew,
    false,
    "nor does that make it new",
  );
  const again = world(t, [hello], { after });
  assert.equal(again.conversations.listAll(owner).conversations[0]?.isNew, false);
});

void test("an answer the reader stopped is not new", async (t) => {
  const { conversations, dir, owner, repo, request } = world(t, [talksUntilStopped]);
  const started = await conversations.start(request());
  const { ended } = watch(conversations, owner, started);
  conversations.stop(owner, started.conversation, started.turn);
  await ended;
  assert.equal(conversations.listAll(owner).conversations[0]?.isNew, false);
  await conversations.close();
  const later = world(t, [hello], { after: { repo, dir } });
  assert.equal(later.conversations.listAll(owner).conversations[0]?.isNew, false);
});

void test("what is deleted is gone from the files, and a failure to deletes nothing", async (t) => {
  let isBroken = true;
  const saved = (files: SavedConversations): SavedConversations => ({
    ...files,
    remove: (...given) => {
      if (isBroken) throw new Error("in use");
      files.remove(...given);
    },
  });
  const { ai, conversations, dir, owner, repo, request } = world(t, [hello, talksUntilStopped], {
    saved,
  });
  const idle = await conversations.start(request());
  await watch(conversations, owner, idle).ended;
  const running = await conversations.start(request());
  const { records } = watch(conversations, owner, running);
  await until(() => records.length === 1, "the first words");
  for (const { conversation } of [idle, running]) {
    assert.throws(() => conversations.remove(owner, conversation), /in use/);
  }
  assert.equal(conversations.listAll(owner).conversations.length, 2);
  assert.equal(conversations.read(owner, running.conversation).turns[0]?.state, "running");
  isBroken = false;
  for (const { conversation } of [idle, running]) conversations.remove(owner, conversation);
  assert.deepEqual(conversations.listAll(owner).conversations, []);
  await until(() => ai.closed === 2, "their models let go");
  await conversations.close();
  const later = world(t, [hello], { after: { repo, dir } });
  assert.deepEqual(later.conversations.listAll(owner).conversations, []);
  // One that is only in its file.
  const before = await quit(t);
  const now = world(t, [hello], { after: before });
  now.conversations.remove(owner, before.started.conversation);
  assert.deepEqual(now.conversations.listAll(owner).conversations, []);
  assert.throws(
    () => now.conversations.remove(owner, before.started.conversation),
    refusal("ai-conversation-gone"),
  );
});

void test("those of one kind are deleted together, or none while one of them cannot be read", async (t) => {
  const first = world(t, [hello]);
  for (let nth = 0; nth < 2; nth += 1) {
    const started = await first.conversations.start(first.request());
    await watch(first.conversations, first.owner, started).ended;
  }
  const ids = first.files.list(first.owner.saved).map(({ id }) => id);
  await first.conversations.close();
  const last = ids.at(-1)!;
  /** What does not open of the last one: its file, with a head that is behind or none, or later. */
  let fails: "list" | "all" | "file" | null = "list";
  const { conversations, files, owner, repo, request } = world(t, [hello], {
    after: first,
    saved: (store) => {
      const mustOpen = (id: string): void => {
        if (fails !== null && id === last) throw new Error("it does not open");
      };
      return {
        ...store,
        listAll: (whose) => {
          const all = store.listAll(whose);
          if (fails !== "list" && fails !== "all") return all;
          const { feature } = all.heads.find(({ id }) => id === last)!;
          const heads = all.heads.filter(({ id }) => id !== last);
          return fails === "all"
            ? { ...all, heads, unknown: [last] }
            : { ...all, heads, unread: [{ id: last, feature, scope: null }] };
        },
        read: (whose, id) => {
          mustOpen(id);
          return store.read(whose, id);
        },
        isThere: (whose, id) => {
          mustOpen(id);
          return store.isThere(whose, id);
        },
      };
    },
  });
  const opening = Promise.withResolvers<string>();
  const prepared = conversations.start(request({ open: () => opening.promise }));
  const remove = () => conversations.removeAll(owner, ({ feature }) => feature === "line");
  const there = () => files.list(owner.saved).map(({ id }) => id);
  assert.throws(remove, /could not read a saved AI conversation/);
  assert.deepEqual(there(), ids);
  fails = "all";
  assert.throws(remove, /could not read a saved AI conversation/);
  assert.deepEqual(there(), ids);
  fails = "file";
  assert.throws(remove, /it does not open/);
  assert.deepEqual(there(), ids);
  // Nothing was asked to go, so what was about to begin does.
  opening.resolve(repo.dir);
  const { conversation } = await prepared;
  fails = null;
  assert.deepEqual(there(), [...ids, conversation]);
  remove();
  assert.deepEqual(there(), []);
});

void test("deleting stops a follow-up that is being prepared for a saved one", async (t) => {
  const before = await quit(t);
  const { ai, askMore, conversations, owner, repo } = world(t, [hello], { after: before });
  const { conversation } = before.started;
  const reading = Promise.withResolvers<void>();
  const found = Promise.withResolvers<void>();
  const refused = assert.rejects(
    askMore(conversation, {
      open: async () => {
        reading.resolve();
        await found.promise;
        return repo.dir;
      },
    }),
    refusal("ai-interrupted"),
  );
  await reading.promise;
  conversations.remove(owner, conversation);
  await refused;
  found.resolve();
  await sleep(5);
  assert.equal(ai.opened.length, 0);
  assert.deepEqual(conversations.listAll(owner).conversations, []);
});

void test("the versions of saved conversations are known, and their clones not kept", async (t) => {
  const before = await quit(t);
  const { conversations, owner, repo } = world(t, [hello], { after: before });
  assert.deepEqual(conversations.versions(owner), new Set([repo.before, repo.after]));
  assert.deepEqual(conversations.versions(ownerOf("octo/smoke#2")), new Set());
  assert.deepEqual(conversations.dirs(), new Set());
});

void test("a conversation keeps who answers it, whoever is chosen by then", async (t) => {
  const others: Partial<Record<AiProviderId, FakeAi>> = { codex: fakeAi(hello) };
  const first = world(t, [hello], { others });
  const started = await first.conversations.start(
    first.request({ answerer: by("codex", "large") }),
  );
  await watch(first.conversations, first.owner, started).ended;
  await first.conversations.close();
  const { ai, askMore, conversations, owner } = world(t, [hello], { others, after: first });
  await watch(conversations, owner, await askMore(started.conversation)).ended;
  assert.equal(ai.prompts.length, 0);
  assert.deepEqual(others.codex?.prompts, [FIRST, "And?"]);
  const file = first.files.read(owner.saved, started.conversation);
  assert.deepEqual(file?.answerer, by("codex", "large"));
});

void test("a follow-up to a saved one finds its lines in the versions that was about", async (t) => {
  const before = await quit(t);
  const { ai, askMore, conversations, owner, repo } = world(t, [hello], { after: before });
  const more: FollowUpRequest["more"] = {
    subject: { path: "src/a.ts", line: 1 },
    find: async (places, of) => {
      assert.deepEqual(of, { ...repo, isWhole: true });
      return await find(places);
    },
  };
  await watch(conversations, owner, await askMore(before.started.conversation, { more })).ended;
  assert.deepEqual(ai.prompts, ["About src/a.ts:1: And?"]);
});
