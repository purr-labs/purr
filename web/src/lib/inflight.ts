// The single-flight registry for state-changing actions.
//
// Every GitHub-backed mutation used to be an unguarded `void someAction(...)`
// behind a button with no pending feedback: a slow API meant the user saw
// nothing happen, clicked again, and the second request duplicated the first
// (two "Done" replies, two comments, two reactions). Disabling the BUTTON
// alone is racy — the same mutation can be issued by a double-click, by
// Enter-on-focus plus a click, or by a keyboard shortcut while the button is
// still enabled — so the guard lives at the ACTION layer instead: a mutation
// runs through `runExclusive`, keyed by action+target, and a duplicate issued
// while the first is still in flight gets the FIRST call's promise back rather
// than a second request.
//
// The UI reads the same keys (`useInflight`) to render the disabled/pending
// affordance, so "the button is disabled" and "a duplicate can't be issued"
// are two views of one fact rather than two mechanisms that can disagree.

import { create } from "zustand";
import type { ReactionContent, Side } from "@purr/api-types";

import type { PrTab } from "./prRef.ts";
/**
 * The live map of in-flight mutation keys → the promise of the run that owns
 * the key. Module level (not per-component, not part of the per-PR UI
 * snapshot): a mutation stays in flight across tab switches, panel unmounts
 * and re-renders, which is exactly the window a duplicate click lands in.
 */
const running = new Map<string, Promise<unknown>>();

interface InflightState {
  /** A snapshot of `running`'s keys — replaced (never mutated) so subscribers see a change. */
  readonly keys: ReadonlySet<string>;
}

/**
 * The subscribe/snapshot half of the registry, as a zustand store (the house
 * pattern for shared UI state — see `store.ts`) so a component that renders a
 * pending state re-renders when its key enters or leaves flight.
 */
const useInflightStore = create<InflightState>(() => ({ keys: new Set<string>() }));

const publish = (): void => useInflightStore.setState({ keys: new Set(running.keys()) });

/** Whether `key`'s mutation is running right now — for non-React callers. */
export const isInflight = (key: string): boolean => running.has(key);

/** Every in-flight key, for non-React callers (the hook below is the React half). */
export const inflightKeys = (): ReadonlySet<string> => new Set(running.keys());

/**
 * Runs `fn` unless an identically keyed mutation is already in flight, in
 * which case the in-flight promise is returned and `fn` is never called — so
 * the duplicate resolves with the same outcome as the click that won, and no
 * second request is issued.
 *
 * `fn` is invoked inside the async wrapper so that a SYNCHRONOUS throw becomes
 * a rejection of the same shape a failed request has; either way the key is
 * cleared on settle (`finally`), before any awaiting continuation resumes — a
 * continuation is free to start the next keyed mutation (the inbox's
 * reply-then-resolve does exactly that).
 *
 * Keys must be action+target specific so two different threads (files, PRs…)
 * stay independently actionable; the builders below are the only sanctioned
 * shapes. Never call `runExclusive` with key K from inside a run that already
 * holds K: the inner call would await the outer's own promise. Guard at ONE
 * level per key — the exported action — and let it call unguarded internals.
 */
export const runExclusive = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  // oxlint-disable-next-line no-unsafe-type-assertion -- the promise stored under a key was produced by the call that owns that key, so its value type IS this call's T; a heterogeneous key→promise map cannot express that
  const existing = running.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  return runQueued(key, fn);
};

const queues = new Map<string, Promise<unknown>>();
const queueCounts = new Map<string, number>();

/** How many `runQueued` / `runExclusive` calls under `key` are running or waiting their turn — 0 when idle. */
export const queuedCount = (key: string): number => queueCounts.get(key) ?? 0;

/**
 * Runs `fn` in a sequential FIFO queue per `key`. Unlike `runExclusive`,
 * subsequent calls are not dropped; they wait in line (including behind an
 * active `runExclusive` call on the same `key`, such as an immediate Undo
 * chained behind an in-flight resolve) and execute in order. `key` stays
 * in-flight continuously until the tail settles, clearing before awaiting
 * continuations resume.
 */
