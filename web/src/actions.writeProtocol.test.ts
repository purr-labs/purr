// Review writes under operation ids: every write names its operation, and the answers the
// protocol cannot settle (may have run, reopened, stale) keep the draft and leave the choice
// to the user, never to a silent resend.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrRefPayload, ReviewPayload } from "@purr/api-types";
import { operationIssuedAt } from "@purr/api-types";

import {
  addComment,
  addConversationComment,
  addFileComment,
  batchSetMarks,
  bulkSetReviewed,
  deleteComment,
  discardOutbox,
  discardReview,
  replyAndResolveThread,
  replyToThread,
  requeueOutbox,
  setReviewBody,
  setReviewed,
  setThreadResolved,
  submitReview,
  updateComment,
  updatePrDescription,
  SAVED_OFFLINE_TOAST,
} from "./actions.ts";
import { fileDraftKey, replyDraftKey, reviewBodyDraftKey } from "./lib/drafts.ts";
import { captureWriteBinding, resetAccountRevisionForTests, setAccountRevision } from "./api.ts";
import { queryClient } from "./queryClient.ts";
import { reviewKey } from "./queries/keys.ts";
import { projectReview } from "./queries/reviewMutations.ts";
import { CHANGE_STALE_TEXT, dropQueuedIntents, enqueue, REOPENED_TEXT } from "./lib/reviewQueue.ts";
import {
  emptyReview,
  fixtureRef,
  makeComment,
  makeFile,
  makeSession,
  makeThread,
  resetUi,
  seedSession,
  testRef,
} from "./test/fixtures.tsx";
import { saveDraftFor, useUi } from "./store.ts";

type Answer = { ok: boolean; status?: number; json: () => Promise<unknown> };
type Route = (url: string, init?: RequestInit) => Answer | undefined;

const ok = (body: unknown): Answer => ({ ok: true, json: () => Promise.resolve(body) });
const failed = (status: number, body: Record<string, unknown>): Answer => ({
  ok: false,
  status,
  json: () => Promise.resolve(body),
});

/** A fetch answered by the first route that answers, `emptyReview` otherwise; it records every call. */
const stubFetch = (...routes: Route[]) => {
  const calls: { url: string; method: string; body?: BodyInit | null }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: init?.body });
      for (const route of routes) {
        const answer = route(url, init);
        if (answer) return Promise.resolve(answer);
      }
      return Promise.resolve(ok(emptyReview));
    }),
  );
  return calls;
};

const writesTo = <C extends { url: string; method: string }>(calls: C[], tail: string): C[] =>
  calls.filter(({ url, method }) => method !== "GET" && url.split("?")[0]!.endsWith(tail));

const composerOnLine3 = { path: "src/widget.ts", side: "RIGHT" as const, line: 3 };

