// One table row per provider capability: with the capability off, the server is a no-op for
// it (its routes answer 404 `unsupported`), it sends no provider request for it, and it runs
// no background work for it. Each row runs the same scenario with the capability on as its
// control, so a row whose gate is removed fails. The client half (the UI is absent) is in
// `web/src/capabilities.test.tsx`.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  MergeBoxPayload,
  MergeReadPayload,
  ProviderCapability,
  SessionPayload,
} from "@purr/api-types";
import {
  PROVIDER_COLUMNS,
  providerCapabilities,
  type CapabilitySource,
} from "../src/providers/capabilities.ts";
import * as review from "../src/review.ts";
import { pollerOf } from "../src/server.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { openEvents } from "./helpers/sseClient.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import {
  autoMergeBody,
  boxJson,
  mergeBody,
  openFixture,
  postJson,
  STACK_ONE_BEHIND,
  stackBox,
  stackPin,
} from "./helpers/mergeRouteFixture.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { hubot, queryOf, startWith } from "./helpers/multiAccountServer.ts";

/** A column like GitHub's with `off` declared false, for every host. */
const without =
  (off: ProviderCapability): CapabilitySource =>
  () => ({ ...PROVIDER_COLUMNS.github, [off]: false });

const withDebounce = (t: TestContext, ms: number): void => {
  const prior = process.env.PURR_VIEWED_DEBOUNCE_MS;
  process.env.PURR_VIEWED_DEBOUNCE_MS = String(ms);
  t.after(() => {
    if (prior === undefined) delete process.env.PURR_VIEWED_DEBOUNCE_MS;
    else process.env.PURR_VIEWED_DEBOUNCE_MS = prior;
  });
};

const settle = (ms = 100): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** What one run of a row's scenario observed. */
interface Observed {
  /** The provider requests the capability would make. */
  requests: string[];
  /** Route answers, as `status code`. */
  answers: string[];
  /** Anything else the row checks (files written, fields reported). */
  facts: Record<string, unknown>;
}

interface Row {
  capability: ProviderCapability;
  /** What the scenario observes with the capability off. */
  off: Observed;
  /** Runs the scenario against a server reading `capabilities`. */
  run: (t: TestContext, capabilities: CapabilitySource) => Promise<Observed>;
}

/** Each request matching a needle (in its method and path, or its body), as that needle. */
const matching = (requests: FakeRecordedRequest[], needles: readonly string[]): string[] =>
  requests
    .map((request) => `${request.method} ${request.path} ${queryOf(request)}`)
    .filter((query) => needles.some((needle) => query.includes(needle)))
    .map((query) => needles.find((needle) => query.includes(needle))!);

/** A route's JSON answer as a record (an empty one when it is not an object). */
const fieldsOf = async (res: Response): Promise<Record<string, unknown>> => {
  try {
    const value: unknown = JSON.parse(await res.clone().text());
    return typeof value === "object" && value !== null ? { ...value } : {};
  } catch {
    return {};
  }
};

const answerOf = async (res: Response): Promise<string> => {
  const text = await res.text();
  let code = "";
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "code" in parsed) {
      code = String(parsed.code);
    }
  } catch {
    // not JSON
  }
  return `${res.status}${code ? ` ${code}` : ""}`;
};

/** One identity's server reading `capabilities`, with PR 1's session open. */
const startOpen = async (t: TestContext, prefix: string, capabilities: CapabilitySource) => {
  const s = await startWith(t, prefix, {}, { capabilities });
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200);
  return s;
};

type Started = Awaited<ReturnType<typeof startOpen>>;

/** A PR write as the tab sends it: at the account's revision. */
const write = (s: Started, method: string, tail: string, body: unknown): Promise<Response> =>
  fetch(`${s.pr}/${tail}`, {
    method,
    headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    body: JSON.stringify(body),
  });

/** Lets background work run, then waits until no provider request is in flight. */
const quiet = async (s: Started): Promise<void> => {
  await settle();
  await s.gh.idle();
};

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001",
  "hex",
);

