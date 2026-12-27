// What a pull request's model is given of what people said, through the server: what GitHub and
// git answer, as the tools and the first prompt of a conversation have it.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { MAX_ARTIFACT_BODY_BYTES } from "@purr/api-types";

import { ask } from "../src/ai/features/ask.ts";
import { pollerOf, sessionsOf } from "../src/server.ts";
import { ok, pageOf, recordsOf, text } from "./helpers/aiPage.ts";
import { fakeAi, says, settingsFor, type Script } from "./helpers/fakeAi.ts";
import { pullRequest, startWith } from "./helpers/multiAccountServer.ts";
import { commitFile } from "./helpers/prServer.ts";

const page = { hasNextPage: false, endCursor: null, hasPreviousPage: false, startCursor: null };

const user = (login: string) => ({ login, __typename: "User", url: `https://github.com/${login}` });

let ids = 0;
const comment = (login: string, body: string, changes = {}) => {
  ids += 1;
  return {
    id: `C_${String(ids)}`,
    databaseId: ids,
    body,
    createdAt: "2026-12-01T10:00:00Z",
    url: `https://github.com/octo/smoke/pull/1#issuecomment-${String(ids)}`,
    viewerCanUpdate: false,
    viewerCanDelete: false,
    author: user(login),
    reactionGroups: [],
    ...changes,
  };
};

const onLine = (line: number, oid: string, comments: readonly object[], changes = {}) => {
  ids += 1;
  const nodes = comments.map((one) => ({
    state: "SUBMITTED",
    originalCommit: { oid },
    commit: { oid },
    diffHunk: "@@ -1 +1,2 @@\n line1\n+line2",
    ...one,
  }));
  return {
    id: `T_${String(ids)}`,
    isResolved: false,
    isOutdated: false,
    path: "file.txt",
    subjectType: "LINE",
    line,
    startLine: null,
    originalLine: line,
    originalStartLine: null,
    diffSide: "RIGHT",
    startDiffSide: null,
    viewerCanResolve: true,
    viewerCanUnresolve: false,
    comments: { nodes, pageInfo: page },
    ...changes,
  };
};

const artifact = (number: number, name: string, body: string) => ({
  id: number,
  number,
  type: "generic",
  name,
  body,
  commit_oid: null,
  creator: { login: "author", type: "User" },
  updated_by_actor: { login: "author", type: "User" },
  created_at: "2026-12-01T10:00:00Z",
  updated_at: "2026-12-01T10:00:00Z",
});

/** Reads everything, in one turn. */
const readsAll: Script = async function* ({ call }) {
  for (const name of ["read_comments", "read_review_threads", "read_commits", "read_artifact"]) {
    yield says(`${name}:\n${(await call(name, {})).text}\n`);
  }
};

interface Answers {
  comments?: readonly object[];
  threads?: readonly object[];
  timeline?: readonly object[];
}

/** GitHub's answer of who PR 1 is, in a stack of `numbers` from the bottom up. */
const identity = (...numbers: readonly number[]) =>
  JSON.stringify({
    data: {
      p0: {
        pullRequest: {
          title: "PR 1",
          headRefOid: "1".repeat(40),
          state: "OPEN",
          isDraft: false,
          author: user("author"),
          stackEntry: numbers.length === 0 ? null : { position: numbers.indexOf(1) + 1 },
          stack:
            numbers.length === 0
              ? null
              : {
                  number: 9,
                  size: numbers.length,
                  baseRefName: "main",
                  entries: {
                    nodes: numbers.map((number, index) => ({
                      position: index + 1,
                      pullRequest: {
                        number,
                        title: `Layer ${String(number)}`,
                        state: "OPEN",
                        isDraft: false,
                        headRefName: `b${String(number)}`,
                      },
                    })),
                  },
                },
        },
      },
      rateLimit: { cost: 1, remaining: 4900, resetAt: "2026-12-27T00:00:00Z" },
    },
  });

const LINE_2 = [{ path: "file.txt", right: { from: 2, to: 2 } }];

