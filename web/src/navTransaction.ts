// One owner per navigation command (spec §3.5): `n`/`p`, Back/Forward, the
// hunk button and every recorded jump each run as a transaction with its own
// token. A newer command cancels the older; everything a transaction leaves
// behind (its reveal and restore requests, its queued press, its one open
// request) is cleared by that transaction's token and no other's.

import type { Place } from "./lib/visitList.ts";
import { activePanelStop } from "./lib/panels.ts";
import { useUi } from "./store.ts";

export type NavKind = "step" | "history" | "jump";

/** How long a pane or section waits for a landing's row to mount (chunk mount, section expansion). */
export const LANDING_DEADLINE_MS = 3000;
export type NavOutcome = "landed" | "failed" | "cancelled";
export type AckOutcome = "ok" | "failed" | "cancelled";

/**
 * What a command asks a pane or section to show: a line, a file's start, a
 * review thread's row (wherever the pane places it), or a restored place.
 */
export type RequestKind = "line" | "file" | "thread" | "restore";

/**
 * How long a command waits for its request to be acknowledged; a deadline is
 * a failure. A liveness backstop only: the pane or section that carries a
 * request out answers within its own window (`LANDING_DEADLINE_MS`; the
 * reader place's restore window), and a restore's is the longer one.
 */
const DEADLINE_MS: Record<RequestKind, number> = {
  line: LANDING_DEADLINE_MS,
  file: LANDING_DEADLINE_MS,
  // Placing the thread (its line map, context rows) comes before the line's own landing window.
  thread: 2 * LANDING_DEADLINE_MS,
  restore: 4500,
};

export interface NavTx {
  readonly token: object;
  readonly kind: NavKind;
  /** Captured once, when the command began, before any of its UI changes. */
  readonly departure: Place | null;
  readonly record: boolean;
  readonly done: Promise<NavOutcome>;
}

