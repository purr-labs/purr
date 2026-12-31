// Conversations with a model about a change. The server owns each one: a turn belongs to it, not
// to the request that started it or the pages that follow it, so a reload, a second window or a
// lost connection neither loses nor repeats anything, and only `start` and `reply` cost money.
//
// A conversation keeps the revisions it started on. It is in memory while it runs and as long as
// there is room, and in its file (`saved.ts`) until the reader deletes it or its change was closed
// for a week. It leaves memory with its owner (the change's account binding, or the ownership of
// a local change) and with what answers it, a key or a command; asked again, it goes on from its
// file with what is set by then.
//
// The files of a change are its owner's (`prOwners.ts`). So a request that needs them opens the
// change first (`open`), and when the change is let go everything of it is saved and left before
// the next owner may read them (`release`): nothing here writes them after.
import { createHash, randomUUID } from "node:crypto";

import type {
  AiAnsweredBy,
  AiAnswerer,
  AiAskedPlace,
  AiFollowed,
  AiConversation,
  AiConversationsPayload,
  AiConversationSummary,
  AiOutcome,
  AiPart,
  AiStarted,
  AiTurn,
  AiTurnRecord,
  AiTurnState,
  AiView,
} from "@purr/api-types";
import { parseScope } from "@purr/scope";

import { requireTreeOf, RevisionMissingError } from "../git.ts";
import {
  toolsOf,
  type ConversationLimits,
  type Feature,
  type FeatureContext,
  type FollowUp,
  type ResultType,
} from "./features/feature.ts";
import {
  ProviderError,
  type AiProvider,
  type ProviderEvent,
  type ProviderSession,
} from "./providers/provider.ts";
import { BadRequest } from "../scope.ts";
import type { AboutChange } from "./about.ts";
import { allFound } from "./follow.ts";
import { saidIn, savedAs, type Said } from "./providers/retold.ts";
import { providerId } from "./answerer.ts";
import { placesIn } from "./places.ts";
import { AiRefusedError } from "./refusal.ts";
import {
  unreadable,
  type SavedConversation,
  type SavedConversations,
  type SavedHead,
  type SavedLeft,
  type SavedOwner,
  type SavedTurn,
} from "./saved.ts";
import type { RepoSides } from "./tools/repo.ts";
import {
  answered,
  isCarried,
  refused,
  resultsIn,
  type ResultRecord,
  type Tool,
  type ToolAnswer,
} from "./tools/tool.ts";
import { traceOf } from "./trace.ts";

/** For `JSON.stringify`: an object's fields by name. */
const inOrder = (_: string, value: unknown): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
    : value;

/** Who a conversation belongs to: a change, as served to one account in one binding of it. */
export interface ConversationOwner {
  /** Whose files its conversations are in: the same in every binding of the change to the account. */
  saved: SavedOwner;
  /** Whether it still is who it was: nothing is read, sent or shown once it isn't. */
  stands: () => boolean;
  /** Keeps it from being let go for lack of use, until the answer is called. */
  hold: () => () => void;
  /** Reads what is said of the change, as whom it belongs to, for as long as it is held. */
  about: AboutChange;
}

/** The change as a start finds it: the rest of what a feature is told comes from its owner. */
type PreparedChange = Pick<
  FeatureContext,
  "repo" | "title" | "description" | "find" | "carried"
> & {
  /**
   * The scope of the view with its commits in full, where a page may have shortened one: by the
   * next push the same letters can be another commit's. Without it, as `StartRequest.view` says.
   */
  scope?: string | null;
  /** Throws once nothing may begin there any more, as when something else runs. */
  mayBegin?: () => void;
};

export interface StartRequest {
  owner: ConversationOwner;
  /** The page's id for this start (`AiStartBody.start`). */
  start: string;
  feature: string;
  subject: unknown;
  /** The reader's own question, when they asked one. */
  question?: string | undefined;
  view: AiView;
  /** Who answers; without it, whoever is chosen for the feature. */
  answerer?: AiAnswerer | undefined;
  /** Opens the change here, which makes its files this purr's, and answers its clone. */
  open: () => Promise<string>;
  /**
   * The view asked about, checked to be the one the page showed. Its revisions are what the
   * conversation keeps, so a change that moves on after this is no reason to refuse it.
   */
  prepare: (signal: AbortSignal) => Promise<PreparedChange>;
}

interface MoreInOne extends Pick<StartRequest, "start" | "open"> {
  /** Throws once another conversation went on with this one: then nobody asks in it any more. */
  mustBeLast?: () => void;
}

interface GoOnRequest extends MoreInOne {
  /** As `AiGoOnBody.goOn`. */
  goOn: string;
}

interface MoreRequest extends MoreInOne {
  /** As `AiMoreBody.moreOn`. */
  moreOn: string;
}

export interface FollowUpRequest extends MoreInOne {
  text: string;
  /** What else of the change it is about. */
  more?: {
    subject: unknown;
    /** `FeatureContext.find`, in the versions of `repo`, which are the conversation's. */
    find: (
      places: readonly AiAskedPlace[],
      repo: RepoSides,
      signal: AbortSignal,
    ) => Promise<AiFollowed[]>;
  };
}

/** One more question in a conversation, or more of its last answer. */
export type ReplyRequest = FollowUpRequest | GoOnRequest | MoreRequest;

/** One page following one turn. Both are called synchronously, and nothing after either ends it. */
export interface Follower {
  record(record: AiTurnRecord): void;
  /** The conversation is gone: there is no end to wait for. */
  cut(): void;
}

/** What there can be several conversations of: a feature, asked on a view. */
export interface ConversationKind {
  feature: string;
  /** As `AiView.scope`: as its page wrote it, until that was looked up. */
  scope: string | null;
}

export interface AiConversations {
  start(request: StartRequest): Promise<AiStarted>;
  reply(owner: ConversationOwner, conversation: string, asked: ReplyRequest): Promise<AiStarted>;
  /** Asks a turn to stop. One that ended, or is stopping, is left as it is. */
  stop(owner: ConversationOwner, conversation: string, turn: string): void;
  /** This and the next five read or write files: the change has to be open here. */
  remove(owner: ConversationOwner, conversation: string): void;
  /**
   * Deletes all the owner has, or those `is` holds of, with what is still prepared for one. Of
   * those none goes while one of them cannot be read.
   */
  removeAll(owner: ConversationOwner, is?: (one: ConversationKind) => boolean): void;
  listAll(owner: ConversationOwner): AiConversationsPayload;
  /**
   * The conversations that `is` holds of: all there are, or an error while one of them could not be
   * read. What the others say of such a view is not known to be so: that one can have gone on from
   * them, or be the one that was meant.
   */
  allOf(owner: ConversationOwner, is: (one: ConversationKind) => boolean): AiConversationSummary[];
  read(owner: ConversationOwner, conversation: string): AiConversation;
  /** The reader saw how `turn` ended. Nothing, unless it is the last one and did. */
  seen(owner: ConversationOwner, conversation: string, turn: string): void;
  /** The versions the owner's conversations read, by their full ids. */
  versions(owner: ConversationOwner): ReadonlySet<string>;
  /**
   * Gives `follower` every record of the turn after `after`, then each new one as it comes, the
   * last being its `end` (given again to one that has it). Answers how to leave. Only for what is
   * in memory, as `stop`: a turn that is not has ended, and is read with its conversation.
   */
  follow(
    owner: ConversationOwner,
    conversation: string,
    turn: string,
    after: number,
    follower: Follower,
  ): () => void;
  /** The clones conversations read. */
  dirs(): ReadonlySet<string>;
  /** Lets go of the conversations whose owner or provider no longer stands. */
  sweep(): void;
  /**
   * `change` was closed in every window: stops what is asked in it, and lets its models go. All of
   * it stays saved.
   */
  closed(change: string): void;
  /**
   * Takes what is idle of `change` out of memory, so that nothing here writes its files; false
   * when something is being asked in it.
   */
  setDown(change: string): boolean;
  /** Deletes all there is, of every change, but what another purr has or may have. */
  removeEverything(): Promise<SavedLeft>;
  /** `change` is about to be let go: gives up what has not begun yet, which may wait for it. */
  releasing(change: string): void;
  /**
   * Lets go of all of `change`: resolves once the models did and it is saved, or after `closeMs`,
   * saved as it is by then. Nothing of it is written after.
   */
  release(change: string): Promise<void>;
  /** Ends everything, and resolves once the models let go, or after `closeMs`. */
  close(): Promise<void>;
}

