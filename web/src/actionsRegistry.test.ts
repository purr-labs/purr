import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrRefPayload } from "@purr/api-types";

import * as actions from "./actions.ts";
import { inflightKeys, resetInflight } from "./lib/inflight.ts";
import { busy } from "./lib/reviewQueue.ts";
import { reviewKey, sessionKey } from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import {
  fixtureRef,
  makeComment,
  makeConversationComment,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "./test/fixtures.tsx";

/**
 * Enforces the claim `actions.ts` makes about itself: EVERY exported action that
 * writes to the server registers a key in the in-flight registry.
 *
 * That claim was prose only, and prose drifted — `requestReviewerAgain` landed
 * after this layer keeping its own module-level `Set` instead of a registry key,
 * so the file, the spec addendum and the layer's report all said "every" while
 * one mutation stood outside; the resulting split guard (component state plus a
 * private Set) produced a dead, enabled-looking button after a remount.
 *
 * This is a RUNTIME check, not a grep. The first attempt at it grepped each
 * export's own body for `post<`/`send<`, and passed with the guard deliberately
 * deleted: every action here delegates its request to a private helper, so no
 * export body mentions a write at all. Calling the action and looking at the
 * registry cannot be fooled that way — `runExclusive` registers its key
 * synchronously, before the first await, so one key must appear per call whether
 * or not the inner body then short-circuits.
 */
/**
 * Every mutation this file exports, with the cheapest call that reaches its key
 * — plus `retryThreadPlacement`, the one guarded READ gesture (it issues no
 * write, but a double-click would fire a second round of requests, so it holds
 * a key like the rest).
 */
const MUTATIONS: Array<{ name: string; call: () => unknown; keys?: number }> = [
  { name: "addComment", call: () => actions.addComment({ side: "RIGHT", line: 3, body: "x" }) },
  { name: "addFileComment", call: () => actions.addFileComment("src/widget.ts", "x") },
  { name: "updateComment", call: () => actions.updateComment("PRRC_1", "x") },
  { name: "deleteComment", call: () => actions.deleteComment("PRRC_1") },
  { name: "setPrDraft", call: () => actions.setPrDraft(false) },
  { name: "setPrClosed", call: () => actions.setPrClosed(true) },
  { name: "replyToThread", call: () => actions.replyToThread("PRRT_1", "x") },
  { name: "setThreadResolved", call: () => actions.setThreadResolved("PRRT_1", true) },
  { name: "toggleReaction", call: () => actions.toggleReaction("PRRC_1", "THUMBS_UP") },
  { name: "addConversationComment", call: () => actions.addConversationComment("x") },
  { name: "updateConversationComment", call: () => actions.updateConversationComment("IC_1", "x") },
  { name: "deleteConversationComment", call: () => actions.deleteConversationComment("IC_1") },
  { name: "setReviewed", call: () => actions.setReviewed("src/widget.ts", true) },
  { name: "bulkSetReviewed", call: () => actions.bulkSetReviewed(["src/widget.ts"], true) },
  { name: "createNote", call: () => actions.createNote("RIGHT", 3, "revisit") },
  { name: "renameNote", call: () => actions.renameNote("note-1", { name: "n" }) },
  { name: "deleteNote", call: () => actions.deleteNote("note-1") },
  { name: "setReviewBody", call: () => actions.setReviewBody("x") },
  { name: "submitReview", call: () => actions.submitReview("COMMENT", "") },
  { name: "discardReview", call: () => actions.discardReview() },
  { name: "refresh", call: () => actions.refresh() },
  { name: "requestReviewerAgain", call: () => actions.requestReviewerAgain("alice") },
  { name: "addReviewer", call: () => actions.addReviewer("bob") },
  { name: "removeReviewer", call: () => actions.removeReviewer("bob") },
  { name: "addAssignee", call: () => actions.addAssignee("carol") },
  { name: "removeAssignee", call: () => actions.removeAssignee("carol") },
  { name: "openPrFromText", call: () => actions.openPrFromText("octo/purr#8") },
  // The merge box's two writes. `mergePullRequest` takes a body rather than
  // scalars because it is built in ONE place (`lib/mergeBox.ts`'s
  // `mergeRequestFor`) — the head pin especially must not be assembled at a call
  // site (§3.3).
  {
    name: "mergePullRequest",
    call: () =>
      actions.mergePullRequest({
        action: "merge",
        pin: "pin-1",
        clientToken: "tok-1",
        method: "SQUASH",
        expectedHeadOid: "a".repeat(40),
        commitHeadline: "x",
        commitBody: "",
        deleteBranch: false,
      }),
  },
  {
    name: "enableAutoMerge",
    call: () =>
      actions.enableAutoMerge({
        action: "enable_auto_merge",
        pin: "pin-1",
        method: "SQUASH",
        expectedHeadOid: "a".repeat(40),
        commitHeadline: "x",
        commitBody: "",
      }),
  },
  { name: "disableAutoMerge", call: () => actions.disableAutoMerge() },
  { name: "dequeueFromMergeQueue", call: () => actions.dequeueFromMergeQueue() },
  {
    name: "updateBranch",
    call: () =>
      actions.updateBranch("MERGE", {
        headRefOid: "a".repeat(40),
        headRefName: "feature",
        baseRefName: "main",
      }),
  },
  {
    name: "rebaseStack",
    call: () =>
      actions.rebaseStack({
        baseRefName: "main",
        stackRebase: {
          behind: [{ number: 1, baseRefName: "main" }],
          pin: "pin",
        },
        stack: null,
      }),
  },
  { name: "deleteHeadBranch", call: () => actions.deleteHeadBranch() },
  { name: "retryThreadPlacement", call: () => actions.retryThreadPlacement() },
  { name: "undoLastReview", call: () => actions.undoLastReview() },
  {
    name: "batchSetMarks",
    call: () =>
      actions.batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 1, end: 1, on: true }]),
  },
];

