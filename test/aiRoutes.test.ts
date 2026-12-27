// The AI routes of a change: who may start, follow and stop a conversation, on which view, and
// what ends it. The model is scripted; everything else is the server's own.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BINDING_INCARNATION_HEADER,
  PAGE_SECRET_HEADER,
  MAX_AI_QUESTION_CHARS,
  SERVED_IDENTITY_HEADER,
  type AiConversation,
  type AiConversationsPayload,
  type AiFollowed,
  type AiOptionsPayload,
  type AiPlacesPayload,
  type AiSettingsPayload,
  type AiStarted,
  type AiTurnRecord,
  type SessionPayload,
} from "@purr/api-types";
import { z } from "zod";

import { ask } from "../src/ai/features/ask.ts";
import { defineFeature } from "../src/ai/features/feature.ts";
import { stateDir } from "../src/hostStorage.ts";
import { legacyKey } from "../src/providers/github/prKeys.ts";
import { createSavedConversations } from "../src/ai/saved.ts";
import { createAiSettings } from "../src/ai/settings.ts";
import { createPrOwners } from "../src/prOwners.ts";
import { localOriginDir } from "../src/providers/local/namespace.ts";
import { pageSecretOf, startServer } from "../src/server.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeAgentCommand } from "./helpers/fakeAcpAgent.ts";
import {
  aborted,
  lineFeature,
  fakeAi,
  outlineFeature,
  says,
  settingsFor,
  type FakeAi,
  type Script,
} from "./helpers/fakeAi.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeModelApi, type FakeRound } from "./helpers/fakeModelApi.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { githubKey, localKey } from "./helpers/changeKeys.ts";
import {
  createLocalProvider,
  LOCAL_TEST_COLUMN,
  localRegistration,
  TEST_PROVIDER,
} from "./helpers/localProvider.ts";
import {
  answerBuildAs,
  asHubot,
  eventually,
  hubot,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { commitFile } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

/** `response`'s JSON once it is a 200. */
const ok = async <T>(response: Response): Promise<T> => {
  assert.equal(response.status, 200, await response.clone().text());
  return await json<T>(response);
};

const codeOf = async (response: Response): Promise<unknown> =>
  (await json<{ code?: unknown }>(response)).code;

const refusedAs = async (response: Response, status: number, code: string): Promise<void> => {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(await codeOf(response), code);
};

const recordsOf = async (response: Response): Promise<AiTurnRecord[]> => {
  assert.equal(response.status, 200, await response.clone().text());
  assert.match(response.headers.get("content-type") ?? "", /application\/x-ndjson/);
  const lines = (await response.text()).split("\n").filter(Boolean);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the route's own wire format
  return lines.map((line) => JSON.parse(line) as AiTurnRecord);
};

const text = (records: readonly AiTurnRecord[]): string =>
  records.map((record) => (record.kind === "text" ? record.text : "")).join("");

const hello: Script = async function* () {
  yield says("Hello.");
};

const talksUntilStopped: Script = async function* ({ signal }) {
  yield says("Hello");
  await aborted(signal);
};

let starts = 0;
const newStart = (): string => `start-${String(++starts).padStart(8, "0")}`;

const aiOf = (ai: FakeAi) => ({
  features: [lineFeature(), outlineFeature()],
  settings: settingsFor(ai),
});

/** A page showing a change at `path`: what it knows of the change, and what it sends. */
const pageOf = async (path: string, server: Server) => {
  const opened = await fetch(`${path}/session`);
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

const pr = async (t: TestContext, ...scripts: Script[]) => {
  const ai = fakeAi(...scripts);
  const s = await startWith(t, "purr-ai-routes-", {}, { ai: aiOf(ai) });
  return { ai, s, page: await pageOf(s.pr, s.server) };
};

void test("a PR's conversation: start, follow, reply, read, stop, delete", async (t) => {
  const { ai, page } = await pr(
    t,
    async function* ({ call }) {
      yield says((await call("read_file", { side: "after", path: "file.txt" })).text);
      const before = await call("read_file", { side: "before", path: "file.txt" });
      yield says(` was ${before.text}`);
    },
    talksUntilStopped,
  );
  const started = await page.start();
  const first = await recordsOf(await page.stream(started));
  assert.equal(text(first), "1\tline1\n2\tline2 was 1\tline1");
  assert.equal(ai.opened[0]?.instructions.includes('"'), true);

  const reply = await ok<AiStarted>(
    await page.send("POST", `/${started.conversation}/turns`, { start: newStart(), text: "Why?" }),
  );
  assert.equal(reply.conversation, started.conversation);
  const streaming = page.stream(reply);
  const { conversations } = await ok<AiConversationsPayload>(await page.send("GET", ""));
  assert.deepEqual(conversations, [
    {
      id: started.conversation,
      feature: "line",
      subject: { path: "file.txt", line: 2 },
      question: null,
      last: null,
      isNew: false,
      usedAt: conversations[0]?.usedAt,
      answeredBy: {
        provider: "custom",
        name: "Fake",
        model: null,
        modelName: null,
        effort: null,
        effortName: null,
      },
      snapshotId: page.session.snapshotId,
      resolution: page.session.identities?.head,
      scope: null,
      over: null,
      running: reply.turn,
    },
  ]);
  const stop = `/${started.conversation}/turns/${reply.turn}/stop`;
  assert.equal((await page.send("POST", stop, {})).status, 200);
  assert.deepEqual((await recordsOf(await streaming)).at(-1), {
    seq: 2,
    kind: "end",
    outcome: "stopped",
  });
  assert.equal((await page.send("POST", stop, {})).status, 200);
  const whole = await ok<AiConversation>(await page.send("GET", `/${started.conversation}`));
  assert.deepEqual(
    whole.turns.map(({ question, state }) => [question, state]),
    [
      [null, "ended"],
      ["Why?", "ended"],
    ],
  );
  const isNew = async () =>
    (await ok<AiConversationsPayload>(await page.send("GET", ""))).conversations[0]?.isNew;
  assert.equal(await isNew(), true);
  const seen = `/${started.conversation}/seen`;
  assert.equal((await page.send("POST", seen, {})).status, 400);
  assert.equal((await page.send("POST", seen, { turn: reply.turn })).status, 200);
  assert.equal(await isNew(), false);
  assert.equal((await page.send("DELETE", `/${started.conversation}`)).status, 200);
  await refusedAs(await page.send("GET", `/${started.conversation}`), 404, "ai-conversation-gone");
});

void test("a stream opens before the model says anything, stays open while it is silent, and resumes", async (t) => {
  const words = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  const { page } = await pr(t, async function* () {
    await words[0].promise;
    yield says("one ");
    await words[1].promise;
    yield says("two");
  });
  const started = await page.start();
  const leaving = new AbortController();
  // Its headers come while there is nothing to send yet.
  const response = await page.stream(started, 0, { signal: leaving.signal });
  assert.equal(response.headers.get("cache-control"), "no-store");
  const reader = response.body?.getReader();
  assert.ok(reader);
  words[0].resolve();
  const chunk = await reader.read();
  assert.equal(new TextDecoder().decode(chunk.value), '{"seq":1,"kind":"text","text":"one "}\n');
  // The connection is lost and the page follows on from what it has.
  leaving.abort();
  await reader.read().catch(() => {});
  const resumed = page.stream(started, 1);
  words[1].resolve();
  assert.deepEqual(await recordsOf(await resumed), [
    { seq: 2, kind: "text", text: "two" },
    { seq: 3, kind: "end", outcome: "done" },
  ]);
  await refusedAs(await page.stream(started, 9), 409, "ai-unknown-position");
  assert.equal((await page.stream(started, -1)).status, 400);
});

void test("everything that changes a conversation names its account, identity and binding", async (t) => {
  const { ai, page } = await pr(t, talksUntilStopped);
  const started = await page.start();
  const { conversation, turn } = started;
  const requests: [string, string, unknown][] = [
    ["POST", page.at, page.asking()],
    ["POST", `/${conversation}/turns`, { start: newStart(), text: "?" }],
    ["POST", `/${conversation}/turns/${turn}/stop`, {}],
    ["POST", `/${conversation}/seen`, { turn }],
    ["DELETE", `/${conversation}`, undefined],
  ];
  for (const [method, tail, body] of requests) {
    for (const [name, wrong, code] of [
      ["X-Purr-Account", "0", "account-changed"],
      ["X-Purr-Identity", "github:github.com:U_other", "identity-changed"],
      [BINDING_INCARNATION_HEADER, "other", "rebound"],
    ] as const) {
      const missing = await page.send(method, tail, body, { [name]: "" });
      assert.equal(missing.status, 400, `${method} ${tail} without ${name}`);
      await refusedAs(await page.send(method, tail, body, { [name]: wrong }), 409, code);
    }
  }
  assert.equal(ai.prompts.length, 1);
  const { turns } = await ok<AiConversation>(await page.send("GET", `/${conversation}`));
  assert.equal(turns[0]?.state, "running");
});

void test("a start is refused on another view than the one served, and a repeated one is not", async (t) => {
  const { ai, s, page } = await pr(t, hello);
  const { send, at, asking } = page;
  assert.equal((await send("POST", "", asking())).status, 400, "it names a snapshot");
  await refusedAs(await send("POST", "?snapshot=old", asking()), 409, "snapshot-changed");
  // Whatever scope it names: one the change no longer has is no mistake of the page's.
  const scoped = asking({ scope: "0".repeat(40) });
  await refusedAs(await send("POST", "?snapshot=old", scoped), 409, "snapshot-changed");
  await refusedAs(
    await send("POST", at, asking({ resolution: "0000000000000000" })),
    409,
    "ai-view-changed",
  );
  // One commit's view is another view than the whole change's.
  const scope = s.head.oid;
  const resolution = page.session.identities?.commits[scope];
  assert.ok(resolution);
  const one = await page.start({ scope, resolution });
  const asked = asking();
  const first = await ok<AiStarted>(await send("POST", at, asked));

  const next = commitFile(s.root, "file.txt", "line1\nline2\nline3\n", "next");
  await s.refresh(next.oid, [
    { oid: s.head.oid, headline: "head" },
    { oid: next.oid, headline: "next" },
  ]);
  await refusedAs(await send("POST", at, asking()), 409, "snapshot-changed");
  // The page never got the answer to this one.
  assert.deepEqual(await ok(await send("POST", at, asked)), first);
  assert.equal(ai.prompts.length, 2);
  // The conversations keep the version they started on, and take replies.
  const reply = await send("POST", `/${one.conversation}/turns`, { start: newStart(), text: "?" });
  assert.equal(reply.status, 200);
  const read = await ok<AiConversation>(await send("GET", `/${one.conversation}`));
  assert.deepEqual([read.scope, read.snapshotId], [scope, page.session.snapshotId]);
});

void test("a request that is not well formed is refused before anything is read", async (t) => {
  const { ai, page } = await pr(t, hello);
  const { send, at, asking } = page;
  for (const [change, expected] of [
    [{ start: "x" }, /start/],
    [{ start: 7 }, /start/],
    [{ feature: undefined }, /feature/],
    [{ resolution: undefined }, /resolution/],
    [{ more: 1 }, /more/],
    [{ subject: { path: "file.txt" } }, /line/],
    [{ scope: "nonsense" }, /scope|commit/],
    [{ question: " " }, /question/],
    [{ question: "?".repeat(MAX_AI_QUESTION_CHARS + 1) }, /question/],
  ] as const) {
    const response = await send("POST", at, asking(change));
    assert.equal(response.status, 400, JSON.stringify(change));
    assert.match(await response.text(), expected);
  }
  await refusedAs(await send("POST", at, asking({ feature: "none" })), 404, "ai-unknown-feature");
  const { conversation } = await page.start();
  for (const body of [{ start: newStart(), text: "  " }, { start: newStart() }, null]) {
    assert.equal((await send("POST", `/${conversation}/turns`, body)).status, 400);
  }
  assert.equal(ai.prompts.length, 1);
});

void test("the code an answer names opens where it was found", async (t) => {
  const ai = fakeAi(async function* () {
    yield says("`file.txt:2`, not `other.txt:1`.");
  });
  const s = await startWith(
    t,
    "purr-ai-ask-",
    {},
    { ai: { features: [ask], settings: settingsFor(ai) } },
  );
  const page = await pageOf(s.pr, s.server);
  const subject = { places: [{ path: "file.txt", right: { from: 2, to: 2 } }] };
  const started = await page.start({ feature: "ask", subject, question: " Why? " });
  assert.match(ai.prompts[0] ?? "", /\+2\tline2[^]*\n\nWhy\?$/);
  const records = await recordsOf(await page.stream(started));
  const found = records.flatMap((record) => (record.kind === "places" ? record.places : []));
  assert.deepEqual(
    found.map(({ text: name, side }) => [name, side]),
    [["file.txt:2", "RIGHT"]],
  );
  // The question is kept, and the lines with the versions they are numbered in.
  const whole = await ok<AiConversation>(await page.send("GET", `/${started.conversation}`));
  const [place] = subject.places;
  const revs = { left: s.base.oid, right: found[0]?.rev };
  assert.deepEqual(whole.subject, { places: [{ ...place, revs }] });
  assert.deepEqual(
    whole.turns.map(({ question, subject: about }) => [question, about]),
    [["Why?", whole.subject]],
  );
  for (const { path, rev } of found) {
    const blob = await fetch(`${s.pr}/blob?path=${path}&rev=${rev}`);
    assert.equal(blob.status, 200, await blob.text());
  }
});

/** `lines` of `file.txt` after the change, in versions `left` and `right` of it. */
const onRight = (line: number, left: string, right: string) => ({
  path: "file.txt",
  right: { from: line, to: line },
  revs: { left, right },
});

/** A PR that can be asked about any lines, and pages that look for lines in what they show. */
const askable = async (t: TestContext, ...scripts: Script[]) => {
  const ai = fakeAi(...scripts);
  const s = await startWith(
    t,
    "purr-ai-places-",
    {},
    { ai: { features: [ask], settings: settingsFor(ai) } },
  );
  const show = async () => {
    const page = await pageOf(s.pr, s.server);
    const find = (body: Record<string, unknown>): Promise<Response> =>
      fetch(`${s.pr}/ai/places${page.at}`, {
        method: "POST",
        headers: page.headers,
        body: JSON.stringify({ how: "exact", ...body }),
      });
    const found = async (...places: unknown[]): Promise<AiFollowed[]> =>
      (await ok<AiPlacesPayload>(await find({ places }))).places;
    const askAbout = (place: unknown): Promise<Response> =>
      page.send(
        "POST",
        page.at,
        page.asking({ feature: "ask", subject: { places: [place] }, question: "Why?" }),
      );
    return { ...page, find, found, askAbout };
  };
  /** Pushes `content` on top of what is checked out, and shows the PR with these commits. */
  const push = async (content: string, before: readonly { oid: string }[]) => {
    const next = commitFile(s.root, "file.txt", content, "next");
    const commits = [...before, next].map(({ oid }) => ({ oid, headline: "commit" }));
    await s.refresh(next.oid, commits);
    return next;
  };
  const forcePush = async (content: string) => {
    builderGit("-C", s.root, "reset", "-q", "--hard", s.base.oid);
    return await push(content, []);
  };
  return { ai, s, show, push, forcePush };
};

void test("lines from before a push are found in the version shown", async (t) => {
  const { s, show, push } = await askable(t);
  const next = await push("new\nline1\nline2\n", [s.head]);
  const page = await show();
  const old = onRight(2, s.base.oid, s.head.oid);
  const body = await ok<AiPlacesPayload>(await page.find({ places: [old] }));
  assert.deepEqual(body, {
    view: {
      snapshotId: page.session.snapshotId,
      resolution: page.session.identities?.head,
      scope: null,
    },
    places: [{ place: onRight(3, s.base.oid, next.oid) }],
  });
  // In the view of one commit they are where they were.
  const scope = s.head.oid;
  const inCommit = await ok<AiPlacesPayload>(
    await page.find({ places: [onRight(3, s.base.oid, next.oid)], scope }),
  );
  assert.deepEqual(inCommit, {
    view: {
      snapshotId: page.session.snapshotId,
      resolution: page.session.identities?.commits[scope],
      scope,
    },
    places: [{ place: onRight(2, s.base.oid, s.head.oid) }],
  });
});

void test("a commit's parent is the same version by either name", async (t) => {
  const { s, show, push } = await askable(t);
  const next = await push("new\nline1\nline2\n", [s.head]);
  const page = await show();
  const line = { path: "file.txt", left: { from: 1, to: 1 } };
  const places = [s.base.oid, `${s.head.oid}^`].map((left) => ({
    ...line,
    revs: { left, right: s.head.oid },
  }));
  const place = { ...line, revs: { left: s.base.oid, right: next.oid } };
  assert.deepEqual(await page.found(...places), [{ place }, { place }]);
});

void test("a page may name no version that is not of this pull request", async (t) => {
  const { s, show, push } = await askable(t);
  // The same clone holds another pull request's commit.
  builderGit("-C", s.root, "checkout", "-q", "-b", "other");
  const other = commitFile(s.root, "file.txt", "line1\nline2\nother\n", "other");
  builderGit("-C", s.root, "checkout", "-q", "-");
  await push("new\nline1\nline2\n", [s.head]);
  const page = await show();
  const revs = [
    other.oid,
    `${other.oid}^`,
    "head",
    "base",
    "main",
    "HEAD",
    "--all",
    s.head.oid.slice(0, 12),
    `${s.head.oid}^^`,
    `${s.head.oid}:file.txt`,
    "",
  ];
  const lost: AiFollowed[] = revs.map(() => ({ lost: "unknown" }));
  assert.deepEqual(await page.found(...revs.map((rev) => onRight(1, s.base.oid, rev))), lost);
  const line = { path: "file.txt", left: { from: 1, to: 1 } };
  const before = revs.map((left) => ({ ...line, revs: { left, right: s.head.oid } }));
  assert.deepEqual(await page.found(...before), lost);
});

void test("a version from before a force-push is known by the conversations about it", async (t) => {
  const { s, show, forcePush } = await askable(t, hello);
  const first = await show();
  const old = onRight(2, s.base.oid, s.head.oid);
  const started = await ok<AiStarted>(await first.askAbout(old));
  await recordsOf(await first.stream(started));
  const next = await forcePush("new\nline1\nline2\n");
  const page = await show();
  assert.deepEqual(await page.found(old), [{ place: onRight(3, s.base.oid, next.oid) }]);
  assert.equal((await page.send("DELETE", `/${started.conversation}`)).status, 200);
  assert.deepEqual(await page.found(old), [{ lost: "unknown" }]);
});

void test("a start with lines from before a push asks about the same code", async (t) => {
  const { ai, s, show, push } = await askable(t, hello);
  const next = await push("new\nline1\nline2\n", [s.head]);
  const page = await show();
  const response = await page.askAbout(onRight(2, s.base.oid, s.head.oid));
  const { conversation } = await ok<AiStarted>(response);
  assert.match(ai.prompts[0] ?? "", /3\tline2/);
  const { subject } = await ok<AiConversation>(await page.send("GET", `/${conversation}`));
  assert.deepEqual(subject, { places: [onRight(3, s.base.oid, next.oid)] });
});

void test("a start with lines from before a push is refused when that code changed", async (t) => {
  const { ai, s, show, push } = await askable(t, hello);
  await push("line1\nline two\n", [s.head]);
  const page = await show();
  await refusedAs(await page.askAbout(onRight(2, s.base.oid, s.head.oid)), 409, "ai-lines-moved");
  assert.equal(ai.opened.length, 0);
  assert.deepEqual(await ok(await page.send("GET", "")), { conversations: [] });
});

void test("a follow-up's lines are found in the version its conversation is about", async (t) => {
  const { ai, s, show, push } = await askable(t, hello);
  const first = await show();
  const { conversation, ...turn } = await ok<AiStarted>(
    await first.askAbout(onRight(1, s.base.oid, s.head.oid)),
  );
  await recordsOf(await first.stream({ conversation, ...turn }));
  const next = await push("new\nline1\nline2\n", [s.head]);
  const page = await show();
  const bring = (line: number, start = newStart()) =>
    page.send("POST", `/${conversation}/turns`, {
      start,
      text: " And this? ",
      subject: { places: [onRight(line, s.base.oid, next.oid)] },
    });
  // That line came with the push.
  await refusedAs(await bring(1), 409, "ai-lines-moved");
  assert.equal(ai.prompts.length, 1);
  const start = newStart();
  const reply = await ok<AiStarted>(await bring(3, start));
  assert.match(ai.prompts[1] ?? "", /2\tline2[^]*\n\nAnd this\?$/);
  assert.deepEqual(await ok(await bring(3, start)), reply);
  await refusedAs(await bring(2, start), 409, "ai-start-reused");
  await recordsOf(await page.stream(reply));
  const { turns } = await ok<AiConversation>(await page.send("GET", `/${conversation}`));
  assert.deepEqual(
    turns.map(({ question, subject }) => [question, subject]),
    [
      ["Why?", { places: [onRight(1, s.base.oid, s.head.oid)] }],
      ["And this?", { places: [onRight(2, s.base.oid, s.head.oid)] }],
    ],
  );
  const wrong = { start: newStart(), text: "?", subject: { places: [{ path: "file.txt" }] } };
  assert.equal((await page.send("POST", `/${conversation}/turns`, wrong)).status, 400);
});

void test("a commit that left the pull request is answered with the whole of it, when asked", async (t) => {
  const { s, show, forcePush } = await askable(t);
  const next = await forcePush("new\nline1\n");
  const page = await show();
  const places = [onRight(1, s.base.oid, next.oid)];
  for (const scope of [s.head.oid, `${s.head.oid}..${next.oid}`]) {
    assert.equal((await page.find({ places, scope })).status, 400);
    const { view } = await ok<AiPlacesPayload>(await page.find({ places, scope, orWhole: true }));
    assert.equal(view.scope, null);
    assert.equal(view.resolution, page.session.identities?.head);
  }
  // One that is there is not left for the whole.
  const { view } = await ok<AiPlacesPayload>(
    await page.find({ places, scope: next.oid, orWhole: true }),
  );
  assert.equal(view.scope, next.oid);
  assert.equal((await page.find({ places, scope: "nonsense", orWhole: true })).status, 400);
});

void test("a range that is not loaded is not taken for gone", async (t) => {
  const { s, show, forcePush } = await askable(t);
  const next = await forcePush("new\nline1\n");
  const page = await show();
  const session = s.sessions.peek(s.ref);
  assert.ok(session);
  const statusOf = async (scope: string): Promise<number> =>
    (await page.find({ places: [onRight(1, s.base.oid, next.oid)], scope, orWhole: true })).status;
  const since = `since:${s.head.oid}`;
  // Reviews older than the ones read may be of it.
  delete session.reviewCommitsBefore;
  assert.equal(await statusOf(since), 400);
  session.reviewCommitsBefore = null;
  assert.equal(await statusOf(since), 200);
  // The change's own commits are still being read.
  session.commitsPaging = "loading";
  for (const scope of [since, s.head.oid]) assert.equal(await statusOf(scope), 400);
});

void test("lines are looked for in the view shown, and only for a page of purr's own", async (t) => {
  const { s, show } = await askable(t);
  const page = await show();
  const places = [onRight(2, s.base.oid, s.head.oid)];
  const send = (at: string, headers: Record<string, string>, body: unknown): Promise<Response> =>
    fetch(`${s.pr}/ai/places${at}`, { method: "POST", headers, body: JSON.stringify(body) });
  const body = { places, how: "nearest" };
  await refusedAs(await send("?snapshot=old", page.headers, body), 409, "snapshot-changed");
  assert.equal((await send("", page.headers, body)).status, 400);
  assert.equal((await send(page.at, { "content-type": "application/json" }, body)).status, 403);
  for (const wrong of [
    { places },
    { ...body, how: "roughly" },
    { ...body, orWhole: false },
    { ...body, more: 1 },
    { ...body, places: [{ path: "file.txt" }] },
    ...["", "\0", "./file.txt", "a/../file.txt", "/file.txt"].map((path) => ({
      ...body,
      places: [{ ...onRight(2, s.head.oid, s.head.oid), path }],
    })),
  ]) {
    assert.equal((await send(page.at, page.headers, wrong)).status, 400, JSON.stringify(wrong));
  }
  assert.deepEqual(await ok(await send(page.at, page.headers, { ...body, places: [] })), {
    view: {
      snapshotId: page.session.snapshotId,
      resolution: page.session.identities?.head,
      scope: null,
    },
    places: [],
  });
});

void test("a server with no provider set up says so, and has no conversations", async (t) => {
  const s = await startWith(t, "purr-ai-none-", {});
  const page = await pageOf(s.pr, s.server);
  assert.deepEqual(await ok(await page.send("GET", "")), { conversations: [] });
  await refusedAs(await page.send("POST", page.at, page.asking()), 404, "ai-unknown-feature");
});

void test("signing out ends the account's conversations and cuts who follows them", async (t) => {
  const { ai, s, page } = await pr(t, talksUntilStopped);
  const started = await page.start();
  const response = await page.stream(started);
  const reader = response.body?.getReader();
  await reader?.read();
  await s.gh.account.signOut();
  // Without anybody asking for anything.
  await eventually(() => ai.closed === 1, "the model let go");
  // Cut, never ended as if it were whole.
  const rest = await reader?.read().then(
    ({ done, value }) => (done ? "" : new TextDecoder().decode(value)),
    () => "",
  );
  assert.equal(rest, "");
});

void test("a PR moved to another identity shows it none of the first one's, which it keeps", async (t) => {
  const ai = fakeAi(talksUntilStopped);
  const s = await startWith(t, "purr-ai-moved-", { others: [hubot] }, { ai: aiOf(ai) });
  const page = await pageOf(s.pr, s.server);
  const own = s.hook.identityOf(s.ref);
  assert.ok(own);
  const started = await page.start();
  await s.hook.rebind(s.ref, asHubot);
  await eventually(() => ai.closed === 1, "the model let go");
  answerBuildAs(s.gh, s.ref.number, s.head.oid, hubot.login);
  const other = await pageOf(s.pr, s.server);
  assert.deepEqual(await ok(await other.send("GET", "")), { conversations: [] });
  const { conversation, turn } = started;
  const gone = async (response: Promise<Response>) =>
    await refusedAs(await response, 404, "ai-conversation-gone");
  await gone(other.send("GET", `/${conversation}`));
  await gone(other.send("DELETE", `/${conversation}`));
  await gone(other.send("POST", `/${conversation}/seen`, { turn }));
  await gone(other.send("POST", `/${conversation}/turns`, { start: newStart(), text: "?" }));
  await gone(other.stream(started));

  await s.hook.rebind(s.ref, own);
  answerBuildAs(s.gh, s.ref.number, s.head.oid, "octocat");
  const back = await pageOf(s.pr, s.server);
  const { turns } = await ok<AiConversation>(await back.send("GET", `/${conversation}`));
  assert.deepEqual(
    turns.map(({ state, records }) => [state, text(records)]),
    [["ended", "Hello"]],
  );
});

void test("following keeps no change from being handed to another purr", async (t) => {
  const { s, page } = await pr(t, talksUntilStopped);
  const started = await page.start();
  const following = await page.stream(started);
  const session = s.sessions.peek(s.ref);
  assert.ok(session);
  const { ledger } = session;
  await eventually(() => ledger.admitted === 0, "the start's request let go");
  assert.equal(following.status, 200);
  await following.body?.cancel();
});

/** Whose follow-ups are never ready. */
const neverReady = (reading: () => void) =>
  defineFeature({
    id: "line",
    subject: z.unknown(),
    begin: () => ({ instructions: "", prompt: "?" }),
    followUp: () => {
      reading();
      return new Promise<never>(() => {});
    },
    unwatched: "runs-on",
  });

void test("a pull request is let go though a follow-up of it is still prepared, its answers saved", async (t) => {
  const ai = fakeAi(hello);
  const reading = Promise.withResolvers<void>();
  const owners = createPrOwners();
  const s = await startWith(
    t,
    "purr-ai-letting-go-",
    {},
    { owners, ai: { features: [neverReady(reading.resolve)], settings: settingsFor(ai) } },
  );
  const page = await pageOf(s.pr, s.server);
  const started = await page.start();
  await recordsOf(await page.stream(started));
  const asked = { start: newStart(), text: "And?", subject: 1 };
  const reply = page.send("POST", `/${started.conversation}/turns`, asked);
  await reading.promise;
  await owners.release(githubKey(legacyKey(s.ref)));
  await refusedAs(await reply, 404, "ai-conversation-gone");
  assert.equal(ai.prompts.length, 1);
  answerBuildAs(s.gh, s.ref.number, s.head.oid, "octocat");
  const again = await pageOf(s.pr, s.server);
  const { conversations } = await ok<AiConversationsPayload>(await again.send("GET", ""));
  assert.deepEqual(
    conversations.map(({ id, last }) => [id, last]),
    [[started.conversation, "done"]],
  );
});

void test("a closing server stops its answers first, and says so to who follows them", async (t) => {
  const { ai, s, page } = await pr(t, talksUntilStopped);
  const started = await page.start();
  const response = await page.stream(started);
  const body = response.text().catch(() => "cut");
  await sleep(20);
  const closed = Promise.withResolvers<void>();
  s.server.close(() => closed.resolve());
  await closed.promise;
  assert.equal(ai.closed, 1);
  assert.match(await body, /"end","outcome":"stopped"\}\n$/);
});

const LOCATOR = "testlocal:local:sandbox#1";

void test("a local change's conversation needs no account, and goes with its ownership", async (t) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-ai-local-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-ai-local-cache-"),
    PURR_GC: "0",
  });
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  builderGit("init", "-q", "-b", "main", dir);
  const commit = (content: string): void => {
    writeFileSync(join(dir, "file.txt"), content);
    builderGit("-C", dir, "add", "-A");
    builderGit("-C", dir, "commit", "-qm", "change");
  };
  commit("line1\n");
  builderGit("-C", dir, "checkout", "-q", "-b", "feature");
  commit("line1\nline2\n");
  const provider = createLocalProvider({
    repo: dir,
    viewer: "sandbox-reviewer",
    now: () => "2026-12-01T00:00:00Z",
    capabilities: LOCAL_TEST_COLUMN,
  });
  const gh = fakeGitHub(t, {});
  await gh.account.ready;
  await gh.account.signOut();
  const ai = fakeAi(async function* ({ call, signal }) {
    yield says((await call("read_file", { side: "after", path: "file.txt" })).text);
    await aborted(signal);
    await sleep(50);
  });
  const owners = createPrOwners();
  const reading = Promise.withResolvers<void>();
  const slow = defineFeature({
    id: "slow",
    subject: z.unknown(),
    begin: () => {
      reading.resolve();
      return new Promise<never>(() => {});
    },
    unwatched: "runs-on",
  });
  const seed = {
    number: 1,
    title: "Change",
    body: "",
    author: "hubot",
    baseBranch: "main",
    headBranch: "feature",
  };
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    owners,
    providers: new Map([[TEST_PROVIDER, localRegistration(provider, { sandbox: [seed] })]]),
    ai: { ...aiOf(ai), features: [lineFeature(), slow] },
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const path = `http://127.0.0.1:${String(address.port)}/api/pr/${encodeURIComponent(LOCATOR)}`;
  const before = await fetch(`${path}/ai/conversations`, {
    headers: { [PAGE_SECRET_HEADER]: pageSecretOf(server) },
  });
  assert.deepEqual(await ok(before), { conversations: [] });

  const page = await pageOf(path, server);
  assert.equal(page.headers["X-Purr-Account"], undefined);
  const [left, right] = ["main", "feature"].map((name) => builderGit("-C", dir, "rev-parse", name));
  assert.ok(left && right);
  const looked = await fetch(`${path}/ai/places${page.at}`, {
    method: "POST",
    headers: page.headers,
    body: JSON.stringify({
      places: [onRight(2, left, right), onRight(2, left, "main")],
      how: "exact",
    }),
  });
  assert.deepEqual((await ok<AiPlacesPayload>(looked)).places, [
    { place: onRight(2, left, right) },
    { lost: "unknown" },
  ]);
  const started = await page.start();
  const response = await page.stream(started);
  const reader = response.body?.getReader();
  const said = new TextDecoder().decode((await reader?.read())?.value);
  assert.match(said, /read_file/);
  const { conversations } = await ok<AiConversationsPayload>(await page.send("GET", ""));
  assert.equal(conversations[0]?.running, started.turn);

  // A reply is refused, and answers, as a pull request's does.
  const bring = (line: number) =>
    page.send("POST", `/${started.conversation}/turns`, {
      start: newStart(),
      text: "And?",
      subject: { path: "file.txt", line },
    });
  await refusedAs(await bring(1), 409, "ai-turn-running");
  await ok(await page.send("POST", `/${started.conversation}/turns/${started.turn}/stop`, {}));
  await reader?.cancel();
  await recordsOf(await page.stream(started));
  const reply = await ok<AiStarted>(await bring(1));
  assert.equal(reply.conversation, started.conversation);
  assert.equal(ai.prompts[1], "About file.txt:1: And?");
  await refusedAs(
    await page.send("POST", "/none/turns", { start: newStart(), text: "?" }),
    404,
    "ai-conversation-gone",
  );
  assert.equal((await page.stream(reply)).status, 200);

  // Released while somebody follows, and a question is prepared: that waits for neither.
  const waiting = page.send("POST", page.at, { ...page.asking(), feature: "slow" });
  await reading.promise;
  await owners.release(localKey(LOCATOR));
  // By then, when another purr may have it, all is saved.
  const files = createSavedConversations({ exclusively: async () => false });
  const [kept] = files.list({ change: LOCATOR, account: null });
  assert.deepEqual(kept?.last, { turn: reply.turn, outcome: "stopped" });
  await eventually(() => ai.closed === 1, "the model let go");
  // Opened again, it has them.
  await refusedAs(await waiting, 404, "ai-conversation-gone");
  const again = await ok<AiConversationsPayload>(await page.send("GET", ""));
  assert.deepEqual(
    again.conversations.map(({ id, last, running }) => [id, last, running]),
    [[started.conversation, "stopped", null]],
  );
});

