// Asks a model over its vendor's API, with the user's own key. TanStack AI runs the loop (tool
// calls, reasoning carried from one request to the next, stopping) over the vendor's own SDK; the
// history is kept here and only ever grows, which the vendors' caches and signed reasoning need.
import { randomUUID } from "node:crypto";

import type { AiApiEffort, AiVendor } from "@purr/api-types";
import {
  chat,
  combineStrategies,
  EventType,
  maxIterations,
  untilFinishReason,
  type ModelMessage,
  type TokenUsage,
} from "@tanstack/ai";
import { createAnthropicChat } from "@tanstack/ai-anthropic";
import { createOpenaiChat, OPENAI_CHAT_MODELS } from "@tanstack/ai-openai";
import { z } from "zod";

import { effortName } from "../answerer.ts";
import {
  ProviderError,
  type AiProvider,
  type ProviderEvent,
  type ProviderSession,
} from "./provider.ts";
import { retold } from "./retold.ts";

/** How a request is sent, for the tests. */
type Send = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The only address each vendor's key is sent to, and how. */
const ENDPOINTS: Readonly<
  Record<AiVendor, { url: string; authorize: (headers: Headers, key: string) => void }>
> = {
  anthropic: {
    url: "https://api.anthropic.com/v1/messages",
    authorize: (headers, key) => headers.set("x-api-key", key),
  },
  openai: {
    url: "https://api.openai.com/v1/responses",
    authorize: (headers, key) => headers.set("authorization", `Bearer ${key}`),
  },
};

/** The headers an SDK may set. It adds any others its environment variables name. */
const SDK_HEADERS = ["accept", "content-type", "anthropic-version", "anthropic-beta"];

/** The most tokens of one request's answer, its reasoning included. */
const MAX_ANSWER_TOKENS = 32_000;

const knownToOpenai = (model: string): boolean =>
  OPENAI_CHAT_MODELS.some((known) => known === model);

/**
 * The most requests of one turn. What ends a turn that goes on is purr's own count of its tool
 * calls; this ends one whose calls never reach a tool, being for one that does not exist.
 */
const MAX_ROUNDS = 120;

/**
 * `send` for `vendor`'s requests: to its own address alone, with `key`, whatever the SDK and its
 * environment made of either, and never on to where an answer points (AGENTS.md §6). Asks `stands`
 * before each: a key replaced or removed since the last one is not sent again.
 */
export const pinnedTo = (
  { vendor, key, stands }: Pick<ApiProviderOptions, "vendor" | "key" | "stands">,
  send: Send,
): typeof fetch => {
  const { url, authorize } = ENDPOINTS[vendor];
  const allowed = new URL(url);
  const pinned: Send = async (input, init) => {
    const asked = new URL(input instanceof Request ? input.url : input);
    const matches =
      asked.origin === allowed.origin &&
      asked.pathname === allowed.pathname &&
      asked.username === "" &&
      asked.password === "";
    if (!matches) throw new Error("purr sends nothing to this address");
    const given = new Headers(init?.headers);
    const headers = new Headers();
    for (const name of SDK_HEADERS) {
      const value = given.get(name);
      if (value !== null) headers.set(name, value);
    }
    authorize(headers, key);
    if (!stands()) throw new Error("the API key is no longer in use");
    return send(asked, { ...init, headers, redirect: "error" });
  };
  return Object.assign(pinned, { preconnect: () => {} });
};

/**
 * The effort a request made for `chosen` asks for. Null when it asks for none: an adapter leaves
 * it out for a model it does not know to take one.
 */
const effortIn = (body: unknown, chosen: AiApiEffort): string | null => {
  if (typeof body !== "string") return null;
  const asks = z.object({
    reasoning: z.object({ effort: z.string().nullish() }).nullish(),
    output_config: z.object({ effort: z.string().nullish() }).nullish(),
    thinking: z.object({ budget_tokens: z.number().optional() }).nullish(),
  });
  const asked = asks.safeParse(JSON.parse(body)).data;
  const named = asked?.reasoning?.effort ?? asked?.output_config?.effort;
  // Some models take it as the room they have to think in.
  return named ?? (asked?.thinking?.budget_tokens === undefined ? null : chosen);
};

