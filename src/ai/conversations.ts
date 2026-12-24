// Conversations with a model about a change. The server owns each one: a turn belongs to it, not
// to the request that started it or the pages that follow it, so a reload, a second window or a
// lost connection neither loses nor repeats anything, and only `start` and `reply` cost money.
//
// In memory only. A conversation keeps the revisions it started on, and goes with its owner (the
// change's account binding, or the ownership of a local change).
import { randomUUID } from "node:crypto";

import type {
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
import { terminalSafeLines } from "../terminalText.ts";
import {
  toolsOf,
  type ConversationLimits,
  type Feature,
  type FeatureContext,
  type ResultType,
} from "./features/feature.ts";
import {
  ProviderError,
  type AiProvider,
  type ProviderEvent,
  type ProviderSession,
} from "./providers/provider.ts";
import { AiRefusedError } from "./refusal.ts";
import { refused, type Tool } from "./tools/tool.ts";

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
  view: AiView;
  /**
   * The view asked about, checked to be the one the page showed. Its revisions are what the
   * conversation keeps, so a change that moves on after this is no reason to refuse it.
   */
  prepare: () => Promise<FeatureContext>;
}

/** One page following one turn. Both are called synchronously, and nothing after either ends it. */
export interface Follower {
  record(record: AiTurnRecord): void;
  /** The conversation is gone: there is no end to wait for. */
  cut(): void;
}

export interface AiConversations {
  start(request: StartRequest): Promise<AiStarted>;
  reply(
    owner: ConversationOwner,
    conversation: string,
    asked: { start: string; text: string },
  ): AiStarted;
  /** Asks a turn to stop. One that ended, or is stopping, is left as it is. */
  stop(owner: ConversationOwner, conversation: string, turn: string): void;
  remove(owner: ConversationOwner, conversation: string): void;
  list(owner: ConversationOwner): AiConversationSummary[];
  read(owner: ConversationOwner, conversation: string): AiConversation;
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
  /** Drops the conversations whose owner no longer stands. */
  sweep(): void;
  /** Ends everything, and resolves once the models let go, or after `closeMs`. */
  close(): Promise<void>;
}

/** What no conversation, and all of them together, may pass. */
export interface ConversationCeilings extends ConversationLimits {
  conversations: number;
  /** Turns running at once. */
  running: number;
  /** Characters of transcript held by all of them. */
  totalChars: number;
  /** How long closing waits for the models to let go. */
  closeMs: number;
}

const CEILINGS: ConversationCeilings = {
  steps: 100,
  ms: 15 * 60_000,
  chars: 500_000,
  turns: 50,
  conversations: 30,
  running: 4,
  totalChars: 10_000_000,
  closeMs: 3000,
};

/** For the reader, when the clone lost the revisions a conversation reads. */
const REVISION_GONE =
  "This version of the code is no longer in purr's copy of the repository, so the conversation ended.";

interface Turn {
  id: string;
  question: string | null;
  state: AiTurnState;
  /** A record's `seq` is its place here, from 1. */
  records: AiTurnRecord[];
  followers: Set<Follower>;
  /** Aborts when the turn must stop; `outcome` then says why. */
  stopping: AbortController;
  outcome: AiOutcome | null;
  steps: number;
  chars: number;
  unwatched: NodeJS.Timeout | undefined;
}

interface Conversation {
  id: string;
  owner: ConversationOwner;
  feature: Feature;
  subject: unknown;
  view: AiView;
  dir: string;
  limits: ConversationLimits;
  provider: string;
  session: ProviderSession;
  turns: Turn[];
  /** The turn that has not ended. */
  running: Turn | null;
  results: number;
  over: string | null;
}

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

const sizeOf = (part: AiPart): number =>
  part.kind === "text" ? part.text.length : JSON.stringify(part).length;

const summaryOf = (conversation: Conversation): Omit<AiConversationSummary, "running"> => ({
  id: conversation.id,
  feature: conversation.feature.id,
  subject: conversation.subject,
  provider: conversation.provider,
  ...conversation.view,
  over: conversation.over,
});