/** PR 1's poll answer at `headOid` with one check run completed. */
const statusWithCompletedCheck = (headOid: string): string =>
  rawPrResponse({
    id: "PR_smoke1",
    number: 1,
    headRefOid: headOid,
    updatedAt: "2026-09-01T00:10:00Z",
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "build",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: null,
        startedAt: "2026-09-01T00:00:00Z",
        completedAt: "2026-09-01T00:03:00Z",
      },
    ],
    reviewRequests: [],
    latestReviews: [],
    reviews: [],
    assignees: [],
    reviewDecision: null,
    baseRefName: "main",
    mergedAt: null,
    mergedBy: null,
    mergeCommit: null,
    closedAt: null,
    mergeStateStatus: "CLEAN",
    mergeable: "MERGEABLE",
    state: "OPEN",
    isDraft: false,
  });

const VIEWED_RECORD = "octo__smoke__1.viewed.json";
const OWED = { version: 2, owner: "U_octocat", paths: ["other.ts"] };
const VIEWED_REQUESTS = ["viewerViewedState", "MarkFileAsViewedInput", "UnmarkFileAsViewedInput"];

/** A state file as an older purr wrote it: review drafts kept locally. */
const LEGACY_DRAFTS = {
  drafts: [{ id: "d1", path: "file.txt", line: 2, side: "RIGHT", body: "first draft" }],
  reviewBody: "overall body",
};
const PENDING_WRITES = [
  "addPullRequestReview(",
  "addPullRequestReviewThread(",
  "updatePullRequestReview(",
  "submitPullRequestReview(",
  "deletePullRequestReview(",
];
const PENDING_REQUESTS = ["reviews(states:[PENDING]", ...PENDING_WRITES];

/** The merge box read's needle. */
const MERGE_BOX = "viewerMergeHeadlineText";

/** The merge box a `GET merge` answered, or null. */
const mergeBoxOf = async (res: Response): Promise<MergeBoxPayload | null> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON
  const read = JSON.parse(await res.clone().text()) as MergeReadPayload;
  return read.box;
};

/** The identity read's answer: PR 1, the bottom layer of a stack. */
const STACKED_IDENTITY = JSON.stringify({
  data: {
    p0: {
      pullRequest: {
        title: "pr change",
        headRefOid: "1".repeat(40),
        isDraft: false,
        state: "OPEN",
        updatedAt: "2026-09-02T10:00:00Z",
        headRefName: "b1",
        baseRefName: "main",
        author: { login: "alice", __typename: "User" },
        stackEntry: { position: 1 },
        stack: {
          number: 99,
          size: 2,
          baseRefName: "main",
          entries: {
            nodes: [
              {
                position: 1,
                pullRequest: { number: 1, title: "pr change", state: "OPEN", isDraft: false },
              },
            ],
          },
        },
      },
    },
    rateLimit: { cost: 1, remaining: 4996, resetAt: "2099-01-01T01:00:00Z" },
  },
});

