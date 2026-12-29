// One table row per provider capability: with the capability off, the server is a no-op for
// it (its routes answer 404 `unsupported`), it sends no provider request for it, and it runs
// no background work for it. Each row runs the same scenario with the capability on as its
// control and asserts what that run observes, so a row whose gate is removed fails. The client half (the UI is absent) is in
// `web/src/capabilities.test.tsx`.

import { fakeStackPush } from "./helpers/stackPush.ts";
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
import { NO_CAPABILITIES, type CapabilitySource } from "../src/providers/capabilities.ts";
import * as review from "../src/review.ts";
import { pollerOf, sessionsOf } from "../src/server.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { openEvents } from "./helpers/sseClient.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import {
  asyncMergeJson,
  autoMergeBody,
  boxJson,
  MERGE_PUT,
  MERGE_UUID,
  mergeBody,
  openFixture,
  postJson,
  STACK_ONE_BEHIND,
  stackLayers,
  stackPin,
} from "./helpers/mergeRouteFixture.ts";
import type { FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import { eventually, hubot, queryOf, startWith } from "./helpers/multiAccountServer.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { storageRoot } from "../src/hostStorage.ts";
import { addEntry, loadOutbox } from "../src/outbox.ts";
import { askActivity, askBrowse, askIdentities } from "./helpers/serverReads.ts";

/** The PR the gates are exercised on, by its locator. */
const SMOKE_1 = builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 });
/** Its stack's key on the wire. */
const STACK_99 = "github:github.com:octo/smoke/stack:99";

/**
 * A test column declaring only `on` true, for every host: a control that does not depend on
 * what any provider's own column declares.
 */
const only =
  (...on: ProviderCapability[]): CapabilitySource =>
  () => ({
    ...NO_CAPABILITIES,
    ...Object.fromEntries(on.map((name) => [name, true])),
  });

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
  /** The capabilities the scenario stands on, on in both runs (the merge box, for a merge refinement). */
  requires?: readonly ProviderCapability[];
  /** What the scenario observes with the capability off. */
  off: Observed;
  /** What the same scenario observes with it on (GitHub's column). */
  on: Observed;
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

/** What a list over the servers has as `field` of the only tab it was asked about. */
const onTab = (answer: Record<string, unknown>, list: string, field: string): unknown => {
  const entries: unknown = answer[list];
  assert.ok(Array.isArray(entries) && entries.length === 1, JSON.stringify(answer));
  const entry: unknown = entries[0];
  assert.ok(typeof entry === "object" && entry !== null);
  return new Map<string, unknown>(Object.entries(entry)).get(field);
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
/** One review comment as the thread read answers it: published, or the viewer's pending one. */
const wireComment = (id: string, state: "SUBMITTED" | "PENDING") => ({
  id,
  databaseId: null,
  body: id,
  createdAt: "2026-09-01T00:00:00Z",
  url: null,
  state,
  viewerCanUpdate: true,
  viewerCanDelete: true,
  author: { login: "octocat", __typename: "User", url: "https://github.com/octocat" },
  originalCommit: null,
  commit: null,
  diffHunk: "",
  reactionGroups: [],
});

/** The thread read's answer: one thread, a published comment and the viewer's pending reply. */
const THREAD_WITH_PENDING_REPLY = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              id: "T_1",
              isResolved: false,
              isOutdated: false,
              path: "file.txt",
              subjectType: "LINE",
              line: 2,
              startLine: null,
              originalLine: 2,
              originalStartLine: null,
              diffSide: "RIGHT",
              startDiffSide: null,
              viewerCanResolve: true,
              viewerCanUnresolve: false,
              comments: {
                nodes: [wireComment("C_published", "SUBMITTED"), wireComment("C_reply", "PENDING")],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          ],
        },
      },
    },
  },
});

/** GitHub's answers to the pending-review writes that read theirs. */
const PENDING_ANSWERS: Record<string, string> = {
  "addPullRequestReview(": JSON.stringify({
    data: { addPullRequestReview: { pullRequestReview: { id: "PRR_1", body: "" } } },
  }),
  "updatePullRequestReview(": JSON.stringify({
    data: { updatePullRequestReview: { pullRequestReview: { id: "PRR_1" } } },
  }),
  "deletePullRequestReview(": JSON.stringify({
    data: { deletePullRequestReview: { pullRequestReview: { id: "PRR_1" } } },
  }),
  "addPullRequestReviewThread(": JSON.stringify({
    data: { addPullRequestReviewThread: { thread: { id: "PRRT_1" } } },
  }),
  "submitPullRequestReview(": JSON.stringify({
    data: {
      submitPullRequestReview: { pullRequestReview: { state: "COMMENTED", url: null } },
    },
  }),
};