const adapterOf = (options: ApiProviderOptions) => {
  const { vendor, model, key, fetch: send = fetch } = options;
  const shared = {
    fetch: pinnedTo(options, send),
    // A failed request is the reader's to repeat: it may have been paid for.
    maxRetries: 0,
    // Their logs hold what is sent.
    logLevel: "off" as const,
  };
  // The adapters take any model's name; their types list those they were released with.
  if (vendor === "anthropic") {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    return createAnthropicChat(model as "claude-opus-5-6", key, {
      ...shared,
      baseURL: "https://api.anthropic.com",
      // Never as a subscription's token, which would go out under Claude Code's name.
      auth: "api-key",
    });
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
  return createOpenaiChat(model as "gpt-6.2-sol", key, {
    ...shared,
    baseURL: "https://api.openai.com/v1",
  });
};

/** Why a request got no answer, for the reader. `code`: the vendor's own, or the HTTP status. */
const failureOf = (name: string, model: string, code: string): ProviderError => {
  const messages: Record<string, string> = {
    "401": `${name} refused the API key. Check it in settings.`,
    "403": `${name} refused the API key for this. Check its permissions.`,
    "402": `The ${name} account has no credit left.`,
    "no-model": `${name} has no model ${model} for this API key. Choose another in settings.`,
    "429": `${name} got too many requests from this account. Try again in a moment.`,
    context_overflow: `The conversation is too long for the model at ${name}. Start a new one.`,
    max_tokens: `The answer from ${name} was cut off at its longest length.`,
    refusal: `The model at ${name} declined to answer this.`,
    rounds: `The model at ${name} kept asking for more without answering, so it was stopped.`,
    removed: `The API key for ${name} was replaced or removed.`,
    lost: `The connection to ${name} was lost. Try again.`,
  };
  const known = messages[code];
  if (known !== undefined) return new ProviderError(known, code);
  return /^5\d\d$/.test(code)
    ? new ProviderError(`${name} is having trouble right now. Try again in a moment.`, code)
    : new ProviderError(`${name} did not accept the request.`, code);
};

/** The vendors' own codes, as `failureOf` takes them. */
const SAME_AS: Readonly<Record<string, string>> = {
  invalid_api_key: "401",
  insufficient_quota: "402",
  "404": "no-model",
  model_not_found: "no-model",
  rate_limit_exceeded: "429",
  "incomplete-stream": "lost",
  // A request that never got an answer has no status.
  undefined: "lost",
};

/**
 * How long `message` is without what the conversation counts itself (`ProviderSession.held`). A
 * question adds nothing, so a turn starts with the whole room it was given.
 */
const heldFor = ({ role, content, ...besides }: ModelMessage): number => {
  const shown = role !== "tool" && typeof content === "string";
  return JSON.stringify(shown ? besides : { ...besides, content }).length - "{}".length;
};

const openSession = (
  options: ApiProviderOptions,
  { instructions, tools, said: before = [] }: Parameters<AiProvider["open"]>[0],
): ProviderSession => {
  const { vendor, name, model, effort, stands } = options;
  /** The effort it answers with: the one chosen, until a request says what is asked for. */
  let asks: string | null = effort;
  let sent = false;
  const { fetch: send = fetch } = options;
  const adapter = adapterOf({
    ...options,
    fetch: (input, init) => {
      // All of a session's ask the same.
      if (!sent) asks = effortIn(init?.body, effort);
      sent = true;
      return send(input, init);
    },
  });
  const threadId = randomUUID();
  let history: ModelMessage[] = [];
  let held = 0;
  /** How many messages `held` has counted: they only ever get more. */
  let counted = 0;
  const count = (messages: readonly ModelMessage[]): void => {
    for (const message of messages.slice(counted)) held += heldFor(message);
    counted = Math.max(counted, messages.length);
  };

  async function* turn({
    prompt,
    signal,
    isUnlimited = false,
    mayAskMore = () => true,
  }: Parameters<ProviderSession["turn"]>[0]): AsyncGenerator<ProviderEvent> {
    const abortController = new AbortController();
    const abort = (): void => abortController.abort();
    if (signal.aborted) return;
    signal.addEventListener("abort", abort, { once: true });
    // What was said in another session is told once, with the first question of this one.
    const content = history.length === 0 ? retold(before, prompt) : prompt;
    let messages: readonly ModelMessage[] = [...history, { role: "user", content }];
    let finish: string | null | undefined;
    let failure: ProviderError | null = null;
    /** What was said of a message not yet in `messages`, which holds whole rounds only. */
    let partial = "";
    let said = false;
    const spent = { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
    const usageOf = (usage: TokenUsage): ProviderEvent => {
      spent.inputTokens += usage.promptTokens;
      spent.cachedTokens += usage.promptTokensDetails?.cachedTokens ?? 0;
      spent.outputTokens += usage.completionTokens;
      return { kind: "usage", ...spent };
    };
    const stream = chat({
      adapter,
      threadId,
      messages: [...messages],
      systemPrompts: [instructions],
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        // The loop waits for it, stopped or not, as a turn has to (`ProviderSession.turn`).
        execute: async (input: unknown) => (await tool.call(input, abortController.signal)).text,
      })),
      reasoning: { level: effort, summary: false },
      modelOptions:
        vendor === "anthropic"
          ? { max_tokens: MAX_ANSWER_TOKENS }
          : {
              max_output_tokens: MAX_ANSWER_TOKENS,
              // OpenAI keeps nothing, so what a model reasoned has to come back with its answer.
              // The adapter asks for that from the models it knows to reason.
              store: false,
              ...(knownToOpenai(model) ? {} : { include: ["reasoning.encrypted_content"] }),
            },
      // A round cut off at its longest would be cut off again.
      agentLoopStrategy: combineStrategies([
        ...(isUnlimited ? [] : [maxIterations(MAX_ROUNDS)]),
        untilFinishReason(["length"]),
        // Asked after an answer that is whole, too, which called no tool and needs no more.
        ({ lastTurnToolCallCount }) => lastTurnToolCallCount === 0 || mayAskMore(),
      ]),
      // Each tool checks its input and says what is wrong with it.
      repairToolInput: false,
      abortController,
      debug: false,
      middleware: [
        {
          onIteration: (ctx) => count(ctx.messages),
          onFinish: (ctx, info) => {
            messages = ctx.messages;
            finish = info.finishReason;
            partial = "";
          },
          onAbort: (ctx) => {
            messages = ctx.messages;
          },
          onError: (ctx) => {
            messages = ctx.messages;
          },
        },
      ],
    });
    try {
      for await (const chunk of stream) {
        if (chunk.type === EventType.TEXT_MESSAGE_START) {
          partial = "";
          if (said) yield { kind: "text", text: "\n\n" };
        } else if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
          said = true;
          yield { kind: "text", text: chunk.delta };
          // A text that takes the turn past a limit stops it, and is not shown.
          if (!signal.aborted) partial += chunk.delta;
        } else if (chunk.type === EventType.TOOL_CALL_RESULT) {
          partial = "";
        } else if (chunk.type === EventType.RUN_ERROR) {
          const code = chunk.code ?? "undefined";
          failure = failureOf(name, model, stands() ? (SAME_AS[code] ?? code) : "removed");
        }
        if ("usage" in chunk && chunk.usage && !Array.isArray(chunk.usage)) {
          yield usageOf(chunk.usage);
        }
      }
    } finally {
      signal.removeEventListener("abort", abort);
      history = [...messages];
      if (partial !== "") history.push({ role: "assistant", content: partial });
      count(history);
    }
    if (signal.aborted) return;
    if (failure !== null) throw failure;
    if (finish === "length") throw failureOf(name, model, "max_tokens");
    if (finish === "content_filter") throw failureOf(name, model, "refusal");
    if (finish !== "stop") throw failureOf(name, model, "rounds");
  }

  return {
    turn,
    answering: () => ({
      model,
      modelName: model,
      effort: asks,
      effortName: asks === null ? null : effortName(asks),
    }),
    held: () => held,
    close: async () => {},
  };
};

export interface ApiProviderOptions {
  vendor: AiVendor;
  /** The vendor's, for the reader. */
  name: string;
  model: string;
  /** How hard a model that reasons does. */
  effort: AiApiEffort;
  key: string;
  /** Whether `key` is still the one to use. */
  stands: () => boolean;
  /** For tests. */
  fetch?: Send;
}

export const apiProvider = (options: ApiProviderOptions): AiProvider => ({
  name: options.name,
  stands: options.stands,
  open: (opening) => openSession(options, opening),
});
