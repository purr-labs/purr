// A purr that answers AI questions, as far as a page can tell: the AI routes of one change, with
// turns whose records a test sends when it likes.
import {
  AI_AGENTS,
  AI_VENDORS,
  type AiAnsweredBy,
  type AiConversation,
  type AiChosenPayload,
  type AiOptionsPayload,
  type AiPart,
  type AiSettingsPayload,
  type AiTurnRecord,
} from "@purr/api-types";
import { vi } from "vitest";

import { makeSession } from "./fixtures.tsx";

/** Makes this page one that purr opened. */
export const openedByPurr = (): void => localStorage.setItem("purr.page", "s".repeat(43));

export const CLAUDE: AiChosenPayload = { provider: { id: "claude-code", name: "Claude Code" } };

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
  turns: [],
  ...over,
});

type Sent = AiPart | { kind: "end"; outcome: "done" | "stopped" | "failed" };

export interface Asked {
  method: string;
  /** Under the change's `ai/`, or `/api/ai/`, with its query. */
  path: string;
  body: {
    start?: string;
    text?: string;
    question?: string;
    subject?: unknown;
    [field: string]: unknown;
  };
}

export interface FakeAiServer {
  asked: Asked[];
  /** What was asked with `method`, by the end of its path. */
  of: (method: string, end: string) => Asked[];
  conversation: AiConversation | null;
  provider: AiChosenPayload;
  settings: AiSettingsPayload;
  options: AiOptionsPayload;
  /** Answers the next request to `path` with `response` (or fails to), in place of its own. */
  next: (path: string, response: () => Response | Promise<Response>) => void;
  /** Adds records to the running turn; whoever follows it gets them. */
  send: (...parts: Sent[]) => void;
  /** Cuts whoever follows: the stream closes early, or, with an `error`, breaks. */
  cut: (error?: Error) => void;
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

/** Puts it behind `fetch`. */
export const fakeAiServer = (): FakeAiServer => {
  let followers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const replaced: { path: string; response: () => Response | Promise<Response> }[] = [];
  const line = (record: AiTurnRecord): Uint8Array =>
    new TextEncoder().encode(`${JSON.stringify(record)}\n`);

  const server: FakeAiServer = {
    asked: [],
    of: (method, end) =>
      server.asked.filter((one) => one.method === method && one.path.split("?")[0]?.endsWith(end)),
    conversation: null,
    provider: CLAUDE,
    settings: makeAiSettings(),
    options: makeAiOptions(),
    next: (path, response) => void replaced.push({ path, response }),
    send: (...parts) => {
      const turn = server.conversation?.turns.at(-1);
      if (turn === undefined) throw new Error("no turn runs");
      for (const part of parts) {
        const record: AiTurnRecord = { ...part, seq: turn.lastSeq + 1 };
        turn.records = [...turn.records, record];
        turn.lastSeq = record.seq;
        if (record.kind === "end") turn.state = "ended";
        for (const follower of followers) {
          follower.enqueue(line(record));
          if (record.kind === "end") follower.close();
        }
        if (record.kind === "end") followers = [];
      }
    },
    cut: (error) => {
      for (const follower of followers) {
        if (error === undefined) follower.close();
        else follower.error(error);
      }
      followers = [];
    },
  };

  const startTurn = (question: string | null, subject: unknown): Response => {
    const { conversation } = server;
    if (conversation === null) throw new Error("no conversation");
    const id = `t${String(conversation.turns.length + 1)}`;
    server.conversation = {
      ...conversation,
      turns: [
        ...conversation.turns,
        { id, question, subject, answeredBy: BY_CLAUDE, state: "running", records: [], lastSeq: 0 },
      ],
    };
    return json({ conversation: conversation.id, turn: id });
  };

  const answer = ({ method, path, body }: Asked): Response => {
    const [route = "", query = ""] = path.split("?");
    const { conversation } = server;
    if (route === "provider") return json(server.provider);
    if (route === "settings" || route === "key") return json(server.settings);
    if (route === "options") return json(server.options);
    if (route === "test") return json({ ok: true });
    if (route === "conversations" && method === "POST") {
      server.conversation = makeConversation({ subject: body.subject });
      return startTurn(body.question ?? null, body.subject);
    }
    if (route === "conversations") {
      return json({ conversations: conversation === null ? [] : [conversation] });
    }
    if (conversation === null) return json({ error: "gone", code: "ai-conversation-gone" }, 404);
    if (route.endsWith("/turns")) return startTurn(body.text ?? null, null);
    if (route.endsWith("/stop")) {
      conversation.turns.at(-1)!.state = "stopping";
      return json({});
    }
    if (route.endsWith("/stream")) {
      const after = Number(new URLSearchParams(query).get("after"));
      const turn = conversation.turns.find(({ id }) => route.includes(`/${id}/`))!;
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            for (const record of turn.records) {
              if (record.seq > after) controller.enqueue(line(record));
            }
            if (turn.state === "ended") controller.close();
            else followers.push(controller);
          },
          cancel: () => {
            followers = [];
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
      const at = replaced.findIndex((one) => one.path === path.split("?")[0]);
      const [other] = at === -1 ? [] : replaced.splice(at, 1);
      return other ? await other.response() : answer(asked);
    }),
  );
  return server;
};