/** An enqueue's submission: an async merge with `merge_queue` as its action. */
const ENQUEUE = '"merge_action":"merge_queue"';

/** The targeted queue read's answer: the branch has a merge queue. */
const MERGE_QUEUE_ON_BRANCH = JSON.stringify({
  data: { repository: { mergeQueue: { id: "MQ_2" } } },
});

/** `stackBox` with a second page of entries GitHub has yet to send. */
const pagedStackBox = (headOid: string): string =>
  boxJson(headOid, {
    pr: {
      stackEntry: { position: 1 },
      stack: {
        number: 99,
        size: 3,
        baseRefName: "main",
        entries: {
          nodes: stackLayers(headOid),
          pageInfo: { hasNextPage: true, endCursor: "E_3" },
        },
      },
    },
  });

/** The stack's second (and last) page of entries: nothing more. */
const LAST_STACK_PAGE = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        stack: { entries: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
      },
    },
  },
});

/** The merge box read's needle. */
const MERGE_BOX = "viewerMergeHeadlineText";

/** The merge box a `GET merge` answered, or null. */
const mergeBoxOf = async (res: Response): Promise<MergeBoxPayload | null> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON
  const read = JSON.parse(await res.clone().text()) as MergeReadPayload;
  return read.box;
};

/** A provider answer with every PR in it a draft. */
const asDraft = (answer: string): string => answer.replaceAll('"isDraft":false', '"isDraft":true');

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
    on: {
      requests: ["viewerViewedState", "setViewed"],
      answers: ["200", "200", "200", "200", "200"],
      facts: {
        capability: true,
        headChanged: [true, true],
        syncPaths: ["file.txt"],
        explicitSkipped: false,
        record: null,
      },
    },
    run: async (t, capabilities) => {
      withDebounce(t, 0);
      // Two identities, so a switch can show the owed record is kept.
      const s = await startWith(t, "purr-cap-viewed-", { others: [hubot] }, { capabilities });
      const asOctocat = { "x-purr-identity": builtIdentityKey("github.com", "U_octocat") };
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
      // syncViewed leaves queued paths to the debounce. Changing identity
      // before it dispatches would correctly cancel the write under test.
      if (session.capabilities.reviewedFiles) {
        await eventually(
          () =>
            matching(s.gh.requests(), VIEWED_REQUESTS).some((name) => name !== "viewerViewedState"),
          "a Viewed write before switching accounts",
        );
      }
      // The tab switches to hubot: the PR leaves octocat, whose owed record a provider with
      // Viewed flags clears; one without keeps it.
      const switched = await fetch(`${s.pr}/acting`, {
        method: "PUT",
        headers: { ...asOctocat, "content-type": "application/json" },
        body: JSON.stringify({ identityKey: builtIdentityKey("github.com", hubot.userId) }),
      });
      answers.push(await answerOf(switched));
      await settle();
      await s.gh.idle();
      return {
        // A read, and pushes: which of the two quick toggles reaches GitHub is the debounce's call.
        requests: [
          ...new Set(
            matching(s.gh.requests(), VIEWED_REQUESTS).map((needle) =>
              needle === "viewerViewedState" ? needle : "setViewed",
            ),
          ),
        ],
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
    on: { requests: ["addReaction("], answers: ["200"], facts: {} },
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
    on: {
      requests: ["GET /repos/octo/smoke ", "/user-attachments/assets"],
      answers: ["200"],
      facts: {},
    },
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
    off: {
      requests: [],
      answers: ["404 unsupported", "404 unsupported"],
      facts: { announced: 0 },
    },
    on: { requests: ["checkSuites("], answers: ["200", "200"], facts: { announced: 1 } },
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
      // With a completed run on the head, a read asks GitHub for its annotations.
      s.gh.respondAlways(
        "checkSuites(",
        JSON.stringify({
          data: {
            repository: {
              object: {
                checkSuites: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        }),
      );
      answers.push(await answerOf(await fetch(`${s.pr}/annotations?scope=head`)));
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
      facts: { pending: null, comments: ["C_published"], draftsKept: true },
    },
    on: {
      requests: [
        "reviews(states:[PENDING]",
        "updatePullRequestReview(",
        "addPullRequestReviewThread(",
        "submitPullRequestReview(",
        "deletePullRequestReview(",
      ],
      answers: ["200", "200", "200", "200", "200"],
      facts: {
        pending: { id: "PRR_1", body: "so far" },
        comments: ["C_published", "C_reply"],
        draftsKept: false,
      },
    },
    run: async (t, capabilities) => {
      const s = await startWith(t, "purr-cap-pending-", {}, { capabilities });
      // GitHub holds the viewer's pending review and accepts every write to it.
      s.gh.respondAlways(
        "reviews(states:[PENDING]",
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_smoke1",
                reviews: { nodes: [{ id: "PRR_1", body: "so far" }] },
              },
            },
          },
        }),
      );
      for (const needle of PENDING_WRITES) {
        s.gh.respondAlways(needle, PENDING_ANSWERS[needle] ?? "{}");
      }
      // A thread with a published comment and the viewer's pending reply to it.
      s.gh.respondAlways("reviewThreads(first:50", THREAD_WITH_PENDING_REPLY);
      // Drafts an older purr kept locally: an open migrates them into the pending review.
      const state = writeStateFile(process.env.PURR_STATE_DIR ?? "", "octo/smoke", 1, {
        repoPath: s.root,
        ...LEGACY_DRAFTS,
      });
      const opened = await fetch(`${s.pr}/session`);
      assert.equal(opened.status, 200, await opened.clone().text());
      const reviewed = await fetch(`${s.pr}/review`);
      const { pending, threads } = await fieldsOf(reviewed);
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
          comments: Array.isArray(threads)
            ? threads.flatMap((thread: { comments: { id: string }[] }) =>
                thread.comments.map((comment) => comment.id),
              )
            : null,
          draftsKept: readFileSync(state, "utf8").includes("first draft"),
        },
      };
    },
  },
  {
    capability: "merge",
    off: {
      requests: [],
      answers: ["404 unsupported", "404 unsupported", "404 unsupported"],
      facts: { box: false },
    },
    on: { requests: [MERGE_BOX], answers: ["200", "200", "400"], facts: { box: true } },
    run: async (t, capabilities) => {
      const { pr, headOid, gh } = await openFixture(t, { capabilities });
      gh.respondAlways(MERGE_BOX, boxJson(headOid));
      const read = await fetch(`${pr}/merge`);
      const answers = [await answerOf(read.clone())];
      const box = read.ok ? await mergeBoxOf(read) : null;
      answers.push(await answerOf(await fetch(`${pr}/merge/operations`)));
      // A merge box action, its body left out: refused before it is read, where there is no box.
      answers.push(await answerOf(await postJson(`${pr}/merge`, {})));
      await settle();
      await gh.idle();
      return {
        requests: [...new Set(matching(gh.requests(), [MERGE_BOX]))],
        answers,
        facts: { box: box !== null },
      };
    },
  },
  {
    capability: "updateFromBase",
    requires: ["merge"],
    off: { requests: [], answers: ["200", "404 unsupported"], facts: { offered: false } },
    on: {
      requests: ["updatePullRequestBranch"],
      answers: ["200", "200"],
      facts: { offered: true },
    },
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
    requires: ["merge"],
    off: {
      requests: [],
      answers: ["200", "404 unsupported", "200", "404 unsupported"],
      facts: { start: [], autoMerge: false, cancel: [] },
    },
    on: {
      requests: ["enablePullRequestAutoMerge", "disablePullRequestAutoMerge"],
      answers: ["200", "200", "200", "200"],
      facts: { start: ["enable_auto_merge"], autoMerge: true, cancel: ["disable_auto_merge"] },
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
    requires: ["merge"],
    off: {
      requests: [],
      answers: ["200", "404 unsupported", "200", "404 unsupported", "200"],
      facts: { start: ["merge"], target: false, queued: false, cancel: [] },
    },
    on: {
      requests: [ENQUEUE, "dequeuePullRequest", "MergeBoxQueue"],
      answers: ["200", "200", "200", "200", "200"],
      facts: { start: ["enqueue"], target: true, queued: true, cancel: ["dequeue"] },
    },
    run: async (t, capabilities) => {
      const { pr, headOid, gh } = await openFixture(t, { capabilities });
      // A PR on a branch with a merge queue, ready to join it; then one in it.
      const ready = boxJson(headOid, { repository: { mergeQueue: { id: "MQ_1" } } });
      const enqueue = mergeBody(headOid, { action: "enqueue" });
      const queued = boxJson(headOid, {
        repository: { mergeQueue: { id: "MQ_1" } },
        pr: { mergeQueueEntry: { id: "MQE_1", position: 1, state: "QUEUED" } },
      });
      let box = ready;
      gh.respondAlways(MERGE_BOX, () => box);
      // An enqueue is an async merge with the queue as its action.
      gh.respondAlways(MERGE_PUT, asyncMergeJson("pending", { uuid: MERGE_UUID }));
      gh.respondAlways(`merge-async/${MERGE_UUID}`, asyncMergeJson("enqueued"));
      gh.respondAlways(
        "dequeuePullRequest",
        JSON.stringify({ data: { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } } }),
      );
      gh.respondAlways("PurrPullRequestStatus", statusWithCompletedCheck(headOid));
      gh.respondAlways("MergeBoxQueue", MERGE_QUEUE_ON_BRANCH);
      const first = await fetch(`${pr}/merge`);
      const start = (await mergeBoxOf(first))?.startActions.map((offer) => offer.action);
      const answers = [await answerOf(first)];
      answers.push(await answerOf(await postJson(`${pr}/merge`, enqueue)));
      box = queued;
      const second = await fetch(`${pr}/merge`);
      const read = await mergeBoxOf(second);
      answers.push(await answerOf(second));
      answers.push(await answerOf(await postJson(`${pr}/merge/dequeue`, {})));
      // Retargeted onto a branch with a queue: GitHub would be asked about that branch's queue.
      box = boxJson(headOid, { pr: { baseRefName: "release" } });
      answers.push(await answerOf(await fetch(`${pr}/merge`)));
      await settle();
      await gh.idle();
      return {
        requests: matching(gh.requests(), [ENQUEUE, "dequeuePullRequest", "MergeBoxQueue"]),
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
    requires: ["merge"],
    off: {
      requests: [],
      answers: ["200", "404 unsupported", "200", "200"],
      facts: { stack: false, rebase: false, identityStack: null, statusStack: null },
    },
    on: {
      requests: [
        "MergeBoxStackPage",
        "StackLinearity",
        "MergeBoxStackPage",
        "StackLinearity",
        "MergeBoxStackPage",
        "StackLinearity",
      ],
      answers: ["200", "200", "200", "200"],
      facts: {
        stack: true,
        rebase: true,
        statusStack: { key: STACK_99, number: 99, size: 3, baseRefName: "main", position: 1 },
        identityStack: {
          key: STACK_99,
          number: 99,
          size: 2,
          position: 1,
          baseRefName: "main",
          layers: [],
        },
      },
    },
    run: async (t, capabilities) => {
      const { pr, headOid, gh, server } = await openFixture(t, { capabilities });
      // The bottom layer of a three-layer stack, one behind trunk, whose entries GitHub pages.
      gh.respondAlways(MERGE_BOX, pagedStackBox(headOid));
      gh.respondAlways("MergeBoxStackPage", LAST_STACK_PAGE);
      fakeStackPush(gh.github);
      gh.respondAlways("PurrPullRequestStatus", statusWithCompletedCheck("a".repeat(40)));
      gh.respondAlways("StackLinearity", STACK_ONE_BEHIND);
      gh.respondAlways("PrIdentityFields", STACKED_IDENTITY);
      const read = await fetch(`${pr}/merge`);
      const box = await mergeBoxOf(read);
      const answers = [await answerOf(read)];
      answers.push(
        await answerOf(await postJson(`${pr}/merge/rebase-stack`, { pin: stackPin(headOid) })),
      );
      // The tab strip's identity read.
      const strip = await askIdentities(new URL(pr).origin, [SMOKE_1]);
      const identity = onTab(await fieldsOf(strip), "identities", "identity");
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
      const activity = await askActivity(new URL(pr).origin, [SMOKE_1]);
      const polled = onTab(await fieldsOf(activity), "activity", "activity");
      const statusStack =
        typeof polled === "object" && polled !== null && "stack" in polled ? polled.stack : null;
      answers.push(await answerOf(activity));
      await settle();
      return {
        requests: matching(gh.requests(), [
          "StackLinearity",
          "MergeBoxStackPage",
          "updatePullRequestBranch",
        ]),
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
  {
    capability: "draftState",
    requires: ["merge"],
    off: {
      requests: [],
      answers: ["200", "200", "200", "200"],
      facts: {
        boxDraft: false,
        start: ["merge"],
        identityDraft: false,
        statusDraft: false,
        rowDraft: [false],
      },
    },
    on: {
      requests: [],
      answers: ["200", "200", "200", "200"],
      facts: {
        boxDraft: true,
        start: [],
        identityDraft: true,
        statusDraft: true,
        rowDraft: [true],
      },
    },
    run: async (t, capabilities) => {
      const { pr, headOid, gh, server } = await openFixture(t, { capabilities });
      // A draft PR, otherwise ready to merge.
      gh.respondAlways(MERGE_BOX, boxJson(headOid, { pr: { isDraft: true } }));
      gh.respondAlways("PrIdentityFields", asDraft(STACKED_IDENTITY));
      gh.respondAlways("PurrPullRequestStatus", asDraft(statusWithCompletedCheck(headOid)));
      const read = await fetch(`${pr}/merge`);
      const box = await mergeBoxOf(read);
      const answers = [await answerOf(read)];
      const strip = await askIdentities(new URL(pr).origin, [SMOKE_1]);
      const identity = onTab(await fieldsOf(strip), "identities", "identity");
      answers.push(await answerOf(strip));
      const poller = pollerOf(server);
      assert.ok(poller);
      await poller.pollNow({ owner: "octo", repo: "smoke", number: 1 });
      const activity = await askActivity(new URL(pr).origin, [SMOKE_1]);
      const polled = onTab(await fieldsOf(activity), "activity", "activity");
      answers.push(await answerOf(activity));
      // The dashboard's rows.
      gh.respondAlways(
        "search(query:$q",
        JSON.stringify({
          data: {
            search: {
              issueCount: 1,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  __typename: "PullRequest",
                  number: 7,
                  title: "A draft",
                  isDraft: true,
                  repository: { nameWithOwner: "octo/smoke" },
                  commits: { nodes: [] },
                },
              ],
            },
            rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T01:00:00Z" },
          },
        }),
      );
      const browse = await askBrowse(new URL(pr).origin);
      const { rows } = await fieldsOf(browse);
      answers.push(await answerOf(browse));
      await settle();
      return {
        requests: [],
        answers,
        facts: {
          boxDraft: box?.isDraft,
          start: box?.startActions.map((offer) => offer.action),
          identityDraft:
            typeof identity === "object" && identity !== null && "isDraft" in identity
              ? identity.isDraft
              : "absent",
          statusDraft:
            typeof polled === "object" && polled !== null && "isDraft" in polled
              ? polled.isDraft
              : "absent",
          rowDraft: Array.isArray(rows)
            ? rows.map((row: { isDraft?: boolean }) => row.isDraft)
            : "absent",
        },
      };
    },
  },
];

for (const row of ROWS) {
  void test(`${row.capability} off: no surface on the server, no provider request, no background work`, async (t) => {
    assert.deepEqual(await row.run(t, only(...(row.requires ?? []))), row.off);
  });

  void test(`${row.capability} on: the same scenario reaches the capability`, async (t) => {
    assert.deepEqual(await row.run(t, only(...(row.requires ?? []), row.capability)), row.on);
  });
}

// ------------------------------------------------------------------ one capability of a pair

/** One PR's answer in the poller's queue batch: in the queue and armed for auto-merge, or not. */
const queueAlias = (armed: boolean) => ({
  pullRequest: {
    baseRefName: "main",
    stack: null,
    isInMergeQueue: armed,
    mergeQueueEntry: armed
      ? {
          id: "MQE_1",
          position: 1,
          state: "QUEUED",
          enqueuedAt: "2026-09-01T00:00:00Z",
          estimatedTimeToMerge: null,
        }
      : null,
    autoMergeRequest: armed
      ? { enabledAt: "2026-09-01T00:00:00Z", mergeMethod: "SQUASH", enabledBy: { login: "alice" } }
      : null,
  },
});

/**
 * The poller's queue batch, twice: PR 1 neither queued nor armed, then both. Answers what the
 * tab strip's activity says changed, and how many batches GitHub was asked.
 */
const queueBatchScenario = async (t: TestContext, capabilities: CapabilitySource) => {
  const { pr, headOid, gh, server } = await openFixture(t, { capabilities });
  gh.respondAlways("PurrPullRequestStatus", statusWithCompletedCheck(headOid));
  let armed = false;
  gh.respondAlways("isInMergeQueue", (request) => {
    const numbers = [...queryOf(request).matchAll(/pullRequest\(number:(\d+)\)/g)];
    return JSON.stringify({
      data: Object.fromEntries(
        numbers.map((match, index) => [`q${index}`, queueAlias(armed && match[1] === "1")]),
      ),
    });
  });
  const poller = pollerOf(server);
  assert.ok(poller);
  const baseline = poller.statusRecord({ owner: "octo", repo: "smoke", number: 1 })?.value;
  assert.ok(baseline);
  // Each newly watched PR asks at once for every watched PR's queue state.
  poller.touch({ owner: "octo", repo: "smoke", number: 3 }, baseline);
  await settle(200);
  armed = true;
  poller.touch({ owner: "octo", repo: "smoke", number: 4 }, baseline);
  await settle(200);
  const activity = await askActivity(new URL(pr).origin, [SMOKE_1]);
  const polled = onTab(await fieldsOf(activity), "activity", "activity");
  const events =
    typeof polled === "object" &&
    polled !== null &&
    "events" in polled &&
    Array.isArray(polled.events)
      ? polled.events
      : [];
  return {
    batches: matching(gh.requests(), ["isInMergeQueue"]).length,
    changes: events.flatMap((event: unknown) =>
      typeof event === "object" && event !== null && "type" in event && event.type === "queue"
        ? ["to" in event ? event.to : null]
        : [],
    ),
  };
};

const QUEUED_ONLY = {
  queued: true,
  position: 1,
  autoMerge: false,
  state: "QUEUED",
  entryId: "MQE_1",
};
const ARMED_ONLY = { queued: false, position: null, autoMerge: true, state: null, entryId: null };

void test("autoMerge without mergeQueue: the queue batch still runs and auto-merge changes are noticed", async (t) => {
  assert.deepEqual(await queueBatchScenario(t, only("autoMerge")), {
    batches: 2,
    changes: [ARMED_ONLY],
  });
});

void test("mergeQueue without autoMerge: queue changes are noticed, auto-merge never is", async (t) => {
  assert.deepEqual(await queueBatchScenario(t, only("mergeQueue")), {
    batches: 2,
    changes: [QUEUED_ONLY],
  });
});

void test("neither mergeQueue nor autoMerge: no queue batch at all", async (t) => {
  assert.deepEqual(await queueBatchScenario(t, only()), {
    batches: 0,
    changes: [],
  });
});

void test("both (GitHub): the queue batch notices the entry and the auto-merge request", async (t) => {
  assert.deepEqual(await queueBatchScenario(t, only("mergeQueue", "autoMerge")), {
    batches: 2,
    changes: [{ ...QUEUED_ONLY, autoMerge: true }],
  });
});

// ------------------------------------------------------------------------------- regressions

/** The branch each targeted queue read asked about. */
const queueReadBranches = (requests: FakeRecordedRequest[]): unknown[] =>
  requests
    .filter((request) => queryOf(request).includes("MergeBoxQueue"))
    .map((request) => {
      const body: unknown = request.body;
      return typeof body === "object" &&
        body !== null &&
        "variables" in body &&
        typeof body.variables === "object" &&
        body.variables !== null &&
        "branch" in body.variables
        ? body.variables.branch
        : null;
    });

void test("nativeStacks off: a stacked layer's merge targets its own base, not the stack's trunk", async (t) => {
  const target = async (capabilities: CapabilitySource) => {
    const { pr, headOid, gh } = await openFixture(t, { capabilities });
    // A layer retargeted onto `release`, in a stack whose trunk is `main`.
    gh.respondAlways(
      MERGE_BOX,
      boxJson(headOid, {
        repository: { mergeQueue: { id: "MQ_1" } },
        pr: {
          baseRefName: "release",
          stackEntry: { position: 1 },
          stack: { number: 99, size: 1, baseRefName: "main", entries: { nodes: [] } },
        },
      }),
    );
    gh.respondAlways(
      "MergeBoxQueue",
      JSON.stringify({ data: { repository: { mergeQueue: null } } }),
    );
    gh.respondAlways("StackLinearity", JSON.stringify({ data: { repository: {} } }));
    const box = await mergeBoxOf(await fetch(`${pr}/merge`));
    await settle();
    return { queueReads: queueReadBranches(gh.requests()), queueTarget: box?.queueTarget };
  };
  // The session's base is `main`: only a target other than it takes a targeted read.
  assert.deepEqual(await target(only("merge", "mergeQueue")), {
    queueReads: ["release"],
    queueTarget: false,
  });
  assert.deepEqual(await target(only("merge", "nativeStacks", "mergeQueue")), {
    queueReads: [],
    queueTarget: true,
  });
});

void test("nativeStacks off: the status adopted after purr's own mutation brings no stack back", async (t) => {
  const stackAfterMutation = async (capabilities: CapabilitySource) => {
    const { pr, headOid, gh, server } = await openFixture(t, { capabilities });
    const poller = pollerOf(server);
    assert.ok(poller);
    // A poll before: no stack.
    gh.respondAlways("PurrPullRequestStatus", statusWithCompletedCheck(headOid));
    await poller.pollNow({ owner: "octo", repo: "smoke", number: 1 });
    // purr enables auto-merge; the status read right after shows the PR in a stack.
    gh.respondAlways(MERGE_BOX, boxJson(headOid, { pr: { mergeStateStatus: "BLOCKED" } }));
    gh.respondAlways(
      "enablePullRequestAutoMerge",
      JSON.stringify({
        data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } },
      }),
    );
    gh.respondAlways(
      "PurrPullRequestStatus",
      statusWithCompletedCheck(headOid).replace(
        '"pullRequest":{',
        '"pullRequest":{"stackEntry":{"position":1},"stack":{"number":99,"size":3,"baseRefName":"main"},',
      ),
    );
    const enabled = await postJson(`${pr}/merge/enable-auto`, autoMergeBody(headOid));
    assert.equal(enabled.status, 200, await enabled.clone().text());
    const activity = await askActivity(new URL(pr).origin, [SMOKE_1]);
    const polled = onTab(await fieldsOf(activity), "activity", "activity");
    await settle();
    return typeof polled === "object" && polled !== null && "stack" in polled ? polled.stack : null;
  };
  assert.equal(await stackAfterMutation(only("merge", "autoMerge")), null);
  assert.deepEqual(await stackAfterMutation(only("merge", "autoMerge", "nativeStacks")), {
    key: STACK_99,
    number: 99,
    size: 3,
    baseRefName: "main",
    position: 1,
  });
});

