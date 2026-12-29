// A page as the AI routes see one: opened by purr on a change, it starts, follows and reads
// conversations over HTTP.
import assert from "node:assert/strict";
import type { Server } from "node:http";

import {
  BINDING_INCARNATION_HEADER,
  PAGE_SECRET_HEADER,
  SERVED_IDENTITY_HEADER,
  type AiStarted,
  type AiTurnRecord,
  type SessionPayload,
} from "@purr/api-types";

import { pageSecretOf } from "../../src/server.ts";
import {
  aborted,
  lineFeature,
  outlineFeature,
  says,
  settingsFor,
  type FakeAi,
  type Script,
} from "./fakeAi.ts";

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
export const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

/** `response`'s JSON once it is a 200. */
export const ok = async <T>(response: Response): Promise<T> => {
  assert.equal(response.status, 200, await response.clone().text());
  return await json<T>(response);
};

export const codeOf = async (response: Response): Promise<unknown> =>
  (await json<{ code?: unknown }>(response)).code;

export const refusedAs = async (
  response: Response,
  status: number,
  code: string,
): Promise<void> => {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(await codeOf(response), code);
};

export const recordsOf = async (response: Response): Promise<AiTurnRecord[]> => {
  assert.equal(response.status, 200, await response.clone().text());
  assert.match(response.headers.get("content-type") ?? "", /application\/x-ndjson/);
  const lines = (await response.text()).split("\n").filter(Boolean);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the route's own wire format
  return lines.map((line) => JSON.parse(line) as AiTurnRecord);
};

export const text = (records: readonly AiTurnRecord[]): string =>
  records.map((record) => (record.kind === "text" ? record.text : "")).join("");

export const hello: Script = async function* () {
  yield says("Hello.");
};

export const talksUntilStopped: Script = async function* ({ signal }) {
  yield says("Hello");
  await aborted(signal);
};

let starts = 0;
export const newStart = (): string => `start-${String(++starts).padStart(8, "0")}`;

export const aiOf = (ai: FakeAi) => ({
  features: [lineFeature(), outlineFeature()],
  settings: settingsFor(ai),
});

/**
 * A page showing a change at `path`: what it knows of the change, and what it sends. Read as the
 * identity `as` names, or as whom the server picks.
 */
export const pageOf = async (path: string, server: Server, as?: string) => {
  const named = as === undefined ? {} : { headers: { "X-Purr-Identity": as } };
  const opened = await fetch(`${path}/session`, named);
  const session = await ok<SessionPayload>(opened);
  const secret = { [PAGE_SECRET_HEADER]: pageSecretOf(server) };
  const headers: Record<string, string> = { "content-type": "application/json", ...secret };
  for (const [name, from] of [
    ["X-Purr-Account", "X-Purr-Account"],
    ["X-Purr-Identity", SERVED_IDENTITY_HEADER],
    [BINDING_INCARNATION_HEADER, BINDING_INCARNATION_HEADER],
  ] as const) {
    const value = opened.headers.get(from);
    if (value !== null) headers[name] = value;
  }
  const send = (method: string, tail: string, body?: unknown, changed = {}): Promise<Response> =>
    fetch(`${path}/ai/conversations${tail}`, {
      method,
      headers: { ...headers, ...changed },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const asking = (changes = {}) => ({
    start: newStart(),
    feature: "line",
    subject: { path: "file.txt", line: 2 },
    resolution: session.identities?.head,
    ...changes,
  });
  const at = `?snapshot=${session.snapshotId ?? ""}`;
  return {
    session,
    headers,
    send,
    asking,
    at,
    start: async (changes = {}): Promise<AiStarted> =>
      await ok(await send("POST", at, asking(changes))),
    stream: ({ conversation, turn }: AiStarted, after = 0, init: RequestInit = {}) =>
      fetch(
        `${path}/ai/conversations/${conversation}/turns/${turn}/stream?after=${String(after)}`,
        { ...init, headers: secret },
      ),
  };
};