/** What no conversation, and all of them together, may pass. */
export interface ConversationCeilings extends ConversationLimits {
  conversations: number;
  /** Turns running at once, those still being let go included. */
  running: number;
  /** What all of them hold together, counted as `chars` is, and what their sessions keep. */
  totalChars: number;
  /**
   * Starts remembered once their conversation is gone, the latest ones, so that repeating one
   * doesn't pay again. One whose conversation is there, or being prepared, always is, unless it
   * only joined it.
   */
  starts: number;
  /** How long the code an answer names is looked for, once it is whole. */
  placesMs: number;
  /**
   * How often a turn looks whether its owner and provider still stand: another purr can change
   * either, and a model that says nothing gives no other occasion to notice.
   */
  standingMs: number;
  /** How often a running answer is saved, when something was added to it. */
  savingMs: number;
  /** How long a stopped turn waits for its model to let go, before it ends without that. */
  stopMs: number;
  /** How long closing waits for the models to let go. */
  closeMs: number;
}

const CEILINGS: ConversationCeilings = {
  steps: 100,
  ms: 15 * 60_000,
  chars: 1_000_000,
  tokens: 500_000,
  turns: 50,
  conversations: 30,
  running: 4,
  totalChars: 10_000_000,
  starts: 1000,
  placesMs: 3000,
  standingMs: 2000,
  savingMs: 5000,
  // An agent is told to stop, then killed: that takes it a second or two.
  stopMs: 5000,
  // Below `SHUTDOWN_GRACE_MS`, when purr exits whatever still runs.
  closeMs: 1500,
};

/** What a turn has before it is answered. */
interface Beginning {
  prompt: string;
  records?: readonly AiTurnRecord[];
}

/** The least room a turn starts with for its answer, so that none is paid for only to be cut. */
const LEAST_ANSWER_CHARS = 100;
/** What a turn that begins so may take of what one may add. */
const roomFor = ({ prompt, records = [] }: Beginning): number =>
  charsOf(prompt, records) + LEAST_ANSWER_CHARS;

/** What was asked and said in a conversation, and what it and its session have besides. */
const heldBy = ({ turns, session }: ConversationState): number =>
  turns.reduce((sum, { chars, carriedChars }) => sum + chars + carriedChars, session?.held() ?? 0);

/** For the reader, when the clone lost the revisions a conversation reads. */
const REVISION_GONE = new AiRefusedError("ai-version-gone").message;

/** Failures of what was chosen to answer: it will not come back for this conversation. */
const LASTING_FAILURES: readonly string[] = ["no-model", "no-effort"];

/** Whether `view` is of the whole change, which has a scope of its own too. */
const isWhole = ({ scope }: AiView): boolean =>
  scope === null || parseScope(scope)?.kind === "head";

/** The sides a conversation reads, which began on `view`. */
const sidesOf = (view: AiView, { dir, before, after }: RepoSides): RepoSides => ({
  dir,
  before,
  after,
  isWhole: isWhole(view),
});

/** The highest number that the id of one of `results` ends with; 0 without one. */
export const lastNumberOf = (results: readonly Pick<ResultRecord, "id">[]): number =>
  results.reduce((last, { id }) => Math.max(last, Number(/\d+$/.exec(id)?.[0] ?? 0)), 0);

/** The question the last answer in `turns` is to; an answer that went on has none of its own. */
const lastAsked = (turns: readonly Pick<Turn, "question">[]): string | null =>
  turns.findLast((turn) => turn.question !== null)?.question ?? null;

/** How to ask for more of the last answer in `turns`; null when it is not a whole, short one. */
const moreOf = (
  { more }: Feature,
  turns: readonly Pick<Turn, "question" | "outcome">[],
): string | null =>
  more !== undefined && turns.at(-1)?.outcome === "done" && more.isShort(lastAsked(turns))
    ? more.text
    : null;

/**
 * Whether an answer that ended so can go on: one that a limit stopped, and one that ended early in
 * any other way where the feature tells the model what it has saved by then.
 */
const canGoOnAfter = (feature: Feature, outcome: AiOutcome | null): boolean =>
  outcome === "limit" || (feature.goOn !== undefined && outcome !== null && outcome !== "done");

/**
 * Asks for the rest of the last answer in `turns`, which a limit stopped. It names the question:
 * a model that starts again may be told only a part of what was asked.
 */
const goOnWith = (turns: readonly Pick<Turn, "question">[]): string => {
  const question = lastAsked(turns);
  return [
    "You were stopped before you had finished your answer.",
    ...(question ? [`The question was:\n${question}`] : []),
    "Go on from there and finish it. The reader still has what you wrote, so don't repeat it.",
  ].join("\n\n");
};

/** How many start ids that joined a turn are saved with it, after its own. */
const SAVED_JOINS = 20;

interface Turn {
  id: string;
  /** The start ids it answers: its own, then those that joined it. */
  starts: string[];
  /** The digest of what they asked. */
  asked: string;
  question: string | null;
  subject: unknown;
  prompt: string;
  answeredBy: AiAnsweredBy;
  state: AiTurnState;
  records: AiTurnRecord[];
  followers: Set<Follower>;
  /** Aborts when the turn must stop; `outcome` then says why. */
  stopping: AbortController;
  outcome: AiOutcome | null;
  /** Whether it goes on without the limits that keep an answer's cost down (`limitsIn`). */
  isUnlimited: boolean;
  /** Whether it used more tokens than it may: it can end by itself, but does nothing more. */
  isSpent: boolean;
  steps: number;
  chars: number;
  /** What it has from an earlier conversation, which is no part of what it may add. */
  carriedChars: number;
  /**
   * What its conversation may hold whatever the others do: what it held before, the question, and
   * the least its answer takes.
   */
  room: number;
  unwatched: NodeJS.Timeout | undefined;
}

/** What became of a start id so far. */
interface Begins {
  /** It asks something new. Until that is known it may be one that began in an earlier purr. */
  isNew: boolean;
  /** The same was being answered already, so it began nothing. */
  isJoin: boolean;
}

/** What a start id began, or joined. */
interface Start extends Begins {
  asked: string;
  /** Who was to answer: the same question to another one is not the same. Null for a reply. */
  by: string | null;
  started: Promise<AiStarted> | AiStarted;
}

interface ConversationState {
  id: string;
  owner: ConversationOwner;
  feature: Feature;
  subject: unknown;
  view: AiView;
  repo: RepoSides;
  limits: ConversationLimits;
  instructions: string;
  answerer: AiAnswerer;
  provider: AiProvider;
  turns: Turn[];
  /** The turn that has not ended. */
  running: Turn | null;
  /** Resolves once the model let go of the last turn. */
  ran: Promise<void>;
  /** Stops waiting for the model of the running turn: its place and its clocks are free. */
  abandon: () => void;
  /** The number in the id of the last result that was saved. */
  results: number;
  over: string | null;
  /** The last turn whose end the reader saw. */
  seen: string | null;
  usedAt: number;
  /** Whether its last turn left something to go to (`FeatureContent`), once that ended. */
  hasContent?: boolean | undefined;
  /** Whether its file is behind. */
  changed: boolean;
  /** Whether it left memory, or was deleted: nothing of it is kept or saved any more. */
  gone: boolean;
  /** Missing only while the session is being made, before there is a turn. */
  session?: ProviderSession;
}

interface Conversation extends ConversationState {
  session: ProviderSession;
}

/** Work for a turn that has not begun, given up once what it is for no longer `stands`. */
interface Preparation {
  owner: ConversationOwner;
  /** The conversation a reply is for. */
  conversation: string | null;
  /** The conversation it begins, when it begins one. */
  begins?: ConversationKind;
  stands: () => boolean;
  controller: AbortController;
}

const isSameOwner = (one: ConversationOwner, other: ConversationOwner): boolean =>
  one.saved.change === other.saved.change && one.saved.account === other.saved.account;

/** What counts as `tokens`: input read again from the vendor's cache costs a tenth, at most. */
const tokensOf = (usage: Extract<AiPart, { kind: "usage" }>): number =>
  usage.inputTokens - usage.cachedTokens * 0.9 + usage.outputTokens;

const OVER = refused("This turn is over.");

/** `records` with text that came in pieces joined, under the last piece's `seq`. */
const joined = (records: readonly AiTurnRecord[]): AiTurnRecord[] => {
  const out: AiTurnRecord[] = [];
  let pieces: string[] = [];
  for (const [index, record] of records.entries()) {
    if (record.kind !== "text") {
      out.push(record);
      continue;
    }
    pieces.push(record.text);
    if (records[index + 1]?.kind === "text") continue;
    out.push({ ...record, text: pieces.join("") });
    pieces = [];
  }
  return out;
};

type Unnumbered = AiPart | { kind: "end"; outcome: AiOutcome };

/** How far a turn has come: the text of one that was read from its file is joined, so has gaps. */
const lastSeq = ({ records }: Pick<Turn, "records">): number => records.at(-1)?.seq ?? 0;

/** What a record counts for: its size as sent, so that one costs something however empty. */
const sizeOf = (record: AiTurnRecord): number => JSON.stringify(record).length + 1;