void test("batchedReview off: a review-mode outbox entry stays queued with its reason and starts no pending review", async (t) => {
  const replay = async (capabilities: CapabilitySource) => {
    const s = await startWith(t, "purr-cap-outbox-", {}, { capabilities });
    s.gh.respondAlways(
      "reviews(states:[PENDING]",
      JSON.stringify({
        data: {
          repository: {
            pullRequest: { id: "PR_smoke1", reviews: { nodes: [{ id: "PRR_1", body: "" }] } },
          },
        },
      }),
    );
    for (const needle of PENDING_WRITES) {
      s.gh.respondAlways(needle, PENDING_ANSWERS[needle] ?? "{}");
    }
    const stateDir = storageRoot("state", "github.com");
    // Queued offline while the provider still had pending reviews.
    addEntry(
      "octo/smoke",
      1,
      "PR_smoke1",
      {
        kind: "comment",
        comment: {
          path: "file.txt",
          subjectType: "LINE",
          line: 2,
          side: "RIGHT",
          body: "queued",
          mode: "review",
        },
      },
      { host: "github.com", userId: "U_octocat", login: "octocat" },
      stateDir,
    );
    // GitHub comes back: the outbox replays.
    s.gh.connectivity.reportGitHubFailure(new GitHubNetworkError("offline"));
    s.gh.connectivity.reportGitHubSuccess();
    await eventually(() => {
      const entries = loadOutbox("octo/smoke", 1, stateDir)?.entries ?? [];
      return entries.length === 0 || entries.some((entry) => entry.syncError !== undefined);
    }, "the replay settles the entry");
    await quiet(s);
    return {
      requests: [...new Set(matching(s.gh.requests(), PENDING_REQUESTS))],
      kept: (loadOutbox("octo/smoke", 1, stateDir)?.entries ?? []).map((entry) => entry.syncError),
    };
  };
  assert.deepEqual(await replay(only()), {
    requests: [],
    kept: ["this provider does not support batchedReview"],
  });
  assert.deepEqual(await replay(only("batchedReview")), {
    requests: ["reviews(states:[PENDING]", "addPullRequestReviewThread("],
    kept: [],
  });
});

