// All that is said and offered about walkthroughs while they are written, end, fail or cannot be
// read: `tellingOf` decides it once, from what is known, and every part of the page draws that.
import type { AiConversationSummary, AiOutcome, AiStarted, Walkthrough } from "@purr/api-types";

import { HEAD_SCOPE, parseScope } from "./scope.ts";
import { turnKey } from "./walkKnown.ts";
import { stopsOf } from "./walkPath.ts";
import { writtenOf } from "./walkWritten.ts";

/* ------------------------------------------------------------ what a walkthrough is asked for */

/** What a walkthrough of all of a view is asked for with. */
export const ALL = { about: "all" } as const;

/** What a push brought, told after all that is in `conversation`. */
interface AboutNew {
  readonly about: "new";
  readonly after: string;
}

export type WalkSubject = typeof ALL | AboutNew;

export const isAboutNew = (subject: unknown): subject is Pick<AboutNew, "about"> =>
  typeof subject === "object" && subject !== null && "about" in subject && subject.about === "new";

/* ------------------------------------------------------------ what is known */

/** What could not be read, and the way to read it again. */
export interface Problem {
  readonly text: string;
  readonly label: string;
  readonly again: () => void;
}

export type Reading =
  | { readonly state: "read" }
  | { readonly state: "pending" }
  | { readonly state: "failed"; readonly problem: Problem };

/** Whether a view shows a stop to go to; `hidden` while the filter leaves out every one. */
export type Standing = "none" | "hidden" | "ready";

/** What there is of a walkthrough; what was read `before` can still be looked at. */
export type Found =
  | { readonly state: "none" }
  | { readonly state: "pending"; readonly before: Walkthrough | null }
  | { readonly state: "failed"; readonly before: Walkthrough | null; readonly problem: Problem }
  | {
      readonly state: "there";
      readonly walk: Walkthrough;
      readonly standing: Standing;
      /** The same of the stops that tell what a push brought. */
      readonly news: Standing;
    };

/** Why a turn ended early, as its conversation says. */
export type Why =
  | Exclude<Reading, { state: "read" }>
  | {
      readonly state: "read";
      /** In the words that came with a failure. */
      readonly reason: string | null;
      readonly canGoOn: boolean;
      /** Why it takes nothing more. */
      readonly over: string | null;
    };

/** How it goes with the last turn of one. */
export type How =
  | {
      readonly kind: "writing";
      /** What it looks at. */
      readonly doing: string | null;
      /** Why it is not followed any more; it may still be written. */
      readonly lost: Problem | null;
    }
  /** `isClosed`: the reader knows of that end, as they closed it or stopped it themselves. */
  | {
      readonly kind: "early";
      readonly outcome: Exclude<AiOutcome, "done">;
      readonly why: Why;
      readonly isClosed: boolean;
    }
  | { readonly kind: "done"; readonly isClosed: boolean };

/** A walkthrough that was asked for. */
export interface Written {
  readonly its: AiConversationSummary;
  readonly how: How;
  /** Whether the reader closed what said that there is something to go to. */
  readonly isReadyClosed: boolean;
  /** Whether they were shown why it ended, having asked for that. */
  readonly isRevealed: boolean;
  /** Whether they asked for that, and were not shown it yet. */
  readonly isWanted: boolean;
}

/** The last start from this page, for as long as no list has what it began. */
export type Start =
  | { readonly state: "asking"; readonly act: Begin }
  | { readonly state: "begun"; readonly started: AiStarted }
  | {
      readonly state: "refused";
      readonly act: Begin;
      readonly text: string;
      /** What helps: the same again, reading the change again, or nothing. */
      readonly remedy: "again" | "refresh" | null;
    };

export interface Facts {
  readonly scope: string;
  /** Whether it is known who answers; and whether anyone does. */
  readonly setUp: Reading;
  readonly isReady: boolean;
  /** The list of what was asked for. */
  readonly list: Reading;
  /** What it could not tell of this view: then it is not known what there is. */
  readonly untold: Problem | null;
  /** Whether that has any walkthrough of this view. */
  readonly hasAny: boolean;
  /** Whether a walkthrough is on screen. */
  readonly isOnScreen: boolean;
  /** That one, or the only one there is; `written` is null when none was asked for. */
  readonly shown: { readonly found: Found; readonly written: Written | null };
  /** Another one that is told of beside the one on screen. */
  readonly beside: { readonly found: Found; readonly written: Written } | null;
  readonly start: Start | null;
  /** Whether the commits are still being read. */
  readonly isLoading: boolean;
  /** Whether the reader is, or was, at a stop of the one on screen. */
  readonly isEntered: boolean;
  /** Whether they are at what a push brought, or where that is offered. */
  readonly news: "at" | "offered" | null;
  /** Whether they are still to be told what a push did to the one on screen. */
  readonly isPushNew: boolean;
  /** The one they were in is gone; `isKept` when purr has something of it still. */
  readonly lost: { readonly isKept: boolean } | null;
  /** Whether the walkthrough's side of the sidebar is open. */
  readonly isListOpen: boolean;
}

