// What the AI routes read from a request and write back: those of a change, whichever provider
// serves it (`server.ts` says whose conversation it is and prepares what it is about), and those
// of the AI settings.
import type { ServerResponse } from "node:http";

import {
  AI_AGENTS,
  AI_VENDORS,
  MAX_AI_QUESTION_CHARS,
  type AiKeyBody,
  type AiOptionsBody,
  type AiPlacesBody,
  type AiReplyBody,
  type AiSeenBody,
  type AiSettingsBody,
  type AiStartBody,
  type AiTurnRecord,
  type AiTestBody,
  type AiVendorBody,
} from "@purr/api-types";
import { z } from "zod";

import { BadRequest } from "../scope.ts";
import { choiceProblem, providerId } from "./answerer.ts";
import type { AiConversations, ConversationOwner } from "./conversations.ts";
import { askedPlaces } from "./places.ts";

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

const question = z.string().trim().min(1).max(MAX_AI_QUESTION_CHARS);

const startBody: z.ZodType<AiStartBody> = z.strictObject({
  start: startId,
  feature: z.string(),
  subject: z.unknown(),
  question: question.optional(),
  resolution: z.string(),
  scope: z.string().min(1).optional(),
  answerer: answerer.optional(),
});

const placesBody: z.ZodType<AiPlacesBody> = z.strictObject({
  places: askedPlaces,
  how: z.enum(["exact", "nearest"]),
  scope: z.string().min(1).optional(),
  orWhole: z.literal(true).optional(),
});

const replyBody: z.ZodType<AiReplyBody> = z.union([
  z.strictObject({ start: startId, text: question, subject: z.unknown().optional() }),
  z.strictObject({ start: startId, goOn: z.string() }),
  z.strictObject({ start: startId, moreOn: z.string() }),
]);

const seenBody: z.ZodType<AiSeenBody> = z.strictObject({ turn: z.string() });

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

const optionsBody: z.ZodType<AiOptionsBody> = z.strictObject({
  provider: providerId,
  command: z.string().nullable(),
  model: z.string().nullable(),
  again: z.boolean().optional(),
});

const testBody: z.ZodType<AiTestBody> = z.strictObject({
  provider: providerId,
  shown: z.strictObject({
    command: z.string().nullable(),
    model: z.string().nullable(),
    effort: z.string().nullable(),
  }),
});

const bodyAs = <Body>(schema: z.ZodType<Body>, body: unknown): Body => {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new BadRequest(z.prettifyError(parsed.error));
  return parsed.data;
};

export const startBodyOf = (body: unknown): AiStartBody => bodyAs(startBody, body);

export const placesBodyOf = (body: unknown): AiPlacesBody => bodyAs(placesBody, body);

export const replyBodyOf = (body: unknown): AiReplyBody => bodyAs(replyBody, body);

export const seenBodyOf = (body: unknown): AiSeenBody => bodyAs(seenBody, body);

export const settingsBodyOf = (body: unknown): AiSettingsBody => bodyAs(settingsBody, body);

export const keyBodyOf = (body: unknown): AiKeyBody => {
  const parsed = keyBody.safeParse(body);
  // Zod's own words name what it did not expect, which here can be the key.
  if (!parsed.success) throw new BadRequest("This takes a provider and its API key.");
  return parsed.data;
};

export const vendorBodyOf = (body: unknown): AiVendorBody => bodyAs(vendorBody, body);

export const optionsBodyOf = (body: unknown): AiOptionsBody => bodyAs(optionsBody, body);

export const testBodyOf = (body: unknown): AiTestBody => bodyAs(testBody, body);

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