const sizeOfAll = (records: readonly AiTurnRecord[]): number =>
  records.reduce((sum, record) => sum + sizeOf(record), 0);

/** What a turn added that was asked `prompt` and has `records`: not what it began with. */
const charsOf = (prompt: string, records: readonly AiTurnRecord[]): number =>
  prompt.length + sizeOfAll(records.filter((record) => !isCarried(record)));

const carriedCharsOf = (records: readonly AiTurnRecord[]): number =>
  sizeOfAll(records.filter(isCarried));

/** `part` as the turn's next record, and its size. */
const nextRecord = (turn: Turn, part: Unnumbered): { record: AiTurnRecord; size: number } => {
  const record: AiTurnRecord = { seq: lastSeq(turn) + 1, ...part };
  return { record, size: sizeOf(record) };
};

/** Who answers it, as it says now. */
const answeredBy = ({ answerer, provider, session }: Conversation): AiAnsweredBy => ({
  provider: answerer.provider,
  name: provider.name,
  ...session.answering(),
});

/** A conversation as its file has it. */
const fileOf = (conversation: ConversationState): SavedConversation => {
  const { id, feature, subject, view, repo, instructions, answerer, turns } = conversation;
  const { over, seen, usedAt } = conversation;
  return {
    version: 1,
    id,
    feature: feature.id,
    subject,
    view,
    sides: { before: repo.before, after: repo.after },
    instructions,
    answerer: { provider: answerer.provider, model: answerer.model, effort: answerer.effort },
    over,
    seen,
    usedAt,
    turns: turns.map((turn) => ({
      id: turn.id,
      starts: [...turn.starts],
      asked: turn.asked,
      question: turn.question,
      subject: turn.subject,
      prompt: turn.prompt,
      answeredBy: turn.answeredBy,
      outcome: turn.outcome,
      records: joined(turn.records),
    })),
  };
};

/**
 * What `turn` may take. One without a limit may run as long and cost as much as it does, but purr
 * still has to hold what it says.
 */
const limitsIn = ({ limits }: ConversationState, { isUnlimited }: Turn): ConversationLimits =>
  isUnlimited
    ? {
        ...limits,
        steps: Number.POSITIVE_INFINITY,
        ms: Number.POSITIVE_INFINITY,
        tokens: Number.POSITIVE_INFINITY,
      }
    : limits;

/** A turn that ended, from its file. */
const turnFrom = (saved: SavedTurn): Turn => ({
  ...saved,
  isUnlimited: false,
  isSpent: false,
  state: "ended",
  followers: new Set(),
  stopping: new AbortController(),
  steps: 0,
  chars: charsOf(saved.prompt, saved.records),
  carriedChars: carriedCharsOf(saved.records),
  room: 0,
  unwatched: undefined,
});

/** What a list shows of a conversation, in memory as in its file. */
type Head = Omit<SavedHead, "version" | "starts" | "of" | "content">;

const headOf = (conversation: Conversation): Head => {
  const { id, feature, subject, view, repo, answerer, over, seen, usedAt, turns } = conversation;
  const last = turns.at(-1);
  return {
    id,
    subject,
    view,
    sides: { before: repo.before, after: repo.after },
    answerer,
    over,
    seen,
    usedAt,
    feature: feature.id,
    question: turns[0]?.question ?? null,
    answeredBy: last?.answeredBy ?? answeredBy(conversation),
    last: {
      turn: last?.id ?? "",
      outcome: last?.state === "ended" ? last.outcome : null,
    },
  };
};

/** As `headOf`, of one that is not in memory: each of its turns has ended. */
const headOfFile = (file: SavedConversation): Head => {
  const { id, feature, subject, view, sides, answerer, over, seen, usedAt, turns } = file;
  // A file has a turn at least.
  const last = turns.at(-1)!;
  return {
    id,
    feature,
    subject,
    view,
    sides,
    answerer,
    over,
    seen,
    usedAt,
    question: turns[0]?.question ?? null,
    answeredBy: last.answeredBy,
    last: { turn: last.id, outcome: last.outcome },
  };
};

/** A turn as a page gets it. */
const shown = (turn: Turn): AiTurn => ({
  id: turn.id,
  question: turn.question,
  subject: turn.subject,
  answeredBy: turn.answeredBy,
  state: turn.state,
  records: joined(turn.records),
  lastSeq: lastSeq(turn),
});

const refuseOver = (over: string): never => {
  throw new AiRefusedError(
    over === REVISION_GONE ? "ai-version-gone" : "ai-conversation-over",
    over,
  );
};

