import type { AiConversationSummary, AiOutcome, Walkthrough } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { makeConversation } from "../test/aiFixtures.ts";
import { makeWalkthrough, walkFile, walkPart, walkStop } from "../test/walkFixtures.ts";
import {
  tellingOf,
  type Act,
  type Facts,
  type Found,
  type How,
  type Offer,
  type Problem,
  type Reading,
  type Start,
  type Telling,
  type Why,
  type Written,
} from "./walkTelling.ts";

const again = (): void => {};
const problem = (what: string): Problem => ({
  text: `${what} is broken.`,
  label: "Try again",
  again,
});

const summary = (id: string, subject: unknown): AiConversationSummary => {
  const { turns: _, ...one } = makeConversation({ id, feature: "walkthrough", subject });
  return { ...one, turn: "t1", running: null };
};
const ALL = { about: "all" };
const NEW = { about: "new", line: ["c0"] };

const stop = walkStop("one", [walkFile("src/a.ts", [[1, 4]])]);
const rest = walkStop("left", [walkFile("src/b.ts", [[1, 6]])], { kind: "unplaced" });
const walkOf = (id: string, over: Partial<Walkthrough> = {}): Walkthrough =>
  makeWalkthrough([walkPart("p", [stop])], { id, conversation: id, last: [rest], ...over });

const FAILED = (what: string): Extract<Reading, { state: "failed" }> => ({
  state: "failed",
  problem: problem(what),
});

/** Every way that what there is of the walkthrough `id` can be. */
const foundsOf = (id: string): Found[] => {
  const there = { state: "there", walk: walkOf(id), standing: "ready", news: "none" } as const;
  return [
    { state: "none" },
    { state: "pending", before: null },
    { state: "pending", before: walkOf(id) },
    { ...FAILED("The walkthrough"), before: walkOf(id) },
    there,
    { ...there, standing: "none" },
    { ...there, standing: "hidden", news: "hidden" },
    { ...there, news: "ready" },
    { ...there, walk: walkOf(id, { push: { added: 3, gone: 0, old: 1 } }) },
    { ...there, walk: walkOf(id, { isOlder: true }) },
  ];
};

const READ: Extract<Why, { state: "read" }> = {
  state: "read",
  reason: "It broke.",
  canGoOn: true,
  over: null,
};
const early = (outcome: Exclude<AiOutcome, "done">, why: Why, isClosed = false): How => ({
  kind: "early",
  outcome,
  why,
  isClosed,
});
const HOWS: readonly How[] = [
  { kind: "writing", doing: null, lost: null },
  { kind: "writing", doing: "Read a.ts", lost: problem("The connection") },
  early("failed", READ),
  early("limit", READ),
  early("cut", { ...READ, canGoOn: false, over: "Its versions are gone." }),
  early("failed", { state: "pending" }),
  early("limit", FAILED("Why")),
  early("failed", READ, true),
  early("stopped", { ...READ, canGoOn: false }, true),
  early("limit", { state: "pending" }, true),
  early("failed", FAILED("Why"), true),
  { kind: "done", isClosed: false },
  { kind: "done", isClosed: true },
];

type Shown = Facts["shown"];
type Beside = NonNullable<Facts["beside"]>;
const FRESH = { isReadyClosed: false, isRevealed: false, isWanted: false };
const written = (id: string, subject: unknown, how: How): Written => ({
  its: { ...summary(id, subject), running: how.kind === "writing" ? "t1" : null },
  how,
  ...FRESH,
});

const OWN: readonly Shown[] = foundsOf("own").flatMap((found) => [
  { found, written: null },
  ...[ALL, NEW].flatMap((subject) =>
    HOWS.map((how) => ({ found, written: written("own", subject, how) })),
  ),
]);
const OTHER: readonly (Beside | null)[] = [
  null,
  ...foundsOf("other")
    .slice(0, 7)
    .flatMap((found) => HOWS.map((how) => ({ found, written: written("other", ALL, how) }))),
];

const BEGIN = { does: "begin", subject: { about: "all" } } as const;
const STARTS: readonly (Start | null)[] = [
  null,
  { state: "asking", act: BEGIN },
  { state: "begun", started: { conversation: "begun", turn: "t1" } },
  ...(["again", "refresh", null] as const).map((remedy): Start => ({
    state: "refused",
    act: BEGIN,
    text: "Refused.",
    remedy,
  })),
];

/** What a combination of the rest is called by: a digit for each, of so many. */
const RADIX = [4, 3, 2, 4, 2, 3, 2, 2, 2, 2] as const;
const SIDES = RADIX.reduce((all, one) => all * one, 1);
/** So many ways there are for the first ones, which say what is read; the first is all of it. */
const READINGS = 4 * 3 * 2;
const READS = (what: string): Reading[] => [{ state: "read" }, { state: "pending" }, FAILED(what)];

