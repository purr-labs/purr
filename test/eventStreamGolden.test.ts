// What the browser receives on `GET /api/events` over one session on octo/smoke#1: open it, mark
// a file, comment while offline, reconnect, refresh after a push, merge, close the tab. Each
// step's events are compared with test/fixtures/eventStreamGolden.json, in the order the browser
// got them. The fixture is what clients already read: never record it again to make a change pass.
//
// Only what differs from one run to the next is replaced (`VARYING`). Locators, hosts, states
// and every other value are compared as sent.
//
// After a refresh swaps in the new session, three things run side by side and nothing in the
// server orders them: the refresh's own answer (`snapshot-changed`), a second read of the
// viewer's last review, and the marks carried over to the pushed commit. Their events are the
// step's `inAnyOrder`, kept there sorted; the swap itself is always told first.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { MergeResultPayload } from "@purr/api-types";

import { GitHubNetworkError } from "../src/githubErrors.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { boxJson, mergeBody, respondAsyncMerged } from "./helpers/mergeRouteFixture.ts";
import { answerReviews, eventually, queryOf, statusAnswer } from "./helpers/multiAccountServer.ts";
import { commitFile, initRepo, postJson, startPrServer } from "./helpers/prServer.ts";
import { openEvents } from "./helpers/sseClient.ts";

const GOLDEN = fileURLToPath(new URL("fixtures/eventStreamGolden.json", import.meta.url));

/** How long to wait for what the server does on its own: long, for a busy machine. */
const PATIENCE_MS = 20_000;

interface StreamEvent {
  event: string;
  data: unknown;
}

interface Step {
  step: string;
  events: StreamEvent[];
  /** Events after `events` whose order the server does not fix, sorted. */
  inAnyOrder?: StreamEvent[];
}

/** The fields whose values differ from run to run: clocks, counters and random ids. */
const VARYING = new Set(["bootId", "snapshotId", "opId", "epoch", "revision", "startedAt"]);

const normalise = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(normalise);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      VARYING.has(key) && (typeof field === "string" || typeof field === "number")
        ? "<n>"
        : normalise(field),
    ]),
  );
};

/** Sorted by name, then by content whatever the order of its fields. */
const sorted = (events: StreamEvent[]): StreamEvent[] => {
  const textOf = ({ event, data }: StreamEvent): string =>
    `${event} ${JSON.stringify(Object.entries(data ?? {}).toSorted(([a], [b]) => (a < b ? -1 : 1)))}`;
  return events.toSorted((a, b) => (textOf(a) < textOf(b) ? -1 : textOf(a) > textOf(b) ? 1 : 0));
};

/** What the browser got in one step, laid out as the fixture lays out that step. */
const asRecorded = (name: string, got: StreamEvent[], golden: Step | undefined): Step => {
  if (golden?.inAnyOrder === undefined) return { step: name, events: got };
  const ordered = golden.events.length;
  return { step: name, events: got.slice(0, ordered), inAnyOrder: sorted(got.slice(ordered)) };
};

