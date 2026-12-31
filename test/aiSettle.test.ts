// Results that have to fit those before them, and a feature that says itself how it goes on.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { AiStarted } from "@purr/api-types";
import { z } from "zod";

import { defineFeature, defineResult, type Feature } from "../src/ai/features/feature.ts";
import {
  answered,
  defineTool,
  refused,
  type ResultRecord,
  type ToolAnswer,
} from "../src/ai/tools/tool.ts";
import { BadRequest } from "../src/scope.ts";
import { newStart, outcomeOf, watch, world } from "./helpers/aiWorld.ts";
import { aborted, lineFeature, says, type Script } from "./helpers/fakeAi.ts";

const seat = z.strictObject({ seat: z.int(), who: z.string() });

const seatsIn = (saved: readonly ResultRecord[]) => saved.map(({ data }) => seat.parse(data));

/** Gives out seats, one to each who asks. Both of two asking at once are checked before either is. */
const seats = (
  checked: () => Promise<void> = async () => {},
  limits: Feature["limits"] = { steps: 4 },
) =>
  defineFeature({
    id: "seats",
    subject: z.unknown(),
    begin: () => ({ instructions: "", prompt: "Give out the seats." }),
    results: [
      defineResult({
        type: "take",
        version: 1,
        description: "Take a seat.",
        data: seat,
        settle: async (data) => {
          await checked();
          return (saved) => {
            const has = seatsIn(saved).find((one) => one.seat === data.seat);
            if (has !== undefined) return refused(`${has.who} sits there.`);
            const left = 3 - saved.length - 1;
            return { ...answered(`${String(left)} left.`), data: { ...data, who: `${data.who}!` } };
          };
        },
      }),
    ],
    tools: ({ after }) => [
      defineTool({
        name: "version",
        description: "Says which version is read.",
        input: z.strictObject({}),
        run: async () => answered(after),
      }),
    ],
    goOn: async ({ repo, saved }) =>
      `At ${repo.after}: ${seatsIn(saved)
        .map(({ who }) => who)
        .join(", ")} have a seat. Go on.`,
    limits,
    unwatched: "runs-on",
  });

const SEATS = { feature: "seats", subject: null };

void test("of two results at once that cannot both be, the second sees the first", async (t) => {
  const both = Promise.withResolvers<void>();
  let checking = 0;
  const answers: ToolAnswer[] = [];
  const { conversations, owner, request } = world(
    t,
    [
      async function* ({ call }) {
        const asked = ["Ann", "Bob"].map((who) => call("take", { seat: 1, who }));
        answers.push(...(await Promise.all(asked)));
        yield says("Done.");
      },
    ],
    {
      features: [
        seats(async () => {
          checking += 1;
          if (checking === 2) both.resolve();
          await both.promise;
        }),
      ],
    },
  );
  const started = await conversations.start(request(SEATS));
  const { records, ended } = watch(conversations, owner, started);
  await ended;
  assert.deepEqual(
    answers.map(({ text, refused: isRefused }) => [text, isRefused]),
    [
      ["Saved as take-1. 2 left.", false],
      ["Ann! sits there.", true],
    ],
  );
  assert.deepEqual(
    records.flatMap((record) => (record.kind === "result" ? [record.data] : [])),
    [{ seat: 1, who: "Ann!" }],
  );
});

void test("started again, a result is still checked against all before it, and the feature says how to go on", async (t) => {
  const endless: Script = async function* ({ call, signal }) {
    yield says((await call("take", { seat: 1, who: "Ann" })).text);
    while (!signal.aborted) await call("version", {});
    await aborted(signal);
  };
  const first = world(t, [endless], { features: [seats()] });
  const { conversation, turn } = await first.conversations.start(first.request(SEATS));
  const { records, ended } = watch(first.conversations, first.owner, { conversation, turn });
  await ended;
  assert.equal(outcomeOf(records), "limit");
  await first.conversations.close();

  const answers: string[] = [];
  const later = world(
    t,
    [
      async function* ({ call }) {
        answers.push((await call("version", {})).text);
        answers.push((await call("take", { seat: 1, who: "Bob" })).text);
        answers.push((await call("take", { seat: 2, who: "Bob" })).text);
        yield says("Done.");
      },
    ],
    { after: first, features: [seats()] },
  );
  const { repo, owner } = later;
  const goOn = { start: newStart(), goOn: turn, open: async () => repo.dir };
  const more = await later.conversations.reply(owner, conversation, goOn);
  await watch(later.conversations, owner, more).ended;
  assert.deepEqual(later.ai.prompts, [`At ${repo.after}: Ann! have a seat. Go on.`]);
  assert.deepEqual(answers, [repo.after, "Ann! sits there.", "Saved as take-2. 1 left."]);
});

