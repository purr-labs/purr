// A purr that answers AI questions, as far as a page can tell: the AI routes of one change, with
// turns whose records a test sends when it likes.
import {
  AI_AGENTS,
  AI_MORE_DETAIL,
  AI_VENDORS,
  earlierOf,
  type AiAnsweredBy,
  type AiAskedPlace,
  type AiConversation,
  type AiChosenPayload,
  type AiFollowed,
  type AiPlacesPayload,
  type AiOptionsPayload,
  type AiOutcome,
  type AiPart,
  type AiSettingsPayload,
  type AiTurn,
  type AiTurnRecord,
} from "@purr/api-types";
import { vi } from "vitest";

import { sameScope } from "../lib/scope.ts";
import { makeSession } from "./fixtures.tsx";

/** Makes this page one that purr opened. */
export const openedByPurr = (): void => localStorage.setItem("purr.page", "s".repeat(43));

export const CLAUDE: AiChosenPayload = {
  provider: { id: "claude-code", name: "Claude Code" },
  hasSaved: false,
};

/** What purr says of who answers while AI is not set up. */
export const NOBODY: AiChosenPayload = { provider: null, hasSaved: false };

export const makeAiSettings = (over: Partial<AiSettingsPayload> = {}): AiSettingsPayload => ({
  provider: null,
  providers: [
    ...AI_AGENTS.map((id) => ({
      kind: "agent" as const,
      id,
      name: id,
      command: id === "custom" ? "" : `${id} acp`,
      defaultCommand: id === "custom" ? "" : `${id} acp`,
      installed: id === "claude-code" || id === "antigravity",
      restricted: id !== "antigravity" && id !== "custom",
      checkedWith: "1.2.3",
      confirmed: false,
      model: null,
      effort: null,
      choiceKnown: true,
    })),
    ...AI_VENDORS.map((id) => ({
      kind: "api" as const,
      id,
      name: id,
      keySet: false,
      model: null,
      effort: null,
      choiceKnown: true,
      models: [`${id}-1`, `${id}-2`],
    })),
  ],
  keyStorage: "keychain",
  ...over,
});

export const makeAiOptions = (over: Partial<AiOptionsPayload> = {}): AiOptionsPayload => ({
  models: [
    { id: "small", name: "Small" },
    { id: "large", name: "Large" },
  ],
  efforts: [
    { id: "low", name: "Low" },
    { id: "high", name: "High" },
  ],
  own: { model: "Small", effort: "Low" },
  ...over,
});

/** Claude Code with a model it chose itself, which it has not named. */
export const BY_CLAUDE: AiAnsweredBy = {
  provider: "claude-code",
  name: "Claude Code",
  model: null,
  modelName: null,
  effort: null,
  effortName: null,
};

export const makeConversation = (over: Partial<AiConversation> = {}): AiConversation => ({
  id: "c1",
  feature: "ask",
  subject: { places: [{ path: "src/widget.ts", right: { from: 3, to: 5 } }] },
  question: null,
  answeredBy: BY_CLAUDE,
  last: "done",
  isNew: false,
  usedAt: 0,
  over: null,
  snapshotId: "s",
  scope: null,
  resolution: makeSession().identities.head,
  revs: { left: "a".repeat(40), right: "b".repeat(40) },
  canGoOn: false,
  goesOnUnlimited: true,
  canAskMore: false,
  turns: [],
  ...over,
});

type Sent = AiPart | { kind: "end"; outcome: AiOutcome };

export interface Asked {
  method: string;
  /** Under the change's `ai/`, or `/api/ai/`, with its query. */
  path: string;
  body: {
    start?: string;
    text?: string;
    question?: string;
    subject?: unknown;
    places?: readonly AiAskedPlace[];
    [field: string]: unknown;
  };
}