export const runQueued = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const currentCount = (queueCounts.get(key) ?? 0) + 1;
  queueCounts.set(key, currentCount);

  let resolveRun!: (value: T) => void;
  let rejectRun!: (reason: unknown) => void;
  const resultPromise = new Promise<T>((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });

  const onComplete = (): void => {
    const remaining = (queueCounts.get(key) ?? 1) - 1;
    if (remaining <= 0) {
      queueCounts.delete(key);
      queues.delete(key);
      running.delete(key);
      publish();
    } else {
      queueCounts.set(key, remaining);
    }
  };

  const prev = queues.get(key);
  let next: Promise<unknown>;

  if (!prev) {
    running.set(key, resultPromise);
    publish();
    next = (async () => {
      try {
        const val = await fn();
        onComplete();
        resolveRun(val);
      } catch (err) {
        onComplete();
        rejectRun(err);
      }
    })();
  } else {
    next = prev
      .catch(() => {})
      .then(async () => {
        running.set(key, resultPromise);
        try {
          const val = await fn();
          onComplete();
          resolveRun(val);
        } catch (err) {
          onComplete();
          rejectRun(err);
        }
      });
  }

  queues.set(key, next);
  return resultPromise;
};

/** The latest call queued under each key by `runExclusiveFor`, with what it sends. */
const latestFor = new Map<string, { payload: string; promise: Promise<unknown> }>();

/**
 * `runExclusive` for a write whose duplicate is the same write only when it sends the same
 * thing as the same writer (`payload`, both of them): it shares the promise of the latest call
 * under `key` only when that call's `payload` is this one's. A call that sends something else (a
 * changed body, the same body as another identity) queues behind it (`runQueued`) and is sent
 * on its own.
 */
export const runExclusiveFor = <T>(
  key: string,
  payload: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const latest = latestFor.get(key);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the promise kept for `key` and `payload` was produced by the call that sends exactly that, so its value type IS this call's T
  if (latest?.payload === payload) return latest.promise as Promise<T>;
  const promise = runQueued(key, fn);
  const entry = { payload, promise };
  latestFor.set(key, entry);
  const forget = (): void => {
    if (latestFor.get(key) === entry) latestFor.delete(key);
  };
  promise.then(forget, forget);
  return promise;
};

/**
 * Whether `key` is in flight, re-rendering when that changes. `null` (no key
 * yet — e.g. a per-PR key with no PR open) is never in flight, so callers
 * don't need a conditional hook.
 */
export const useInflight = (key: string | null): boolean =>
  useInflightStore((state) => (key === null ? false : state.keys.has(key)));

/**
 * The imperative half of the same subscription — for non-React observers (and
 * the registry's own tests). The listener sees the new key set on every
 * change; unsubscribe with the returned function.
 */
export const subscribeInflight = (listener: (keys: ReadonlySet<string>) => void): (() => void) =>
  useInflightStore.subscribe((state) => listener(state.keys));

/**
 * Every in-flight key at once — for list rows that can't call `useInflight`
 * per item (a `.map` over files would make the hook count vary between
 * renders). Prefer `useInflight` anywhere the key is known up front.
 */
export const useInflightKeys = (): ReadonlySet<string> => useInflightStore((state) => state.keys);

/** Drops all registry state — test isolation only (see `resetUi`). */
export const resetInflight = (): void => {
  running.clear();
  queues.clear();
  queueCounts.clear();
  latestFor.clear();
  publish();
};

/**
 * Resolves once every mutation whose key `match`es, in flight when called,
 * has settled (either way) — for an action that must act after them. Undo
 * reverts the newest review write, so it waits for the ones still landing.
 * A queue is waited for to its tail: the calls waiting their turn are in
 * flight too.
 */