const factsOf = (shown: Shown, beside: Beside | null, start: Start | null, nth: number): Facts => {
  let left = nth;
  const digits = RADIX.map((of) => {
    const digit = left % of;
    left = Math.floor(left / of);
    return digit;
  });
  const [list, setUp, ready, where, push, lost, open, closed, revealed, loading] = digits;
  const marked = (one: Written): Written => ({
    ...one,
    isReadyClosed: closed === 1,
    isRevealed: revealed === 1,
    isWanted: revealed === 0,
  });
  return {
    scope: "head",
    list: READS("The list")[list!] ?? { state: "read" },
    untold: list === 3 ? problem("One of them") : null,
    setUp: READS("The setup")[setUp!]!,
    isReady: ready === 0,
    hasAny: shown.written !== null || beside !== null,
    isOnScreen: shown.found.state === "there" || shown.found.state === "failed",
    shown: { ...shown, written: shown.written && marked(shown.written) },
    beside: beside && { ...beside, written: marked(beside.written) },
    start,
    isLoading: loading === 1,
    isEntered: where !== 0,
    news: where === 2 ? "at" : where === 3 ? "offered" : null,
    isPushNew: push === 1,
    lost: lost === 0 ? null : { isKept: lost === 1 },
    isListOpen: open === 0,
  };
};

const offersIn = ({ blocks }: Telling): Offer[] => blocks.flatMap(({ offers }) => offers);
const actsIn = (telling: Telling): Act[] =>
  offersIn(telling).flatMap(({ act }) => (act === null ? [] : [act]));
/** All that can be done anywhere, with a press or without. */
const allActs = (telling: Telling): Act[] => [
  ...actsIn(telling),
  ...(telling.notice?.offer?.act ? [telling.notice.offer.act] : []),
  ...(telling.notice === null ? [] : [telling.notice.close]),
  ...(telling.short?.why?.offer.act ? [telling.short.why.offer.act] : []),
  ...telling.byItself,
];
const nameOf = (act: Act): string =>
  JSON.stringify(
    "its" in act ? [act.does, act.its.id] : "walk" in act ? [act.does, act.walk.id] : act,
  );
const hasDuplicate = (names: readonly string[]): boolean => new Set(names).size < names.length;

const writtenIn = ({ shown, beside }: Facts): Written[] =>
  [shown.written, beside?.written ?? null].filter((one) => one !== null);
const isOpenEnd = ({ how }: Written): boolean => how.kind === "early" && !how.isClosed;

/** `facts` once the reader did `act`, which closes something. */
const closedBy = (facts: Facts, act: Act): Facts => {
  const close = (one: Written): Written => {
    if (!("its" in act) || act.its.id !== one.its.id) return one;
    const how =
      act.does === "closeEnd" && one.how.kind !== "writing"
        ? { ...one.how, isClosed: true }
        : one.how;
    return { ...one, how, isReadyClosed: true };
  };
  return {
    ...facts,
    shown: { ...facts.shown, written: facts.shown.written && close(facts.shown.written) },
    beside: facts.beside && { ...facts.beside, written: close(facts.beside.written) },
    start: act.does === "closeStart" ? null : facts.start,
    lost: act.does === "closeLost" ? null : facts.lost,
    isPushNew: act.does === "closePush" ? false : facts.isPushNew,
  };
};

const NEEDS_READ = ["begin", "goOn", "go", "goToNews", "showAll", "closeEnd"];