export interface FakeAiServer {
  asked: Asked[];
  /** What was asked with `method`, by the end of its path. */
  of: (method: string, end: string) => Asked[];
  /** The last used last. */
  conversations: AiConversation[];
  /** The last of them; setting it leaves only that one. */
  conversation: AiConversation | null;
  provider: AiChosenPayload;
  settings: AiSettingsPayload;
  options: AiOptionsPayload;
  /** What `places` answers of each place: as it was asked, unless a test knows better. */
  follow: (place: AiAskedPlace) => AiFollowed;
  /** Whether there is something to go to in a walkthrough that ended. */
  hasContent: (one: AiConversation) => boolean;
  /** The conversations that cannot be read now, by their ids. */
  unread: ReadonlySet<string>;
  /** The view they are found in. */
  view: AiPlacesPayload["view"];
  /** Answers the next request to `path`, by `method` if one is named, with `response` (or fails to), in place of its own. */
  next: (path: string, response: () => Response | Promise<Response>, method?: string) => void;
  /** Adds records to the running turn of the last conversation; whoever follows it gets them. */
  send: (...parts: Sent[]) => void;
  /** The same of the conversation `id`. */
  sendTo: (id: string, ...parts: Sent[]) => void;
  /** Cuts whoever follows: the stream closes early, or, with an `error`, breaks. */
  cut: (error?: Error) => void;
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

/** The subject of a start as purr keeps it: what goes on after a conversation names all before it. */
const withLine = (all: readonly AiConversation[], subject: unknown): unknown => {
  if (typeof subject !== "object" || subject === null || !("after" in subject)) return subject;
  const before = all.find(({ id }) => id === subject.after);
  return before === undefined ? subject : { ...subject, line: [...earlierOf(before), before.id] };
};

const runs = ({ turns }: AiConversation): boolean =>
  turns.length > 0 && turns.at(-1)?.state !== "ended";

/** What purr says to who asks for a walkthrough while one of that view is written. */
export const ONE_RUNS =
  "A walkthrough of this is being written already. Wait until it is done, or stop it";

/** Puts it behind `fetch`. */
export const fakeAiServer = (): FakeAiServer => {
  let followers: { of: AiTurn; to: ReadableStreamDefaultController<Uint8Array> }[] = [];
  const replaced: {
    path: string;
    response: () => Response | Promise<Response>;
    method: string | undefined;
  }[] = [];
  /** How many conversations: a deleted one's id is not given again. */
  let begun = 0;
  const line = (record: AiTurnRecord): Uint8Array =>
    new TextEncoder().encode(`${JSON.stringify(record)}\n`);

  const server: FakeAiServer = {
    asked: [],
    of: (method, end) =>
      server.asked.filter((one) => one.method === method && one.path.split("?")[0]?.endsWith(end)),
    conversations: [],
    get conversation() {
      return server.conversations.at(-1) ?? null;
    },
    set conversation(only) {
      server.conversations = only === null ? [] : [only];
    },
    provider: CLAUDE,
    settings: makeAiSettings(),
    options: makeAiOptions(),
    follow: (place) => ({ place }),
    hasContent: () => false,
    unread: new Set(),
    view: { snapshotId: "snap-1", resolution: "head-identity", scope: null },
    next: (path, response, method) => void replaced.push({ path, response, method }),
    send: (...parts) => server.sendTo(server.conversation?.id ?? "", ...parts),
    sendTo: (id, ...parts) => {
      const conversation = server.conversations.find((one) => one.id === id);
      const turn = conversation?.turns.at(-1);
      if (conversation === undefined || turn === undefined) throw new Error("no turn runs");
      for (const part of parts) {
        const record: AiTurnRecord = { ...part, seq: turn.lastSeq + 1 };
        turn.records = [...turn.records, record];
        turn.lastSeq = record.seq;
        if (record.kind === "end") {
          turn.state = "ended";
          conversation.last = record.outcome;
          conversation.isNew = record.outcome !== "stopped";
          // A walkthrough goes on after any early end, from what it saved.
          conversation.canGoOn =
            record.outcome === "limit" ||
            (record.outcome !== "done" && conversation.feature === "walkthrough");
          conversation.canAskMore = record.outcome === "done" && turn.question === null;
        }
        for (const { of, to } of followers) {
          if (of !== turn) continue;
          to.enqueue(line(record));
          if (record.kind === "end") to.close();
        }
        if (record.kind === "end") followers = followers.filter(({ of }) => of !== turn);
      }
    },
    cut: (error) => {
      for (const { to } of followers) {
        if (error === undefined) to.close();
        else to.error(error);
      }
      followers = [];
    },
  };

  const startTurn = (
    conversation: AiConversation,
    question: string | null,
    subject: unknown,
  ): Response => {
    const id = `t${String(conversation.turns.length + 1)}`;
    const others = server.conversations.filter((one) => one !== conversation);
    conversation.usedAt = Math.max(0, ...others.map(({ usedAt }) => usedAt)) + 1;
    server.conversations = [...others, conversation];
    conversation.last = null;
    conversation.isNew = false;
    conversation.canGoOn = false;
    conversation.canAskMore = false;
    conversation.turns = [
      ...conversation.turns,
      { id, question, subject, answeredBy: BY_CLAUDE, state: "running", records: [], lastSeq: 0 },
    ];
    return json({ conversation: conversation.id, turn: id });
  };

  const answer = ({ method, path, body }: Asked): Response => {
    const [route = "", query = ""] = path.split("?");
    if (route === "provider") return json(server.provider);
    if (route === "settings" || route === "key") return json(server.settings);
    if (route === "options") return json(server.options);
    if (route === "test") return json({ ok: true });
    if (route === "conversations" && method === "POST") {
      const isRunning = server.conversations.some(
        (one) =>
          one.feature === "walkthrough" &&
          one.feature === body["feature"] &&
          sameScope(one.scope, typeof body["scope"] === "string" ? body["scope"] : null) &&
          runs(one),
      );
      if (isRunning) return json({ error: ONE_RUNS, code: "ai-turn-running" }, 409);
      begun = Math.max(begun, server.conversations.length) + 1;
      const id = `c${String(begun)}`;
      const question = body.question ?? null;
      const started = makeConversation({
        id,
        subject: withLine(server.conversations, body.subject),
        question,
        ...(typeof body["feature"] === "string" ? { feature: body["feature"] } : {}),
        scope: typeof body["scope"] === "string" ? body["scope"] : null,
      });
      server.conversations = [...server.conversations, started];
      return startTurn(started, body.question ?? null, body.subject);
    }
    if (route === "conversations" && method === "DELETE") {
      const named = new URLSearchParams(query);
      const feature = named.get("feature");
      const scope = named.get("scope");
      server.conversations = server.conversations.filter(
        (one) =>
          (feature !== null && one.feature !== feature) ||
          (scope !== null && !sameScope(one.scope, scope)),
      );
      return json({ left: 0, unread: 0 });
    }
    if (route === "conversations") {
      const isUnread = ({ id }: AiConversation): boolean => server.unread.has(id);
      const read = server.conversations.filter((one) => !isUnread(one));
      const conversations = read.map((conversation) => {
        const { turns, ...one } = conversation;
        const isTold = one.feature === "walkthrough" && !runs(conversation);
        return {
          ...one,
          turn: turns.at(-1)?.id ?? "",
          running: runs(conversation) ? turns.at(-1)?.id : null,
          ...(isTold ? { hasContent: server.hasContent(conversation) } : {}),
        };
      });
      const unread = server.conversations
        .filter(isUnread)
        .map(({ id, feature, scope }) => ({ id, feature, scope }));
      return json({ conversations, unread });
    }
    if (route === "places") {
      return json({ view: server.view, places: (body.places ?? []).map(server.follow) });
    }
    const conversation = server.conversations.find(({ id }) => id === route.split("/")[1]);
    if (conversation === undefined)
      return json({ error: "gone", code: "ai-conversation-gone" }, 404);
    if (route.endsWith("/seen")) {
      conversation.isNew = false;
      return json({});
    }
    if (method === "DELETE") {
      server.conversations = server.conversations.filter((one) => one !== conversation);
      return json({});
    }
    if (route.endsWith("/turns"))
      return startTurn(
        conversation,
        body.moreOn === undefined ? (body.text ?? null) : AI_MORE_DETAIL,
        body.subject ?? null,
      );
    if (route.endsWith("/stop")) {
      conversation.turns.at(-1)!.state = "stopping";
      return json({});
    }
    if (route.endsWith("/stream")) {
      const after = Number(new URLSearchParams(query).get("after"));
      const turn = conversation.turns.find(({ id }) => route.includes(`/${id}/`))!;
      let follower: (typeof followers)[number] | undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            for (const record of turn.records) {
              if (record.seq > after) controller.enqueue(line(record));
            }
            if (turn.state === "ended") {
              controller.close();
              return;
            }
            follower = { of: turn, to: controller };
            followers.push(follower);
          },
          // Another one may follow the same turn by now.
          cancel: () => {
            followers = followers.filter((one) => one !== follower);
          },
        }),
      );
    }
    return json(structuredClone(conversation));
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const [, path] = /\/ai\/(.*)$/.exec(input) ?? [];
      if (path === undefined) return json({});
      const asked: Asked = {
        method: init.method ?? "GET",
        path,
        body: typeof init.body === "string" ? JSON.parse(init.body) : {},
      };
      server.asked.push(asked);
      const at = replaced.findIndex(
        (one) => one.path === path.split("?")[0] && (one.method ?? asked.method) === asked.method,
      );
      const [other] = at === -1 ? [] : replaced.splice(at, 1);
      return other ? await other.response() : answer(asked);
    }),
  );
  return server;
};
