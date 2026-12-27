// Conversations with a model about a change. The server owns each one: a turn belongs to it, not
// to the request that started it or the pages that follow it, so a reload, a second window or a
// lost connection neither loses nor repeats anything, and only `start` and `reply` cost money.
//
// In memory only. A conversation keeps the revisions it started on, and goes with its owner (the
// change's account binding, or the ownership of a local change) and with its provider's key.
import { createHash, randomUUID } from "node:crypto";

import type {
  AiAnsweredBy,
  AiAnswerer,
  AiAskedPlace,
  AiConversation,
  AiConversationSummary,
  AiOutcome,
  AiPart,
  AiStarted,
  AiTurnRecord,
  AiTurnState,
  AiView,
} from "@purr/api-types";

import { RevisionMissingError } from "../git.ts";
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
import { placesIn } from "./places.ts";
import { AiRefusedError } from "./refusal.ts";
import type { RepoSides } from "./tools/repo.ts";
import { answered, refused, type Tool, type ToolAnswer } from "./tools/tool.ts";
import { traceOf } from "./trace.ts";

/** For `JSON.stringify`: an object's fields by name. */
const inOrder = (_: string, value: unknown): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
    : value;

/** Who a conversation belongs to: a change, as served to one account in one binding of it. */
export interface ConversationOwner {
  /** Never given again once it no longer stands. */
  key: string;
  /** Whether it still is who it was: nothing is read, sent or shown once it isn't. */
  stands: () => boolean;
  /** Keeps it from being let go for lack of use, until the answer is called. */
  hold: () => () => void;
}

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
  /**
   * The view asked about, checked to be the one the page showed. Its revisions are what the
   * conversation keeps, so a change that moves on after this is no reason to refuse it.
   */
  prepare: (signal: AbortSignal) => Promise<Omit<FeatureContext, "signal">>;
}

export interface ReplyRequest {
  /** As `StartRequest.start`. */
  start: string;
  text: string;
  /** What else of the change it is about. */
  more?: {
    subject: unknown;
    /** `FeatureContext.follow`, to the versions of `repo`, which are the conversation's. */
    follow: (
      places: readonly AiAskedPlace[],
      repo: RepoSides,
      signal: AbortSignal,
    ) => Promise<AiAskedPlace[]>;
  };
}

/** One page following one turn. Both are called synchronously, and nothing after either ends it. */
export interface Follower {
  record(record: AiTurnRecord): void;
  /** The conversation is gone: there is no end to wait for. */
  cut(): void;
}

export interface AiConversations {
  start(request: StartRequest): Promise<AiStarted>;
  reply(owner: ConversationOwner, conversation: string, asked: ReplyRequest): Promise<AiStarted>;
  /** Asks a turn to stop. One that ended, or is stopping, is left as it is. */
  stop(owner: ConversationOwner, conversation: string, turn: string): void;
  remove(owner: ConversationOwner, conversation: string): void;
  list(owner: ConversationOwner): AiConversationSummary[];
  read(owner: ConversationOwner, conversation: string): AiConversation;
  /** Whether one of the owner's conversations reads the change at `rev`, by its full id. */
  reads(owner: ConversationOwner, rev: string): boolean;
  /**
   * Gives `follower` every record of the turn after `after`, then each new one as it comes, the
   * last being its `end` (given again to one that has it). Answers how to leave.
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
  /** Drops the conversations whose owner or provider no longer stands. */
  sweep(): void;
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
  // Below `SHUTDOWN_GRACE_MS`, when purr exits whatever still runs.
  closeMs: 1500,
};

/** The least room a turn starts with for its answer, so that none is paid for only to be cut. */
const LEAST_ANSWER_CHARS = 100;
const roomFor = (prompt: string): number => prompt.length + LEAST_ANSWER_CHARS;

/** What was asked and said in a conversation, and what its session keeps besides. */
const heldBy = ({ turns, session }: ConversationState): number =>
  turns.reduce((sum, { chars }) => sum + chars, session?.held() ?? 0);

/** For the reader, when the clone lost the revisions a conversation reads. */
const REVISION_GONE =
  "This version of the code is no longer in purr's copy of the repository, so the conversation ended.";