const ROWS: Row[] = [
  {
    capability: "reviewedFiles",
    off: {
      requests: [],
      answers: ["200", "200", "200", "404 unsupported", "200"],
      facts: {
        capability: false,
        headChanged: [false, false],
        syncPaths: [],
        explicitSkipped: true,
        record: OWED,
      },
    },
    run: async (t, capabilities) => {
      withDebounce(t, 0);
      // Two identities, so a switch can show the owed record is kept.
      const s = await startWith(t, "purr-cap-viewed-", { others: [hubot] }, { capabilities });
      const asOctocat = { "x-purr-identity": "U_octocat" };
      // GitHub shows file.txt Viewed (an import would check it) and accepts every push.
      s.gh.respondAlways(
        "viewerViewedState",
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                files: {
                  nodes: [{ path: "file.txt", viewerViewedState: "VIEWED" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
      );
      s.gh.respondAlways("MarkFileAsViewedInput!", "{}");
      s.gh.respondAlways("UnmarkFileAsViewedInput!", "{}");
      // A sync owed from an earlier run, for a path purr will not touch.
      const record = join(process.env.PURR_STATE_DIR ?? "", VIEWED_RECORD);
      writeFileSync(record, JSON.stringify(OWED));

      const opened = await fetch(`${s.pr}/session`, { headers: asOctocat });
      assert.equal(opened.status, 200);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON
      const session = (await opened.json()) as SessionPayload;
      const answers: string[] = [];
      const headChanged: unknown[] = [];
      for (const reviewed of [false, true]) {
        const res = await fetch(`${s.pr}/reviewed`, {
          ...json({
            path: "file.txt",
            commit: "head",
            reviewed,
            expectedHead: s.head.oid,
            mode: "shown",
          }),
          headers: { ...asOctocat, "content-type": "application/json" },
        });
        headChanged.push((await fieldsOf(res)).headChanged);
        answers.push(await answerOf(res));
      }
      const bulk = await fetch(`${s.pr}/reviewed/bulk`, {
        ...json({
          paths: ["file.txt"],
          commit: "head",
          reviewed: false,
          expectedHead: s.head.oid,
          mode: "shown",
        }),
        headers: { ...asOctocat, "content-type": "application/json" },
      });
      const { syncPaths } = await fieldsOf(bulk);
      answers.push(await answerOf(bulk));
      answers.push(await answerOf(await fetch(`${s.pr}/sync-status`, { headers: asOctocat })));
      // An explicit sync (`purr sync`) with the session's own deps.
      const served = s.sessions.peek(s.ref);
      assert.ok(served, "the session is open");
      const explicit = await review.syncViewed(served);
      // The tab switches to hubot: the PR leaves octocat, whose owed record a provider with
      // Viewed flags clears; one without keeps it.
      const switched = await fetch(`${s.pr}/acting`, {
        method: "PUT",
        headers: { ...asOctocat, "content-type": "application/json" },
        body: JSON.stringify({ userId: hubot.userId }),
      });
      answers.push(await answerOf(switched));
      await settle();
      await s.gh.idle();
      return {
        requests: [...new Set(matching(s.gh.requests(), VIEWED_REQUESTS))],
        answers,
        facts: {
          capability: session.capabilities.reviewedFiles,
          headChanged,
          syncPaths,
          explicitSkipped: explicit.skipped === true,
          record: existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : null,
        },
      };
    },
  },
  {
    capability: "reactions",
    off: { requests: [], answers: ["404 unsupported"], facts: {} },
    run: async (t, capabilities) => {
      const s = await startOpen(t, "purr-cap-reactions-", capabilities);
      s.gh.respondAlways(
        "addReaction(",
        JSON.stringify({ data: { addReaction: { reaction: { content: "HEART" } } } }),
      );
      const res = await write(s, "POST", "review/reactions", {
        subjectId: "PRRC_1",
        content: "HEART",
      });
      const answers = [await answerOf(res)];
      await quiet(s);
      return { requests: matching(s.gh.requests(), ["addReaction("]), answers, facts: {} };
    },
  },
  {
    capability: "attachments",
    off: { requests: [], answers: ["404 unsupported"], facts: {} },
    run: async (t, capabilities) => {
      const s = await startOpen(t, "purr-cap-attachments-", capabilities);
      s.gh.respondAlways("GET /repos/octo/smoke", { status: 200, body: { id: 4242 } });
      s.gh.respondAlways("POST /user-attachments/assets", {
        status: 200,
        body: { url: "https://github.com/user-attachments/assets/u-1" },
      });
      const res = await write(s, "POST", "attachments", {
        name: "shot.png",
        contentType: "image/png",
        data: PNG.toString("base64"),
      });
      const answers = [await answerOf(res)];
      await quiet(s);
      return {
        requests: matching(s.gh.requests(), ["/user-attachments/assets", "GET /repos/octo/smoke "]),
        answers,
        facts: {},
      };
    },
  },
  {
    capability: "ciAnnotations",
    off: { requests: [], answers: ["404 unsupported"], facts: { announced: 0 } },
    run: async (t, capabilities) => {
      const s = await startOpen(t, "purr-cap-annotations-", capabilities);
      const events = await openEvents(new URL(s.pr).origin);
      t.after(() => events.close());
      const res = await fetch(`${s.pr}/annotations?scope=head`);
      const answers = [await answerOf(res)];
      // A poll sees a check run complete on the head: where annotations exist, the client is
      // told to read them again.
      const status = statusWithCompletedCheck(s.head.oid);
      s.gh.respondAlways("PurrPullRequestStatus", status);
      s.gh.respondAlways("headRefOid,updatedAt", status);
      const poller = pollerOf(s.server);
      assert.ok(poller);
      await poller.pollNow(s.ref);
      await quiet(s);
      return {
        requests: matching(s.gh.requests(), ["checkSuites("]),
        answers,
        facts: {
          announced: events.events.filter((e) => e.name === "check-annotations-updated").length,
        },
      };
    },
  },
  {
    capability: "batchedReview",
    off: {
      requests: [],
      answers: ["200", "404 unsupported", "404 unsupported", "404 unsupported", "404 unsupported"],
      facts: { pending: null, draftsKept: true },
    },
    run: async (t, capabilities) => {
      const s = await startWith(t, "purr-cap-pending-", {}, { capabilities });
      // GitHub holds the viewer's pending review and accepts every write to it.
      s.gh.respondAlways(
        "reviews(states:[PENDING]",
        JSON.stringify({
          data: {
            repository: {
              pullRequest: { reviews: { nodes: [{ id: "PRR_1", body: "so far" }] } },
            },
          },
        }),
      );
      for (const needle of PENDING_WRITES) s.gh.respondAlways(needle, "{}");
      // Drafts an older purr kept locally: an open migrates them into the pending review.
      const state = writeStateFile(process.env.PURR_STATE_DIR ?? "", "octo/smoke", 1, {
        repoPath: s.root,
        ...LEGACY_DRAFTS,
      });
      const opened = await fetch(`${s.pr}/session`);
      assert.equal(opened.status, 200, await opened.clone().text());
      const reviewed = await fetch(`${s.pr}/review`);
      const { pending } = await fieldsOf(reviewed);
      const answers = [await answerOf(reviewed)];
      const writes: [string, string, unknown][] = [
        ["POST", "review/body", { body: "overall" }],
        ["POST", "review/comments", { path: "file.txt", line: 2, side: "RIGHT", body: "hm" }],
        ["POST", "review/submit", { body: "looks good", event: "COMMENT" }],
        ["DELETE", "review", {}],
      ];
      for (const [method, tail, body] of writes) {
        answers.push(await answerOf(await write(s, method, tail, body)));
      }
      await quiet(s);
      return {
        requests: [...new Set(matching(s.gh.requests(), PENDING_REQUESTS))],
        answers,
        facts: {
          pending: pending ?? null,
          draftsKept: readFileSync(state, "utf8").includes("first draft"),
        },
      };
    },
  },
  {
    capability: "updateFromBase",
    off: { requests: [], answers: ["200", "404 unsupported"], facts: { offered: false } },
    run: async (t, capabilities) => {
      const { pr, headOid, gh } = await openFixture(t, { capabilities });
      // A branch behind its base that GitHub would update.
      gh.respondAlways(
        MERGE_BOX,
        boxJson(headOid, { pr: { viewerCanUpdateBranch: true, mergeStateStatus: "BEHIND" } }),
      );
      gh.respondAlways(
        "updatePullRequestBranch",
        JSON.stringify({ data: { updatePullRequestBranch: { clientMutationId: null } } }),
      );
      // The update's wait for the new head reads the PR's status.
      gh.respondAlways("PurrPullRequestStatus", statusWithCompletedCheck("2".repeat(40)));
      const read = await fetch(`${pr}/merge`);
      const box = await mergeBoxOf(read);
      const answers = [await answerOf(read)];
      const update = await postJson(`${pr}/merge/update-branch`, {
        expectedHeadOid: headOid,
        method: "MERGE",
      });
      answers.push(await answerOf(update));
      await settle();
      await gh.idle();
      return {
        requests: matching(gh.requests(), ["updatePullRequestBranch"]),
        answers,
        facts: { offered: box?.updateBranchOffered },
      };
    },
  },
  {
    capability: "autoMerge",
    off: {
      requests: [],
      answers: ["200", "404 unsupported", "200", "404 unsupported"],
      facts: { start: [], autoMerge: false, cancel: [] },
    },
    run: async (t, capabilities) => {
      const { pr, headOid, gh } = await openFixture(t, { capabilities });
      // A blocked PR, where GitHub would offer auto-merge; then one with auto-merge on.
      const blocked = boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } });
      const enable = autoMergeBody(headOid);
      const armed = boxJson(headOid, {
        pr: {
          mergeStateStatus: "BLOCKED",
          autoMergeRequest: { enabledAt: "x", mergeMethod: "SQUASH", enabledBy: null },
        },
      });
      let box = blocked;
      gh.respondAlways(MERGE_BOX, () => box);
      gh.respondAlways(
        "enablePullRequestAutoMerge",
        JSON.stringify({
          data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } },
        }),
      );
      gh.respondAlways(
        "disablePullRequestAutoMerge",
        JSON.stringify({ data: { disablePullRequestAutoMerge: {} } }),
      );
      gh.respondAlways("PurrPullRequestStatus", statusWithCompletedCheck(headOid));
      const first = await fetch(`${pr}/merge`);
      const start = (await mergeBoxOf(first))?.startActions.map((offer) => offer.action);
      const answers = [await answerOf(first)];
      answers.push(await answerOf(await postJson(`${pr}/merge/enable-auto`, enable)));
      box = armed;
      const second = await fetch(`${pr}/merge`);
      const read = await mergeBoxOf(second);
      answers.push(await answerOf(second));
      answers.push(await answerOf(await postJson(`${pr}/merge/disable-auto`, {})));
      await settle();
      await gh.idle();
      return {
        requests: matching(gh.requests(), [
          "enablePullRequestAutoMerge",
          "disablePullRequestAutoMerge",
        ]),
        answers,
        facts: { start, autoMerge: read?.autoMerge != null, cancel: read?.cancelActions },
      };
    },
  },
  {
    capability: "mergeQueue",
    off: {
      requests: [],
      answers: ["200", "404 unsupported", "200", "404 unsupported"],
      facts: { start: ["merge"], target: false, queued: false, cancel: [] },
    },
    run: async (t, capabilities) => {
      const { pr, headOid, gh, server } = await openFixture(t, { capabilities });
      // A PR on a branch with a merge queue, ready to join it; then one in it.
      const ready = boxJson(headOid, { repository: { mergeQueue: { id: "MQ_1" } } });
      const enqueue = mergeBody(headOid, { action: "enqueue" });
      const queued = boxJson(headOid, {
        repository: { mergeQueue: { id: "MQ_1" } },
        pr: { mergeQueueEntry: { id: "MQE_1", position: 1, state: "QUEUED" } },
      });
      let box = ready;
      gh.respondAlways(MERGE_BOX, () => box);
      gh.respondAlways(
        "enqueuePullRequest",
        JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } } }),
      );
      gh.respondAlways(
        "dequeuePullRequest",
        JSON.stringify({ data: { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } } }),
      );
      gh.respondAlways("PurrPullRequestStatus", statusWithCompletedCheck(headOid));
      gh.respondAlways("isInMergeQueue", JSON.stringify({ data: {} }));
      const first = await fetch(`${pr}/merge`);
      const start = (await mergeBoxOf(first))?.startActions.map((offer) => offer.action);
      const answers = [await answerOf(first)];
      answers.push(await answerOf(await postJson(`${pr}/merge`, enqueue)));
      box = queued;
      const second = await fetch(`${pr}/merge`);
      const read = await mergeBoxOf(second);
      answers.push(await answerOf(second));
      answers.push(await answerOf(await postJson(`${pr}/merge/dequeue`, {})));
      // A newly watched PR asks at once for every watched PR's queue state.
      const poller = pollerOf(server);
      assert.ok(poller);
      const baseline = poller.statusRecord({ owner: "octo", repo: "smoke", number: 1 })?.value;
      assert.ok(baseline);
      poller.touch({ owner: "octo", repo: "smoke", number: 3 }, baseline);
      await settle(200);
      return {
        requests: [
          ...new Set(
            matching(gh.requests(), ["enqueuePullRequest", "dequeuePullRequest", "isInMergeQueue"]),
          ),
        ],
        answers,
        facts: {
          start,
          target: read?.queueTarget,
          queued: read?.inQueue != null,
          cancel: read?.cancelActions,
        },
      };
    },
  },
  {
    capability: "nativeStacks",
    off: {
      requests: [],
      answers: ["200", "404 unsupported", "200", "200"],
      facts: { stack: false, rebase: false, identityStack: null, statusStack: null },
    },
    run: async (t, capabilities) => {
      const { pr, headOid, gh, server } = await openFixture(t, { capabilities });
      // The bottom layer of a three-layer stack, one behind trunk.
      gh.respondAlways(MERGE_BOX, stackBox(headOid));
      gh.respondAlways("StackLinearity", STACK_ONE_BEHIND);
      gh.respondAlways("PrIdentityFields", STACKED_IDENTITY);
      const read = await fetch(`${pr}/merge`);
      const box = await mergeBoxOf(read);
      const answers = [await answerOf(read)];
      answers.push(
        await answerOf(await postJson(`${pr}/merge/rebase-stack`, { pin: stackPin(headOid) })),
      );
      // The tab strip's identity read.
      const strip = await fetch(
        `${new URL(pr).origin}/api/prs/identity?prs=${encodeURIComponent("octo/smoke#1")}`,
      );
      const identities = await fieldsOf(strip);
      answers.push(await answerOf(strip));
      // A poll reads the PR's status, stack header included.
      gh.respondAlways(
        "PurrPullRequestStatus",
        statusWithCompletedCheck(headOid).replace(
          '"pullRequest":{',
          '"pullRequest":{"stackEntry":{"position":1},"stack":{"number":99,"size":3,"baseRefName":"main"},',
        ),
      );
      const poller = pollerOf(server);
      assert.ok(poller);
      await poller.pollNow({ owner: "octo", repo: "smoke", number: 1 });
      // The tab strip's activity read, from that poll.
      const activity = await fetch(
        `${new URL(pr).origin}/api/activity?prs=${encodeURIComponent("octo/smoke#1")}`,
      );
      const polled: unknown = Object.values(await fieldsOf(activity))[0];
      const statusStack =
        typeof polled === "object" && polled !== null && "stack" in polled ? polled.stack : null;
      answers.push(await answerOf(activity));
      await settle();
      const identity: unknown = Object.values(identities.identities ?? {})[0];
      return {
        requests: [...new Set(matching(gh.requests(), ["StackLinearity"]))],
        answers,
        facts: {
          stack: box?.stack != null,
          rebase: box?.stackRebase != null,
          statusStack,
          identityStack:
            typeof identity === "object" && identity !== null && "stack" in identity
              ? identity.stack
              : "absent",
        },
      };
    },
  },
];

for (const row of ROWS) {
  void test(`${row.capability} off: no surface on the server, no provider request, no background work`, async (t) => {
    assert.deepEqual(await row.run(t, without(row.capability)), row.off);
  });

  void test(`${row.capability} on (GitHub): the same scenario reaches the capability`, async (t) => {
    const on = await row.run(t, providerCapabilities);
    assert.notDeepEqual(on, row.off, "the scenario exercises the capability");
  });
}