describe("every exported server write registers an in-flight key", () => {
  beforeEach(() => {
    resetUi({ path: "src/widget.ts" });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    queryClient.setQueryData(
      reviewKey(fixtureRef),
      makeReview({
        threads: [makeThread({ id: "PRRT_1", comments: [makeComment({ id: "PRRC_1" })] })],
        conversation: [makeConversationComment({ id: "IC_1" })],
      }),
    );
    // Never settles: every call stays in flight for the assertion.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetInflight();
  });

  for (const { name, call, keys: expected = 1 } of MUTATIONS) {
    it(`${name} holds a registry key while it runs`, () => {
      resetInflight();
      void call();
      if (
        name === "setReviewed" ||
        name === "bulkSetReviewed" ||
        name === "batchSetMarks" ||
        name === "undoLastReview"
      ) {
        expect(busy(fixtureRef), `${name} was not busy while running`).toBe(true);
      } else {
        const keys = [...inflightKeys()];
        expect(keys, `${name} registered no key`).toHaveLength(expected);
      }
    });
  }

  it("exercises every key builder the module guards with (a new one must be added here)", () => {
    const source = readFileSync(join(dirname(__filename), "actions.ts"), "utf-8");
    // Every guarded mutation calls `runExclusive(<keyBuilder>(…)`, so the set of
    // builder names IS the set of guarded targets — reliable in a way that
    // grepping for `post<` is not (the requests live in private helpers). Pin it:
    // adding a mutation introduces a builder, which fails this until the
    // MUTATIONS list above covers it.
    const guarded = [
      ...new Set(
        [...source.matchAll(/run(?:Exclusive|ExclusiveFor|Queued)\(\s*(\w+)/g)].map((m) => m[1]!),
      ),
    ];
    expect(guarded.toSorted()).toEqual(
      [
        "assigneeKey",
        "autoMergeKey",
        "commentKey",
        "conversationCommentKey",
        "createNoteKey",
        "deleteBranchKey",
        "deleteCommentKey",
        "dequeueKey",
        "discardKey",
        "editCommentKey",
        "fileCommentKey",
        "noteKey",
        "mergeKey",
        "openPrKey",
        "placementRetryKey",
        "prStageKey",
        "reactionKey",
        "rebaseStackKey",
        "refreshKey",
        "replyKey",
        "resolveKey",
        "reviewBodyKey",
        "reviewerAddKey",
        "reviewerKey",
        "submitKey",
        "updateBranchKey",
      ].toSorted(),
    );
    // `uploadAttachment` is the one exported write with no key, deliberately: one
    // upload per pasted/dropped file, where the file IS the identity. Two pastes
    // of the same image are two independent uploads by design — each gets its own
    // placeholder, and `useAttachmentPaste` owns their lifecycle — so there is no
    // duplicate visible artifact to prevent and no stable key to prevent it with.
    expect(source).toContain("export const uploadAttachment");
  });

  it("keeps no private in-flight set alongside the registry", () => {
    const source = readFileSync(join(dirname(__filename), "actions.ts"), "utf-8");
    // `requestReviewerAgain`'s `reviewerRequestsInFlight` was exactly this: a
    // second guard for one mutation, which is how the UI and the truth diverge.
    expect(/const \w*[Ii]nFlight\w* = new (Set|Map)</.exec(source)?.[0] ?? null).toBeNull();
  });
});

/** The gestures a tab still opening may run: they read or rebuild, they write nothing to the PR. */
const NOT_PR_WRITES = new Set(["refresh", "retryThreadPlacement", "openPrFromText"]);

/** Runs a write until it is refused, at its call site or later, or has had time to send. */
const runBriefly = async (call: () => unknown): Promise<void> => {
  try {
    await Promise.race([
      Promise.resolve(call()).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 20)),
    ]);
  } catch {
    // refused at the call site
  }
};