interface Turn {
  id: string;
  question: string | null;
  subject: unknown;
  answeredBy: AiAnsweredBy;
  state: AiTurnState;
  /** A record's `seq` is its place here, from 1. */
  records: AiTurnRecord[];
  followers: Set<Follower>;
  /** Aborts when the turn must stop; `outcome` then says why. */
  stopping: AbortController;
  outcome: AiOutcome | null;
  steps: number;
  chars: number;
  /**
   * What its conversation may hold whatever the others do: what it held before, the question, and
   * the least its answer takes.
   */
  room: number;
  unwatched: NodeJS.Timeout | undefined;
}

/** What a start id began, or, `joined`, what already ran when it asked the same. */
interface Start {
  asked: string;
  /** Who was to answer: the same question to another one is not the same. Null for a reply. */
  by: string | null;
  started: Promise<AiStarted> | AiStarted;
  joined: boolean;
}

interface ConversationState {
  id: string;
  owner: ConversationOwner;
  feature: Feature;
  subject: unknown;
  view: AiView;
  repo: RepoSides;
  limits: ConversationLimits;
  answerer: AiAnswerer;
  provider: AiProvider;
  turns: Turn[];
  /** The turn that has not ended. */
  running: Turn | null;
  /** Whether a reply has its place already, while what it brings is read. */
  taken: boolean;
  results: number;
  over: string | null;
  /** Missing only while the session is being made, before there is a turn. */
  session?: ProviderSession;
}

interface Conversation extends ConversationState {
  session: ProviderSession;
}

/** Work for a turn that has not begun, given up once what it is for no longer `stands`. */
interface Preparation {
  stands: () => boolean;
  controller: AbortController;
}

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

/** `part` as the turn's next record, and its size as sent: one costs something however empty. */
const nextRecord = (turn: Turn, part: Unnumbered): { record: AiTurnRecord; size: number } => {
  const record: AiTurnRecord = { seq: turn.records.length + 1, ...part };
  return { record, size: JSON.stringify(record).length + 1 };
};

/** Who answers it, as it says now. */
const answeredBy = ({ answerer, provider, session }: Conversation): AiAnsweredBy => ({
  provider: answerer.provider,
  name: provider.name,
  ...session.answering(),
});

const summaryOf = (conversation: Conversation): Omit<AiConversationSummary, "running"> => ({
  id: conversation.id,
  feature: conversation.feature.id,
  subject: conversation.subject,
  answeredBy: conversation.turns.at(-1)?.answeredBy ?? answeredBy(conversation),
  ...conversation.view,
  over: conversation.over,
});

