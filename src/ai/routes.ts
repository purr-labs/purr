// What the AI routes read from a request and write back: those of a change, whichever provider
// serves it (`server.ts` says whose conversation it is and prepares what it is about), and those
// of the AI settings.
import type { ServerResponse } from "node:http";

import {
  AI_AGENTS,
  AI_VENDORS,
  MAX_AI_QUESTION_CHARS,
  type AiKeyBody,
  type AiProviderBody,
  type AiProviderId,
  type AiReplyBody,
  type AiSettingsBody,
  type AiStartBody,
  type AiTurnRecord,
  type AiVendorBody,
} from "@purr/api-types";
import { z } from "zod";

import { BadRequest } from "../scope.ts";
import { choiceProblem, isProvider, providerId } from "./answerer.ts";
import type { AiConversations, ConversationOwner } from "./conversations.ts";

const startId = z.string().regex(/^[\w-]{8,100}$/);

const vendor = z.enum(AI_VENDORS);

const agent = z.enum(AI_AGENTS);

const answerer = z
  .strictObject({
    provider: providerId,
    model: z.string().nullable(),
    effort: z.string().nullable(),
  })
  .superRefine((named, context) => {
    const problem = choiceProblem(named.provider, named);
    if (problem !== null) context.addIssue({ code: "custom", message: problem });
  });

const startBody: z.ZodType<AiStartBody> = z.strictObject({
  start: startId,
  feature: z.string(),
  subject: z.unknown(),
  resolution: z.string(),
  scope: z.string().min(1).optional(),
  answerer: answerer.optional(),
});

const replyBody: z.ZodType<AiReplyBody> = z.strictObject({
  start: startId,
  text: z.string().trim().min(1).max(MAX_AI_QUESTION_CHARS),
});

const settingsBody = z.strictObject({
  provider: providerId.nullable().optional(),
  choices: z
    .partialRecord(
      providerId,
      z.strictObject({
        model: z.string().nullable().optional(),
        effort: z.string().nullable().optional(),
      }),
    )
    .optional(),
  agents: z
    .partialRecord(
      agent,
      z.strictObject({
        command: z.string().optional(),
        confirmed: z.string().optional(),
        expected: z.string().optional(),
      }),
    )
    .optional(),
});

const keyBody: z.ZodType<AiKeyBody> = z.strictObject({ provider: vendor, key: z.string() });

const vendorBody: z.ZodType<AiVendorBody> = z.strictObject({ provider: vendor });

const providerBody: z.ZodType<AiProviderBody> = z.strictObject({
  provider: providerId,
  expected: z.string().optional(),
});

const bodyAs = <Body>(schema: z.ZodType<Body>, body: unknown): Body => {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new BadRequest(z.prettifyError(parsed.error));
  return parsed.data;
};

export const startBodyOf = (body: unknown): AiStartBody => bodyAs(startBody, body);

export const replyBodyOf = (body: unknown): AiReplyBody => bodyAs(replyBody, body);

export const settingsBodyOf = (body: unknown): AiSettingsBody => bodyAs(settingsBody, body);

export const keyBodyOf = (body: unknown): AiKeyBody => {
  const parsed = keyBody.safeParse(body);
  // Zod's own words name what it did not expect, which here can be the key.
  if (!parsed.success) throw new BadRequest("This takes a provider and its API key.");
  return parsed.data;
};

export const vendorBodyOf = (body: unknown): AiVendorBody => bodyAs(vendorBody, body);

export const providerBodyOf = (body: unknown): AiProviderBody => bodyAs(providerBody, body);

/** `?provider=&model=&again=1` of `GET /api/ai/options`. */
export const optionsAskedOf = ({
  searchParams,
}: URL): { provider: AiProviderId; model: string | null; again: boolean } => {
  const provider = searchParams.get("provider") ?? "";
  if (!isProvider(provider)) throw new BadRequest("provider: not one this purr knows");
  const model = searchParams.get("model");
  return { provider, model, again: searchParams.get("again") === "1" };
};

/** `?after=`: the last record the page has; none when it has none. */
const afterOf = (url: URL): number => {
  const raw = url.searchParams.get("after") ?? "0";
  if (!/^\d{1,9}$/.test(raw)) throw new BadRequest("after: not a record's number");
  return Number(raw);
};

/**
 * Follows a turn as NDJSON, one `AiTurnRecord` a line. A connection that ends without the turn's
 * `end` was lost, or its conversation is gone: the page asks again from its last record, and is
 * told which. A slow reader holds at most what one turn may produce.
 */
export const streamTurn = (
  res: ServerResponse,
  url: URL,
  conversations: AiConversations,
  owner: ConversationOwner,
  conversation: string,
  turn: string,
): void => {
  const open = (): void => {
    if (res.headersSent) return;
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.flushHeaders();
  };
  const leave = conversations.follow(owner, conversation, turn, afterOf(url), {
    record: (record: AiTurnRecord) => {
      open();
      res.write(`${JSON.stringify(record)}\n`);
      if (record.kind === "end") res.end();
    },
    cut: () => res.destroy(),
  });
  // Refused by now if it is to be: the page learns it is following before there is a record.
  open();
  if (res.closed || res.destroyed) leave();
  else res.on("close", leave);
};