/** What must hold whatever is known; each says whether it does. */
const RULES: Record<string, (facts: Facts, telling: Telling) => boolean> = {
  "the main one is offered there, and is not what the notice has": (_, telling) => {
    const { main, notice } = telling;
    if (main === null) return true;
    const its = notice?.offer?.act ?? null;
    const isTwice = main.act !== null && its !== null && nameOf(main.act) === nameOf(its);
    return offersIn(telling).filter((one) => one === main).length === 1 && !isTwice;
  },
  "what is left of an end that was closed is no hurry": (_, { main, blocks }) =>
    !blocks.some(({ kind, offers }) => kind === "left" && offers.some((one) => one === main)),
  "every one that runs has its Stop, once": ({ shown, beside, start }, telling) => {
    const runs = [shown.written, beside?.written ?? null].flatMap((one) =>
      one?.how.kind === "writing" ? [one.its.id] : [],
    );
    if (start?.state === "begun") runs.push(start.started.conversation);
    const stops = actsIn(telling).flatMap((act) => (act.does === "stop" ? [act.conversation] : []));
    return stops.toSorted().join() === runs.toSorted().join();
  },
  "nothing is begun, chosen or let go of before all is read": (facts, telling) => {
    const { list, untold, setUp, shown, beside } = facts;
    const isRead = [list, setUp, shown.found, ...(beside ? [beside.found] : [])].every(
      ({ state }) => state !== "pending" && state !== "failed",
    );
    if (isRead && untold === null) return telling.state !== "unread";
    const isNothing = !allActs(telling).some(({ does }) => NEEDS_READ.includes(does));
    return isNothing && telling.menu?.canWrite !== true && telling.menu?.canDelete !== true;
  },
  "what could not be read has its read": ({ list, untold, setUp, shown, beside }, telling) =>
    (untold === null &&
      ![list, setUp, shown.found, beside?.found].some((read) => read?.state === "failed")) ||
    actsIn(telling).some(({ does }) => does === "read"),
  "nothing is begun while one is written": ({ start }, telling) =>
    (telling.state !== "running" && start?.state !== "asking") ||
    (!allActs(telling).some(({ does }) => does === "begin" || does === "goOn") &&
      telling.menu?.canWrite !== true),
  "at most one thing is offered to begin": (_, telling) =>
    actsIn(telling).filter(({ does }) => does === "begin" || does === "goOn").length <= 1,
  "nothing is said or offered twice": (_, telling) =>
    !hasDuplicate(telling.blocks.map(({ key }) => key)) &&
    !hasDuplicate(
      telling.blocks.map((block) => `${block.kind === "end" ? block.title : null} ${block.text}`),
    ) &&
    !hasDuplicate(
      actsIn(telling)
        .filter(({ does }) => does !== "read")
        .map(nameOf),
    ) &&
    !telling.blocks.some(({ offers }) => hasDuplicate(offers.map(({ label }) => label))),
  "an end that was not closed has its reason, or the read that this needs": (facts, telling) =>
    writtenIn(facts)
      .filter(isOpenEnd)
      .every(({ its, how }) => {
        if (telling.state === "unread") return telling.blocks.length > 0;
        const block = telling.blocks.find(({ key }) => key === `end:${its.id}:t1`);
        const why = how.kind === "early" ? how.why.state : null;
        if (why === "pending") return block?.kind === "busy";
        if (why === "failed") return block?.offers.some(({ act }) => act?.does === "read") === true;
        return (
          block?.kind === "end" &&
          (how.kind !== "early" || how.outcome !== "failed" || block.text.includes("It broke."))
        );
      }),
  "a reason that was closed is not said": (facts, telling) =>
    writtenIn(facts)
      .filter((one) => !isOpenEnd(one))
      .every(({ its }) => !telling.blocks.some(({ key }) => key === `end:${its.id}:t1`)),
  "what ended early can go on, or has the read that this needs": ({ shown, start }, telling) => {
    const how = shown.written?.how;
    const isLeft = shown.found.state === "there" && how?.kind === "early";
    if (!isLeft || telling.state !== "still") return true;
    // What was refused is said first; closed, it leads on.
    const isRefused = start?.state === "refused";
    const ways = ["goOn", "begin", "read", "setUp", ...(isRefused ? ["closeStart"] : [])];
    if (actsIn(telling).some(({ does }) => ways.includes(does))) return true;
    // Or it is on its way, which is said, or drawn as the button that comes.
    if (telling.blocks.some(({ kind }) => kind === "busy")) return true;
    if (how.why.state === "pending") return offersIn(telling).some(({ act }) => act === null);
    // Only a whole new one is left then, which the menu has.
    return how.why.state === "read" && !how.why.canGoOn && telling.menu?.canWrite === true;
  },
  "See why leads to a reason, or reads what it needs": (facts, telling) =>
    allActs(telling).every(
      (act) =>
        act.does !== "seeWhy" ||
        act.first !== null ||
        telling.blocks.some((block) => block.kind === "end" && block.its.id === act.its.id),
    ),
  "what is closed goes": (facts, telling) => {
    const closes = [...actsIn(telling), ...(telling.notice ? [telling.notice.close] : [])];
    return closes
      .filter(({ does }) => does.startsWith("close"))
      .every((act) => {
        const next = tellingOf(closedBy(facts, act));
        const isNoticed = telling.notice?.close === act;
        return (
          !allActs(next).some((one) => nameOf(one) === nameOf(act)) &&
          !(isNoticed && next.notice?.words === telling.notice?.words)
        );
      });
  },
  "something is said where no walkthrough is": ({ isOnScreen }, { blocks }) =>
    isOnScreen || blocks.length > 0,
};

describe("what is said and offered about walkthroughs", () => {
  it("holds for every one that can be on screen, beside it and asked for, whatever else is known", () => {
    const broken = new Map<string, { times: number; facts: Facts; telling: Telling }>();
    const states = new Map<string, number>();
    let random = 1;
    for (const shown of OWN) {
      for (const beside of OTHER) {
        for (const start of STARTS) {
          for (let more = 0; more < 4; more++) {
            // The rest of the facts as they fall, the same in every run; once with all of it read.
            random = (random * 48_271) % 2_147_483_647;
            const nth = random % SIDES;
            const facts = factsOf(shown, beside, start, more === 0 ? nth - (nth % READINGS) : nth);
            const telling = tellingOf(facts);
            const state = `${telling.state}, start ${start?.state ?? "none"}`;
            states.set(state, (states.get(state) ?? 0) + 1);
            for (const [rule, holds] of Object.entries(RULES)) {
              if (holds(facts, telling)) continue;
              const times = (broken.get(rule)?.times ?? 0) + 1;
              broken.set(rule, { facts, telling, ...broken.get(rule), times });
            }
          }
        }
      }
    }
    // Each is there often, and not only where little can be offered.
    expect(states.size).toBe(3 * 4 - 2);
    expect(Math.min(...states.values())).toBeGreaterThan(1000);
    expect([...broken]).toEqual([]);
  }, 60_000);
});