export const createAiConversations = (options: {
  features: readonly Feature[];
  /** Who is chosen to answer a feature now; null when nobody is. */
  answerer: (feature: string) => AiAnswerer | null;
  /** That one, ready to be asked; null when it cannot be. */
  provider: (answerer: AiAnswerer) => Promise<AiProvider | null>;
  ceilings?: Partial<ConversationCeilings>;
}): AiConversations => {
  const ceilings = { ...CEILINGS, ...options.ceilings };
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: live conversations, the least recently used first; dropped with their owner or provider, by `totalChars` and `conversations`, and on close
  const conversations = new Map<string, Conversation>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: conversations with a turn, each until its model let go, even once dropped
  const busy = new Set<ConversationState>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: what each start id began, the oldest first; those whose conversation is gone bounded by `starts`
  const starts = new Map<string, Start>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: turns and closing sessions, each until it settles
  const work = new Set<Promise<void>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: starts and replies whose turn has not begun, each until it does or fails
  const preparations = new Set<Preparation>();
  let closed = false;

  const track = (task: Promise<void>): void => {
    work.add(task);
    void task.finally(() => work.delete(task));
  };

  /** Every conversation that takes up memory or reads a clone, the least recently used first. */
  const all = (): Set<ConversationState> => new Set([...conversations.values(), ...busy]);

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
   * Drops the conversation used longest ago that has no turn nor is about to, besides `keep`;
   * false for none.
   */
  const dropIdle = (keep?: ConversationState): boolean => {
    const idle = [...conversations.values()].find(
      (one) => one.running === null && !one.taken && one !== keep,
    );
    if (idle !== undefined) drop(idle);
    return idle !== undefined;
  };

  /**
   * Adds `part` to the running turn, unless that takes it, or all of them together, past what may
   * be held. False when the reader never gets it.
   */
  const emit = (conversation: ConversationState, turn: Turn, part: AiPart): boolean => {
    if (!standing(conversation) || turn.state !== "running") return false;
    const { size } = nextRecord(turn, part);
    let room = turn.chars + size <= conversation.limits.chars;
    // Inside the turn's own room it takes nothing from the others, whatever they hold by now.
    const fits = (): boolean =>
      heldBy(conversation) + size <= turn.room || held(conversation, size) <= ceilings.totalChars;
    while (room && !fits()) room = dropIdle();
    if (!room) {
      limit(turn, "The answer got too long, so it was stopped.");
      return false;
    }
    push(turn, part);
    if (part.kind === "usage" && tokensOf(part) > conversation.limits.tokens) {
      limit(turn, "The answer used too many tokens, so it was stopped.");
    }
    return true;
  };

  const push = (turn: Turn, part: Unnumbered): void => {
    const { record, size } = nextRecord(turn, part);
    turn.chars += size;
    turn.records.push(record);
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

  const limit = (turn: Turn, message: string): void => {
    if (turn.state !== "running") return;
    push(turn, { kind: "error", message });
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
    }
    if (!(error instanceof RevisionMissingError)) {
      console.error("purr: an AI turn failed:", traceOf(error));
    }
    push(turn, { kind: "error", message });
    stopTurn(turn, "failed");
  };

  /** Whether the conversation still has its owner and provider; one that lost any is dropped. */
  const standing = ({ id }: ConversationState): boolean => {
    const conversation = conversations.get(id);
    if (conversation === undefined) return false;
    if (conversation.owner.stands() && conversation.provider.stands()) return true;
    drop(conversation);
    return false;
  };

  const letGo = async (session: ProviderSession): Promise<void> => {
    try {
      await session.close();
    } catch (error) {
      console.error("purr: closing an AI session failed:", traceOf(error));
    }
  };

  const drop = (conversation: Conversation): void => {
    if (!conversations.delete(conversation.id)) return;
    giveUp();
    const turn = conversation.running;
    if (turn === null) return track(letGo(conversation.session));
    for (const follower of turn.followers) follower.cut();
    turn.followers.clear();
    // Its session is let go once the turn ends (`run`).
    stopTurn(turn, "stopped");
  };

  /** Ends what is prepared for a turn that will not come. */
  const giveUp = (): void => {
    for (const { stands, controller } of preparations) if (!stands()) controller.abort();
  };

  /**
   * Begins a turn with what `prepare` answers, unless what it is for is gone by then: a
   * conversation, an account, a key or purr itself. It is told so as soon as that is known, and
   * nothing is awaited between the last look and `begin`.
   */
  const whenPrepared = async <Prepared>(
    owner: ConversationOwner,
    stands: () => boolean,
    prepare: (signal: AbortSignal) => Promise<Prepared>,
    begin: (prepared: Prepared) => AiStarted,
  ): Promise<AiStarted> => {
    const controller = new AbortController();
    const gone = Promise.withResolvers<never>();
    controller.signal.addEventListener("abort", () =>
      gone.reject(new AiRefusedError("ai-conversation-gone")),
    );
    const preparation = { stands: () => !closed && owner.stands() && stands(), controller };
    preparations.add(preparation);
    const looking = setInterval(() => {
      if (!preparation.stands()) controller.abort();
    }, ceilings.standingMs);
    const release = owner.hold();
    try {
      const prepared = await Promise.race([gone.promise, prepare(controller.signal)]);
      if (!preparation.stands()) throw new AiRefusedError("ai-conversation-gone");
      return begin(prepared);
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
      if (held(conversation, size) <= ceilings.totalChars) push(turn, part);
    } catch (error) {
      // The answer is whole without them.
      if (turn.state !== "running") return;
      console.error("purr: finding the code an AI answer names failed:", traceOf(error));
    }
  };

  /** Runs a turn already in its conversation's place until its provider let go of it. */
  const run = async (conversation: Conversation, turn: Turn, prompt: string): Promise<void> => {
    const release = conversation.owner.hold();
    const deadline = setTimeout(
      () => limit(turn, "The answer took too much time, so it was stopped."),
      conversation.limits.ms,
    );
    const looking = setInterval(() => standing(conversation), ceilings.standingMs);
    watch(conversation, turn);
    try {
      const events: AsyncIterable<ProviderEvent> = conversation.session.turn({
        prompt,
        signal: turn.stopping.signal,
      });
      try {
        // Read to its end even once stopped: only that says nothing of the turn runs any more.
        for await (const event of events) {
          turn.answeredBy = answeredBy(conversation);
          emit(conversation, turn, event);
        }
      } finally {
        // It can change what it answers with at any time: from here on, not for this answer.
        turn.answeredBy = answeredBy(conversation);
      }
      // The answer is whole: from here on it can no longer take too much time.
      clearTimeout(deadline);
      if (turn.state === "running") await findPlaces(conversation, turn);
    } catch (error) {
      fail(conversation, turn, error);
    }
    clearTimeout(deadline);
    clearTimeout(turn.unwatched);
    clearInterval(looking);
    release();
    // Cuts its followers when its owner went and nothing noticed: they are not told how it ended.
    standing(conversation);
    turn.state = "ended";
    push(turn, { kind: "end", outcome: turn.outcome ?? "done" });
    turn.followers.clear();
    conversation.running = null;
    if (!conversations.has(conversation.id)) await letGo(conversation.session);
    busy.delete(conversation);
  };

  /** Takes the conversation's place for a turn, before anything is awaited, and runs it. */
  const beginTurn = (
    conversation: Conversation,
    { question, subject, prompt }: Pick<Turn, "question" | "subject"> & { prompt: string },
  ): AiStarted => {
    const turn: Turn = {
      id: randomUUID(),
      question,
      subject,
      answeredBy: answeredBy(conversation),
      state: "running",
      records: [],
      followers: new Set(),
      stopping: new AbortController(),
      outcome: null,
      steps: 0,
      chars: prompt.length,
      room: heldBy(conversation) + roomFor(prompt),
      unwatched: undefined,
    };
    conversation.turns.push(turn);
    conversation.running = turn;
    busy.add(conversation);
    // The last in the map is the last used.
    conversations.delete(conversation.id);
    conversations.set(conversation.id, conversation);
    track(run(conversation, turn, prompt));
    return { conversation: conversation.id, turn: turn.id };
  };

  /**
   * Drops the idle conversations used longest ago until a turn asking `prompt` may start: one of
   * `replying`, which stays, or else of a new conversation. `chars` is what the turn may hold.
   */
  const makeRoom = (prompt: string, chars: number, replying?: Conversation): void => {
    const needed = roomFor(prompt);
    if (needed > chars) throw new AiRefusedError("ai-question-too-long");
    if (busy.size >= ceilings.running) throw new AiRefusedError("ai-busy");
    const most = replying ? ceilings.conversations : ceilings.conversations - 1;
    while (conversations.size > most || held() + needed > ceilings.totalChars) {
      if (dropIdle(replying)) continue;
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
    const save = (turn: Turn, { type, version }: ResultType, data: unknown): ToolAnswer => {
      conversation.results += 1;
      const id = `${type}-${String(conversation.results)}`;
      const saved = emit(conversation, turn, { kind: "result", id, type, version, data });
      return saved ? { ...answered(`Saved as ${id}.`), data } : OVER;
    };
    return {
      ...tool,
      call: async (input, signal) => {
        const turn = conversation.running;
        if (!standing(conversation) || turn?.state !== "running") return OVER;
        turn.steps += 1;
        const { steps } = conversation.limits;
        if (turn.steps > steps) {
          limit(turn, `The answer took more than ${String(steps)} steps, so it was stopped.`);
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
          answer = await tool.call(input, AbortSignal.any([signal, turn.stopping.signal]));
          // The turn, its owner or the caller can have gone while the tool ran, whatever it made
          // of its signal.
          if (!standing(conversation) || turn.state !== "running") return OVER;
          signal.throwIfAborted();
        } catch (error) {
          report("failed");
          // Ended here, not left to the provider: it may hand every error to the model.
          if (!signal.aborted) fail(conversation, turn, error);
          throw error;
        }
        if (result && !answer.refused) return save(turn, result, answer.data);
        report(answer.refused ? "failed" : "done");
        // Its own end may be what took the turn past its limit.
        return turn.stopping.signal.aborted ? OVER : answer;
      },
    };
  };

  const begin = async (request: StartRequest, answerer: AiAnswerer | null): Promise<AiStarted> => {
    const { owner } = request;
    const feature = options.features.find(({ id }) => id === request.feature);
    if (feature === undefined) throw new AiRefusedError("ai-unknown-feature");
    const { subject: asked, begin: beginFeature } = feature.read(request.subject);
    const question = request.question ?? null;
    let provider: AiProvider | null = null;
    return await whenPrepared(
      owner,
      () => provider === null || provider.stands(),
      async (signal) => {
        provider = answerer && (await options.provider(answerer));
        if (answerer === null || provider === null) throw new AiRefusedError("ai-not-set-up");
        // Given up meanwhile, it must not open the change again: that may be somebody else's by now.
        signal.throwIfAborted();
        const context = await request.prepare(signal);
        const opening = await beginFeature({ ...context, signal }, question);
        return { answerer, provider, opening, repo: context.repo };
      },
      ({ answerer: by, provider: asks, opening, repo }) => {
        const { instructions, prompt, subject = asked, tools = [] } = opening;
        const least = (name: keyof ConversationLimits): number =>
          Math.min(ceilings[name], feature.limits[name] ?? ceilings[name]);
        makeRoom(prompt, least("chars"));
        const state: ConversationState = {
          id: randomUUID(),
          owner,
          feature,
          subject,
          view: request.view,
          repo,
          limits: {
            steps: least("steps"),
            ms: least("ms"),
            chars: least("chars"),
            tokens: least("tokens"),
            turns: least("turns"),
          },
          answerer: by,
          provider: asks,
          turns: [],
          running: null,
          taken: false,
          results: 0,
          over: null,
        };
        const given = toolsOf(feature, repo, tools).map((tool) => turnTool(state, tool));
        const session = asks.open({ instructions, tools: given });
        return beginTurn(Object.assign(state, { session }), { question, subject, prompt });
      },
    );
  };

  /** Asks `text` in a conversation that can take it, whose place is taken before it answers. */
  const ask = async (
    conversation: Conversation,
    { text, more }: Pick<ReplyRequest, "text" | "more">,
  ): Promise<AiStarted> => {
    if (conversation.over !== null) throw new AiRefusedError("ai-conversation-over");
    if (conversation.running !== null || conversation.taken) {
      throw new AiRefusedError("ai-turn-running");
    }
    const { owner, feature, repo, limits, turns } = conversation;
    if (turns.length >= limits.turns) throw new AiRefusedError("ai-turn-limit");
    const go = ({ prompt, subject }: FollowUp): AiStarted => {
      makeRoom(prompt, limits.chars, conversation);
      return beginTurn(conversation, { question: text, subject, prompt });
    };
    if (more === undefined) return go({ prompt: text, subject: null });
    const { followUp } = feature.read(more.subject);
    conversation.taken = true;
    try {
      return await whenPrepared(
        owner,
        () => standing(conversation),
        async (signal) => {
          const follow = (places: readonly AiAskedPlace[]) => more.follow(places, repo, signal);
          return await followUp({ repo, follow, signal }, text);
        },
        go,
      );
    } finally {
      conversation.taken = false;
    }
  };

  const isGone = (started: Promise<AiStarted> | AiStarted): boolean =>
    "conversation" in started && !conversations.has(started.conversation);

  /** What start id `key` began, when it was `asked` this very thing; null when it is new. */
  const begun = (key: string, asked: string): Promise<AiStarted> | AiStarted | null => {
    const known = starts.get(key);
    if (known === undefined) return null;
    if (known.asked !== asked) throw new AiRefusedError("ai-start-reused");
    if (isGone(known.started)) throw new AiRefusedError("ai-conversation-gone");
    return known.started;
  };

  /**
   * Remembers a start that was paid for, or is about to be, or joined one that was. Until that is
   * settled it is never forgotten: its id would be free for another start, which it then replaced.
   */
  const remember = (key: string, start: Start): void => {
    starts.set(key, start);
    const gone = [...starts].filter(
      ([, { joined: isJoin, started }]) => "conversation" in started && (isJoin || isGone(started)),
    );
    for (const [oldest] of gone.slice(0, Math.max(0, gone.length - ceilings.starts))) {
      starts.delete(oldest);
    }
  };

  /** What `started` begins, remembered from before it has: asked for meanwhile, it is the same. */
  const onlyOnce = async (
    key: string,
    start: Omit<Start, "started">,
    started: Start["started"],
  ): Promise<AiStarted> => {
    remember(key, { ...start, started });
    // Settled, it may be forgotten from here on: it must not be remembered a second time.
    if ("conversation" in started) return started;
    try {
      const answer = await started;
      remember(key, { ...start, started: answer });
      return answer;
    } catch (error) {
      // Nothing was sent, so the page may ask again with the same id.
      starts.delete(key);
      throw error;
    }
  };

  /** What was asked, in whatever order its fields came. */
  const digest = (asked: readonly unknown[]): string =>
    createHash("sha256").update(JSON.stringify(asked, inOrder)).digest("base64");

  const startKey = (owner: ConversationOwner, start: string): string => `${owner.key}\0${start}`;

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
      if (one.asked !== asked || one.by !== by || !key.startsWith(startKey(owner, ""))) continue;
      if (!("conversation" in one.started)) return one.started;
      const conversation = conversations.get(one.started.conversation);
      if (conversation === undefined || !standing(conversation)) continue;
      const [first, ...more] = conversation.turns;
      if (first?.state === "running" && more.length === 0) return one.started;
    }
    return null;
  };

  /** Makes the conversation the last used, which is the one a page shows. */
  const use = ({ conversation: id }: AiStarted): void => {
    const conversation = conversations.get(id);
    if (conversation === undefined) return;
    conversations.delete(id);
    conversations.set(id, conversation);
  };

  const find = (owner: ConversationOwner, id: string): Conversation => {
    const conversation = conversations.get(id);
    if (conversation?.owner.key !== owner.key || !standing(conversation)) {
      throw new AiRefusedError("ai-conversation-gone");
    }
    return conversation;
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

  return {
    start: async (request) => {
      if (closed) throw new AiRefusedError("ai-conversation-gone");
      const key = startKey(request.owner, request.start);
      const { feature, subject, question = null, view } = request;
      const asked = digest([feature, subject, question, view, request.answerer ?? null]);
      const answerer = request.answerer ?? options.answerer(feature);
      const by = digest([answerer]);
      const known = begun(key, asked);
      const running = known === null ? underWay(request.owner, { asked, by }) : null;
      const answer = await (known ??
        onlyOnce(
          key,
          { asked, by, joined: running !== null },
          running ?? begin(request, answerer),
        ));
      // Asked for again, it is what the reader wants to see, whatever was asked in between.
      use(answer);
      return answer;
    },
    reply: async (owner, id, { start, text, more }) => {
      const conversation = find(owner, id);
      const key = startKey(owner, start);
      const asked = digest([id, text, more?.subject ?? null]);
      return await (begun(key, asked) ??
        onlyOnce(key, { asked, by: null, joined: false }, ask(conversation, { text, more })));
    },
    reads: (owner, rev) =>
      [...conversations.values()].some(
        ({ owner: own, repo }) =>
          own.key === owner.key && (repo.before === rev || repo.after === rev),
      ),
    stop: (owner, id, turn) => stopTurn(findTurn(find(owner, id), turn), "stopped"),
    remove: (owner, id) => drop(find(owner, id)),
    list: (owner) =>
      [...conversations.values()]
        .filter((conversation) => conversation.owner.key === owner.key && standing(conversation))
        .map((conversation) => ({
          ...summaryOf(conversation),
          running: conversation.running?.id ?? null,
        })),
    read: (owner, id) => {
      const conversation = find(owner, id);
      return {
        ...summaryOf(conversation),
        turns: conversation.turns.map((turn) => ({
          id: turn.id,
          question: turn.question,
          subject: turn.subject,
          answeredBy: turn.answeredBy,
          state: turn.state,
          records: joined(turn.records),
          lastSeq: turn.records.length,
        })),
      };
    },
    follow: (owner, id, turnId, after, follower) => {
      const conversation = find(owner, id);
      const turn = findTurn(conversation, turnId);
      const { records, followers } = turn;
      if (after > records.length) throw new AiRefusedError("ai-unknown-position");
      const ended = turn.state === "ended";
      for (const record of records.slice(ended ? Math.min(after, records.length - 1) : after)) {
        follower.record(record);
      }
      if (ended) return () => {};
      followers.add(follower);
      watch(conversation, turn);
      return () => {
        if (followers.delete(follower)) watch(conversation, turn);
      };
    },
    dirs: () => new Set([...all()].map(({ repo }) => repo.dir)),
    sweep,
    close: async () => {
      closed = true;
      giveUp();
      for (const conversation of conversations.values()) drop(conversation);
      const waited = Promise.withResolvers<void>();
      const timer = setTimeout(waited.resolve, ceilings.closeMs);
      await Promise.race([Promise.all(work), waited.promise]);
      clearTimeout(timer);
    },
  };
};