export const whenSettled = async (match: (key: string) => boolean): Promise<void> => {
  const pending = [...running, ...queues]
    .filter(([key]) => match(key))
    .map(([, promise]) => promise.catch(() => undefined));
  await Promise.all(pending);
};

/* ------------------------------------------------------------------- keys */

/**
 * A thread's reply gesture — shared by the diff view's reply box and ALL
 * THREE of the inbox's reply buttons (Reply, Reply & resolve, Done), which
 * are the same mutation against the same thread: one reply to a thread may be
 * in flight at a time, whichever surface issued it.
 */
export const replyKey = (threadId: string): string => `reply:${threadId}`;

/**
 * Resolve AND unresolve of one thread share a key: they're the two directions
 * of one toggle, and a rapid resolve-then-unresolve would otherwise race to
 * decide the thread's final state. Thread ids are GitHub node ids — globally
 * unique — so no PR ref is needed.
 */
export const resolveKey = (threadId: string): string => `resolve:${threadId}`;

/** One emoji on one comment: other emojis on the same comment stay clickable. */
export const reactionKey = (subjectId: string, content: ReactionContent): string =>
  `react:${subjectId}:${content}`;

/** Editing one comment (review or conversation — node ids don't collide). */
export const editCommentKey = (id: string): string => `editComment:${id}`;

/** Deleting one comment (review or conversation). */
export const deleteCommentKey = (id: string): string => `deleteComment:${id}`;

/**
 * A new review comment at one anchor. Path+side+line is only unique WITHIN a
 * PR, so the PR ref is part of the key (the house origin-PR-keyed pattern) —
 * the same anchor in two open tabs is two independent mutations.
 */
export const commentKey = (ref: PrTab, path: string, side: Side, line: number): string =>
  `comment:${ref.locator}:${path}:${side}:${line}`;

/**
 * A whole-file (`subjectType: FILE`) comment on one path. The `:file` tail is
 * what separates it from a line comment's key on the same path, which carries a
 * side (`LEFT`/`RIGHT`) and a line number in those positions instead. Not a
 * proof of uniqueness — a path literally ending in `/x:file`, with the matching
 * side and line, would produce the same string; no such path exists in a real
 * diff, and the cost of a collision is one dropped duplicate click, not a wrong
 * write.
 */
export const fileCommentKey = (ref: PrTab, path: string): string =>
  `comment:${ref.locator}:${path}:file`;

/** A new conversation (issue) comment — at most one per PR at a time. */
export const conversationCommentKey = (ref: PrTab): string => `conversationComment:${ref.locator}`;

export const reviewBodyKey = (ref: PrTab): string => `reviewBody:${ref.locator}`;

export const submitKey = (ref: PrTab): string => `submit:${ref.locator}`;

export const discardKey = (ref: PrTab): string => `discard:${ref.locator}`;

/** Any review write in one PR — file check, bulk check, single line, hunk, or batch write. */
export const marksWriteKey = (ref: PrTab): string => `marksWrite:${ref.locator}`;
export const reviewWriteKey = marksWriteKey;

/**
 * Whether a key is one of `ref`'s review writes — the writes an Undo must wait for (spec §7.2).
 */
export const isReviewWriteOf = (ref: PrTab): ((key: string) => boolean) => {
  const marks = marksWriteKey(ref);
  return (key) => key === marks;
};

/** One PR's Undo presses, queued: each goes one step further back. */
export const undoKey = (ref: PrTab): string => `undo:${ref.locator}`;

/** Renaming or deleting one purr-local note (ids are purr-local and unique). */
export const noteKey = (id: string): string => `note:${id}`;

/** Creating a note at one line of one PR's active file. */
export const createNoteKey = (ref: PrTab, side: Side, line: number): string =>
  `createNote:${ref.locator}:${side}:${line}`;

/**
 * Re-requesting a review from one login on one PR. PR-scoped, not login-scoped:
 * the same person can be a reviewer on several open PRs at once, and asking them
 * again on PR #7 must not make the chip inert on PR #8.
 */