export const createAiConversations = (options: {
  features: readonly Feature[];
  /** Who is chosen to answer a feature now; null when nobody is. */
  answerer: (feature: string) => AiAnswerer | null;
  /** That one, ready to be asked; null when it cannot be. */
  provider: (answerer: AiAnswerer) => Promise<AiProvider | null>;
  /** Why a provider, by its id, cannot be asked now; null when it can. */
  whyNot: (provider: string) => string | null;
  saved: SavedConversations;
  /**
   * Whether a window has `change` open now, or had a moment ago. An answer without a limit goes on
   * only while one does; that a tab is saved, to be there next time, is not enough.
   */
  isShown: (change: string) => boolean;
  /** What a list of `change`'s conversations shows of them is another by now. */
  changed?: (change: string) => void;
  ceilings?: Partial<ConversationCeilings>;
  now?: () => number;
}): AiConversations => {
  const { saved, whyNot, isShown, changed = () => {}, now = Date.now } = options;
  const ceilings = { ...CEILINGS, ...options.ceilings };
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: live conversations, the least recently used first; left with their owner or provider, by `totalChars` and `conversations`, and on close
  const conversations = new Map<string, Conversation>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: conversations with a turn, each until its model let go, even once it left
  const busy = new Set<Conversation>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: what each start id began, the oldest first; those whose conversation is gone bounded by `starts`
  const starts = new Map<string, Start>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: turns and closing sessions, each until it settles
  const work = new Set<Promise<void>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: starts and replies whose turn has not begun, each until it does or fails
  const preparations = new Set<Preparation>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: conversations a reply is prepared for, each until its turn begins or it fails
  const replying = new Set<string>();
  let closed = false;
  let lastUse = 0;
  /** A time no other use of a conversation had, so that they have an order. */
  const useTime = (): number => (lastUse = Math.max(now(), lastUse + 1));

  const track = (task: Promise<void>): void => {
    work.add(task);
    void task.finally(() => work.delete(task));
  };

  /** Every conversation that takes up memory or reads a clone, the least recently used first. */
  const all = (): Set<Conversation> => new Set([...conversations.values(), ...busy]);

  /**
   * What all of them hold, each with a turn at least the room that started with, once `growing`
   * has taken `size` more.
   */
  const held = (growing?: ConversationState, size = 0): number => {
    let total = 0;
    for (const one of all()) {
      total += Math.max(heldBy(one) + (one === growing ? size : 0), one.running?.room ?? 0);
    }
    return total;
  };

  /**
   * Lets the conversation used longest ago that has no turn nor is about to go to its file; false
   * for none.
   */
  const dropIdle = (): boolean => {
    const idle = [...conversations.values()].find(
      ({ id, running }) => running === null && !replying.has(id),
    );
    if (idle !== undefined) forget(idle);
    return idle !== undefined;
  };

  /** False since a file could not be written: that is logged once, not every few seconds. */
  let isSaving = true;
  const isWritten = (owner: ConversationOwner, file: SavedConversation): boolean => {
    try {
      saved.write(owner.saved, file);
      isSaving = true;
    } catch (error) {
      if (isSaving) console.error("purr: saving an AI conversation failed:", traceOf(error));
      isSaving = false;
    }
    return isSaving;
  };

  /** Writes its file, if that is still this one's to write. An answer goes on when it cannot. */
  const save = (conversation: ConversationState): void => {
    if (conversation.gone) return;
    if (isWritten(conversation.owner, fileOf(conversation))) conversation.changed = false;
  };

  /** Makes room for a new conversation of `change` among those it may keep. */
  const trim = (change: string): void => {
    try {
      // They go by when they were used last, which the files are to know. One that runs stays.
      for (const one of conversations.values()) {
        if (one.owner.saved.change === change && one.changed && one.running === null) save(one);
      }
      saved.trim(change, (id) => {
        const conversation = conversations.get(id);
        if (replying.has(id) || (conversation?.running ?? null) !== null) return false;
        if (conversation !== undefined) forget(conversation);
        return true;
      });
    } catch (error) {
      console.error("purr: deleting the oldest AI conversations failed:", traceOf(error));
    }
  };

  /**
   * Adds `part` to the running turn, unless that takes it, or all of them together, past what may
   * be held. False when the reader never gets it.
   */
  const emit = (conversation: ConversationState, turn: Turn, part: AiPart): boolean => {
    if (!standing(conversation) || turn.state !== "running") return false;
    if (part.kind !== "usage" && isSpent(conversation, turn)) return false;
    const { size } = nextRecord(turn, part);
    let room = turn.chars + size <= conversation.limits.chars;
    // Inside the turn's own room it takes nothing from the others, whatever they hold by now.
    const fits = (): boolean =>
      heldBy(conversation) + size <= turn.room || held(conversation, size) <= ceilings.totalChars;
    while (room && !fits()) room = dropIdle();
    if (!room) {
      limit(conversation, turn, "The answer got too long, so it was stopped.");
      return false;
    }
    push(conversation, turn, part);
    if (part.kind === "usage") {
      turn.isSpent = tokensOf(part) > limitsIn(conversation, turn).tokens;
    }
    return true;
  };

  /**
   * Stops a running turn that used up its tokens and goes on: many only say what they used once
   * they are done, and an answer that is whole by then is not one that was stopped.
   */
  const isSpent = (conversation: ConversationState, turn: Turn): boolean => {
    if (turn.isSpent) {
      limit(conversation, turn, "The answer used too many tokens, so it was stopped.");
    }
    return turn.isSpent;
  };

  const push = (conversation: ConversationState, turn: Turn, part: Unnumbered): void => {
    const { record, size } = nextRecord(turn, part);
    turn.chars += size;
    turn.records.push(record);
    conversation.changed = true;
    for (const follower of turn.followers) follower.record(record);
  };

  /** Asks the turn to stop. It has ended only once its provider let go (`run`). */
  const stopTurn = (turn: Turn, outcome: AiOutcome): void => {
    if (turn.state !== "running") return;
    turn.state = "stopping";
    turn.outcome = outcome;
    clearTimeout(turn.unwatched);
    turn.stopping.abort();
  };

  const limit = (conversation: ConversationState, turn: Turn, message: string): void => {
    if (turn.state !== "running") return;
    push(conversation, turn, { kind: "error", message });
    stopTurn(turn, "limit");
  };

  /** Ends the running turn over `error`, and the conversation when it can go no further. */
  const fail = (conversation: ConversationState, turn: Turn, error: unknown): void => {
    if (!standing(conversation) || turn.state !== "running") return;
    let message = "Something went wrong while answering.";
    if (error instanceof RevisionMissingError) {
      message = REVISION_GONE;
      conversation.over = message;
    } else if (error instanceof ProviderError) {
      message = error.message;
      if (LASTING_FAILURES.includes(error.code)) conversation.over = message;
    }
    if (!(error instanceof RevisionMissingError)) {
      console.error("purr: an AI turn failed:", traceOf(error));
    }
    push(conversation, turn, { kind: "error", message });
    stopTurn(turn, "failed");
  };

  const stands = ({ owner, provider }: ConversationState): boolean =>
    owner.stands() && provider.stands();

  /** Whether the conversation still has its owner and provider; one that lost any is let go of. */
  const standing = (conversation: ConversationState): boolean => {
    if (conversation.gone) return false;
    if (stands(conversation)) return true;
    retire(conversation);
    return false;
  };

  const letGo = async (session: ProviderSession): Promise<void> => {
    try {
      await session.close();
    } catch (error) {
      console.error("purr: closing an AI session failed:", traceOf(error));
    }
  };

  /** Tells the turn's followers that nothing more will come. */
  const cut = ({ followers }: Turn): void => {
    for (const follower of followers) follower.cut();
    followers.clear();
  };

  /** Takes it out of memory, saved. Its session is still to be let go of. */
  const leave = (conversation: ConversationState): void => {
    if (conversation.changed) save(conversation);
    conversation.gone = true;
    if (conversations.get(conversation.id) === conversation) conversations.delete(conversation.id);
  };

  /** Takes one that has no turn out of memory, and lets its session go. */
  const forget = (conversation: Conversation): void => {
    leave(conversation);
    track(letGo(conversation.session));
  };

  /** Takes one out of memory whose files go: who follows it is told that it is gone. */
  const drop = (conversation: Conversation): void => {
    const { running } = conversation;
    if (running === null) return forget(conversation);
    cut(running);
    leave(conversation);
    // Its session is let go once the turn ends (`run`), or when that takes too long.
    stopTurn(running, "stopped");
    const timer = setTimeout(() => conversation.abandon(), ceilings.closeMs);
    void conversation.ran.finally(() => clearTimeout(timer));
  };

  /**
   * Stops what runs in a conversation that lost its owner or provider, which leaves memory once
   * that has ended (`run`). Those who follow are told how it ends, unless it is no longer theirs.
   */
  const retire = (conversation: ConversationState): void => {
    giveUp();
    const { id, running } = conversation;
    if (running === null) {
      const kept = conversations.get(id);
      if (kept === conversation) forget(kept);
      return;
    }
    if (!conversation.owner.stands()) cut(running);
    stopTurn(running, "stopped");
  };

  /** Ends what is prepared for a turn that will not come. */
  const giveUp = (is: (preparation: Preparation) => boolean = ({ stands: s }) => !s()): void => {
    for (const preparation of preparations) if (is(preparation)) preparation.controller.abort();
  };

  /** Whether something `is` holds of is prepared, and was not given up. */
  const isPrepared = (is: (preparation: Preparation) => boolean): boolean =>
    [...preparations].some((one) => !one.controller.signal.aborted && is(one));

  /**
   * Begins a turn with what `prepare` answers, unless what it is for is gone by then: a
   * conversation, an account, a key, the change or purr itself. It is told so as soon as that is
   * known, and nothing is awaited between the last look and the turn. Never that it is gone for
   * good, whatever the last read said: the page would forget a start id that was paid for.
   */
  const whenPrepared = async (
    { stands: isStanding, ...what }: Omit<Preparation, "controller">,
    prepare: (signal: AbortSignal) => Promise<() => AiStarted>,
  ): Promise<AiStarted> => {
    const { owner } = what;
    const controller = new AbortController();
    const given = Promise.withResolvers<never>();
    const interrupted = (): Error => new AiRefusedError("ai-interrupted");
    controller.signal.addEventListener("abort", () => given.reject(interrupted()));
    const preparation: Preparation = {
      ...what,
      stands: () => !closed && owner.stands() && isStanding(),
      controller,
    };
    preparations.add(preparation);
    const isOver = (): boolean => controller.signal.aborted || !preparation.stands();
    const looking = setInterval(() => {
      if (!preparation.stands()) controller.abort();
    }, ceilings.standingMs);
    const release = owner.hold();
    try {
      const begin = await Promise.race([given.promise, prepare(controller.signal)]);
      if (isOver()) throw interrupted();
      return begin();
    } catch (error) {
      throw isOver() ? interrupted() : error;
    } finally {
      clearInterval(looking);
      preparations.delete(preparation);
      release();
    }
  };

  /** (Re)starts the clock of a turn nobody follows; it can only ever stop that turn. */
  const watch = (conversation: Conversation, turn: Turn): void => {
    clearTimeout(turn.unwatched);
    const { unwatched } = conversation.feature;
    if (unwatched === "runs-on" || turn.followers.size > 0 || turn.state !== "running") return;
    turn.unwatched = setTimeout(() => stopTurn(turn, "unwatched"), unwatched.stopAfterMs);
  };

  /**
   * Adds the code the answer points at, so that the page can lead there: for as long as that takes
   * `placesMs` at most, and only if there is room. A whole answer is never cut or held up for it.
   */
  const findPlaces = async (conversation: ConversationState, turn: Turn): Promise<void> => {
    const said = turn.records.map((record) => (record.kind === "text" ? record.text : "")).join("");
    const signal = AbortSignal.any([turn.stopping.signal, AbortSignal.timeout(ceilings.placesMs)]);
    try {
      const places = await placesIn(said, conversation.repo, signal);
      if (places.length === 0 || !standing(conversation) || turn.state !== "running") return;
      const part: AiPart = { kind: "places", places };
      const { size } = nextRecord(turn, part);
      if (turn.chars + size > conversation.limits.chars) return;
      if (held(conversation, size) <= ceilings.totalChars) push(conversation, turn, part);
    } catch (error) {
      // The answer is whole without them.
      if (turn.state !== "running") return;
      console.error("purr: finding the code an AI answer names failed:", traceOf(error));
    }
  };

  /** Runs a turn already in its conversation's place until its provider let go of it. */
  const run = async (conversation: Conversation, turn: Turn): Promise<void> => {
    const release = conversation.owner.hold();
    const { isUnlimited } = turn;
    const { ms } = limitsIn(conversation, turn);
    // A timer set to for ever would go off at once.
    const deadline = Number.isFinite(ms)
      ? setTimeout(
          () => limit(conversation, turn, "The answer took too much time, so it was stopped."),
          ms,
        )
      : undefined;
    const looking = setInterval(() => {
      if (standing(conversation) && isUnlimited && !isShown(conversation.owner.saved.change)) {
        stopTurn(turn, "unwatched");
      }
    }, ceilings.standingMs);
    const saving = setInterval(() => {
      if (conversation.changed) save(conversation);
    }, ceilings.savingMs);
    let overdue: NodeJS.Timeout | undefined;
    const { promise: abandoned, resolve: goWithout } = Promise.withResolvers<void>();
    let isAbandoned = false;
    let isEnded = false;
    const end = (): void => {
      isEnded = true;
      clearTimeout(deadline);
      clearTimeout(turn.unwatched);
      clearTimeout(overdue);
      clearInterval(looking);
      clearInterval(saving);
      release();
    };
    conversation.abandon = () => {
      busy.delete(conversation);
      if (isAbandoned || isEnded) return;
      isAbandoned = true;
      end();
      track(letGo(conversation.session));
      goWithout();
    };
    /** Ends the turn for those who follow it, and in its file. */
    const conclude = (): void => {
      end();
      // Cuts its followers when its owner went and nothing noticed: they are not told how it ended.
      standing(conversation);
      turn.state = "ended";
      turn.outcome ??= "done";
      push(conversation, turn, { kind: "end", outcome: turn.outcome });
      turn.followers.clear();
      conversation.running = null;
      const { feature, turns } = conversation;
      conversation.hasContent = feature.content?.isIn(resultsIn(turns), turn.outcome);
      save(conversation);
    };
    /** Goes without a model that does not let go; the conversation goes on from its file. */
    const overrun = (): void => {
      if (conversation.gone) return conversation.abandon();
      isAbandoned = true;
      conclude();
      leave(conversation);
      busy.delete(conversation);
      changed(conversation.owner.saved.change);
      track(letGo(conversation.session));
      goWithout();
    };
    turn.stopping.signal.addEventListener("abort", () => {
      overdue = setTimeout(overrun, ceilings.stopMs);
    });
    const answer = async (): Promise<void> => {
      try {
        const events: AsyncIterable<ProviderEvent> = conversation.session.turn({
          prompt: turn.prompt,
          signal: turn.stopping.signal,
          isUnlimited,
          mayAskMore: () => !isSpent(conversation, turn),
        });
        try {
          // Read to its end even once stopped: only that says nothing of the turn runs any more.
          for await (const event of events) {
            if (isAbandoned) return;
            turn.answeredBy = answeredBy(conversation);
            emit(conversation, turn, event);
          }
        } finally {
          // It can change what it answers with at any time: from here on, not for this answer.
          if (!isAbandoned) turn.answeredBy = answeredBy(conversation);
        }
        // The answer is whole: from here on it can no longer take too much time.
        clearTimeout(deadline);
        if (turn.state === "running") await findPlaces(conversation, turn);
      } catch (error) {
        fail(conversation, turn, error);
      }
    };
    watch(conversation, turn);
    // One that is gone without may never end.
    await Promise.race([answer(), abandoned]);
    if (isAbandoned) return;
    conclude();
    if (!stands(conversation)) leave(conversation);
    changed(conversation.owner.saved.change);
    if (conversation.gone) await letGo(conversation.session);
    busy.delete(conversation);
  };

  /**
   * Takes the conversation's place for a turn, before anything is awaited, and runs it. Only once
   * its file says so: were purr to end while it does not, asking again would pay again.
   */
  const beginTurn = (
    conversation: Conversation,
    asked: Pick<Turn, "asked" | "question" | "subject" | "prompt"> & {
      start: string;
      isUnlimited?: boolean;
      /** What it has already. */
      records?: AiTurnRecord[];
    },
  ): AiStarted => {
    const { start, isUnlimited = false, records = [], ...about } = asked;
    const carriedChars = carriedCharsOf(records);
    const turn: Turn = {
      ...about,
      id: randomUUID(),
      starts: [start],
      answeredBy: answeredBy(conversation),
      state: "running",
      records,
      followers: new Set(),
      stopping: new AbortController(),
      outcome: null,
      isUnlimited,
      isSpent: false,
      steps: 0,
      chars: charsOf(about.prompt, records),
      carriedChars,
      room: heldBy(conversation) + carriedChars + roomFor({ prompt: about.prompt, records }),
      unwatched: undefined,
    };
    const usedAt = useTime();
    const turns = [...conversation.turns, turn];
    if (!isWritten(conversation.owner, fileOf({ ...conversation, turns, usedAt }))) {
      // One that was in no memory before is in none now.
      if (!conversations.has(conversation.id)) track(letGo(conversation.session));
      throw new AiRefusedError("ai-not-saved");
    }
    conversation.turns.push(turn);
    conversation.running = turn;
    busy.add(conversation);
    touch(conversation, usedAt);
    conversation.changed = false;
    if (conversation.turns.length === 1) trim(conversation.owner.saved.change);
    conversation.ran = run(conversation, turn);
    track(conversation.ran);
    changed(conversation.owner.saved.change);
    return { conversation: conversation.id, turn: turn.id };
  };

  /** Makes it the last used, which is the last in the map. */
  const touch = (conversation: Conversation, usedAt = useTime()): void => {
    conversation.usedAt = usedAt;
    conversation.changed = true;
    conversations.delete(conversation.id);
    conversations.set(conversation.id, conversation);
  };

  /**
   * Lets idle conversations go, the one used longest ago first, until a turn that begins so in
   * `asking` may start, which is in memory already or about to be.
   */
  const makeRoom = (beginning: Beginning, asking: ConversationState): void => {
    const needed = roomFor(beginning);
    if (needed > asking.limits.chars) throw new AiRefusedError("ai-question-too-long");
    if (busy.size >= ceilings.running) {
      const count = String(ceilings.running);
      throw new AiRefusedError("ai-busy", `${count} answers are in progress. Stop one or wait.`);
    }
    const isHeld = conversations.has(asking.id);
    const most = isHeld ? ceilings.conversations : ceilings.conversations - 1;
    const more = needed + carriedCharsOf(beginning.records ?? []) + (isHeld ? 0 : heldBy(asking));
    while (conversations.size > most || held() + more > ceilings.totalChars) {
      if (dropIdle()) continue;
      throw new AiRefusedError(busy.size === 0 ? "ai-turn-limit" : "ai-busy");
    }
  };

  /**
   * `tool` as the model gets it: it works only for a running turn, which counts and shows it, and
   * answers only that turn. What a result's tool answers is saved in it.
   */
  const turnTool = (
    conversation: ConversationState,
    { tool, result }: { tool: Tool; result: ResultType | null },
  ): Tool => {
    const keep = (
      turn: Turn,
      { type, version }: ResultType,
      { data, text }: ToolAnswer,
    ): ToolAnswer => {
      const number = conversation.results + 1;
      const id = `${type}-${String(number)}`;
      if (!emit(conversation, turn, { kind: "result", id, type, version, data })) return OVER;
      conversation.results = number;
      return { ...answered(`${savedAs(id)} ${text}`.trim()), data };
    };
    return {
      ...tool,
      call: async (input, signal) => {
        const turn = conversation.running;
        if (!standing(conversation) || turn?.state !== "running") return OVER;
        if (isSpent(conversation, turn)) return OVER;
        turn.steps += 1;
        const { steps } = limitsIn(conversation, turn);
        if (turn.steps > steps) {
          limit(
            conversation,
            turn,
            `The answer took more than ${String(steps)} steps, so it was stopped.`,
          );
          return OVER;
        }
        const id = `call-${String(turn.steps)}`;
        const label = tool.label(input);
        const report = (state: "running" | "done" | "failed"): void => {
          // A result shows as itself.
          if (result) return;
          emit(conversation, turn, { kind: "activity", id, tool: tool.name, label, state });
        };
        report("running");
        let answer: ToolAnswer;
        try {
          answer = await tool.call(
            input,
            AbortSignal.any([signal, turn.stopping.signal]),
            conversation.provider.answerBytes,
          );
          // The turn, its owner or the caller can have gone while the tool ran, whatever it made
          // of its signal.
          if (!standing(conversation) || turn.state !== "running") return OVER;
          signal.throwIfAborted();
          // Nothing is awaited from here until it is saved.
          answer = answer.settle?.(resultsIn(conversation.turns)) ?? answer;
        } catch (error) {
          report("failed");
          // Ended here, not left to the provider: it may hand every error to the model.
          if (!signal.aborted) fail(conversation, turn, error);
          throw error;
        }
        if (result && !answer.refused) return keep(turn, result, answer);
        report(answer.refused ? "failed" : "done");
        // Its own end may be what took the turn past its limit.
        return turn.stopping.signal.aborted ? OVER : answer;
      },
    };
  };

  /** What a conversation of `feature` may take, whatever else there is. */
  const limitsOf = ({ limits }: Feature): ConversationLimits => {
    const least = (name: keyof ConversationLimits): number =>
      Math.min(ceilings[name], limits[name] ?? ceilings[name]);
    return {
      steps: least("steps"),
      ms: least("ms"),
      chars: least("chars"),
      tokens: least("tokens"),
      turns: least("turns"),
    };
  };

  /** `state` with a session, which knows what was `said` before. */
  const openedAs = (state: ConversationState, said: readonly Said[]): Conversation => {
    const { feature, repo, owner, instructions, provider } = state;
    const tools = toolsOf(feature, repo, owner.about).map((tool) => turnTool(state, tool));
    return Object.assign(state, { session: provider.open({ instructions, tools, said }) });
  };

  /** What `answerer` asks with now. */
  const providerOf = async (answerer: AiAnswerer | null): Promise<AiProvider> => {
    const provider = answerer && (await options.provider(answerer));
    if (provider === null) throw new AiRefusedError("ai-not-set-up");
    return provider;
  };

  /**
   * What the files say start id `start` began, when it was `asked` this very thing; null when it
   * is in none. To ask only once the change is open. Throws when they do not say.
   */
  const begunIn = (
    owner: ConversationOwner,
    { start, asked }: Pick<Turn, "asked"> & { start: string },
  ): AiStarted | null => {
    const before = saved.begunBy(owner.saved, start);
    if (before === null) return null;
    if (before.asked !== asked) throw new AiRefusedError("ai-start-reused");
    return { conversation: before.conversation, turn: before.turn };
  };

  const begin = async (
    request: StartRequest,
    answerer: AiAnswerer | null,
    { asked, by, begins }: Pick<Start, "asked" | "by"> & { begins: Begins },
  ): Promise<AiStarted> => {
    const { owner, start } = request;
    const feature = options.features.find(({ id }) => id === request.feature);
    if (feature === undefined) throw new AiRefusedError("ai-unknown-feature");
    const { subject: given, begin: beginFeature } = feature.read(request.subject);
    const question = request.question ?? null;
    let provider: AiProvider | null = null;
    const kind: ConversationKind = { feature: feature.id, scope: request.view.scope };
    return await whenPrepared(
      {
        owner,
        conversation: null,
        begins: kind,
        stands: () => provider === null || provider.stands(),
      },
      async (signal) => {
        await request.open();
        // Given up meanwhile, nothing more is done: the change may be somebody else's by now.
        signal.throwIfAborted();
        const before = begunIn(owner, { start, asked });
        if (before !== null) return () => use(owner, before);
        // From here on whoever asks the same joins this one, or this one joins another.
        const running = underWay(owner, { asked, by });
        begins.isNew = running === null;
        begins.isJoin = running !== null;
        if (running !== null) {
          const joins = await running;
          return () => join(joins, start);
        }
        const asks = await providerOf(answerer);
        provider = asks;
        signal.throwIfAborted();
        const prepared = await request.prepare(signal);
        const { scope = request.view.scope, mayBegin, ...context } = prepared;
        const view: AiView = { ...request.view, scope };
        kind.scope = scope;
        const { find } = context;
        const repo = sidesOf(view, context.repo);
        const follow = async (places: readonly AiAskedPlace[]) => allFound(await find(places));
        const opening = await beginFeature(
          { ...context, repo, isPart: !isWhole(view), about: owner.about, follow, signal },
          question,
        );
        const { instructions, prompt, subject = given, carried } = opening;
        const records: AiTurnRecord[] = carried ? [{ ...carried.record, seq: 1 }] : [];
        return () => {
          carried?.mustBeLast();
          mayBegin?.();
          const state: ConversationState = {
            id: randomUUID(),
            owner,
            feature,
            subject,
            view,
            repo,
            limits: limitsOf(feature),
            instructions,
            // `providerOf` refuses when there is none.
            answerer: answerer!,
            provider: asks,
            turns: [],
            running: null,
            ran: Promise.resolve(),
            abandon: () => {},
            results: carried ? lastNumberOf([carried.record]) : 0,
            over: null,
            seen: null,
            usedAt: 0,
            changed: true,
            gone: false,
          };
          makeRoom({ prompt, records }, state);
          const turn = { start, asked, question, subject, prompt, records };
          return beginTurn(openedAs(state, []), turn);
        };
      },
    );
  };

  /**
   * A conversation from its file, to go on in: with what answers it now, on the versions it was
   * begun on, which must still be in the clone `dir`.
   */
  const revive = async (
    owner: ConversationOwner,
    id: string,
    dir: string,
    signal: AbortSignal,
  ): Promise<ConversationState> => {
    const file = saved.isThere(owner.saved, id) ? saved.read(owner.saved, id) : null;
    if (file === null) throw new AiRefusedError("ai-conversation-gone");
    const { subject, view, sides, instructions, answerer, over, seen, usedAt } = file;
    const why = over ?? whyNot(answerer.provider);
    if (why !== null) return refuseOver(why);
    const provider = providerId.safeParse(answerer.provider).data;
    if (provider === undefined) throw new AiRefusedError("ai-not-set-up");
    const by = { ...answerer, provider };
    const feature = options.features.find((one) => one.id === file.feature);
    if (feature === undefined) throw new AiRefusedError("ai-unknown-feature");
    try {
      for (const rev of [sides.before, sides.after]) await requireTreeOf(rev, { dir, signal });
    } catch (error) {
      if (!(error instanceof RevisionMissingError)) throw error;
      signal.throwIfAborted();
      saved.write(owner.saved, { ...file, over: REVISION_GONE });
      return refuseOver(REVISION_GONE);
    }
    const turns = file.turns.map(turnFrom);
    return {
      id,
      owner,
      feature,
      subject,
      view,
      instructions,
      over,
      seen,
      usedAt,
      turns,
      repo: sidesOf(view, { dir, ...sides }),
      limits: limitsOf(feature),
      answerer: by,
      provider: await providerOf(by),
      running: null,
      ran: Promise.resolve(),
      abandon: () => {},
      results: lastNumberOf(resultsIn(turns)),
      changed: false,
      gone: false,
    };
  };

  /** Asks `request` in a conversation that can take it, whose place is taken before it answers. */
  const ask = async (
    owner: ConversationOwner,
    id: string,
    request: ReplyRequest,
    asked: string,
  ): Promise<AiStarted> => {
    const { start, open } = request;
    if (replying.has(id)) throw new AiRefusedError("ai-turn-running");
    replying.add(id);
    let going: ConversationState | null = null;
    try {
      return await whenPrepared(
        { owner, conversation: id, stands: () => going === null || (!going.gone && stands(going)) },
        async (signal) => {
          const dir = await open();
          signal.throwIfAborted();
          const before = begunIn(owner, { start, asked });
          if (before !== null) return () => use(owner, before);
          request.mustBeLast?.();
          const there = inMemory(owner, id);
          if (there !== null && there.over !== null) return refuseOver(there.over);
          if (there !== null && there.running !== null) throw new AiRefusedError("ai-turn-running");
          const state = there ?? (await revive(owner, id, dir, signal));
          going = state;
          const { feature, repo, limits, turns } = state;
          if (turns.length >= limits.turns) throw new AiRefusedError("ai-turn-limit");
          const last = turns.at(-1);
          if (
            "goOn" in request &&
            (last?.id !== request.goOn || !canGoOnAfter(feature, last.outcome))
          ) {
            throw new BadRequest("That answer cannot go on, or already did.");
          }
          const more = moreOf(feature, turns);
          if ("moreOn" in request && (last?.id !== request.moreOn || more === null)) {
            throw new BadRequest("That answer is not a short one, or more was asked since.");
          }
          const question = "goOn" in request ? null : "moreOn" in request ? more : request.text;
          feature.mayGoOn?.(resultsIn(turns));
          const followUp = async (): Promise<FollowUp> => {
            if (question === null) {
              const goOn = feature.goOn?.({ repo, saved: resultsIn(turns), signal });
              return { prompt: (await goOn) ?? goOnWith(turns), subject: null };
            }
            const brought = "text" in request ? request.more : undefined;
            if (brought === undefined) return { prompt: question, subject: null };
            const find = (places: readonly AiAskedPlace[], enough = signal) =>
              brought.find(places, repo, enough);
            const follow = async (places: readonly AiAskedPlace[]) => allFound(await find(places));
            const { about } = owner;
            return await feature
              .read(brought.subject)
              .followUp({ repo, about, find, follow, signal }, question);
          };
          const { prompt, subject } = await followUp();
          const isUnlimited = "goOn" in request && feature.goesOnUnlimited;
          return () => {
            // The window that asked may have been closed since.
            if (isUnlimited && !isShown(owner.saved.change)) {
              throw new AiRefusedError("ai-interrupted");
            }
            request.mustBeLast?.();
            makeRoom({ prompt }, state);
            const conversation = there ?? openedAs(state, saidIn(turns));
            const turn = { start, asked, question, subject, prompt, isUnlimited };
            return beginTurn(conversation, turn);
          };
        },
      );
    } finally {
      replying.delete(id);
    }
  };

  const isGone = (started: Promise<AiStarted> | AiStarted): boolean =>
    "conversation" in started && !conversations.has(started.conversation);

  /**
   * What start id `key` began, or is beginning, when it was `asked` this very thing; null when it
   * is not known here. What it began may have left memory.
   */
  const begun = (key: string, asked: string): Start["started"] | null => {
    const known = starts.get(key);
    if (known === undefined) return null;
    if (known.asked !== asked) throw new AiRefusedError("ai-start-reused");
    return known.started;
  };

  /** `started` again, which is known to have begun: unless it was deleted since. */
  const again = async (
    { owner, open }: Pick<StartRequest, "owner" | "open">,
    started: Start["started"],
  ): Promise<AiStarted> => {
    const answer = await started;
    if (conversations.has(answer.conversation)) return use(owner, answer);
    return await whenPrepared({ owner, conversation: null, stands: () => true }, async () => {
      await open();
      return () => {
        // The page forgets the id of one that is gone, and would pay again for one that is not.
        if (saved.isThere(owner.saved, answer.conversation)) return use(owner, answer);
        throw new AiRefusedError("ai-conversation-gone");
      };
    });
  };

  /**
   * Remembers a start that was paid for, or is about to be, or joined one that was. Until that is
   * settled it is never forgotten: its id would be free for another start, which it then replaced.
   * The files have those of the conversations that left memory, but for some that joined.
   */
  const remember = (key: string, start: Start): void => {
    starts.set(key, start);
    const gone = [...starts].filter(
      ([, { isJoin, started }]) => "conversation" in started && (isJoin || isGone(started)),
    );
    for (const [oldest] of gone.slice(0, Math.max(0, gone.length - ceilings.starts))) {
      starts.delete(oldest);
    }
  };

  /** What `asks` begins, remembered from before it has: asked for meanwhile, it is the same. */
  const onlyOnce = async (
    key: string,
    about: Pick<Start, "asked" | "by">,
    asks: (begins: Begins) => Promise<AiStarted>,
  ): Promise<AiStarted> => {
    const begins: Begins = { isNew: false, isJoin: false };
    const started = asks(begins);
    const entry: Start = Object.assign(begins, about, { started });
    remember(key, entry);
    try {
      const answer = await started;
      // Settled, it may be forgotten from here on.
      remember(key, Object.assign(entry, { started: answer }));
      return answer;
    } catch (error) {
      // Nothing was sent, so the page may ask again with the same id.
      starts.delete(key);
      throw error;
    }
  };

  /** Uses the conversation, and saves with its turn that `start` joined that; if not, it did not. */
  const join = (joins: AiStarted, start: string): AiStarted => {
    const conversation = conversations.get(joins.conversation);
    const turn = conversation?.turns.find(({ id }) => id === joins.turn);
    if (conversation === undefined || turn === undefined) return joins;
    touch(conversation);
    if (turn.starts.includes(start) || turn.starts.length > SAVED_JOINS) return joins;
    turn.starts.push(start);
    if (!isWritten(conversation.owner, fileOf(conversation))) {
      turn.starts.pop();
      throw new AiRefusedError("ai-not-saved");
    }
    conversation.changed = false;
    return joins;
  };

  /** What was asked, in whatever order its fields came. */
  const digest = (asked: readonly unknown[]): string =>
    createHash("sha256").update(JSON.stringify(asked, inOrder)).digest("base64");

  const startKey = ({ saved: { change, account } }: ConversationOwner, start: string): string =>
    [change, account ?? "", start].join("\0");

  /**
   * The same question of the same owner while it is still being answered for the first time: a key
   * held down, a second click or another window asks nothing new, whatever start id it sends. Not
   * so when somebody else would answer it by now.
   */
  const underWay = (
    owner: ConversationOwner,
    { asked, by }: Pick<Start, "asked" | "by">,
  ): Promise<AiStarted> | AiStarted | null => {
    for (const [key, one] of starts) {
      if (!one.isNew || one.asked !== asked || one.by !== by) continue;
      if (!key.startsWith(startKey(owner, ""))) continue;
      if (!("conversation" in one.started)) return one.started;
      const conversation = conversations.get(one.started.conversation);
      if (conversation === undefined || !standing(conversation)) continue;
      const [first, ...more] = conversation.turns;
      if (first?.state === "running" && more.length === 0) return one.started;
    }
    return null;
  };

  const mustStand = (
    owner: ConversationOwner,
    code: "ai-conversation-gone" | "ai-interrupted" = "ai-conversation-gone",
  ): void => {
    if (closed || !owner.stands()) throw new AiRefusedError(code);
  };

  /**
   * The owner's conversation `id`, if it is in memory. One that is leaving still is while its
   * turn ends, for whoever the change is served to by then, if that is the same account.
   */
  const inMemory = (owner: ConversationOwner, id: string): Conversation | null => {
    mustStand(owner);
    const conversation = conversations.get(id);
    if (conversation === undefined || !isSameOwner(conversation.owner, owner)) return null;
    return standing(conversation) || conversation.running !== null ? conversation : null;
  };

  const find = (owner: ConversationOwner, id: string): Conversation => {
    const conversation = inMemory(owner, id);
    if (conversation === null) throw new AiRefusedError("ai-conversation-gone");
    return conversation;
  };

  const findSaved = (owner: ConversationOwner, id: string): SavedConversation => {
    const conversation = saved.read(owner.saved, id);
    if (conversation === null) throw new AiRefusedError("ai-conversation-gone");
    return conversation;
  };

  /**
   * Makes the conversation the last used, which is the one a page shows: one asked for again is
   * what the reader wants to see, whatever was asked in between. Only once the change is open.
   */
  const use = (owner: ConversationOwner, started: AiStarted): AiStarted => {
    const { conversation: id } = started;
    const conversation = conversations.get(id);
    if (conversation !== undefined) touch(conversation);
    else {
      const file = saved.read(owner.saved, id);
      if (file !== null) isWritten(owner, { ...file, usedAt: useTime() });
    }
    return started;
  };

  const findTurn = (conversation: Conversation, id: string): Turn => {
    const turn = conversation.turns.find((candidate) => candidate.id === id);
    if (turn === undefined) throw new AiRefusedError("ai-conversation-gone");
    return turn;
  };

  const sweep = (): void => {
    for (const conversation of conversations.values()) standing(conversation);
    giveUp();
  };

  const summaryOf = (
    head: Head,
  ): Omit<AiConversationSummary, "running" | "turn" | "hasContent"> => ({
    id: head.id,
    feature: head.feature,
    subject: head.subject,
    question: head.question,
    answeredBy: head.answeredBy,
    ...head.view,
    revs: { left: head.sides.before, right: head.sides.after },
    last: head.last.outcome,
    isNew: ![null, "stopped"].includes(head.last.outcome) && head.seen !== head.last.turn,
    usedAt: head.usedAt,
    over: head.over ?? whyNot(head.answerer.provider),
  });

  /** A conversation as a page reads it. It takes no more when its feature is gone. */
  const readOf = (
    head: Head,
    turns: readonly Turn[],
    feature: Feature | undefined,
  ): AiConversation => {
    const summary = summaryOf(head);
    const { over, last } = summary;
    const takesMore =
      over === null && feature !== undefined && turns.length < limitsOf(feature).turns;
    return {
      ...summary,
      turns: turns.map(shown),
      canGoOn: takesMore && canGoOnAfter(feature, last),
      goesOnUnlimited: feature?.goesOnUnlimited ?? false,
      canAskMore: takesMore && moreOf(feature, turns) !== null,
    };
  };

  /**
   * Lets go of the conversations `is` holds of: resolves once their models did, or `late` does,
   * and none is in memory or can be written any more.
   */
  const letGoOf = async (
    is: (owner: ConversationOwner) => boolean,
    late: Promise<void>,
  ): Promise<void> => {
    giveUp((preparation) => is(preparation.owner));
    // Those that were deleted while they ran, too: they are only not in memory any more.
    const leaving = [...all()].filter(({ owner }) => is(owner));
    for (const { running } of leaving) if (running !== null) stopTurn(running, "stopped");
    await Promise.race([Promise.all(leaving.map(({ ran }) => ran)), late]);
    for (const conversation of leaving) {
      if (!conversation.gone) {
        if (conversation.running === null) {
          forget(conversation);
          continue;
        }
        // Its model did not let go in time, and may never. How it ended is known all the same.
        cut(conversation.running);
        conversation.changed = true;
        leave(conversation);
      }
      conversation.abandon();
    }
  };

  /** Runs `closing` with a promise that resolves after `closeMs`. */
  const withinClosing = async (
    closing: (late: Promise<void>) => Promise<unknown>,
  ): Promise<void> => {
    const late = Promise.withResolvers<void>();
    const timer = setTimeout(late.resolve, ceilings.closeMs);
    try {
      await closing(late.promise);
    } finally {
      clearTimeout(timer);
    }
  };

  const remove = (owner: ConversationOwner, id: string): void => {
    if (inMemory(owner, id) === null) findSaved(owner, id);
    removeThis(owner, id);
  };

  /** Deletes one that is known to be there. */
  const removeThis = (owner: ConversationOwner, id: string): void => {
    const conversation = inMemory(owner, id);
    // First, and with an error when it cannot: then all of it is still there.
    saved.remove(owner.saved, id);
    giveUp((preparation) => preparation.conversation === id);
    if (conversation !== null) {
      conversation.changed = false;
      drop(conversation);
    }
    changed(owner.saved.change);
  };

  /** A conversation as a list shows it. */
  const rowOf = (
    head: Head,
    running: Turn | null,
    hasContent: boolean | undefined,
  ): AiConversationSummary => ({
    ...summaryOf(head),
    turn: head.last.turn,
    running: running?.id ?? null,
    ...(running !== null || hasContent === undefined ? {} : { hasContent }),
  });

  /** All there are, and the ids of those that nothing is known of now. */
  const listOf = (owner: ConversationOwner): AiConversationsPayload & { unknown: string[] } => {
    if (closed || !owner.stands()) return { conversations: [], unread: [], unknown: [] };
    const mine = [...conversations.values()].filter(({ id }) => inMemory(owner, id) !== null);
    const ids = new Set(mine.map(({ id }) => id));
    const { heads, unread, unknown } = saved.listAll(owner.saved);
    return {
      conversations: [
        ...heads
          .filter(({ id }) => !ids.has(id))
          .map((head) => rowOf(head, null, head.content?.isThere)),
        ...mine.map((one) => rowOf(headOf(one), one.running, one.hasContent)),
      ].toSorted((one, other) => one.usedAt - other.usedAt),
      unread: unread.filter(({ id }) => !ids.has(id)),
      unknown: unknown.filter((id) => !ids.has(id)),
    };
  };

  const listAll = (owner: ConversationOwner): AiConversationsPayload => {
    const { conversations: listed, unread } = listOf(owner);
    return { conversations: listed, unread };
  };

  const thoseIn = (
    { conversations: listed, unread }: AiConversationsPayload,
    is: (one: ConversationKind) => boolean,
  ): AiConversationSummary[] => {
    if (unread.some(is)) throw unreadable();
    return listed.filter(is);
  };

  /**
   * Deletes the conversations `is` holds of, as many as can be, once each is known to open. None
   * while there is one that may be of those and does not say.
   */
  const removeThose = (owner: ConversationOwner, is: (one: ConversationKind) => boolean): void => {
    const list = listOf(owner);
    if (list.unknown.length > 0) throw unreadable();
    const ids = thoseIn(list, is)
      .map(({ id }) => id)
      .filter((id) => inMemory(owner, id) !== null || saved.isThere(owner.saved, id));
    giveUp(({ owner: whose, begins }) => isSameOwner(whose, owner) && !!begins && is(begins));
    const failures: unknown[] = [];
    for (const id of ids) {
      try {
        removeThis(owner, id);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  };

  return {
    start: async (request) => {
      mustStand(request.owner, "ai-interrupted");
      const { owner, start, feature, subject, question = null, view } = request;
      const key = startKey(owner, start);
      // Whichever snapshot of the change showed it: the resolution says which versions it is of.
      const { resolution, scope } = view;
      const of = [feature, subject, question, resolution, scope, request.answerer ?? null];
      const asked = digest(of);
      const known = begun(key, asked);
      if (known !== null) return await again(request, known);
      const answerer = request.answerer ?? options.answerer(feature);
      const by = digest([answerer]);
      const about = { asked, by };
      return await onlyOnce(key, about, (begins) => begin(request, answerer, { ...about, begins }));
    },
    reply: async (owner, id, request) => {
      mustStand(owner, "ai-interrupted");
      const { start, open } = request;
      const key = startKey(owner, start);
      const asked =
        "goOn" in request
          ? digest([id, { goOn: request.goOn }])
          : "moreOn" in request
            ? digest([id, { moreOn: request.moreOn }])
            : digest([id, request.text, request.more?.subject ?? null]);
      const known = begun(key, asked);
      if (known !== null) return await again({ owner, open }, known);
      return await onlyOnce(key, { asked, by: null }, () => ask(owner, id, request, asked));
    },
    versions: (owner) => {
      if (!owner.stands()) return new Set();
      const mine = [...conversations.values()].filter((one) => isSameOwner(one.owner, owner));
      return new Set([
        ...mine.flatMap(({ repo }) => [repo.before, repo.after]),
        ...saved.list(owner.saved).flatMap(({ sides }) => [sides.before, sides.after]),
      ]);
    },
    stop: (owner, id, turn) => stopTurn(findTurn(find(owner, id), turn), "stopped"),
    remove,
    removeAll: (owner, is) => {
      mustStand(owner);
      if (is !== undefined) return removeThose(owner, is);
      giveUp((preparation) => isSameOwner(preparation.owner, owner));
      /** Those that stay in memory, whose files then stay too: they would be written again. */
      const stuck = new Map<string, unknown>();
      for (const conversation of conversations.values()) {
        if (!isSameOwner(conversation.owner, owner)) continue;
        try {
          saved.remove(owner.saved, conversation.id);
        } catch (error) {
          stuck.set(conversation.id, error);
          continue;
        }
        conversation.changed = false;
        drop(conversation);
      }
      try {
        saved.removeAll(owner.saved, new Set(stuck.keys()));
      } finally {
        changed(owner.saved.change);
      }
      for (const error of stuck.values()) throw error;
    },
    listAll,
    allOf: (owner, is) => thoseIn(listOf(owner), is),
    read: (owner, id) => {
      const conversation = inMemory(owner, id);
      if (conversation !== null) {
        return readOf(headOf(conversation), conversation.turns, conversation.feature);
      }
      const file = findSaved(owner, id);
      const turns = file.turns.map(turnFrom);
      const feature = options.features.find(({ id: one }) => one === file.feature);
      return readOf(headOfFile(file), turns, feature);
    },
    seen: (owner, id, turn) => {
      const conversation = inMemory(owner, id);
      if (conversation === null) {
        const file = findSaved(owner, id);
        if (file.turns.at(-1)?.id !== turn || file.seen === turn) return;
        saved.write(owner.saved, { ...file, seen: turn });
        return changed(owner.saved.change);
      }
      const last = conversation.turns.at(-1);
      if (last?.id !== turn || last.state !== "ended" || conversation.seen === turn) return;
      conversation.seen = turn;
      save(conversation);
      changed(owner.saved.change);
    },
    follow: (owner, id, turnId, after, follower) => {
      const conversation = find(owner, id);
      const turn = findTurn(conversation, turnId);
      const { records, followers } = turn;
      if (after > lastSeq(turn)) throw new AiRefusedError("ai-unknown-position");
      const isEnded = turn.state === "ended";
      const more = records.filter(({ seq }) => seq > after);
      for (const record of isEnded && more.length === 0 ? records.slice(-1) : more) {
        follower.record(record);
      }
      if (isEnded) return () => {};
      followers.add(follower);
      watch(conversation, turn);
      return () => {
        if (followers.delete(follower)) watch(conversation, turn);
      };
    },
    dirs: () => new Set([...all()].map(({ repo }) => repo.dir)),
    sweep,
    closed: (change) => {
      giveUp(({ owner }) => owner.saved.change === change);
      for (const conversation of conversations.values()) {
        const { owner, running, ran } = conversation;
        if (owner.saved.change !== change) continue;
        if (running !== null) stopTurn(running, "stopped");
        // Before anything more can be asked in it, were it open again by then.
        void ran.then(() => {
          if (!conversation.gone) forget(conversation);
        });
      }
    },
    setDown: (change) => {
      const isAsked = isPrepared(({ owner }) => owner.saved.change === change);
      const its = [...conversations.values()].filter(({ owner }) => owner.saved.change === change);
      if (isAsked || its.some(({ running }) => running !== null)) return false;
      for (const conversation of its) forget(conversation);
      return true;
    },
    removeEverything: async () => {
      giveUp(() => true);
      for (const conversation of conversations.values()) drop(conversation);
      return await saved.removeEverything();
    },
    releasing: (change) => giveUp(({ owner }) => owner.saved.change === change),
    release: async (change) => {
      await withinClosing((late) => letGoOf(({ saved: its }) => its.change === change, late));
    },
    close: async () => {
      closed = true;
      await withinClosing(async (late) => {
        await letGoOf(() => true, late);
        await Promise.race([Promise.all(work), late]);
      });
    },
  };
};