/** A PR, what GitHub answers of it, and a page that asks a model about it. */
const said = async (t: TestContext, ...scripts: Script[]) => {
  const ai = fakeAi(...scripts);
  const s = await startWith(
    t,
    "purr-ai-said-",
    {},
    { ai: { features: [ask], settings: settingsFor(ai) } },
  );
  s.gh.respondAlways("PrIdentityFields", identity());
  const answerWith = ({ comments = [], threads = [], timeline = [] }: Answers): void => {
    s.gh.respondAlways(
      "comments(first:100",
      pullRequest({ comments: { pageInfo: page, nodes: comments } }),
    );
    // After the comments: this query asks for each thread's too, and the later rule wins.
    s.gh.respondAlways(
      "reviewThreads(first:50",
      pullRequest({ reviewThreads: { pageInfo: page, nodes: threads } }),
    );
    s.gh.respondAlways(
      "timelineItems(first:100",
      pullRequest({ timelineItems: { pageInfo: page, nodes: timeline } }),
    );
  };
  const show = await pageOf(s.pr, s.server);
  const asks = async (question: string, places: readonly unknown[] = []): Promise<string> => {
    const body = show.asking({ feature: "ask", subject: { places }, question });
    const started = await ok<{ conversation: string; turn: string }>(
      await show.send("POST", show.at, body),
    );
    return text(await recordsOf(await show.stream(started)));
  };
  return { ai, s, show, asks, answerWith };
};

void test("a question carries what the author and others said, and the tools the rest", async (t) => {
  const { ai, s, asks, answerWith } = await said(t, readsAll);
  answerWith({
    comments: [comment("author", "The spec is in the wiki."), comment("hubot", "Nice.")],
    threads: [
      onLine(2, s.head.oid, [
        comment("hubot", "Why line2?"),
        comment("octocat", "Not sent yet.", { state: "PENDING" }),
      ]),
      onLine(1, s.head.oid, [comment("hubot", "About line1.")]),
    ],
    timeline: [
      {
        __typename: "PullRequestReview",
        id: "R_1",
        state: "CHANGES_REQUESTED",
        body: "Needs tests.",
        url: "https://github.com/octo/smoke/pull/1#pullrequestreview-1",
        submittedAt: "2026-12-02T10:00:00Z",
        viewerCanUpdate: false,
        author: user("hubot"),
        comments: { totalCount: 1 },
      },
    ],
  });
  s.gh.respondAlways("repos/octo/smoke/pulls/1/artifacts", ({ query }) => ({
    status: 200,
    body: query?.commit_oid !== "all" ? [] : [artifact(4, "The spec", "# Why\nBecause.")],
  }));
  const answer = await asks("Why is this here?", LINE_2);

  const prompt = ai.prompts[0] ?? "";
  assert.match(prompt, /<comment by="author" part="author" [^>]*>\nThe spec is in the wiki\.\n/);
  assert.match(prompt, /2 comments and reviews by others are not shown/);
  assert.match(prompt, /"The spec", markdown, 14 bytes/);
  assert.match(prompt, /on="file\.txt:2, after the change"[^>]*>\nWhy line2\?\n/);
  assert.doesNotMatch(prompt, /About line1|Nice\.|Needs tests|Because/);
  assert.match(prompt, /Why is this here\?$/);

  for (const part of [
    /<comment by="hubot" part="reviewer" [^>]*>\nNice\.\n/,
    /<review by="hubot" part="reviewer" [^>]*verdict="changes requested">\nNeeds tests\.\n/,
    /thread="2" on="file\.txt:1, after the change"[^>]*>\nAbout line1\.\n/,
    /read_commits:\n<commit id="[0-9a-f]{10}" by="[^"]+">\nhead\n<\/commit>/,
    /"The spec", markdown, 14 bytes/,
  ]) {
    assert.match(answer, part);
  }
  // Only the reader sees what they have not sent; no model does.
  assert.doesNotMatch(`${prompt}${answer}`, /Not sent yet/);
});