export const reviewerKey = (ref: PrTab, login: string): string =>
  `reviewer:${ref.locator}:${login}`;

/**
 * Adding a NEW reviewer, or removing one's still-pending request, for one
 * login on one PR — both directions share the key, same reasoning as
 * `resolveKey`'s resolve/unresolve: GitHub's own state machine makes them
 * mutually exclusive per login at any moment (you can't add someone already
 * pending, and can't remove someone who isn't), so there is never a
 * legitimate case for both to be in flight for the same login at once.
 * Distinct from `reviewerKey` above (re-requesting a review from someone who
 * already reviewed) — that is a third, equally exclusive state.
 */
export const reviewerAddKey = (ref: PrTab, login: string): string =>
  `reviewer-add:${ref.locator}:${login}`;

/** Assigning or unassigning one login on one PR — both directions share the
 * key, same reasoning as `reviewerAddKey` above. */
export const assigneeKey = (ref: PrTab, login: string): string =>
  `assignee:${ref.locator}:${login}`;

/**
 * Merging one PR. One key for the whole box, deliberately NOT per method: the
 * three methods are three ways to perform the same, once-only action, and two
 * merges of one PR racing is not a case that should be representable at all.
 *
 * This is the single-flight that makes a double-click on Confirm harmless (§3.2):
 * the second click rides the first promise and issues nothing. The Confirm button
 * reads the same key through `useInflight` for its "Merging…" state, so "the
 * button is busy" and "a duplicate cannot be issued" are one fact.
 */
export const mergeKey = (ref: PrTab): string => `merge:${ref.locator}`;

/**
 * Enabling or disabling auto-merge on one PR.
 */
export const autoMergeKey = (ref: PrTab): string => `autoMerge:${ref.locator}`;

/** Removing the PR from its merge queue (async-merge spec §4.7): a cancellation with its own key. */
export const dequeueKey = (ref: PrTab): string => `dequeue:${ref.locator}`;

/** Bringing the branch up to date from base via merge or rebase (update-branch design §4). */
export const updateBranchKey = (ref: PrTab): string => `updateBranch:${ref.locator}`;

/** Rebasing the unmerged stack layers onto their bases (rebase-stack design §5). */
export const rebaseStackKey = (ref: PrTab): string => `rebaseStack:${ref.locator}`;

/**
 * Deleting the head branch after a merge — its own key, not `mergeKey`'s. The
 * post-merge **Delete branch** button can be clicked while nothing else is in
 * flight, and a merge that requested deletion inline performs it inside the
 * merge's own key rather than through this one, so the two never contend.
 */
export const deleteBranchKey = (ref: PrTab): string => `deleteBranch:${ref.locator}`;

export const refreshKey = (ref: PrTab): string => `refresh:${ref.locator}`;

/**
 * Retrying one PR's failed thread-placement lookups (the unplaced block's
 * "Retry"). Not a write — the one read gesture in this registry — but the
 * duplicate it prevents is the same shape: the button sits in a live region
 * that re-renders as the refetch lands, so a double-click (or Enter plus a
 * click) would otherwise issue a second round of requests. PR-scoped: two open
 * tabs retry independently, and every pane of one PR shares the one gesture.
 */
export const placementRetryKey = (ref: PrTab): string => `placementRetry:${ref.locator}`;

/** Opening a PR from free text — keyed by the text, so two different refs can race. */
export const openPrKey = (text: string): string => `openPr:${text}`;

export const authGhKey = "auth:gh";
export const authKeychainRetryKey = "auth:keychain-retry";
export const authDeviceStartKey = "auth:device-start";
export const authDeviceCancelKey = "auth:device-cancel";
export const authTokenKey = "auth:token";
export const authSignOutKey = "auth:sign-out";
export const authIdentityKey = (op: "activate" | "remove", identityKey: string): string =>
  `auth:identity:${op}:${identityKey}`;