/* ------------------------------------------------------------ what can be pressed */

/** Can be done whatever is read. */
export type Free =
  | { readonly does: "read"; readonly again: () => void }
  /** Forgets the start that was refused, and reads the change again. */
  | { readonly does: "refresh" }
  | {
      readonly does: "seeWhy";
      readonly its: AiConversationSummary;
      /** What has to be read before there is a reason to see. */
      readonly first: (() => void) | null;
    }
  | ({ readonly does: "stop" } & AiStarted)
  | { readonly does: "setUp" }
  | Close;

/** Says no more of that. */
type Close =
  | { readonly does: "closeStart" }
  | { readonly does: "closeLost" }
  | { readonly does: "closePush"; readonly walk: Walkthrough }
  | { readonly does: "closeReady"; readonly its: AiConversationSummary };

interface CloseEnd {
  readonly does: "closeEnd";
  readonly its: AiConversationSummary;
}

/** Chooses among walkthroughs, or lets go of one: only once it is read which there are. */
export type Choose =
  | { readonly does: "go"; readonly id: string }
  | { readonly does: "goToNews" }
  | { readonly does: "showAll" }
  | CloseEnd;

/** Has something written: only once it is read what there is, and while nothing is written. */
export type Begin =
  | { readonly does: "begin"; readonly subject: WalkSubject }
  | ({ readonly does: "goOn" } & AiStarted);

export type Act = Free | Choose | Begin;

export interface Offer<A extends Act = Act> {
  readonly label: string;
  /** Null for what cannot be done yet. */
  readonly act: A | null;
  readonly isBusy?: boolean;
}

/* ------------------------------------------------------------ what is said */

/** One thing that is said in the sidebar, with what can be done about it. */
export type Block<A extends Act = Act> = {
  readonly key: string;
  readonly text: string;
  readonly offers: readonly Offer<A>[];
} &
  /** `left`: what there still is to do of an end that the reader knows of, which is no hurry. */
  (
    | { readonly kind: "start" | "busy" | "problem" | "note" | "left" }
    | {
        readonly kind: "running";
        /** How far it is. */
        readonly far: string;
        readonly hint: string | null;
      }
    /** The reason of an end that was not closed. */
    | {
        readonly kind: "end";
        readonly its: AiConversationSummary;
        readonly title: string | null;
        readonly isWanted: boolean;
      }
  );

export interface Notice<A extends Act = Act> {
  readonly key: string;
  readonly words: string;
  readonly offer: Offer<A> | null;
  readonly close: Close | Extract<A, CloseEnd>;
}

interface Say<A extends Act> {
  /** In the sidebar: under the list, or in its place while there is none. */
  readonly blocks: readonly Block<A>[];
  /** The one of their offers that is the first thing to do. */
  readonly main: Offer<A> | null;
  /** Over the page. */
  readonly notice: Notice<A> | null;
}

/** For a page that waited for what is new: why there is no more of it, where that can be seen. */
interface EndedShort {
  readonly why: { readonly text: string | null; readonly offer: Offer<Free> } | null;
}

/** What a state does not have in its type cannot be offered in it. */
export type Telling = {
  /** Null while there is nothing to have a menu for. */
  readonly menu: { readonly canWrite: boolean; readonly canDelete: boolean } | null;
  /** Null unless the one on screen ended early. */
  readonly short: EndedShort | null;
  /** What the reader knows by where they are, and what is over: to be done without a press. */
  readonly byItself: readonly (Close | CloseEnd)[];
} & (
  | ({ readonly state: "unread" } & Say<Free>)
  | ({ readonly state: "running" } & Say<Free | Choose>)
  | ({ readonly state: "still" } & Say<Act>)
);

/* ------------------------------------------------------------ words */

const HIDDEN = "Your filter hides all of it.";