void test("an artifact is read by its key, and no more of it than its text", async (t) => {
  const { s, asks } = await said(t, async function* ({ call }) {
    const list = (await call("read_artifact", {})).text;
    for (const title of ["The spec", "The log"]) {
      const key = new RegExp(`^(\\S+): "${title}"`, "m").exec(list)?.[1] ?? "";
      yield says((await call("read_artifact", { key })).text);
    }
    yield says((await call("read_artifact", { key: "none" })).text);
  });
  s.gh.respondAlways("repos/octo/smoke/pulls/1/artifacts", ({ query }) => ({
    status: 200,
    body:
      query?.commit_oid === "all"
        ? [
            artifact(4, "The spec", "First."),
            artifact(5, "The log", "x".repeat(MAX_ARTIFACT_BODY_BYTES + 1)),
          ]
        : [],
  }));
  assert.equal(
    await asks("What does the spec say?"),
    [
      '<artifact title="The spec" by="author" format="markdown">\nFirst.\n</artifact>',
      "This artifact is too long, or not a text.",
      "No artifact none. Use read_artifact without a key to list them.",
    ].join(""),
  );
  assert.deepEqual(
    s.gh.requests().filter(({ path }) => /artifacts\/\d+/.test(path)),
    [],
  );
});

void test("what was said since is read when the model asks, and a failure keeps what was read", async (t) => {
  const { s, asks, answerWith } = await said(t, readsAll);
  answerWith({ comments: [comment("hubot", "Early.")] });
  assert.match(await asks("Anything new?"), /Early\./);
  const entry = sessionsOf(s.server)?.peekEntry(s.ref);
  assert.ok(entry);

  answerWith({ comments: [comment("hubot", "Early."), comment("hubot", "Late.")] });
  assert.doesNotMatch(await asks("Anything new?"), /Late\./);
  entry.reviewPayloadStale = true;
  assert.match(await asks("Anything new?"), /Late\./);

  entry.reviewPayloadStale = true;
  s.gh.respondAlways("comments(first:100", { status: 502, body: {} });
  s.gh.respondAlways("reviewThreads(first:50", { status: 502, body: {} });
  assert.match(await asks("Anything new?"), /Late\./);
});

void test("a conversation goes on with what is said after a push", async (t) => {
  const { ai, s, show, answerWith } = await said(t, readsAll);
  const started = await ok<{ conversation: string; turn: string }>(
    await show.send(
      "POST",
      show.at,
      show.asking({ feature: "ask", subject: { places: LINE_2 }, question: "Why?" }),
    ),
  );
  await recordsOf(await show.stream(started));
  const next = commitFile(s.root, "file.txt", "line0\nline1\nline2\n", "Put a line first");
  await s.refresh(next.oid, [
    { oid: s.head.oid, headline: "head" },
    { oid: next.oid, headline: "Put a line first" },
  ]);
  answerWith({ threads: [onLine(3, next.oid, [comment("hubot", "Still here?")])] });
  const entry = sessionsOf(s.server)?.peekEntry(s.ref);
  assert.ok(entry);
  entry.reviewPayloadStale = true;
  const reply = await ok<{ conversation: string; turn: string }>(
    await show.send("POST", `/${started.conversation}/turns`, {
      start: "start-after-push",
      text: "And now?",
      subject: { places: LINE_2 },
    }),
  );
  const answer = text(await recordsOf(await show.stream(reply)));
  // By the numbers of the version the conversation is about, where the line is the second one.
  assert.match(ai.prompts[1] ?? "", /on="file\.txt:2, after the change"[^>]*>\nStill here\?/);
  assert.match(answer, new RegExp(`on="file\\.txt:3, at commit ${next.oid.slice(0, 10)}"`));
  assert.match(answer, /Put a line first/);
});