interface TxState {
  tx: NavTx;
  settle: (outcome: NavOutcome) => void;
  queued: 1 | -1 | null;
  /** The one request the command is waiting on: answered by its `id`, and no other's. */
  request: {
    id: object;
    outcome: Promise<AckOutcome>;
    resolve: (outcome: AckOutcome) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null;
}

let current: TxState | null = null;
let mutating = 0;

/** Drops the store's reveal and restore requests that `matches` (by their owner or their id). */
const clearRequests = (matches: (request: { token: object; id: object }) => boolean): void => {
  const s = useUi.getState();
  const patch: Partial<Pick<typeof s, "revealRequest" | "restorePin" | "restoreIntent">> = {};
  if (s.revealRequest && matches(s.revealRequest)) patch.revealRequest = null;
  if (s.restorePin && matches(s.restorePin)) patch.restorePin = null;
  if (s.restoreIntent && matches(s.restoreIntent)) patch.restoreIntent = null;
  if (Object.keys(patch).length > 0) useUi.setState(patch);
};

/**
 * Settles the open request and drops the store fields that carry it: a
 * request the pane answered (or that failed) is done with, so nothing — a
 * restore's pin and intent, its pane's alignment — outlives it.
 */
const settleRequest = (state: TxState, outcome: AckOutcome): void => {
  if (!state.request) return;
  clearTimeout(state.request.timer);
  const { id, resolve } = state.request;
  state.request = null;
  clearRequests((request) => request.id === id);
  resolve(outcome);
};

const finish = (state: TxState, outcome: NavOutcome): void => {
  settleRequest(state, outcome === "cancelled" ? "cancelled" : "failed");
  state.queued = null;
  clearRequests((request) => request.token === state.tx.token);
  state.settle(outcome);
  if (current === state) current = null;
};

const startListeners = new Set<() => void>();

/** Calls `listener` as each command starts, of any kind, before it changes anything. */
export const onNavStart = (listener: () => void): (() => void) => {
  startListeners.add(listener);
  return () => {
    startListeners.delete(listener);
  };
};

/** Starts a command; any command still running is cancelled first, whatever its kind. */
export const beginNav = (
  kind: NavKind,
  options: { record: boolean; departure: Place | null },
): NavTx => {
  if (current) finish(current, "cancelled");
  let settle!: (outcome: NavOutcome) => void;
  const done = new Promise<NavOutcome>((resolve) => {
    settle = resolve;
  });
  const tx: NavTx = { token: {}, kind, departure: options.departure, record: options.record, done };
  current = { tx, settle, queued: null, request: null };
  for (const listener of startListeners) listener();
  return tx;
};

export const currentNav = (): NavTx | null => current?.tx ?? null;

export const isCurrent = (tx: NavTx): boolean => current?.tx === tx;

/** Settles `tx` if it is still the current command; an obsolete one is already settled. */
export const endNav = (tx: NavTx, outcome: NavOutcome): void => {
  if (current?.tx === tx) finish(current, outcome);
};

/**
 * An outside change of the reader's own (a gesture, a click, another view):
 * cancels the current command. The one way a command ends early; the view
 * subscription below and the pane's gestures both come through here.
 */
export const cancelNav = (): void => {
  if (current) finish(current, "cancelled");
};

/**
 * The reader chose what to look at. Where that changes nothing on screen (the file already open),
 * the view subscription below sees no change, and a command still on its way would take them off it.
 * Its cursor may name a target the pane never came to, so the next press starts from their place.
 */
export const readerChose = (): void => {
  if (!current) return;
  cancelNav();
  if (useUi.getState().navCursor !== null) useUi.setState({ navCursor: null });
};

/**
 * Opens `tx`'s one request of `kind`: its `id` goes on the store's reveal or
 * restore request, and the pane or section that carries it out answers with
 * `ackRequest(id, ok)`. Opened before the caller changes anything. A request
 * still open is settled as failed first; however a request settles, its store
 * fields go with it. A deadline is a failure, never a success.
 */
export const openRequest = (
  tx: NavTx,
  kind: RequestKind,
): { id: object; outcome: Promise<AckOutcome> } => {
  const id = {};
  const state = current;
  if (!state || state.tx !== tx) return { id, outcome: Promise.resolve("cancelled") };
  settleRequest(state, "failed");
  let resolve!: (outcome: AckOutcome) => void;
  const outcome = new Promise<AckOutcome>((r) => {
    resolve = r;
  });
  const timer = setTimeout(() => {
    if (state.request?.id === id) settleRequest(state, "failed");
  }, DEADLINE_MS[kind]);
  state.request = { id, outcome, resolve, timer };
  return { id, outcome };
};

/** Answers the request `id`, if it is still the one its command waits on. */
export const ackRequest = (id: object, ok: boolean): void => {
  const state = current;
  if (!state || state.request?.id !== id) return;
  settleRequest(state, ok ? "ok" : "failed");
};

/** Queues one press behind a running step; a second one, or one for another command, is refused. */
export const queueStep = (tx: NavTx, direction: 1 | -1): boolean => {
  if (current?.tx !== tx || tx.kind !== "step" || current.queued !== null) return false;
  current.queued = direction;
  return true;
};

/** Takes the queued press of a step that is still current; once. */
export const takeQueued = (tx: NavTx): 1 | -1 | null => {
  if (current?.tx !== tx) return null;
  const queued = current.queued;
  current.queued = null;
  return queued;
};

/**
 * Runs navigation's own UI changes: the view subscription below lets them
 * through, leaving the command that made them running.
 */
export const navMutate = <T>(fn: () => T): T => {
  mutating++;
  try {
    return fn();
  } finally {
    mutating--;
  }
};

/**
 * The reader's own changes to what is shown — a PR tab, the view, the panel,
 * the folder, the file, the filter, split/unified, whitespace, context —
 * cancel the running command. One subscription covers every setter (sidebar
 * clicks, `j`/`k`, the toolbar, scope rails); navigation's own changes run
 * inside `navMutate` and are let through. A PR tab is watched by its locator:
 * an opening tab taking its details is still the same tab.
 */
type Watched = readonly unknown[];
const watched = (s: ReturnType<typeof useUi.getState>): Watched => [
  s.pr?.locator,
  s.scope,
  s.panels.active,
  s.dir,
  activePanelStop(s.panels),
  s.path,
  s.filter,
  s.view,
  s.hideWhitespace,
  s.context,
  s.contextOverride,
  s.activeCommit,
];
let last: Watched = watched(useUi.getState());
useUi.subscribe((state) => {
  const next = watched(state);
  const changed = next.some((value, i) => value !== last[i]);
  last = next;
  if (!changed || mutating > 0) return;
  if (current) cancelNav();
  // The cursor names where navigation last landed; once the reader moves the
  // view themselves, the next press starts from their place instead.
  if (state.navCursor !== null) useUi.setState({ navCursor: null });
});

/** Test-only: forgets the current command. */
export const resetNav = (): void => {
  if (current) finish(current, "cancelled");
  current = null;
  mutating = 0;
};