export const createAiConversations = (options: {
  features: readonly Feature[];
  /** Who answers a conversation started now; null when none is set up. */
  provider: () => AiProvider | null;
  ceilings?: Partial<ConversationCeilings>;
}): AiConversations => {
  const ceilings = { ...CEILINGS, ...options.ceilings };
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: live conversations, the least recently used first; dropped with their owner, by `totalChars` and `conversations`, and on close
  const conversations = new Map<string, Conversation>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: what each start id began, dropped with its conversation
  const starts = new Map<string, { asked: string; started: Promise<AiStarted> | AiStarted }>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: turns and closing sessions, each until it settles
  const work = new Set<Promise<void>>();
  let closed = false;

  const track = (task: Promise<void>): void => {
    work.add(task);
    void task.finally(() => work.delete(task));
  };

  /** Adds `part` to the running turn, unless that takes it past what it may hold. */
  const emit = (conversation: Conversation, turn: Turn, part: AiPart): void => {
    if (!standing(conversation) || turn.state !== "running") return;
    turn.chars += sizeOf(part);
    if (turn.chars > conversation.limits.chars) {
      return limit(turn, "The answer got too long, so it was stopped.");
    }
    push(turn, part);
  };

  const push = (turn: Turn, part: AiPart | { kind: "end"; outcome: AiOutcome }): void => {
    const record: AiTurnRecord = { seq: turn.records.length + 1, ...part };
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
  const fail = (conversation: Conversation, turn: Turn, error: unknown): void => {
    if (!standing(conversation) || turn.state !== "running") return;
    let message = "Something went wrong while answering.";
    if (error instanceof RevisionMissingError) {
      message = REVISION_GONE;
      conversation.over = message;
    } else if (error instanceof ProviderError) {
      message = error.message;
    }
    if (!(error instanceof RevisionMissingError)) {
      const raw = error instanceof Error ? (error.stack ?? error.message) : String(error);
      console.error("purr: an AI turn failed:", terminalSafeLines(raw));
    }
    push(turn, { kind: "error", message });
    stopTurn(turn, "failed");
  };

  /** Whether the conversation still has its owner; one that lost it is dropped here. */
  const standing = (conversation: Conversation): boolean => {
    if (!conversations.has(conversation.id)) return false;
    if (conversation.owner.stands()) return true;
    drop(conversation);
    return false;
  };

  const letGo = async (session: ProviderSession): Promise<void> => {
    try {
      await session.close();
    } catch (error) {
      console.error("purr: closing an AI session failed:", terminalSafeLines(String(error)));
    }
  };

  const drop = (conversation: Conversation): void => {
    if (!conversations.delete(conversation.id)) return;
    for (const [key, { started }] of starts) {
      if ("conversation" in started && started.conversation === conversation.id) starts.delete(key);
    }
    const turn = conversation.running;
    if (turn === null) return track(letGo(conversation.session));
    for (const follower of turn.followers) follower.cut();
    turn.followers.clear();
    // Its session is let go once the turn ends (`run`).
    stopTurn(turn, "stopped");
  };

  /** (Re)starts the clock of a turn nobody follows; it can only ever stop that turn. */
  const watch = (conversation: Conversation, turn: Turn): void => {
    clearTimeout(turn.unwatched);
    const { unwatched } = conversation.feature;
    if (unwatched === "runs-on" || turn.followers.size > 0 || turn.state !== "running") return;
    turn.unwatched = setTimeout(() => stopTurn(turn, "unwatched"), unwatched.stopAfterMs);
  };

  /** Runs a turn already in its conversation's place until its provider let go of it. */
  const run = async (conversation: Conversation, turn: Turn, prompt: string): Promise<void> => {
    const release = conversation.owner.hold();
    const deadline = setTimeout(
      () => limit(turn, "The answer took too much time, so it was stopped."),
      conversation.limits.ms,
    );
    watch(conversation, turn);
    try {
      const events: AsyncIterable<ProviderEvent> = conversation.session.turn({
        prompt,
        signal: turn.stopping.signal,
      });
      // Read to its end even once stopped: only that says nothing of the turn runs any more.
      for await (const event of events) emit(conversation, turn, event);
    } catch (error) {
      fail(conversation, turn, error);
    }
    clearTimeout(deadline);
    clearTimeout(turn.unwatched);
    release();
    // Cuts its followers when its owner went and nothing noticed: they are not told how it ended.
    standing(conversation);
    turn.state = "ended";
    push(turn, { kind: "end", outcome: turn.outcome ?? "done" });
    turn.followers.clear();
    conversation.running = null;
    if (!conversations.has(conversation.id)) await letGo(conversation.session);
  };

  /** Takes the conversation's place for a turn, before anything is awaited, and runs it. */
  const beginTurn = (
    conversation: Conversation,
    question: string | null,
    prompt: string,
  ): AiStarted => {
    const turn: Turn = {
      id: randomUUID(),
      question,
      state: "running",
      records: [],
      followers: new Set(),
      stopping: new AbortController(),
      outcome: null,
      steps: 0,
      chars: prompt.length,
      unwatched: undefined,
    };
    conversation.turns.push(turn);
    conversation.running = turn;
    // The last in the map is the last used.
    conversations.delete(conversation.id);
    conversations.set(conversation.id, conversation);
    track(run(conversation, turn, prompt));
    return { conversation: conversation.id, turn: turn.id };
  };

  /**
   * Drops the idle conversations used longest ago until a turn may start: one of `replying`,
   * which stays, or else of a new conversation.
   */
  const makeRoom = (replying?: Conversation): void => {
    const all = (): Conversation[] => [...conversations.values()];
    if (all().filter(({ running }) => running !== null).length >= ceilings.running) {
      throw new AiRefusedError("ai-busy");
    }
    const most = replying ? ceilings.conversations : ceilings.conversations - 1;
    const held = (): number =>
      all()
        .flatMap(({ turns }) => turns)
        .reduce((total, { chars }) => total + chars, 0);
    while (conversations.size > most || held() >= ceilings.totalChars) {
      const idle = all().find((one) => one.running === null && one !== replying);
      if (idle === undefined) throw new AiRefusedError("ai-busy");
      drop(idle);
    }
  };

  /** `tool` as the model gets it: it works only for a running turn, which counts and shows it. */
  const turnTool = (
    conversationOf: () => Conversation,
    { tool, result }: { tool: Tool; result: boolean },
  ): Tool => ({
    ...tool,
    call: async (input, signal) => {
      const conversation = conversationOf();
      const turn = conversation.running;
      if (!standing(conversation) || turn?.state !== "running") {
        return refused("This turn is over.");
      }
      turn.steps += 1;
      const { steps } = conversation.limits;
      if (turn.steps > steps) {
        limit(turn, `The answer took more than ${String(steps)} steps, so it was stopped.`);
        return refused("This turn is over.");
      }
      const id = `call-${String(turn.steps)}`;
      const label = tool.label(input);
      const report = (state: "running" | "done" | "failed"): void => {
        // A result shows as itself.
        if (!result)
          emit(conversation, turn, { kind: "activity", id, tool: tool.name, label, state });
      };
      report("running");
      try {
        const answer = await tool.call(input, AbortSignal.any([signal, turn.stopping.signal]));
        report(answer.refused ? "failed" : "done");
        return answer;
      } catch (error) {
        report("failed");
        // Ended here, not left to the provider: it may hand every error to the model.
        if (!signal.aborted) fail(conversation, turn, error);
        throw error;
      }
    },
  });

  const open = (
    { owner, view }: StartRequest,
    feature: Feature,
    subject: unknown,
    provider: AiProvider,
    dir: string,
    openSession: (
      save: (type: ResultType, data: unknown) => string,
      guard: (given: { tool: Tool; result: boolean }) => Tool,
    ) => ProviderSession,
  ): Conversation => {
    const least = (name: keyof ConversationLimits): number =>
      Math.min(ceilings[name], feature.limits[name] ?? ceilings[name]);
    const save = (type: ResultType, data: unknown): string => {
      conversation.results += 1;
      const id = `${type.type}-${String(conversation.results)}`;
      const { running } = conversation;
      if (running !== null) {
        const { type: name, version } = type;
        emit(conversation, running, { kind: "result", id, type: name, version, data });
      }
      return id;
    };
    const conversation: Conversation = {
      id: randomUUID(),
      owner,
      feature,
      subject,
      view,
      dir,
      limits: {
        steps: least("steps"),
        ms: least("ms"),
        chars: least("chars"),
        turns: least("turns"),
      },
      provider: provider.name,
      session: openSession(save, (given) => turnTool(() => conversation, given)),
      turns: [],
      running: null,
      results: 0,
      over: null,
    };
    return conversation;
  };

  const begin = async (request: StartRequest): Promise<AiStarted> => {
    const feature = options.features.find(({ id }) => id === request.feature);
    if (feature === undefined) throw new AiRefusedError("ai-unknown-feature");
    const { subject, begin: beginFeature } = feature.read(request.subject);
    const provider = options.provider();
    if (provider === null) throw new AiRefusedError("ai-not-set-up");
    const prepared = await request.prepare();
    const { instructions, prompt, tools = [] } = await beginFeature(prepared);
    // Nothing is awaited from here until the turn runs.
    if (closed || !request.owner.stands()) throw new AiRefusedError("ai-conversation-gone");
    makeRoom();
    const { repo } = prepared;
    const conversation = open(request, feature, subject, provider, repo.dir, (save, guard) =>
      provider.open({ instructions, tools: toolsOf(feature, repo, tools, save).map(guard) }),
    );
    return beginTurn(conversation, null, prompt);
  };

  /** What start id `start` began, when it was `asked` this very thing; null when it is new. */
  const begun = (key: string, asked: string): Promise<AiStarted> | AiStarted | null => {
    const known = starts.get(key);
    if (known === undefined) return null;
    if (known.asked !== asked) throw new AiRefusedError("ai-start-reused");
    return known.started;
  };

  const startKey = (owner: ConversationOwner, start: string): string => `${owner.key}\0${start}`;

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
  };

  return {
    start: async (request) => {
      if (closed) throw new AiRefusedError("ai-conversation-gone");
      const key = startKey(request.owner, request.start);
      const asked = JSON.stringify([request.feature, request.subject, request.view]);
      const known = begun(key, asked);
      if (known !== null) return known;
      const started = begin(request);
      starts.set(key, { asked, started });
      try {
        const answer = await started;
        starts.set(key, { asked, started: answer });
        return answer;
      } catch (error) {
        // Nothing was sent, so the page may ask again with the same id.
        starts.delete(key);
        throw error;
      }
    },
    reply: (owner, id, { start, text }) => {
      const conversation = find(owner, id);
      const key = startKey(owner, start);
      const asked = JSON.stringify([id, text]);
      const known = begun(key, asked);
      // A reply's start is never pending: it begins at once.
      if (known !== null && "turn" in known) return known;
      if (conversation.over !== null) throw new AiRefusedError("ai-conversation-over");
      if (conversation.running !== null) throw new AiRefusedError("ai-turn-running");
      if (conversation.turns.length >= conversation.limits.turns) {
        throw new AiRefusedError("ai-turn-limit");
      }
      makeRoom(conversation);
      const started = beginTurn(conversation, text, text);
      starts.set(key, { asked, started });
      return started;
    },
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
    dirs: () => new Set([...conversations.values()].map(({ dir }) => dir)),
    sweep,
    close: async () => {
      closed = true;
      for (const conversation of conversations.values()) drop(conversation);
      const waited = Promise.withResolvers<void>();
      const timer = setTimeout(waited.resolve, ceilings.closeMs);
      await Promise.race([Promise.all(work), waited.promise]);
      clearTimeout(timer);
    },
  };
};