void test("a comment on a push purr has not seen is on none of the lines it knows", async (t) => {
  const { ai, asks, answerWith } = await said(t, readsAll);
  answerWith({ threads: [onLine(2, "e".repeat(40), [comment("hubot", "On the new line 2.")])] });
  const answer = await asks("Why?", LINE_2);
  assert.doesNotMatch(ai.prompts[0] ?? "", /On the new line 2/);
  assert.match(answer, /<diff thread="1">[^]*on="file\.txt" [^>]*>\nOn the new line 2\./);
});

void test("a list of artifacts begun for one account is not gone on with for the next", async (t) => {
  const { s, show } = await said(t, async function* ({ call }) {
    yield says((await call("read_artifact", {})).text);
  });
  const list = "repos/octo/smoke/pulls/1/artifacts";
  const headers = { link: '<https://api.github.com/x?page=2>; rel="next"' };
  s.gh.respondAlways(list, { status: 200, headers, body: [artifact(4, "The spec", "First.")] });
  const late = { ...headers, etag: '"late"' };
  const first = s.gh.respondWhenGated(list, { status: 200, headers: late, body: [] });
  const body = show.asking({ feature: "ask", subject: { places: [] }, question: "Why?" });
  await ok(await show.send("POST", show.at, body));
  await first.reached();
  const asked = s.gh.requests().filter(({ path }) => path.endsWith("/artifacts")).length;
  await s.gh.account.replaceUser("tok-other", { id: "U_other", login: "other" });
  first.release();
  await sleep(50);
  await s.gh.idle();
  const all = () => s.gh.requests().filter(({ path }) => path.endsWith("/artifacts"));
  assert.equal(all().length, asked);
  // What came for the one before is not kept for the next either: it asks for all of it.
  const next = await pageOf(s.pr, s.server);
  const again = next.asking({ feature: "ask", subject: { places: [] }, question: "And now?" });
  await recordsOf(await next.stream(await ok(await next.send("POST", next.at, again))));
  assert.ok(all().length > asked);
  assert.deepEqual(
    all().filter(({ headers: sent }) => sent?.["If-None-Match"] !== undefined),
    [],
  );
});

void test("whoever the account becomes while a reading begins is not read as", async (t) => {
  const { s, show } = await said(t, async function* ({ call }) {
    yield says((await call("read_artifact", {})).text);
  });
  const lists = () => s.gh.requests().filter(({ path }) => path.endsWith("/artifacts")).length;
  const { account } = s.gh;
  const lease = account.lease.bind(account);
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const held = t.mock.method(account, "lease", async () => {
    reached.resolve();
    await go.promise;
    return await lease();
  });
  const body = show.asking({ feature: "ask", subject: { places: [] }, question: "Why?" });
  const started = show.send("POST", show.at, body);
  await reached.promise;
  await sleep(50);
  const asked = lists();
  held.mock.restore();
  await account.replaceUser("tok-other", { id: "U_other", login: "other" });
  go.resolve();
  await (await started).text();
  await sleep(50);
  await s.gh.idle();
  assert.equal(lists(), asked);
});

void test("signing out ends the reading with the conversation", async (t) => {
  const reading = Promise.withResolvers<void>();
  const over = Promise.withResolvers<string>();
  const { s, show } = await said(t, async function* ({ call }) {
    yield says("Reading.");
    reading.resolve();
    await s.gh.account.signOut();
    over.resolve(
      await call("read_comments", {}, new AbortController().signal).then(
        ({ text: read }) => read,
        (error: unknown) => (error instanceof Error ? error.name : ""),
      ),
    );
  });
  const started = show.send(
    "POST",
    show.at,
    show.asking({ feature: "ask", subject: { places: [] }, question: "Why?" }),
  );
  await reading.promise;
  assert.equal(await over.promise, "This turn is over.");
  await (await started).text();
});