void test("one session's event stream, from opening the PR to closing its tab", async (t) => {
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for its own fixture
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Step[];
  // No poll of its own during the run (the session makes the one it needs), and Viewed marks
  // sent to GitHub as they are made rather than half a second later.
  withEnv(t, {
    PURR_POLL_INTERVAL_MS: "600000",
    PURR_VIEWED_DEBOUNCE_MS: "0",
    // Else the remotes of the directory the tests run in are read as the server starts, and the
    // page is told of its repository at no fixed step.
    GH_REPO: "octo/smoke",
  });

  const root = initRepo(t, "purr-event-stream-");
  const base = commitFile(root, "file.txt", "one\ntwo\n", "base");
  const head = commitFile(root, "file.txt", "one\nTWO\n", "change");
  // The push rewrites the PR's one commit, so the marks made on it are carried over.
  execFileSync("git", ["-C", root, "reset", "-q", "--hard", base.oid]);
  const another = commitFile(root, "other.txt", "other\n", "another");
  const pushed = commitFile(root, "file.txt", "one\nTWO\n", "change");

  const gh = fakeGitHub(t);
  // The PR moved between the read that opens it and the first poll.
  gh.respondWhen("PurrPullRequestStatus", statusAnswer(1, head.oid, "2026-09-01T00:10:00Z"));
  const server = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "change" }],
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    files: [{ path: "file.txt", additions: 1, deletions: 1 }],
    gh,
  });
  answerReviews(gh);
  gh.respondAlways(
    "addComment(",
    JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C1" } } } } }),
  );

  const { events: received, ended } = await openEvents(server.base, { window: "w1" });
  /** Where each step's events begin in `received`. */
  const steps: { name: string; from: number }[] = [];
  const compare = (): void => {
    const events = received.map(({ name, data }) => ({ event: name, data: normalise(data) }));
    assert.deepEqual(
      steps.map(({ name, from }, i) =>
        asRecorded(name, events.slice(from, steps[i + 1]?.from), golden[i]),
      ),
      golden.slice(0, steps.length),
    );
  };
  /** Runs one step, and waits until as many events as the fixture has for it have arrived. */
  const step = async (name: string, run: () => Promise<void>): Promise<void> => {
    const from = steps.length === 0 ? 0 : received.length;
    const recorded = golden[steps.length];
    const expected = recorded ? recorded.events.length + (recorded.inAnyOrder?.length ?? 0) : 0;
    steps.push({ name, from });
    await run();
    await gh.idle();
    // Too few: the comparison shows which.
    await eventually(() => received.length >= from + expected, name, PATIENCE_MS).catch(compare);
  };
  const ok = async (answer: Promise<Response>, status = 200): Promise<Response> => {
    const res = await answer;
    assert.equal(res.status, status, await res.clone().text());
    return res;
  };
  /** The window says which PRs it shows a tab for, as the web client does. */
  const showTabs = async (seq: number, prs: string[]): Promise<void> => {
    await ok(
      fetch(`${server.base}/api/presence`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-purr-account": gh.account.revision(),
        },
        body: JSON.stringify({ window: "w1", seq, prs }),
      }),
    );
  };

  await step("connect", () => showTabs(1, [builtLocator("github.com", server.ref)]));
  await step("open the PR; the first poll finds it moved", async () => {
    await ok(fetch(`${server.pr}/session`));
  });
  await step("mark a file", async () => {
    await ok(
      postJson(`${server.pr}/marks/batch`, {
        scope: "head",
        expectedBase: base.oid,
        expectedHead: head.oid,
        changes: [
          { path: "file.txt", side: "LEFT", start: 2, end: 2, on: true },
          { path: "file.txt", side: "RIGHT", start: 2, end: 2, on: true },
        ],
      }),
    );
    // On GitHub before the connection goes, or the next refresh would owe it.
    await eventually(
      () => gh.requests().some((request) => queryOf(request).includes("markFileAsViewed(")),
      "the file's Viewed mark sent to GitHub",
      PATIENCE_MS,
    );
  });
  await step("queue a comment while offline", async () => {
    gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
    await ok(postJson(`${server.pr}/review/conversation`, { body: "Queued offline" }));
  });
  await step("reconnect", async () => {
    gh.connectivity.reportGitHubSuccess();
  });
  await step("refresh after a push", async () => {
    await server.refresh(pushed.oid, [
      { oid: another.oid, headline: "another" },
      { oid: pushed.oid, headline: "change" },
    ]);
  });
  let operation: MergeResultPayload["operation"] | undefined;
  await step("merge", async () => {
    gh.respondWhen("viewerMergeHeadlineText", boxJson(pushed.oid));
    respondAsyncMerged(gh, pushed.oid);
    // oxlint-disable-next-line no-unsafe-type-assertion -- a merge body the fixture builds
    const body = mergeBody(pushed.oid) as Record<string, unknown>;
    const res = await ok(postJson(`${server.pr}/merge`, body));
    // oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
    ({ operation } = (await res.json()) as MergeResultPayload);
  });
  await step("dismiss the merge's result", async () => {
    await ok(
      postJson(`${server.pr}/merge/ack`, {
        opId: operation?.opId,
        revision: operation?.revision,
      }),
      204,
    );
  });
  await step("close the tab", () => showTabs(2, []));

  // The server ends the stream as it closes: by then the browser has every event it was sent, so
  // one more than recorded is seen too.
  await server.close();
  await ended;

  assert.equal(steps.length, golden.length);
  compare();
  // The ids left out above: every event of the merge names the one operation.
  const opIds = received.flatMap(({ data }) =>
    typeof data === "object" && data !== null && "opId" in data ? [data.opId] : [],
  );
  assert.deepEqual([...new Set(opIds)], [operation?.opId]);
});