/** Where conversations are kept. */
const savedDir = (): string => join(stateDir(), "ai", "conversations");

/** The AI settings over HTTP, with a keychain of the test's own and a fake vendor. */
const settingsServer = async (t: TestContext, rounds: FakeRound[]) => {
  const api = fakeModelApi("anthropic", rounds);
  const dir = join(tmpDir(t, "purr-ai-keys-"), "ai");
  const open = () => createAiSettings({ dir, keychain: null, fetch: api.fetch });
  const settings = open();
  const ai = { features: [lineFeature()], settings };
  const s = await startWith(t, "purr-ai-settings-", {}, { ai });
  const page = await pageOf(s.pr, s.server);
  const send = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(new URL(`/api/ai/${path}`, s.pr), {
      method,
      headers: page.headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { api, open, page, send };
};

void test("setting up a key: from nobody to an answer, and the key is never seen again", async (t) => {
  const key = "sk-ant-api03-0123456789abcdef";
  const logged = [
    t.mock.method(console, "error", () => {}),
    t.mock.method(console, "warn", () => {}),
    t.mock.method(console, "log", () => {}),
  ];
  const { api, page, send } = await settingsServer(t, [
    { text: "OK" },
    { text: "It adds." },
    { fails: { status: 401, error: { type: "authentication_error", message: `bad ${key}` } } },
    { text: "Two", hangs: true },
  ]);
  const said: string[] = [];
  const told = async <T>(response: Response): Promise<T> => {
    said.push(await response.clone().text());
    return await ok<T>(response);
  };
  const before = await told<AiSettingsPayload>(await send("GET", "settings"));
  assert.equal(before.provider, null);
  assert.deepEqual(await told(await send("GET", "provider")), { provider: null });
  await refusedAs(await page.send("POST", page.at, page.asking()), 409, "ai-not-set-up");

  const saved = await told<AiSettingsPayload>(
    await send("PUT", "key", { provider: "anthropic", key }),
  );
  assert.equal(saved.provider, "anthropic");
  assert.deepEqual(await told(await send("GET", "provider")), {
    provider: { id: "anthropic", name: "Anthropic" },
  });
  assert.deepEqual(
    await told(
      await send("POST", "test", {
        provider: "anthropic",
        shown: { command: null, model: null, effort: null },
      }),
    ),
    { ok: true },
  );
  const started = await page.start();
  const records = await recordsOf(await page.stream(started));
  assert.equal(text(records), "It adds.");
  const failed = await recordsOf(await page.stream(await page.start()));
  const end = failed.at(-1);
  assert.equal(end?.kind === "end" && end.outcome, "failed");
  said.push(JSON.stringify([records, failed]));

  // Removing it stops what it is answering. All it answered stays to be read, and says why not more.
  const streaming = await page.stream(await page.start());
  await eventually(() => api.requests.length === 4, "the last question sent");
  const removed = await told<AiSettingsPayload>(
    await send("DELETE", "key", { provider: "anthropic" }),
  );
  assert.equal(removed.provider, null);
  assert.match(await streaming.text(), /"end","outcome":"stopped"/);
  const { conversations } = await ok<AiConversationsPayload>(await page.send("GET", ""));
  assert.deepEqual(
    conversations.map(({ last, over }) => [last, over]),
    ["done", "failed", "stopped"].map((last) => [last, "No API key is saved for Anthropic."]),
  );
  const more = { start: newStart(), text: "And?" };
  await refusedAs(
    await page.send("POST", `/${started.conversation}/turns`, more),
    409,
    "ai-conversation-over",
  );
  await refusedAs(await page.send("POST", page.at, page.asking()), 409, "ai-not-set-up");

  // Nor in any file but its own.
  const kept = readdirSync(savedDir(), { recursive: true, encoding: "utf8", withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
  assert.ok(kept.some((file) => file.includes("It adds.")));
  said.push(...kept);

  const log = logged.flatMap(({ mock }) => mock.calls.map((call) => String(call.arguments)));
  assert.doesNotMatch([...said, ...log].join("\n"), /sk-ant/);
});

void test("a start may name who answers, as a provider this purr knows", async (t) => {
  const { api, page, send } = await settingsServer(t, [{ text: "It adds." }]);
  const named = (answerer: unknown) => page.send("POST", page.at, page.asking({ answerer }));
  for (const wrong of [
    { provider: "someone", model: null, effort: null },
    { provider: "anthropic", model: "a b", effort: null },
    { provider: "anthropic", model: null, effort: "huge" },
    { provider: "anthropic" },
  ]) {
    assert.equal((await named(wrong)).status, 400);
  }
  const haiku = { provider: "anthropic", model: "claude-haiku-5-5", effort: "low" };
  await refusedAs(await named(haiku), 409, "ai-not-set-up");
  await ok(await send("PUT", "key", { provider: "anthropic", key: "sk-ant-api03-0123456789abcd" }));
  // Somebody else is chosen for whatever names nobody.
  await ok(await send("PUT", "settings", { provider: "claude-code" }));
  const started = await ok<AiStarted>(await named(haiku));
  assert.equal(text(await recordsOf(await page.stream(started))), "It adds.");
  assert.equal(api.requests[0]?.body.model, "claude-haiku-5-5");
  const read = await ok<AiConversation>(await page.send("GET", `/${started.conversation}`));
  assert.deepEqual(read.answeredBy, {
    provider: "anthropic",
    name: "Anthropic",
    model: "claude-haiku-5-5",
    modelName: "claude-haiku-5-5",
    effort: "low",
    effortName: "Low",
  });
});

void test("what there is to choose is read over HTTP, and why not in purr's words", async (t) => {
  const { send } = await settingsServer(t, []);
  const command = fakeAgentCommand("options");
  await ok(await send("PUT", "settings", { agents: { custom: { command } } }));
  const asked = { provider: "custom", command, model: null };
  const refused = await send("POST", "options", asked);
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(await refused.json()), /Confirm the command/);
  await ok(await send("PUT", "settings", { agents: { custom: { confirmed: command } } }));
  const read = await ok<AiOptionsPayload>(
    await send("POST", "options", { ...asked, model: "large", again: true }),
  );
  assert.deepEqual(
    read.efforts.map(({ id }) => id),
    ["low", "high"],
  );
  for (const wrong of [
    {},
    { ...asked, provider: "someone" },
    { ...asked, model: "a b" },
    { ...asked, command: "another" },
    { provider: "custom", model: null },
  ]) {
    assert.equal((await send("POST", "options", wrong)).status, 400);
  }
});

void test("a command changed in settings stops the answer of the one before", async (t) => {
  t.mock.method(console, "error", () => {});
  const { page, send } = await settingsServer(t, []);
  const set = (command: string) =>
    send("PUT", "settings", {
      provider: "custom",
      agents: { custom: { command, confirmed: command } },
    });
  await ok(await set(fakeAgentCommand("silent")));
  const streaming = await page.stream(await page.start());
  await ok(await set(fakeAgentCommand()));
  assert.match(await streaming.text(), /"end","outcome":"stopped"/);
  const files = readdirSync(savedDir(), { recursive: true, encoding: "utf8", withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
  assert.ok(files.length > 0);
  assert.ok(!files.join().includes(process.execPath), "no command is kept with them");
  // The new one goes on.
  const { conversations } = await ok<AiConversationsPayload>(await page.send("GET", ""));
  const [stopped] = conversations;
  assert.deepEqual([stopped?.last, stopped?.over], ["stopped", null]);
  const more = { start: newStart(), text: "And?" };
  const reply = await page.send("POST", `/${stopped?.id ?? ""}/turns`, more);
  const end = (await recordsOf(await page.stream(await ok<AiStarted>(reply)))).at(-1);
  assert.equal(end?.kind === "end" && end.outcome, "done");
});

void test("an answer that says nothing stops once another purr changes its command", async (t) => {
  t.mock.method(console, "error", () => {});
  const { open, page, send } = await settingsServer(t, []);
  const using = (command: string) => ({
    provider: "custom" as const,
    agents: { custom: { command, confirmed: command } },
  });
  await ok(await send("PUT", "settings", using(fakeAgentCommand("silent"))));
  const streaming = await page.stream(await page.start());
  const rest = streaming.text();
  await open().update(using(fakeAgentCommand()));
  // Nothing here is asked about it meanwhile, and the agent never answers.
  assert.match(await rest, /"end","outcome":"stopped"/);
});

void test("who answers is told for no account, refused or not", async (t) => {
  const { send } = await settingsServer(t, []);
  for (const response of [
    await send("GET", "provider"),
    await send("GET", "settings"),
    await send("PUT", "settings", { provider: null }),
    await send("PUT", "key", { provider: "anthropic", key: "x" }),
  ]) {
    // Else a page drops the answer when its account changed while it was on its way.
    assert.equal(response.headers.get("x-purr-account"), null);
  }
});

void test("a wrong settings request is refused without repeating what it sent", async (t) => {
  const { send } = await settingsServer(t, []);
  for (const [method, path, body] of [
    ["PUT", "key", { provider: "anthropic", key: "sk-ant-oat01-0123456789abcdef" }],
    ["PUT", "key", { provider: "sk-ant-0123456789abcdef", key: "x" }],
    ["PUT", "key", { provider: "anthropic", key: 7, "sk-ant-0123": 1 }],
    ["PUT", "settings", { provider: "anthropic" }],
    ["PUT", "settings", { models: { someone: "x" } }],
    ["PUT", "settings", { provider: "someone" }],
    ["PUT", "settings", { agents: { codex: { command: ["rm"] } } }],
    ["DELETE", "key", { provider: "codex" }],
    ["DELETE", "key", {}],
    ["POST", "test", {}],
  ] as const) {
    const response = await send(method, path, body);
    const answer = await response.text();
    assert.equal(response.status, 400, answer);
    assert.doesNotMatch(answer, /0123/);
  }
});