// A refusal needs only the host's column, so it is decided before the PR is opened or, with
// more than one identity, routed: on a PR no session holds yet, not one provider request is
// made, even where the refusal depends on the body (a review-mode comment, an enqueue).
void test("a refusal comes before the PR is opened or routed", async (t) => {
  const refused = async (
    capabilities: CapabilitySource,
    tail: string,
    body: unknown,
    others: (typeof hubot)[] = [],
  ) => {
    const s = await startWith(t, "purr-cap-cold-", { others }, { capabilities });
    const before = s.gh.requests().length;
    const answer = await answerOf(await write(s, "POST", tail, body));
    return { answer, requests: s.gh.requests().length - before };
  };
  const comment = { path: "file.txt", line: 2, side: "RIGHT", body: "hm", mode: "review" };
  assert.deepEqual(await refused(only(), "review/comments", comment), {
    answer: "404 unsupported",
    requests: 0,
  });
  const enqueue = { action: "enqueue", expectedHeadOid: "0".repeat(40) };
  assert.deepEqual(await refused(only(), "merge", enqueue), {
    answer: "404 unsupported",
    requests: 0,
  });
  // Each write with the capabilities it needs: a merge box action needs the box too.
  const writes: [ProviderCapability[], string, unknown][] = [
    [["batchedReview"], "review/comments", comment],
    [["merge", "mergeQueue"], "merge", enqueue],
    [["batchedReview"], "review/submit", { event: "COMMENT" }],
    [["merge", "updateFromBase"], "merge/update-branch", { expectedHeadOid: "0".repeat(40) }],
    [["draftEdits"], "review/draft", { draft: false }],
    [["closeReopen"], "review/state", { action: "close" }],
  ];
  for (const [capabilities, tail, body] of writes) {
    assert.deepEqual(
      await refused(only(), tail, body, [hubot]),
      { answer: "404 unsupported", requests: 0 },
      `${tail}, two identities`,
    );
    // The control: where the provider has it, the same write is routed and asks GitHub.
    const routed = await startWith(
      t,
      "purr-cap-routed-",
      { others: [hubot] },
      { capabilities: only(...capabilities) },
    );
    await write(routed, "POST", tail, body);
    assert.ok(
      routed.gh.requests().some((r) => queryOf(r).includes("PurrPullRequestRouting")),
      `${tail}: an unbound write with two identities is routed`,
    );
  }
  // And with one identity, the body-dependent writes open the PR and ask GitHub.
  assert.notEqual((await refused(only("batchedReview"), "review/comments", comment)).requests, 0);
  assert.notEqual((await refused(only("merge", "mergeQueue"), "merge", enqueue)).requests, 0);
});

void test("a read a GitHub PR is not served asks GitHub nothing and opens no session", async (t) => {
  const s = await startWith(t, "purr-cap-unserved-read-", {}, { capabilities: only() });
  const before = s.gh.requests().length;
  for (const tail of ["merge", "merge/operations", "user/octocat", "mentionable", "annotations"]) {
    assert.equal(await answerOf(await fetch(`${s.pr}/${tail}`)), "404 unsupported", tail);
  }
  assert.equal(s.gh.requests().length - before, 0);
  assert.deepEqual(sessionsOf(s.server)?.openRefs(), []);
});