describe("review writes carry operation ids", () => {
  beforeEach(() => {
    resetUi({ path: "src/widget.ts", composer: composerOnLine3 });
    seedSession(queryClient, fixtureRef, makeSession({ stamp: { epoch: 3, revision: 1 } }));
    queryClient.setQueryData(reviewKey(fixtureRef), {
      ...emptyReview,
      threads: [makeThread({ id: "PRRT_1" })],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("every review write names its operation and the PR's epoch", async () => {
    const calls = stubFetch((url) =>
      url.includes("/review/submit") ? ok({ state: "COMMENTED" }) : undefined,
    );
    await addComment({ side: "RIGHT", line: 3, body: "hello" });
    await replyToThread("PRRT_1", "a reply");
    await setThreadResolved("PRRT_1", true);
    await updateComment("PRRC_1", "edited");
    await deleteComment("PRRC_1");
    await addConversationComment("hi");
    await discardOutbox(["e1"]);
    await requeueOutbox(["e1"]);
    await submitReview("COMMENT", "done");

    // Review writes: the submit's follow-up refresh is not one.
    const writes = calls.filter(
      ({ url, method }) => method !== "GET" && /\/(review|outbox)\//.test(url),
    );
    const tails = writes.map(({ url }) => url.split("?")[0]!.replace(/^.*\/api\/pr\/[^/]+/, ""));
    expect(tails).toEqual(
      expect.arrayContaining([
        "/review/comments",
        "/review/replies",
        "/review/resolve",
        "/review/conversation",
        "/outbox/discard",
        "/outbox/requeue",
        "/review/submit",
      ]),
    );
    for (const { url } of writes) {
      const params = new URLSearchParams(url.split("?")[1] ?? "");
      // Issued now, so the server can fence it once it may have forgotten it.
      expect(params.get("op"), url).toMatch(/^[0-9a-z]+\.[0-9a-f-]{36}$/);
      expect(Math.abs(operationIssuedAt(params.get("op") ?? "") - Date.now()), url).toBeLessThan(
        60_000,
      );
      expect(params.get("epoch"), url).toBe("3");
    }
    // One id per write.
    expect(
      new Set(writes.map(({ url }) => new URLSearchParams(url.split("?")[1]).get("op"))).size,
    ).toBe(writes.length);
  });

  it("a comment that may have been posted keeps its draft and is never settled from the re-read, even when an identical comment is there", async () => {
    queryClient.setQueryData(reviewKey(fixtureRef), {
      ...emptyReview,
      threads: [
        makeThread({
          id: "PRRT_9",
          path: "src/widget.ts",
          line: 3,
          comments: [makeComment({ id: "PRRC_9", body: "hello" })],
        }),
      ],
    } satisfies ReviewPayload);
    const calls = stubFetch((url, init) =>
      init?.method === "POST" && url.includes("/review/comments")
        ? failed(502, { error: "maybe", code: "outcome-unknown" })
        : undefined,
    );
    await addComment({ side: "RIGHT", line: 3, body: "hello" });

    expect(writesTo(calls, "/review/comments")).toHaveLength(1);
    expect(calls.some(({ url }) => url.includes("/review/ops/"))).toBe(false);
    expect(useUi.getState().toast?.message).toMatch(/^May not have been posted/);
    expect(useUi.getState().composer).toEqual(composerOnLine3);
  });

  it("a comment whose lost answer is looked up keeps the lookup's answer when the PR's account resets meanwhile", async () => {
    // The PR has had a queue (a mark, drained): its account reset finds it.
    await enqueue(fixtureRef, {
      intent: {
        scope: "head",
        revs: { base: "base", head: "head" },
        headRevs: { base: "base", head: "head" },
        change: { kind: "check", verdicts: new Map([["src/widget.ts", true]]) },
        seq: 1,
      },
      send: () => Promise.resolve({ ok: true }),
      landed: () => {},
    });
    let answerLookup!: () => void;
    let lookedUp = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        if (method === "POST" && url.includes("/review/conversation")) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        if (url.includes("/review/ops/")) {
          lookedUp = true;
          return new Promise((resolve) => {
            answerLookup = () => resolve(ok({ status: "committed", receipt: { committed: 2 } }));
          });
        }
        return Promise.resolve(ok(emptyReview));
      }),
    );

    const posting = addConversationComment("hello");
    await vi.waitFor(() => expect(lookedUp).toBe(true));
    dropQueuedIntents();
    answerLookup();

    await expect(posting).resolves.toBe(true);
    expect(useUi.getState().toast?.message).toBe("Comment posted");
  });

  it("a comment its lookup confirms committed is posted even when the review then fails to load, and is never sent again", async () => {
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ url, method });
        if (method === "POST" && url.includes("/review/conversation")) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        if (url.includes("/review/ops/")) {
          return Promise.resolve(ok({ status: "committed", receipt: { committed: 2 } }));
        }
        if (method === "GET" && url.split("?")[0]!.endsWith("/review")) {
          return Promise.resolve(failed(400, { error: "review unreadable" }));
        }
        return Promise.resolve(ok(emptyReview));
      }),
    );

    await expect(addConversationComment("hello")).resolves.toBe(true);

    expect(writesTo(calls, "/review/conversation")).toHaveLength(1);
    expect(useUi.getState().toast?.message).toBe("Comment posted");
  });

  it("a comment posted while the tab is bound to another account succeeds, its answer unadopted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/conversation")) {
          // Accepted as the account it was sent as; the tab is rebound before the answer lands.
          await setAccountRevision("after");
          return ok({ ...emptyReview, conversation: [makeComment({ body: "hello" })] });
        }
        // Its answer, read under the old binding, is dropped; its outcome is looked up.
        if (url.includes("/review/ops/"))
          return ok({ status: "committed", receipt: { committed: 2 } });
        return ok(emptyReview);
      }),
    );

    try {
      const posted = await addConversationComment("hello");
      expect(useUi.getState().toast?.message).toBe("Comment posted");
      expect(posted).toBe(true);
    } finally {
      resetAccountRevisionForTests();
    }
  });

  it("a reply-and-resolve gesture resolves only as the account its reply went out as, and keeps a draft written meanwhile", async () => {
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? "GET" });
        if (init?.method === "POST" && url.includes("/review/replies")) {
          // While the reply is out, the user starts another reply to the thread, and the tab is
          // bound to another account.
          saveDraftFor(fixtureRef, replyDraftKey("PRRT_1"), "a second thought");
          await setAccountRevision("after");
          return ok(emptyReview);
        }
        if (url.includes("/review/ops/")) {
          return ok({
            status: "committed",
            receipt: { committed: 2, ack: { epoch: 7, revision: 2 } },
          });
        }
        return ok(emptyReview);
      }),
    );

    try {
      await replyAndResolveThread(makeThread({ id: "PRRT_1" }), "Done");
      expect(writesTo(calls, "/review/replies")).toHaveLength(1);
      // The resolve, a step of the same gesture, is never sent as the account bound since.
      expect(writesTo(calls, "/review/resolve")).toHaveLength(0);
      // Only the draft the reply sent is cleared: the one written meanwhile stays.
      expect(useUi.getState().drafts[replyDraftKey("PRRT_1")]).toBe("a second thought");
    } finally {
      resetAccountRevisionForTests();
    }
  });

  it("a reply the server queued, its answer lost, skips the resolve that needs GitHub", async () => {
    const calls = stubFetch((url, init) => {
      if (init?.method === "POST" && url.includes("/review/replies")) {
        throw new TypeError("Failed to fetch");
      }
      if (url.includes("/review/ops/")) {
        return ok({
          status: "committed",
          receipt: { committed: 2, queued: true, ack: { epoch: 7, revision: 2 } },
        });
      }
      return undefined;
    });

    await replyAndResolveThread(makeThread({ id: "PRRT_1" }), "Done");

    expect(writesTo(calls, "/review/resolve")).toHaveLength(0);
    expect(useUi.getState().toast?.message).toBe(
      "Reply saved locally — resolve skipped, it needs GitHub",
    );
  });

  it("a changed review body saved while one is out is sent on its own, never folded into the first", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/body")) {
          const sent: unknown = typeof init.body === "string" ? JSON.parse(init.body) : null;
          if (typeof sent === "object" && sent !== null && "body" in sent) {
            bodies.push(String(sent.body));
          }
          if (bodies.length === 1) await held;
        }
        return ok(emptyReview);
      }),
    );

    const first = setReviewBody("first");
    const second = setReviewBody("second");
    // The same body from the same writer is the same save: it shares the one queued.
    const again = setReviewBody("second");
    await vi.waitFor(() => expect(bodies).toEqual(["first"]));
    release();
    expect(again).toBe(second);
    await Promise.all([first, second, again]);
    expect(bodies).toEqual(["first", "second"]);
  });

  it("a body save that fails behind a later one of the same writer leaves no stale unsaved body", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/body")) {
          posts += 1;
          if (posts === 1) {
            await held;
            return failed(422, { error: "refused" });
          }
        }
        return ok(emptyReview);
      }),
    );

    const first = setReviewBody("first");
    const second = setReviewBody("second");
    await vi.waitFor(() => expect(posts).toBe(1));
    release();
    await Promise.all([first, second]);

    expect(posts).toBe(2);
    expect(useUi.getState().drafts[reviewBodyDraftKey(null)]).toBeUndefined();
  });

  it("two identical body saves share one request, and its failure keeps the body unsaved", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/body")) {
          posts += 1;
          await held;
          return failed(422, { error: "refused" });
        }
        return ok(emptyReview);
      }),
    );

    const first = setReviewBody("same");
    const second = setReviewBody("same");
    await vi.waitFor(() => expect(posts).toBe(1));
    release();
    await Promise.all([first, second]);

    expect(posts).toBe(1);
    expect(useUi.getState().drafts[reviewBodyDraftKey(null)]).toBe("same");
  });

  it("a body saved after a failed one drops the failed one's unsaved text", async () => {
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/body")) {
          posts += 1;
          if (posts === 1) return failed(422, { error: "refused" });
        }
        return ok(emptyReview);
      }),
    );

    await setReviewBody("earlier");
    expect(useUi.getState().drafts[reviewBodyDraftKey(null)]).toBe("earlier");
    await setReviewBody("corrected");

    expect(posts).toBe(2);
    expect(useUi.getState().drafts[reviewBodyDraftKey(null)] ?? "").toBe("");
  });

  it("a body saved after a failed one keeps text written since that no save carried", async () => {
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/body")) {
          posts += 1;
          if (posts === 1) return failed(422, { error: "refused" });
        }
        return ok(emptyReview);
      }),
    );

    await setReviewBody("earlier");
    const saving = setReviewBody("corrected");
    saveDraftFor(fixtureRef, reviewBodyDraftKey(null), "corrected, and more");
    await saving;

    expect(useUi.getState().drafts[reviewBodyDraftKey(null)]).toBe("corrected, and more");
  });

  it("a body save that fails keeps newer text stored since", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => failed(422, { error: "refused" })),
    );
    const saving = setReviewBody("first");
    saveDraftFor(fixtureRef, reviewBodyDraftKey(null), "first, and more");
    await saving;
    expect(useUi.getState().drafts[reviewBodyDraftKey(null)]).toBe("first, and more");
  });

  it("a body save that fails after one that landed keeps its text", async () => {
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/body")) {
          posts += 1;
          if (posts === 2) return failed(422, { error: "refused" });
        }
        return ok(emptyReview);
      }),
    );
    saveDraftFor(fixtureRef, reviewBodyDraftKey(null), "restored");
    await Promise.all([setReviewBody("first"), setReviewBody("second")]);
    expect(posts).toBe(2);
    expect(useUi.getState().drafts[reviewBodyDraftKey(null)]).toBe("second");
  });

  it("a body save queued behind another is sent only as the account it was asked under", async () => {
    await setAccountRevision("before");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/body")) {
          posts += 1;
          if (posts === 1) await held;
        }
        if (url.split("?")[0]!.endsWith("/session")) {
          return ok(makeSession({ stamp: { epoch: 3, revision: 1 } }));
        }
        return ok(emptyReview);
      }),
    );
    try {
      const first = setReviewBody("first");
      // An attachment's replay, under the binding its paste began.
      const attached = setReviewBody(
        "first ![shot](u)",
        fixtureRef,
        captureWriteBinding(fixtureRef.locator),
      );
      await vi.waitFor(() => expect(posts).toBe(1));
      // The tab is bound to another account before the first save lands.
      await setAccountRevision("after");
      release();
      await Promise.allSettled([first, attached]);

      expect(posts).toBe(1);
    } finally {
      resetAccountRevisionForTests();
    }
  });

  it("body text stored while saves wait behind one another outlives them all", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/body")) {
          posts += 1;
          if (posts === 1) await held;
        }
        return ok(emptyReview);
      }),
    );

    const first = setReviewBody("first");
    const second = setReviewBody("second");
    // Typed while both wait, saved by neither.
    saveDraftFor(fixtureRef, reviewBodyDraftKey(null), "third, not saved yet");
    release();
    await Promise.all([first, second]);

    expect(posts).toBe(2);
    expect(useUi.getState().drafts[reviewBodyDraftKey(null)]).toBe("third, not saved yet");
  });

  it("a body save that lands drops the unsaved body restored from storage", async () => {
    stubFetch();
    saveDraftFor(fixtureRef, reviewBodyDraftKey(null), "restored, never saved");
    await setReviewBody("corrected");
    expect(useUi.getState().drafts[reviewBodyDraftKey(null)] ?? "").toBe("");
  });

  it("a file comment that lands closes its own composer, never one opened on another file since", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/comments")) await held;
        return ok(emptyReview);
      }),
    );
    useUi.setState({ fileComposerPath: "src/widget.ts" });
    saveDraftFor(fixtureRef, fileDraftKey("src/widget.ts"), "whole-file note");
    const posting = addFileComment("src/widget.ts", "whole-file note");
    // Meanwhile (another account now acting) a composer opens on another file.
    useUi.setState({ fileComposerPath: "src/other.ts" });
    release();
    expect(await posting).toMatchObject({ posted: true });
    expect(useUi.getState().fileComposerPath).toBe("src/other.ts");

    // A composer on the same file holding another draft written meanwhile stays open too.
    let releaseAgain!: () => void;
    const heldAgain = new Promise<void>((resolve) => {
      releaseAgain = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/review/comments")) await heldAgain;
        return ok(emptyReview);
      }),
    );
    useUi.setState({ fileComposerPath: "src/widget.ts" });
    saveDraftFor(fixtureRef, fileDraftKey("src/widget.ts"), "first note");
    const again = addFileComment("src/widget.ts", "first note");
    saveDraftFor(fixtureRef, fileDraftKey("src/widget.ts"), "a different note");
    releaseAgain();
    expect(await again).toMatchObject({ posted: true });
    expect(useUi.getState().fileComposerPath).toBe("src/widget.ts");

    // Its own composer, still open on the file, closes.
    useUi.setState({ fileComposerPath: "src/widget.ts" });
    saveDraftFor(fixtureRef, fileDraftKey("src/widget.ts"), "another note");
    expect(await addFileComment("src/widget.ts", "another note")).toMatchObject({ posted: true });
    expect(useUi.getState().fileComposerPath).toBeNull();
  });

  it("a submit drops only the review body it submitted, never one written meanwhile", async () => {
    stubFetch((url, init) => {
      if (init?.method === "POST" && url.includes("/review/submit")) {
        saveDraftFor(fixtureRef, reviewBodyDraftKey(null), "a newer body");
        return ok({ state: "COMMENTED", stamp: { epoch: 7, revision: 2 } });
      }
      return undefined;
    });
    await submitReview("COMMENT", "the submitted body");
    expect(useUi.getState().drafts[reviewBodyDraftKey(null)]).toBe("a newer body");
  });

  it("a discarded review drops only the body it showed, never one written meanwhile", async () => {
    stubFetch((url, init) => {
      if (init?.method === "DELETE" && url.split("?")[0]!.endsWith("/review")) {
        saveDraftFor(fixtureRef, reviewBodyDraftKey(null), "a newer body");
      }
      return undefined;
    });
    await discardReview("the shown body");
    expect(useUi.getState().drafts[reviewBodyDraftKey(null)]).toBe("a newer body");
  });

  it("a description update answered after the tab is bound to another account still succeeds", async () => {
    const session = makeSession({ stamp: { epoch: 3, revision: 1 } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "PATCH" && url.includes("/review/description")) {
          await setAccountRevision("after");
          return ok({ ok: true, body: "new text", stamp: { epoch: 3, revision: 2 } });
        }
        if (url.includes("/review/ops/"))
          return ok({ status: "committed", receipt: { committed: 2 } });
        if (url.split("?")[0]!.endsWith("/session")) return ok(session);
        return ok(emptyReview);
      }),
    );

    try {
      await expect(updatePrDescription("new text")).resolves.toEqual({ ok: true });
      expect(useUi.getState().toast?.message).toBe("PR description updated");
    } finally {
      resetAccountRevisionForTests();
    }
  });

  it("a comment confirmed committed with no review to read shows the review as read, never a made-up one", async () => {
    // The ownership's epoch is 3 (the session); the review's own process epoch is 7: an
    // acknowledgement is compared in the review's domain only.
    const earlier = makeComment({ id: "IC_1", body: "earlier" });
    queryClient.setQueryData(reviewKey(fixtureRef), {
      ...emptyReview,
      conversation: [earlier],
      receipt: { committed: 1, queued: true },
      stamp: { epoch: 7, revision: 1 },
    });
    stubFetch((url, init) => {
      if (init?.method === "POST" && url.includes("/review/conversation")) {
        throw new TypeError("Failed to fetch");
      }
      if (url.includes("/review/ops/")) {
        return ok({
          status: "committed",
          receipt: { committed: 2, ack: { epoch: 7, revision: 2 } },
        });
      }
      if ((init?.method ?? "GET") === "GET" && url.split("?")[0]!.endsWith("/review")) {
        return failed(400, { error: "review unreadable" });
      }
      return undefined;
    });

    await expect(addConversationComment("hello")).resolves.toBe(true);

    // Posted, not saved locally: the earlier outbox answer says nothing of this write.
    expect(useUi.getState().toast?.message).toBe("Comment posted");
    // The review is the one read; the new comment shows over it until a read includes it.
    const cached = queryClient.getQueryData<ReviewPayload>(reviewKey(fixtureRef));
    expect(cached?.conversation.map((comment) => comment.body)).toEqual(["earlier"]);
    const shown = projectReview(queryClient, fixtureRef, cached!);
    expect(shown.conversation.map((comment) => comment.body)).toEqual(["earlier", "hello"]);
  });

  it("a comment the server queued, its answer lost, says it will sync and stays shown", async () => {
    // The ownership's epoch is 3; the review's process epoch is 7.
    queryClient.setQueryData(reviewKey(fixtureRef), {
      ...emptyReview,
      stamp: { epoch: 7, revision: 4 },
    });
    stubFetch((url, init) => {
      if (init?.method === "POST" && url.includes("/review/conversation")) {
        throw new TypeError("Failed to fetch");
      }
      if (url.includes("/review/ops/")) {
        return ok({
          status: "committed",
          receipt: { committed: 5, queued: true, ack: { epoch: 7, revision: 5 } },
        });
      }
      if ((init?.method ?? "GET") === "GET" && url.split("?")[0]!.endsWith("/review")) {
        return failed(400, { error: "review unreadable" });
      }
      return undefined;
    });

    await expect(addConversationComment("hello")).resolves.toBe(true);

    expect(useUi.getState().toast?.message).toBe(SAVED_OFFLINE_TOAST);
    const cached = queryClient.getQueryData<ReviewPayload>(reviewKey(fixtureRef));
    expect(projectReview(queryClient, fixtureRef, cached!).conversation.map((c) => c.body)).toEqual(
      ["hello"],
    );
    // A review whose merged outbox includes it shows it in its place, once.
    const merged: ReviewPayload = {
      ...emptyReview,
      conversation: [makeComment({ id: "local:1", body: "hello" })],
      stamp: { epoch: 7, revision: 4 },
      outboxStamp: { epoch: 7, revision: 5 },
    };
    expect(projectReview(queryClient, fixtureRef, merged).conversation.map((c) => c.body)).toEqual([
      "hello",
    ]);
  });

  it("a comment whose PR was reopened by another owner is offered again, not resent", async () => {
    const calls = stubFetch((url, init) =>
      init?.method === "POST" && url.includes("/review/comments")
        ? failed(409, { error: "moved", code: "owner_changed" })
        : undefined,
    );
    await addComment({ side: "RIGHT", line: 3, body: "hello" });

    expect(writesTo(calls, "/review/comments")).toHaveLength(1);
    expect(useUi.getState().toast?.message).toBe(REOPENED_TEXT);
    expect(useUi.getState().composer).toEqual(composerOnLine3);
  });

  it("a comment the change refused as stale is sent again three times with fresh ids, then kept with the stale text", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = stubFetch((url, init) =>
      init?.method === "POST" && url.includes("/review/comments")
        ? failed(503, { error: "stale", code: "change_stale", retryable: true })
        : undefined,
    );
    const posting = addComment({ side: "RIGHT", line: 3, body: "hello" });
    await vi.advanceTimersByTimeAsync(9_000);
    await posting;

    const posts = writesTo(calls, "/review/comments");
    expect(posts).toHaveLength(4);
    expect(
      new Set(posts.map(({ url }) => new URLSearchParams(url.split("?")[1]).get("op"))).size,
    ).toBe(4);
    expect(useUi.getState().toast?.message).toBe(CHANGE_STALE_TEXT);
    expect(useUi.getState().composer).toEqual(composerOnLine3);
  });

  it("a check the change refused as stale lands refused with Try again, which sends it anew", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        stamp: { epoch: 3, revision: 1 },
        headFiles: [makeFile("src/widget.ts", { reviewed: false })],
      }),
    );
    const calls = stubFetch((url, init) =>
      init?.method === "POST" && url.includes("/reviewed")
        ? failed(503, { error: "stale", code: "change_stale", retryable: true })
        : undefined,
    );
    const checking = setReviewed("src/widget.ts", true);
    await vi.advanceTimersByTimeAsync(9_000);
    await checking;

    expect(writesTo(calls, "/reviewed")).toHaveLength(4);
    const toast = useUi.getState().toast;
    expect(toast?.message).toBe(CHANGE_STALE_TEXT);
    expect(toast?.action?.label).toBe("Try again");

    toast?.action?.run();
    await vi.advanceTimersByTimeAsync(10);
    expect(writesTo(calls, "/reviewed")).toHaveLength(5);
  });

  it("a check whose PR was reopened by another owner is offered again with the comment's text, not resent", async () => {
    seedSession(
      queryClient,
      fixtureRef,
      makeSession({
        stamp: { epoch: 3, revision: 1 },
        headFiles: [makeFile("src/widget.ts", { reviewed: false })],
      }),
    );
    const calls = stubFetch((url, init) =>
      init?.method === "POST" && url.includes("/reviewed")
        ? failed(409, { error: "moved", code: "owner_changed" })
        : undefined,
    );
    await setReviewed("src/widget.ts", true);

    expect(writesTo(calls, "/reviewed")).toHaveLength(1);
    const toast = useUi.getState().toast;
    expect(toast?.message).toBe(REOPENED_TEXT);
    expect(toast?.action?.label).toBe("Send again");

    toast?.action?.run();
    await vi.waitFor(() => expect(writesTo(calls, "/reviewed")).toHaveLength(2));
  });

  it.each<[string, string, () => Promise<unknown>]>([
    ["file's", "/reviewed", () => setReviewed("src/widget.ts", true)],
    ["folder's", "/reviewed/bulk", () => bulkSetReviewed(["src/widget.ts"], true)],
    [
      "line's",
      "/marks/batch",
      () => batchSetMarks([{ path: "src/widget.ts", side: "RIGHT", start: 3, end: 3, on: true }]),
    ],
  ])(
    "a %s check sent again is of what was on screen, whatever a push or the whitespace toggle changed",
    async (_, tail, check) => {
      const headFiles = [makeFile("src/widget.ts", { reviewed: false })];
      const session = makeSession({ stamp: { epoch: 3, revision: 1 }, headFiles });
      seedSession(queryClient, fixtureRef, session);
      const calls = stubFetch((url, init) =>
        init?.method === "POST" && url.includes(tail)
          ? failed(409, { error: "moved", code: "owner_changed" })
          : undefined,
      );
      await check();
      const toast = useUi.getState().toast;
      expect(toast?.action?.label).toBe("Send again");

      seedSession(queryClient, fixtureRef, { ...session, base: "new-base", head: "pushed-sha" });
      useUi.setState({ hideWhitespace: !useUi.getState().hideWhitespace });
      toast?.action?.run();
      await vi.waitFor(() => expect(writesTo(calls, tail)).toHaveLength(2));
      const [first, again] = writesTo(calls, tail);
      expect(first?.body).toContain("head-sha");
      expect(again?.body).toBe(first?.body);
    },
  );
});