void test("a feature that says how to go on does so after any early end, and only it", async (t) => {
  const saves: Script = async function* ({ call }) {
    yield says((await call("take", { seat: 1, who: "Ann" })).text);
    throw new Error("No credit left.");
  };
  const isDone: Script = async function* () {
    yield says("Done.");
  };
  const breaks: Script = async function* () {
    yield says("Hm.");
    throw new Error("No credit left.");
  };
  const { ai, conversations, owner, repo, request } = world(t, [saves, isDone, breaks], {
    features: [seats(), lineFeature()],
  });
  const canGoOn = (id: string) => conversations.read(owner, id).canGoOn;
  const { conversation, turn } = await conversations.start(request(SEATS));
  const { records, ended } = watch(conversations, owner, { conversation, turn });
  await ended;
  assert.equal(outcomeOf(records), "failed");
  assert.equal(canGoOn(conversation), true);
  const goOn = { start: newStart(), goOn: turn, open: async () => repo.dir };
  const more = await conversations.reply(owner, conversation, goOn);
  await watch(conversations, owner, more).ended;
  assert.equal(ai.prompts[1], `At ${repo.after}: Ann! have a seat. Go on.`);
  // Done, there is nothing left to go on with.
  assert.equal(canGoOn(conversation), false);
  const again = { ...goOn, start: newStart(), goOn: more.turn };
  await assert.rejects(conversations.reply(owner, conversation, again), BadRequest);

  const asked = await conversations.start(request());
  await watch(conversations, owner, asked).ended;
  assert.equal(canGoOn(asked.conversation), false);
});

/** Goes on in what `first` began after its last turn, which a limit stopped, in a purr started anew. */
const goesOnAfter = async (
  t: TestContext,
  first: ReturnType<typeof world>,
  { conversation, turn }: AiStarted,
  script: Script,
  features: Feature[],
) => {
  await first.conversations.close();
  const later = world(t, [script], { after: first, features });
  const { conversations, owner, repo } = later;
  const goOn = { start: newStart(), goOn: turn, open: async () => repo.dir };
  const started = await conversations.reply(owner, conversation, goOn);
  const { records, ended } = watch(conversations, owner, started);
  await ended;
  return { later, started, records };
};

void test("a result that there was no room for never gives its id to two others", async (t) => {
  const features = [seats(undefined, { chars: 1500 })];
  const tooLong = { seat: 1, who: "A".repeat(2000) };
  const first = world(
    t,
    [
      async function* ({ call }) {
        yield says((await call("take", tooLong)).text);
      },
      async function* ({ call }) {
        yield says((await call("take", { seat: 2, who: "Bob" })).text);
        await call("take", tooLong);
      },
    ],
    { features },
  );
  const { conversations, owner, repo, request } = first;
  const begun = await conversations.start(request(SEATS));
  const stopped = watch(conversations, owner, begun);
  await stopped.ended;
  assert.equal(outcomeOf(stopped.records), "limit");
  const goOn = { start: newStart(), goOn: begun.turn, open: async () => repo.dir };
  const more = await conversations.reply(owner, begun.conversation, goOn);
  const again = watch(conversations, owner, more);
  await again.ended;
  assert.equal(outcomeOf(again.records), "limit");
  const { later } = await goesOnAfter(
    t,
    first,
    more,
    async function* ({ call }) {
      yield says((await call("take", { seat: 3, who: "Cat" })).text);
    },
    features,
  );
  const ids = later.conversations
    .read(later.owner, begun.conversation)
    .turns.flatMap(({ records }) =>
      records.flatMap((record) => (record.kind === "result" ? [record.id] : [])),
    );
  assert.deepEqual(ids, ["take-1", "take-2"]);
});

void test("a result has another id than every one in the file, whatever numbers those have", async (t) => {
  const looks: Script = async function* ({ call }) {
    yield says((await call("take", { seat: 1, who: "Ann" })).text);
    for (let step = 0; step < 10; step += 1) await call("version", {});
  };
  const features = [seats()];
  const first = world(t, [looks], { features });
  const begun = await first.conversations.start(first.request(SEATS));
  await watch(first.conversations, first.owner, begun).ended;
  await first.conversations.close();
  const answers: string[] = [];
  const later = world(
    t,
    [
      async function* ({ call }) {
        answers.push((await call("take", { seat: 2, who: "Bob" })).text);
        yield says("Done.");
      },
    ],
    {
      after: first,
      features,
      saved: (files) => ({
        ...files,
        read: (...of) => {
          const file = files.read(...of);
          for (const { records } of file?.turns ?? []) {
            for (const record of records) if (record.kind === "result") record.id = "take-4";
          }
          return file;
        },
      }),
    },
  );
  const goOn = { start: newStart(), goOn: begun.turn, open: async () => later.repo.dir };
  const more = await later.conversations.reply(later.owner, begun.conversation, goOn);
  await watch(later.conversations, later.owner, more).ended;
  assert.deepEqual(answers, ["Saved as take-5. 1 left."]);
});

void test("a feature that does not say otherwise has its limits again each time it goes on", async (t) => {
  const told: (boolean | undefined)[] = [];
  const looks: Script = async function* ({ call, isUnlimited }) {
    told.push(isUnlimited);
    for (let step = 0; step < 10; step += 1) await call("version", {});
    yield says("Too late.");
  };
  const features = [seats()];
  const first = world(t, [looks], { features });
  const { conversations, owner, request } = first;
  const begun = await conversations.start(request(SEATS));
  await watch(conversations, owner, begun).ended;
  const second = await goesOnAfter(t, first, begun, looks, features);
  assert.equal(outcomeOf(second.records), "limit");
  const third = await goesOnAfter(t, second.later, second.started, looks, features);
  assert.equal(outcomeOf(third.records), "limit");
  assert.deepEqual(told, [false, false, false]);
  const { conversations: last, owner: reader } = third.later;
  assert.equal(last.read(reader, begun.conversation).goesOnUnlimited, false);
});