const count = (n: number, one: string): string =>
  `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

/** What a reader calls what `scope` shows. */
const nameOfView = (scope: string): string =>
  scope === HEAD_SCOPE
    ? "this pull request"
    : parseScope(scope)?.kind === "commit"
      ? "this commit"
      : "these changes";

const loadingText = ({ isLoading }: Facts): string =>
  isLoading ? "The change is still loading…" : "Loading…";

const explanations = (n: number, are: string, is: string): string =>
  n === 1 ? `1 explanation ${is}` : `${String(n)} explanations ${are}`;

const pushWords = ({ push }: Walkthrough): string => {
  const { added = 0, old = 0, gone = 0 } = push ?? {};
  const said = [
    ...(added > 0 ? [`${count(added, "line")} ${added === 1 ? "is" : "are"} new`] : []),
    ...(old > 0 ? [explanations(old, "are from before that", "is from before that")] : []),
    ...(gone > 0 ? [explanations(gone, "are gone", "is gone")] : []),
  ];
  return `The change was updated: ${said.join(", ")}`;
};

/* ------------------------------------------------------------ one of them */

/** One of the walkthroughs, with what its place on the page changes. */
interface One extends Written {
  readonly found: Found;
  readonly isBeside: boolean;
}

const onesIn = ({ shown, beside }: Facts): { own: One | null; other: One | null } => ({
  own: shown.written && { ...shown.written, found: shown.found, isBeside: false },
  other: beside && { ...beside.written, found: beside.found, isBeside: true },
});

type Early = One & { readonly how: Extract<How, { kind: "early" }> };
type Done = One & { readonly how: Extract<How, { kind: "done" }> };
type Running = One & { readonly how: Extract<How, { kind: "writing" }> };

const isEarly = (one: One | null): one is Early => one?.how.kind === "early";
const isDone = (one: One | null): one is Done => one?.how.kind === "done";
const isRunning = (one: One | null): one is Running => one?.how.kind === "writing";

/** One that ended early, as its reader does not know yet. */
const isOpenEnd = (one: One | null): one is Early => isEarly(one) && !one.how.isClosed;

/** One that was written, while there is none of it to show; until the reader closes that. */
const isUnshown = (one: One | null): one is Done =>
  isDone(one) && one.found.state === "none" && !one.how.isClosed;

/** What there is to look at, also when it is from before. */
const readableIn = (found: Found): Walkthrough | null =>
  found.state === "there" ? found.walk : found.state === "none" ? null : found.before;

const isHidden = ({ found }: One): boolean =>
  found.state === "there" && found.standing === "hidden";

/** Whether it is another one, with a stop to go to. */
const canBeChosen = ({ found, isBeside }: One): boolean =>
  isBeside && found.state === "there" && found.standing !== "none";

/** Whether it tells what a push brought to the walkthrough on screen. */
const isNews = ({ its, isBeside }: One): boolean => !isBeside && isAboutNew(its.subject);

/** Whether its conversation wrote stops, and not only what it went on from. */
const hasOwn = (one: One): boolean =>
  one.found.state === "there" && (!isNews(one) || one.found.news !== "none");

/** How much of the change has no stop, in percent. */
const leftIn = (found: Found): number =>
  found.state === "there" ? 100 - writtenOf(found.walk).percent : 0;

const subjectOf = ({ isBeside }: One): string => (isBeside ? "The new walkthrough" : "It");

const titleOf = (one: One, subject: string): string =>
  hasOwn(one)
    ? `${subject} stopped early`
    : isNews(one)
      ? "What is new could not be told"
      : `The ${one.isBeside ? "new " : ""}walkthrough could not be written`;

const reasonOf = (
  one: Early,
  { reason, canGoOn, over }: Extract<Why, { state: "read" }>,
): string => {
  const { outcome } = one.how;
  const since =
    outcome === "unwatched"
      ? ", since nobody had it open"
      : outcome === "cut"
        ? ", since purr was closed"
        : "";
  const left = canBeChosen(one) ? 0 : leftIn(one.found);
  const said = [
    outcome === "failed"
      ? (reason ?? "Something went wrong.")
      : `${subjectOf(one)} stopped early${since}.`,
    outcome === "failed" || hasOwn(one)
      ? null
      : `There was no ${isNews(one) ? "new " : ""}stop yet.`,
    hasOwn(one) && !canGoOn ? over : null,
    left > 0 ? `${String(left)}% of the change has no stop yet.` : null,
    canBeChosen(one) && isHidden(one) ? HIDDEN : null,
  ];
  return said.filter((words) => words !== null).join(" ");
};

const WRITE: Offer<Begin> = { label: "Write a new one", act: { does: "begin", subject: ALL } };

/**
 * Whether the same conversation goes on, if it can. Without a stop there is nothing to go on from,
 * and whoever answers may be another one by now; but after a limit only the same one goes on without it.
 */
const isToGoOn = (one: Early): boolean => hasOwn(one) || one.how.outcome === "limit";

const goOnLabel = (one: Early): string =>
  isToGoOn(one) && one.how.outcome !== "failed" ? "Continue" : "Try again";

/** How there can be more of one that ended early; null while that is not known. */
const wayOnOf = (one: Early): Offer<Begin> | null => {
  const { its, how } = one;
  const { why } = how;
  if (why.state !== "read") return null;
  if (why.canGoOn && isToGoOn(one)) {
    const act = { does: "goOn", conversation: its.id, turn: its.turn } as const;
    return { label: goOnLabel(one), act };
  }
  if (hasOwn(one)) return WRITE;
  // The same once more, after what was there.
  const subject = isAboutNew(its.subject) ? ({ about: "new", after: its.id } as const) : ALL;
  return { label: "Try again", act: { does: "begin", subject } };
};

/** From the walkthrough on screen to another one, or to what hides that. */
const showNew = (one: One | null): Offer<Choose>[] => {
  if (one === null || !canBeChosen(one) || one.found.state !== "there") return [];
  return [
    isHidden(one)
      ? SHOW_ALL
      : { label: "Show the new one", act: { does: "go", id: one.found.walk.id } },
  ];
};

const SHOW_ALL: Offer<Choose> = { label: "Show all files", act: { does: "showAll" } };
const SET_UP: Offer<Free> = { label: "Set up AI", act: { does: "setUp" } };

const closeEnd = (one: One): Offer<Choose> => ({
  label: one.isBeside && !canBeChosen(one) ? "Keep the old one" : "Close",
  act: { does: "closeEnd", its: one.its },
});

/** The end that `one` had: its reason, or the read which that needs, with what can be done. */
const endBlock = <A extends Act>(
  one: Early,
  facts: Facts,
  offers: readonly Offer<A>[],
): Block<A | Free | Choose> => {
  const { its, how, isWanted } = one;
  const { why } = how;
  const key = `end:${turnKey(its)}`;
  if (why.state === "pending") {
    return waiting(key, `${subjectOf(one)} stopped early. ${loadingText(facts)}`);
  }
  if (why.state === "failed") {
    const { text, label, again } = why.problem;
    return {
      kind: "problem",
      key,
      text: `${subjectOf(one)} stopped early, and why could not be read. ${text}`,
      offers: [{ label, act: { does: "read", again } }, ...offers, closeEnd(one)],
    };
  }
  return {
    kind: "end",
    key,
    its,
    isWanted,
    title: how.outcome === "failed" ? titleOf(one, subjectOf(one)) : null,
    text: reasonOf(one, why),
    offers: [...offers, closeEnd(one)],
  };
};

const waiting = (key: string, text: string): Block<Free> => ({
  kind: "busy",
  key,
  text,
  offers: [],
});

/* ------------------------------------------------------------ what runs */

const stopOffer = ({ conversation, turn }: AiStarted): Offer<Free> => ({
  label: "Stop",
  act: { does: "stop", conversation, turn },
});

const runningBlock = <A extends Act>(
  one: Running,
  { isOnScreen }: Facts,
  offers: readonly Offer<A>[],
): Block<A | Free> => {
  const { its, found, how, isBeside } = one;
  const { doing, lost } = how;
  const key = `running:${its.id}`;
  const stop = stopOffer({ conversation: its.id, turn: its.running ?? its.turn });
  const what = isBeside
    ? "is writing a new walkthrough"
    : isNews(one)
      ? "is telling you what is new"
      : "is writing your walkthrough";
  const writes = `${its.answeredBy.name} ${what}`;
  if (lost !== null) {
    const { text, label, again } = lost;
    const follow = { label, act: { does: "read", again } } as const;
    const offered = [follow, ...offers, stop];
    return { kind: "problem", key, text: `${writes}. ${text}`, offers: offered };
  }
  const walk = readableIn(found);
  const written = walk === null ? null : writtenOf(walk);
  const hint = isOnScreen
    ? null
    : "You can look around meanwhile. purr tells you when the first stop is ready.";
  return {
    kind: "running",
    key,
    text: writes,
    far:
      written !== null && written.stops > 0
        ? `${count(written.stops, "stop")} so far, ${String(written.percent)}% of the change`
        : (doing ?? "Reading the change"),
    hint: isBeside && isHidden(one) ? HIDDEN : hint,
    offers: [...offers, stop],
  };
};

/** Every one that is written, each with its Stop, and with `offersOf` it. */
const runningBlocks = <A extends Act = never>(
  facts: Facts,
  offersOf: (one: One) => readonly Offer<A>[] = () => [],
): Block<A | Free>[] => {
  const { own, other } = onesIn(facts);
  const { start } = facts;
  const listed = [own, other].filter(isRunning);
  const isListed = (id: string): boolean => listed.some(({ its }) => its.id === id);
  const begun: Block<Free>[] =
    start?.state === "begun" && !isListed(start.started.conversation)
      ? [
          {
            kind: "busy",
            key: `running:${start.started.conversation}`,
            text: "Your walkthrough is being written",
            offers: [stopOffer(start.started)],
          },
        ]
      : [];
  return [...begun, ...listed.map((one) => runningBlock(one, facts, offersOf(one)))];
};

const isUnderWay = (facts: Facts): boolean =>
  facts.start?.state === "asking" || runningBlocks(facts).length > 0;

/** What there is before there is one. */
const startBlock = <A extends Act>({ scope }: Facts, offer: Offer<A>): Block<A> => ({
  kind: "start",
  key: "start",
  text: `Read ${nameOfView(scope)} one small step at a time, in the order that makes sense.`,
  offers: [offer],
});

/** The way to the first one; `act` is null while it cannot be asked for. */
const startOffer = <A extends Act>({ isReady, start }: Facts, act: A | null): Offer<A | Free> =>
  isReady
    ? { label: "Walk me through it", act, isBusy: start?.state === "asking" }
    : { label: "Set up AI first", act: { does: "setUp" } };

/** What was asked for, before it runs; `isAlone` when nothing else is said. */
const askingBlocks = (facts: Facts, isAlone: boolean): Block<Free>[] =>
  facts.start?.state !== "asking" || runningBlocks(facts).length > 0
    ? []
    : isAlone && !facts.isOnScreen
      ? [startBlock(facts, startOffer<Free>(facts, null))]
      : [waiting("asking", "Starting…")];

/* ------------------------------------------------------------ the notice */

const readyWords = ({ how, isBeside }: One): string =>
  how.kind === "done"
    ? `${isBeside ? "The new" : "Your"} walkthrough is ready`
    : `Stop 1${isBeside ? " of the new walkthrough" : ""} is ready`;

/** Whether the reader is in it, and is told what a push brought. */
const isToldNews = (one: One, { isEntered }: Facts): boolean => isEntered && isNews(one);

/** Whether there can be something of `one` that the reader neither knows nor sees where they are. */
const isUntold = (one: One | null, facts: Facts): one is One => {
  if (one === null || one.isRevealed) return false;
  if (one.how.kind !== "writing" && one.how.isClosed) return false;
  return isToldNews(one, facts) ? facts.news === null : one.isBeside || !facts.isEntered;
};

/** The way to the reason, by the read that it needs; null while that is on its way. */
const whyOf = (its: AiConversationSummary, why: Why): EndedShort["why"] => {
  if (why.state === "pending") return null;
  if (why.state === "read") {
    return { text: null, offer: { label: "See why", act: { does: "seeWhy", its, first: null } } };
  }
  const { text, label, again } = why.problem;
  return {
    text: `Why could not be read. ${text}`,
    offer: { label, act: { does: "seeWhy", its, first: again } },
  };
};

const endNotice = (one: Early): Notice<Free | Choose> => {
  const { its, how, isBeside } = one;
  const title = titleOf(one, `${isBeside ? "The new" : "Your"} walkthrough`);
  const why = whyOf(its, how.why);
  return {
    key: `end:${turnKey(its)}`,
    words: how.why.state === "failed" ? `${title}, and why could not be read` : title,
    offer: why?.offer ?? null,
    close: { does: "closeEnd", its },
  };
};

const noticeOf = (one: One, facts: Facts): Notice<Free | Choose> | null => {
  const { its, found, how, isReadyClosed } = one;
  const isTold = isToldNews(one, facts);
  const standing = found.state !== "there" ? "none" : isTold ? found.news : found.standing;
  if (found.state !== "there" || standing === "none") return isEarly(one) ? endNotice(one) : null;
  if (isReadyClosed) return null;
  const words = isTold ? "What is new is ready" : readyWords(one);
  const go: Offer<Choose> = isTold
    ? { label: "Go to it", act: { does: "goToNews" } }
    : { label: "Go to stop 1", act: { does: "go", id: found.walk.id } };
  return {
    key: `ready:${its.id}`,
    words: standing === "hidden" ? `${words}, but your filter hides all of it` : words,
    offer: standing === "hidden" ? SHOW_ALL : go,
    // Of one that ended early they do not know yet why.
    close: { does: how.kind === "done" ? "closeEnd" : "closeReady", its },
  };
};

/** `noticeOf` while not all is read: that there is something, and what is to be read first. */
const unreadNoticeOf = (one: One, facts: Facts, { problem }: Unread): Notice<Free> | null => {
  const { its, found, how, isBeside, isReadyClosed } = one;
  const walk = readableIn(found);
  const isReady = walk !== null && stopsOf(walk).length > 0 && !isToldNews(one, facts);
  // Under the switch it is said already that it could not be read.
  const isSaid = problem !== null && facts.isListOpen;
  const isNothing = !isReady && (problem === null || how.kind === "writing");
  if (isReadyClosed || isSaid || isNothing) return null;
  return {
    key: `ready:${its.id}`,
    words:
      problem === null
        ? `${readyWords(one)}. ${loadingText(facts)}`
        : `${isBeside ? "The new" : "Your"} walkthrough could not be read`,
    offer: problem && readOffer(problem),
    close: { does: "closeReady", its },
  };
};

/** What a push did, once: it is in the list, and `tell` has it told. */
const pushNotice = <A extends Act>(
  { shown, isPushNew }: Facts,
  tell: Offer<A> | null,
): Notice<A | Free> | null => {
  const walk = readableIn(shown.found);
  return !isPushNew || walk === null
    ? null
    : { key: "push", words: pushWords(walk), offer: tell, close: { does: "closePush", walk } };
};

const lostNotice = <A extends Act>(isKept: boolean, go: A | null): Notice<A | Free> => {
  const why = isKept
    ? "The walkthrough you were in cannot be shown any more"
    : "The walkthrough you were in was deleted";
  return {
    key: "lost",
    words: go === null ? why : `${why}. There is another one`,
    offer: go && { label: "Go to its first stop", act: go },
    close: { does: "closeLost" },
  };
};

/** One thing at a time, of another walkthrough first. */
const noticeIn = <A extends Act = never>(
  facts: Facts,
  tell: Offer<A> | null,
): Notice<A | Free | Choose> | null => {
  const { own, other } = onesIn(facts);
  if (facts.lost !== null) {
    const { found } = facts.shown;
    const isThere = own !== null && found.state === "there" && found.standing === "ready";
    return lostNotice(facts.lost.isKept, isThere ? { does: "go", id: found.walk.id } : null);
  }
  return (
    [other, own]
      .filter((one) => isUntold(one, facts))
      .map((one) => noticeOf(one, facts))
      .find((notice) => notice !== null) ?? pushNotice(facts, tell)
  );
};

/* ------------------------------------------------------------ what can be begun next */

/** The one thing that can be begun, and what it is about; `offer` is null while nothing helps. */
interface Next {
  readonly of: "refused" | "older" | "push" | "other" | "own" | "nothing";
  readonly text?: string;
  readonly offer: Offer<Begin | Free> | null;
}

/** What a push left to be told; also when what is on screen is not all that was written. */
const afterPush = ({
  shown: { found, written },
}: Facts): (Next & { readonly offer: Offer<Begin> }) | null => {
  if (found.state !== "there" || written === null) return null;
  const { isOlder, push, conversation } = found.walk;
  if (isOlder === true) {
    const text = "This walkthrough went on after this, but the rest of it cannot be shown here.";
    return { of: "older", text, offer: WRITE };
  }
  const added = push?.added ?? 0;
  if (added === 0) return null;
  const subject = { about: "new", after: conversation } as const;
  return {
    of: "push",
    text: `${count(added, "line")} ${added === 1 ? "is" : "are"} new since this was written.`,
    offer: { label: "Walk me through what's new", act: { does: "begin", subject } },
  };
};

const nextIn = (facts: Facts): Next | null => {
  const { own, other } = onesIn(facts);
  const { start, isOnScreen, shown } = facts;
  if (start?.state === "refused") {
    const again = { label: "Try again", act: start.act };
    return { of: "refused", offer: start.remedy === "again" ? again : null };
  }
  const push = afterPush(facts);
  if (push !== null) return push;
  if (isUnshown(other)) return { of: "other", offer: WRITE };
  if (isOpenEnd(other) && !canBeChosen(other)) return { of: "other", offer: wayOnOf(other) };
  if (isUnshown(own)) return { of: "own", offer: WRITE };
  if (isOpenEnd(own)) return { of: "own", offer: wayOnOf(own) };
  if (!isOnScreen) {
    const offer = { label: "", act: { does: "begin", subject: ALL } } as const;
    return shown.found.state === "none" ? { of: "nothing", offer } : null;
  }
  if (!isEarly(own)) return null;
  // The reader closed the reason, and not the work: how that goes on is known by the same read.
  const { why } = own.how;
  if (why.state === "failed") return { of: "own", offer: readOffer(why.problem) };
  if (why.state === "pending") return { of: "own", offer: { label: goOnLabel(own), act: null } };
  const offer = wayOnOf(own);
  // Another one can be had by the menu, once anyone answers.
  return offer === WRITE && facts.isReady ? null : { of: "own", offer };
};

/** What is said of `one` once it ended, with `next`, which can be begun of it. */
const endedBlocks = (one: One | null, facts: Facts, next: readonly Offer[]): Block[] => {
  if (one === null || one.how.kind === "writing") return [];
  const { its, found, how, isBeside } = one;
  if (isOpenEnd(one)) return [endBlock(one, facts, [...showNew(one), ...next])];
  const key = `ended:${its.id}`;
  if (isUnshown(one)) {
    const text = `The ${isBeside ? "new " : ""}walkthrough that was written cannot be shown for this version any more.`;
    return [{ kind: "problem", key, text, offers: [...next, closeEnd(one)] }];
  }
  if (canBeChosen(one)) {
    const text =
      how.kind === "done"
        ? "The new walkthrough is ready."
        : "There is a new walkthrough, which stopped early.";
    const words = isHidden(one) ? `${text} ${HIDDEN}` : text;
    return [{ kind: "note", key, text: words, offers: showNew(one) }];
  }
  if (isBeside && how.kind === "done" && !how.isClosed) {
    const text = "The new walkthrough is written, but this view shows none of its lines.";
    return [{ kind: "note", key, text, offers: [closeEnd(one)] }];
  }
  if (next.length === 0) return [];
  // In the place of a reason that was closed.
  const left = leftIn(found);
  const words =
    left > 0
      ? `${String(left)}% of the change has no stop yet.`
      : "This walkthrough was not finished.";
  const text =
    how.kind === "early" && how.why.state === "failed"
      ? `${words} How it can go on could not be read. ${how.why.problem.text}`
      : words;
  return [{ kind: "left", key, text, offers: next }];
};

const pushBlock = (text = "", offers: readonly Offer[]): Block => ({
  kind: "note",
  key: "push",
  text,
  offers,
});

const REFRESH: Offer<Free> = { label: "Refresh", act: { does: "refresh" } };

const refusedBlocks = ({ start, isOnScreen }: Facts, next: readonly Offer[]): Block[] => {
  if (start?.state !== "refused") return [];
  const { text, remedy } = start;
  const close: Offer[] = isOnScreen ? [{ label: "Close", act: { does: "closeStart" } }] : [];
  const offers = [...(remedy === "refresh" ? [REFRESH] : next), ...close];
  return [{ kind: remedy === null ? "note" : "problem", key: "refused", text, offers }];
};

/* ------------------------------------------------------------ all of it */

/** What is not known yet of what there is; `problem` is null while it is on its way. */
interface Unread {
  readonly problem: Problem | null;
}

const unreadIn = ({ setUp, list, untold, shown, beside }: Facts): Unread | null => {
  const reads = [setUp, list, shown.found, ...(beside === null ? [] : [beside.found])];
  const problems = reads.flatMap((read) => (read.state === "failed" ? [read.problem] : []));
  if (untold !== null) problems.push(untold);
  const [first] = problems;
  if (first === undefined) {
    return reads.some(({ state }) => state === "pending") ? { problem: null } : null;
  }
  const again = (): void => {
    for (const problem of problems) problem.again();
  };
  return { problem: { ...first, again } };
};

const readOffer = ({ label, again }: Problem): Offer<Free> => ({
  label,
  act: { does: "read", again },
});

const isSame = (one: Act, other: Act): boolean => {
  if (one.does === "go" && other.does === "go") return one.id === other.id;
  if (one.does === "begin" && other.does === "begin") {
    return isAboutNew(one.subject) === isAboutNew(other.subject);
  }
  return one.does === other.does;
};

/**
 * The first thing to do of what `blocks` offer, by the `order` of what counts; or else the way to a
 * first walkthrough. Null when the notice has the same: then it is that.
 */
const mainOf = <A extends Act>(
  blocks: readonly Block<A>[],
  notice: Notice<A> | null,
  ...order: Act["does"][]
): Offer<A> | null => {
  const offers = blocks.flatMap((block) => (block.kind === "left" ? [] : block.offers));
  const main =
    order.flatMap((does) => offers.find(({ act }) => act?.does === does) ?? []).at(0) ??
    blocks.find(({ kind }) => kind === "start")?.offers[0];
  if (main === undefined) return null;
  const its = notice?.offer?.act ?? null;
  return main.act !== null && its !== null && isSame(main.act, its) ? null : main;
};

const tellUnread = (facts: Facts, unread: Unread): Say<Free> => {
  const { own, other } = onesIn(facts);
  const { isOnScreen, isReady, setUp, list, isLoading, lost, shown } = facts;
  const { problem } = unread;
  const notice =
    lost !== null
      ? lostNotice<Free>(lost.isKept, null)
      : ([other, own]
          .filter((one) => isUntold(one, facts))
          .map((one) => unreadNoticeOf(one, facts, unread))
          .find((one) => one !== null) ?? pushNotice<Free>(facts, null));
  const running = runningBlocks(facts);
  if (problem !== null) {
    const read = readOffer(problem);
    const more = !isOnScreen && !isReady && setUp.state === "read" ? [SET_UP] : [];
    const offers = [read, ...more];
    const block: Block<Free> = { kind: "problem", key: "unread", text: problem.text, offers };
    const blocks = [block, ...running];
    return { blocks, main: mainOf(blocks, notice, "read"), notice };
  }
  const now = [...running, ...askingBlocks(facts, true)];
  if (now.length > 0) return { blocks: now, main: mainOf(now, notice), notice };
  const wait = loadingText(facts);
  if (!isOnScreen && own === null && setUp.state === "read" && list.state === "read") {
    const offer = startOffer<Free>(facts, null);
    const more = isLoading && isReady ? [waiting("change", wait)] : [];
    const start = [startBlock(facts, offer), ...more];
    return { blocks: start, main: mainOf(start, notice), notice };
  }
  const ended = [own, other].flatMap((one) =>
    isOpenEnd(one)
      ? [waiting(`end:${turnKey(one.its)}`, `${subjectOf(one)} stopped early. ${wait}`)]
      : isDone(one) && one.isBeside
        ? [waiting(`ended:${one.its.id}`, `The new walkthrough is written. ${wait}`)]
        : [],
  );
  const isQuiet = isOnScreen && !(isLoading && shown.found.state === "pending");
  const blocks = ended.length > 0 || isQuiet ? ended : [waiting("change", wait)];
  return { blocks, main: null, notice };
};

const tellRunning = (facts: Facts): Say<Free | Choose> => {
  const { own, other } = onesIn(facts);
  const notice = noticeIn(facts, null);
  // What ended keeps its reason, over how it goes with the one that runs.
  const ends = [own, other].filter(isOpenEnd).map((one) => endBlock<never>(one, facts, []));
  const running = runningBlocks(facts, showNew);
  const asking = askingBlocks(facts, ends.length === 0);
  const blocks = [...ends, ...running, ...asking];
  return { blocks, main: mainOf(blocks, notice, "go", "showAll"), notice };
};

const tellStill = (facts: Facts): Say<Act> => {
  const { own, other } = onesIn(facts);
  const { isReady } = facts;
  const next = nextIn(facts);
  const push = afterPush(facts);
  const notice = noticeIn<Begin>(facts, isReady && push?.of === "push" ? push.offer : null);
  /** What can be begun of that, or what has to be done before. */
  const nextOf = (of: Next["of"]): Offer[] =>
    next?.of !== of || next.offer === null ? [] : [isReady ? next.offer : SET_UP];
  const isChoice = other !== null && canBeChosen(other);
  const ofOther = endedBlocks(other, facts, nextOf("other"));
  const start = startOffer<Act>(facts, { does: "begin", subject: ALL });
  const said: Block[] = [
    ...endedBlocks(own, facts, nextOf("own")),
    ...(isChoice ? [] : ofOther),
    ...refusedBlocks(facts, nextOf("refused")),
    ...(next?.of === "push" || next?.of === "older" ? [pushBlock(next.text, nextOf(next.of))] : []),
    ...(next?.of === "nothing" ? [startBlock(facts, start)] : []),
    // What there is to go to is said last, by the first thing to do.
    ...(isChoice ? ofOther : []),
  ];
  const isEmpty = said.length === 0 && !facts.isOnScreen;
  const blocks = isEmpty ? [waiting("change", loadingText(facts))] : said;
  const main = mainOf(blocks, notice, "go", "showAll", "begin", "goOn", "refresh", "read");
  return { blocks, main, notice };
};

/** For the page of who waited for what is new. */
const shortOf = (own: One | null, unread: Unread | null): EndedShort | null => {
  if (!isEarly(own)) return null;
  if (own.how.isClosed) return { why: null };
  if (unread === null) return { why: whyOf(own.its, own.how.why) };
  if (unread.problem === null) return { why: null };
  const { text, label, again } = unread.problem;
  return { why: { text, offer: { label, act: { does: "seeWhy", its: own.its, first: again } } } };
};

/** That the reader is where they see what they would be told, and what is over. */
const byItselfIn = (facts: Facts): (Close | CloseEnd)[] => {
  const { own, other } = onesIn(facts);
  const { start, isEntered, news } = facts;
  const isAtNews = own !== null && isToldNews(own, facts) && news === "at" && !own.isReadyClosed;
  const known = [own, other].filter((one) => {
    if (!isDone(one) || one.how.isClosed || one.found.state !== "there") return false;
    const isSeen = !one.isBeside && (isToldNews(one, facts) ? news !== null : isEntered);
    return isSeen || one.isReadyClosed;
  });
  return [
    ...(isAtNews ? [{ does: "closeReady", its: own.its } as const] : []),
    ...known.flatMap((one) => (one === null ? [] : [{ does: "closeEnd", its: one.its } as const])),
    // The one that runs is there in its place.
    ...(start?.state === "refused" && runningBlocks(facts).length > 0
      ? [{ does: "closeStart" } as const]
      : []),
  ];
};

/** Decides all that is said and offered, from all that is known. */
export const tellingOf = (facts: Facts): Telling => {
  const { hasAny, isReady } = facts;
  const { own } = onesIn(facts);
  const unread = unreadIn(facts);
  const short = shortOf(own, unread);
  if (unread !== null) {
    const menu = hasAny ? { canWrite: false, canDelete: false } : null;
    return { state: "unread", menu, short, byItself: [], ...tellUnread(facts, unread) };
  }
  const byItself = byItselfIn(facts);
  return isUnderWay(facts)
    ? {
        state: "running",
        menu: hasAny ? { canWrite: false, canDelete: true } : null,
        short,
        byItself,
        ...tellRunning(facts),
      }
    : {
        state: "still",
        menu: hasAny ? { canWrite: isReady, canDelete: true } : null,
        short,
        byItself,
        ...tellStill(facts),
      };
};
