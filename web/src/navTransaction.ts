// One owner per navigation command (spec §3.5): `n`/`p`, Back/Forward, the
// hunk button and every recorded jump each run as a transaction with its own
// token. A newer command cancels the older; everything a transaction leaves
// behind (its reveal and restore requests, its queued press, its pending
// acknowledgements) is cleared by that transaction's token and no other's.
// See docs/superpowers/specs/2026-10-05-review-navigation-design.md.

import type { Place } from "./lib/visitList.ts";
import { useUi } from "./store.ts";

export type NavKind = "step" | "history" | "jump";

/** How long a landing may take before it counts as failed (chunk mount, section expansion). */
export const LANDING_DEADLINE_MS = 3000;
export type NavOutcome = "landed" | "failed" | "cancelled";
export type AckOutcome = "ok" | "failed" | "cancelled";

/** What a landing claims to have done: shown `target` ("SIDE:n", "FILE" or "RESTORE") in `path`, in `panelId`. */
export interface AckWhat {
  panelId: string;
  path: string;
  target: string;
}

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
  ack: {
    what: AckWhat;
    resolve: (outcome: AckOutcome) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null;
}

let current: TxState | null = null;
let mutating = 0;

const clearRequests = (token: object): void => {
  const s = useUi.getState();
  const patch: Partial<Pick<typeof s, "revealRequest" | "restorePin" | "restoreIntent">> = {};
  if (s.revealRequest?.token === token) patch.revealRequest = null;
  if (s.restorePin?.token === token) patch.restorePin = null;
  if (s.restoreIntent?.token === token) patch.restoreIntent = null;
  if (Object.keys(patch).length > 0) useUi.setState(patch);
};

const settleAck = (state: TxState, outcome: AckOutcome): void => {
  if (!state.ack) return;
  clearTimeout(state.ack.timer);
  const { resolve } = state.ack;
  state.ack = null;
  resolve(outcome);
};

const finish = (state: TxState, outcome: NavOutcome): void => {
  settleAck(state, outcome === "cancelled" ? "cancelled" : "failed");
  state.queued = null;
  clearRequests(state.tx.token);
  state.settle(outcome);
  if (current === state) current = null;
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
  current = { tx, settle, queued: null, ack: null };
  return tx;
};

export const currentNav = (): NavTx | null => current?.tx ?? null;

export const isCurrent = (tx: NavTx): boolean => current?.tx === tx;

/** Settles `tx` if it is still the current command; an obsolete one is already settled. */
export const endNav = (tx: NavTx, outcome: NavOutcome): void => {
  if (current?.tx === tx) finish(current, outcome);
};

/** An outside change of the reader's own (a gesture, a click, another view): cancels the current command. */
export const cancelNav = (_reason: string): void => {
  if (current) finish(current, "cancelled");
};

/**
 * Waits for the pane or section that carries out `what` to acknowledge it.
 * Registered before the caller changes anything; a deadline is a failure,
 * never a success.
 */
export const expectAck = (tx: NavTx, what: AckWhat, deadlineMs: number): Promise<AckOutcome> => {
  const state = current;
  if (!state || state.tx !== tx) return Promise.resolve("cancelled");
  settleAck(state, "failed");
  return new Promise<AckOutcome>((resolve) => {
    const timer = setTimeout(() => {
      if (state.ack?.resolve === resolve) settleAck(state, "failed");
    }, deadlineMs);
    state.ack = { what, resolve, timer };
  });
};

/** Whether `tx` is waiting on an acknowledgement right now. */
export const hasPendingAck = (tx: NavTx): boolean => current?.tx === tx && current.ack !== null;

/** The pending acknowledgement of the command owning `token`, if it is for `what`. */
export const ack = (token: object, what: AckWhat, ok: boolean): void => {
  const state = current;
  if (!state || state.tx.token !== token || !state.ack) return;
  const want = state.ack.what;
  if (want.panelId !== what.panelId || want.path !== what.path || want.target !== what.target)
    return;
  settleAck(state, ok ? "ok" : "failed");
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
 * Runs navigation's own UI changes: the cancellation points (scope switches,
 * panel moves, filter and view changes) see `navMutating()` and leave the
 * command that made them running.
 */
export const navMutate = <T>(fn: () => T): T => {
  mutating++;
  try {
    return fn();
  } finally {
    mutating--;
  }
};

export const navMutating = (): boolean => mutating > 0;

/** An outside change cancels the current command, unless navigation itself is making it. */
export const cancelUnlessNavigating = (reason: string): void => {
  if (!navMutating()) cancelNav(reason);
};

/**
 * The reader's own changes to what is shown — a PR tab, the view, the panel,
 * the folder, the file, the filter, split/unified, whitespace, context —
 * cancel the running command. One subscription covers every setter (sidebar
 * clicks, `j`/`k`, the toolbar, scope rails); navigation's own changes run
 * inside `navMutate` and are let through.
 */
type Watched = readonly unknown[];
const watched = (s: ReturnType<typeof useUi.getState>): Watched => [
  s.pr,
  s.scope,
  s.panels.active,
  s.dir,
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
  if (!changed || navMutating()) return;
  if (current) cancelNav("view changed");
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