describe("a write to a PR with no epoch yet", () => {
  const cold: PrRefPayload = testRef(12, { locator: "L12" });

  beforeEach(() => {
    resetUi();
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => vi.unstubAllGlobals());

  it("opens the PR's session first, then sends once at its epoch", async () => {
    const calls = stubFetch((url) =>
      url.endsWith("/api/pr/L12/session")
        ? ok(makeSession({ stamp: { epoch: 6, revision: 2 } }))
        : undefined,
    );
    await discardOutbox(["e1"], cold);

    const opened = calls.findIndex(({ url }) => url.endsWith("/api/pr/L12/session"));
    const sent = calls.findIndex(({ url }) => url.includes("/api/pr/L12/outbox/discard"));
    expect(opened).toBeGreaterThanOrEqual(0);
    expect(sent).toBeGreaterThan(opened);
    expect(writesTo(calls, "/outbox/discard")).toHaveLength(1);
    expect(new URLSearchParams(calls[sent]!.url.split("?")[1]).get("epoch")).toBe("6");
  });

  it("sends nothing when the session cannot be opened", async () => {
    const calls = stubFetch((url) =>
      url.endsWith("/api/pr/L12/session")
        ? failed(409, { error: "open in another purr", code: "owned_elsewhere" })
        : undefined,
    );
    await discardOutbox(["e1"], cold);

    expect(writesTo(calls, "/outbox/discard")).toHaveLength(0);
    expect(useUi.getState().toast?.message).toMatch(/^Discard failed: open in another purr/);
  });
});