/** Every request sent that is not a read. */
const writesSent = (): string[] =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET")
    .map(([path]) => (typeof path === "string" ? path : "a request object"));

describe("no write reaches a tab a link opened by its locator alone", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetInflight();
  });

  const writes = [
    ...MUTATIONS.filter(({ name }) => !NOT_PR_WRITES.has(name)),
    {
      name: "uploadAttachment",
      call: () => actions.uploadAttachment(new File(["x"], "x.png", { type: "image/png" })),
    },
  ];
  for (const { name, call } of writes) {
    it(`${name} sends nothing while the active tab is still opening`, async () => {
      resetUi({ pr: { locator: fixtureRef.locator }, tabs: [{ locator: fixtureRef.locator }] });
      await runBriefly(call);
      expect(writesSent(), `${name} wrote to a PR still opening`).toEqual([]);
    });
  }

  // A caller that holds a tab may hand it over itself: the types ask for a described PR, and
  // this stands in for a caller that got past them. The active tab is described, so only the
  // check on the PR handed over can refuse.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a tab still opening, as a caller past the types would hand it
  const opening = { locator: "L-opening" } as PrRefPayload;
  const explicit: Array<{ name: string; call: () => unknown }> = [
    {
      name: "uploadAttachment",
      call: () => actions.uploadAttachment(new File(["x"], "x.png"), opening),
    },
    { name: "adoptOutbox", call: () => actions.adoptOutbox(["e1"], opening) },
    { name: "discardOutbox", call: () => actions.discardOutbox(["e1"], opening) },
    { name: "setReviewBody", call: () => actions.setReviewBody("x", opening) },
    { name: "undoLastReview", call: () => actions.undoLastReview("tx-1", opening) },
  ];
  for (const { name, call } of explicit) {
    it(`${name} sends nothing to a tab still opening that it is handed`, async () => {
      resetUi({ pr: fixtureRef, tabs: [fixtureRef, { locator: opening.locator }] });
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
      // Its session is in the cache too, so a write that skipped the check would reach its
      // request rather than stop early for want of one (Undo reads it first).
      queryClient.setQueryData(sessionKey(opening), makeSession());
      await runBriefly(call);
      expect(writesSent(), `${name} wrote to a PR still opening`).toEqual([]);
    });
  }
});