void test("another pull request is read only while it is in this one's stack", async (t) => {
  const { ai, s, asks } = await said(t, async function* ({ call }) {
    for (const number of [7, 1, 8]) {
      yield says(`${(await call("read_stacked_pr", { number })).text}\n`);
    }
    yield says((await call("read_stacked_pr", { number: 7, path: "a.ts" })).text);
  });
  s.gh.respondAlways("PrIdentityFields", identity(7, 1));
  s.gh.respondAlways("repos/octo/smoke/pulls/7", {
    status: 200,
    body: { title: "Layer 7", body: "Why.", state: "open", draft: true, user: user("hubot") },
  });
  s.gh.respondAlways("repos/octo/smoke/pulls/7/files", {
    status: 200,
    body: [
      { filename: "a.ts", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+a" },
    ],
  });
  const reads = (number: number): number =>
    s.gh.requests().filter(({ path }) => path.includes(`/pulls/${String(number)}`)).length;
  const first = await asks("What is below this?");
  assert.match(
    ai.prompts[0] ?? "",
    /<stack>\n#7, open: Layer 7\n#1 \(this one\), open: Layer 1\n<\/stack>/,
  );
  assert.match(first, /#7, draft: Layer 7\n<description pr="#7" by="hubot">\nWhy\.\n/);
  assert.match(first, /<files pr="#7">\nA \+1 -0 a\.ts\n<\/files>/);
  assert.match(first, /#1 is not another pull request of this stack\./);
  assert.match(first, /#8 is not another pull request of this stack\./);
  assert.match(first, /<diff pr="#7" path="a\.ts">\n@@ -0,0 \+1 @@\n\+a\n<\/diff>/);
  // Its text and one page of files, once for both questions about it.
  assert.deepEqual([reads(7), reads(8)], [2, 0]);

  // Taken out of the stack since: what purr still holds of it is not shown.
  s.gh.respondAlways("PrIdentityFields", identity());
  pollerOf(s.server)?.identityTier.invalidate(s.ref);
  const second = await asks("What is below this?");
  assert.match(second, /^#7 is not another pull request of this stack\./);
  assert.doesNotMatch(second, /Why\./);

  // Nor when nobody can tell.
  pollerOf(s.server)?.identityTier.invalidate(s.ref);
  s.gh.respondAlways("PrIdentityFields", { status: 502, body: {} });
  const third = await asks("What is below this?");
  assert.match(third, /^This could not be read now\./);
  assert.equal(reads(7), 2);
});

void test("that it is in the stack is asked again when it was a while ago", async (t) => {
  const { s, asks } = await said(t, async function* ({ call }) {
    yield says((await call("read_stacked_pr", { number: 8 })).text);
  });
  s.gh.respondAlways("PrIdentityFields", identity(7, 1));
  const asked = (): number =>
    s.gh
      .requests()
      .filter((request) => JSON.stringify(request.body ?? "").includes("PrIdentityFields")).length;
  await asks("Is 8 in it?");
  await asks("Is it now?");
  assert.equal(asked(), 1);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 90_000 });
  await asks("And now?");
  assert.equal(asked(), 2);
});

const LAYER_7 = {
  status: 200,
  body: { title: "Layer 7", body: "Why.", state: "open", draft: false, user: user("hubot") },
};

void test("a later part of another pull request is read only while it is in the stack too", async (t) => {
  const patch = "+x\n".repeat(40_000);
  const parts: string[] = [];
  const { s, asks } = await said(t, async function* ({ call }) {
    const input = { number: 7, path: "a.ts" };
    parts.push((await call("read_stacked_pr", input)).text);
    const next = /next: "([^"]+)"\.\]$/.exec(parts[0] ?? "")?.[1];
    parts.push((await call("read_stacked_pr", { ...input, next })).text);
    s.gh.respondAlways("PrIdentityFields", identity());
    pollerOf(s.server)?.identityTier.invalidate(s.ref);
    parts.push((await call("read_stacked_pr", { ...input, next })).text);
    yield says("Read.");
  });
  s.gh.respondAlways("PrIdentityFields", identity(7, 1));
  s.gh.respondAlways("repos/octo/smoke/pulls/7", LAYER_7);
  s.gh.respondAlways("repos/octo/smoke/pulls/7/files", {
    status: 200,
    body: [{ filename: "a.ts", status: "added", additions: 1, deletions: 0, patch }],
  });
  await asks("What does it do?");
  assert.match(parts[1] ?? "", /<diff pr="#7" path="a\.ts" continued>\n\+x\n/);
  assert.equal(parts[2], "#7 is not another pull request of this stack.");
});

void test("nor when it is taken out while it is read", async (t) => {
  const { s, asks } = await said(t, async function* ({ call }) {
    yield says((await call("read_stacked_pr", { number: 7 })).text);
  });
  s.gh.respondAlways("PrIdentityFields", identity(7, 1));
  s.gh.respondAlways("repos/octo/smoke/pulls/7", LAYER_7);
  const files = s.gh.respondWhenGated("repos/octo/smoke/pulls/7/files", { status: 200, body: [] });
  const answer = asks("What does it do?");
  await files.reached();
  s.gh.respondAlways("PrIdentityFields", identity());
  pollerOf(s.server)?.identityTier.invalidate(s.ref);
  files.release();
  assert.equal(await answer, "#7 is not another pull request of this stack.");
});

/** A model that reads PR 7, held while GitHub answers what that says of itself. */
const readingLayer = async (t: TestContext, ...scripts: Script[]) => {
  const all = await said(
    t,
    async function* ({ call, signal }) {
      yield says((await call("read_stacked_pr", { number: 7 }, signal)).text);
    },
    ...scripts,
  );
  const { s, show } = all;
  s.gh.respondAlways("PrIdentityFields", identity(7, 1));
  s.gh.respondAlways("repos/octo/smoke/pulls/7", LAYER_7);
  s.gh.respondAlways("repos/octo/smoke/pulls/7/files", { status: 200, body: [] });
  const summary = s.gh.respondWhenGated("repos/octo/smoke/pulls/7", LAYER_7);
  const body = show.asking({ feature: "ask", subject: { places: [] }, question: "What is 7?" });
  const started = await ok<{ conversation: string; turn: string }>(
    await show.send("POST", show.at, body),
  );
  await summary.reached();
  const filesAsked = () => s.gh.requests().filter(({ path }) => path.endsWith("/7/files")).length;
  return { ...all, started, summary, filesAsked };
};

void test("a stopped question holds up no other, which reads for itself if it still may", async (t) => {
  for (const isTakenOut of [false, true]) {
    const asking = Promise.withResolvers<void>();
    const second: Script = async function* ({ call }) {
      const read = call("read_stacked_pr", { number: 7 });
      asking.resolve();
      yield says((await read).text);
    };
    const { s, show, asks, started, summary, filesAsked } = await readingLayer(t, second);
    const other = asks("And what is 7?");
    await asking.promise;
    // Until it waits for what the first one asked GitHub.
    await sleep(50);
    if (isTakenOut) {
      s.gh.respondAlways("PrIdentityFields", identity());
      pollerOf(s.server)?.identityTier.invalidate(s.ref);
    }
    await ok(await show.send("POST", `/${started.conversation}/turns/${started.turn}/stop`, {}));
    summary.release();
    const summaries = () => s.gh.requests().filter(({ path }) => path.endsWith("/pulls/7")).length;
    if (isTakenOut) {
      assert.equal(await other, "#7 is not another pull request of this stack.");
      assert.deepEqual([summaries(), filesAsked()], [1, 0]);
    } else {
      assert.match(await other, /Why\./);
      assert.deepEqual([summaries(), filesAsked()], [2, 1]);
    }
  }
});

void test("once it is stopped, or somebody else signed in, GitHub is asked nothing more", async (t) => {
  for (const ending of ["stop", "account"]) {
    const { s, show, started, summary, filesAsked } = await readingLayer(t);
    const at = `/${started.conversation}/turns/${started.turn}/stop`;
    if (ending === "stop") await ok(await show.send("POST", at, {}));
    else await s.gh.account.replaceUser("tok-other", { id: "U_other", login: "other" });
    summary.release();
    await sleep(50);
    await s.gh.idle();
    assert.equal(filesAsked(), 0, ending);
  }
});
