// Results that have to fit those before them, and a feature that says itself how it goes on.
import assert from "node:assert/strict";
import { test } from "node:test";

import { z } from "zod";

import { defineFeature, defineResult } from "../src/ai/features/feature.ts";
import {
  answered,
  defineTool,
  refused,
  type ResultRecord,
  type ToolAnswer,
} from "../src/ai/tools/tool.ts";
import { newStart, outcomeOf, watch, world } from "./helpers/aiWorld.ts";
import { aborted, says, type Script } from "./helpers/fakeAi.ts";

const seat = z.strictObject({ seat: z.int(), who: z.string() });

const seatsIn = (saved: readonly ResultRecord[]) => saved.map(({ data }) => seat.parse(data));

/** Gives out seats, one to each who asks. Both of two asking at once are checked before either is. */
const seats = (checked: () => Promise<void> = async () => {}) =>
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
    limits: { steps: 4 },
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
