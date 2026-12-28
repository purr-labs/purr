// Re-resolving a session's scopes once its clone's history is complete, or
// once a scope is due again. The state here is keyed by session and by
// account, both of which belong to one host, so engines can't meet in it.

import { isDeepStrictEqual } from "node:util";
import { formatScope, type Scope } from "@purr/scope";
import type { Account } from "./account/account.ts";
import type { PurrEventPayloadMap } from "./events.ts";
import * as git from "./git.ts";
import { advanceHistoryGeneration } from "./historyGeneration.ts";
import { publishOn } from "./ledger.ts";
import * as review from "./review.ts";
import type { GitHubSession } from "./review.ts";
import { splitOwnerRepo } from "./routeReads.ts";
import {
  createScopeDeps,
  dueScopes,
  ensureScope,
  hasProvisionalScopes,
  isSettledScope,
  reresolveScopes,
  resolutionOf,
  resolvedScope,
  settleProvisionalAs,
  type ResolvedScope,
  type ScopeDeps,
} from "./scopeResolver.ts";

/** The event that tells clients a since scope's baseline moved (design 2026-09-24 §5). */
const scopeChangedEvent = (
  session: GitHubSession,
  resolved: ResolvedScope,
): PurrEventPayloadMap["scope-baseline-changed"] => {
  const { owner, name } = splitOwnerRepo(session.repo);
  return {
    owner,
    repo: name,
    number: session.pr.number,
    scope: formatScope(resolved.scope),
    from: resolved.left,
    resolution: resolutionOf(resolved),
  };
};

/**
 * Reconciles run one at a time per session (design 2026-09-29 §2): every
 * request and the history-completion callback await it, so a completed
 * history is re-resolved once and each move is published once. They are
 * chained, not shared, so a reconcile that started before history completed
 * can't stand in for one that needs to re-resolve.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: per-account reconcile epochs
const reconcileAccountEpochs = new WeakMap<Account, number>();
// oxlint-disable-next-line purr/no-adhoc-state -- controller: in-flight session reconciliations
const reconciles = new WeakMap<GitHubSession, Promise<boolean>>();
// oxlint-disable-next-line purr/no-adhoc-state -- controller: sessions whose completed history was taken up
const historyCompletedSessions = new WeakSet<GitHubSession>();

const accountReconcileEpoch = (acct: Account | undefined): number =>
  acct ? (reconcileAccountEpochs.get(acct) ?? 0) : 0;

/**
 * One identity's reconciles in flight are abandoned; the next request
 * reconciles again. Only `account`'s epoch and its own `sessions` are reset,
 * so another identity's reconciles and history-completed flags stay intact.
 */
export const resetReconciles = ({
  account,
  sessions,
}: {
  account: Account;
  sessions: readonly GitHubSession[];
}): void => {
  reconcileAccountEpochs.set(account, accountReconcileEpoch(account) + 1);
  for (const session of sessions) {
    reconciles.delete(session);
    historyCompletedSessions.delete(session);
  }
};

/** Resolves true when a scope's baseline moved, so the caller drops the
 * session's served views (the commit rows carry merge-commit baselines). */
export const reconcileScopes = (
  session: GitHubSession,
  historyComplete: (dir: string) => boolean | Promise<boolean>,
  publish: (event: PurrEventPayloadMap["scope-baseline-changed"]) => void,
  deps?: ScopeDeps,
): Promise<boolean> => {
  const effectiveScopeDeps =
    deps ??
    session.deps?.scopeDeps ??
    createScopeDeps({
      account: session.account,
      scope: review.sessionScopeOf(session),
      connectivity: session.deps?.connectivity,
    });
  const acctEpoch = accountReconcileEpoch(effectiveScopeDeps.account);
  const previous = reconciles.get(session) ?? Promise.resolve(false);
  const next = previous
    .catch(() => false)
    .then(() => reconcileOnce(session, historyComplete, publish, effectiveScopeDeps, acctEpoch));
  reconciles.set(session, next);
  const clear = (): void => {
    if (reconciles.get(session) === next) reconciles.delete(session);
  };
  next.then(clear, clear);
  return next;
};

const reconcileOnce = async (
  session: GitHubSession,
  historyComplete: (dir: string) => boolean | Promise<boolean>,
  publish: (event: PurrEventPayloadMap["scope-baseline-changed"]) => void,
  deps: ScopeDeps,
  acctEpoch: number,
): Promise<boolean> => {
  const gen = deps.account?.generation();
  const stillCurrent = () =>
    acctEpoch === accountReconcileEpoch(deps.account) &&
    (gen === undefined || deps.account?.generation() === gen);

  if (!stillCurrent()) return false;

  if (
    session.dir &&
    !historyCompletedSessions.has(session) &&
    (await historyComplete(session.dir))
  ) {
    if (stillCurrent()) {
      historyCompletedSessions.add(session);
      await publishOn(
        session,
        () => {
          advanceHistoryGeneration(session);
        },
        { stillCurrent },
      );
    }
  }

  if (!stillCurrent()) return false;

  let moved: ResolvedScope[] = [];
  if (hasProvisionalScopes(session) && (await historyComplete(session.dir))) {
    try {
      moved = await reresolveScopes(session, (r) => r.reason === "shallow", deps);
    } catch (error) {
      if (error instanceof git.RepoMissingError) throw error;
      console.error(
        `purr: re-resolving after history completed failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      moved = await settleProvisionalAs(session, "git", deps);
    }
    if (moved.length > 0) await review.invalidateCommitShapes(session, { stillCurrent });
    if (stillCurrent()) {
      for (const resolved of moved) publish(scopeChangedEvent(session, resolved));
    }
  }

  if (!stillCurrent()) return false;

  for (const scope of dueScopes(session, deps)) {
    if (!stillCurrent()) break;
    const before = await resolvedScope(session, scope);
    const after = await ensureScope(session, scope, deps);
    if (resolutionOf(after) !== resolutionOf(before)) {
      moved.push(after);
      if (stillCurrent()) publish(scopeChangedEvent(session, after));
    }
  }

  if (!stillCurrent()) return false;

  const last = session.lastReview;
  if (!last) return moved.length > 0;
  const since: Scope = { kind: "since", oid: last.reviewedOid };
  const cached = isSettledScope(session, since, deps);
  const refreshed = moved.some((r) => formatScope(r.scope) === formatScope(since));
  if (cached && !refreshed) return moved.length > 0;
  const rebuilt = await review.lastReviewPayloadFor(
    session,
    review.viewerReviewOf(last),
    last.baseChanged,
    deps,
  );
  if (!isDeepStrictEqual(rebuilt, session.lastReview) && stillCurrent()) {
    await publishOn(
      session,
      () => {
        session.lastReview = rebuilt;
      },
      { stillCurrent },
    );
  }
  const changed =
    rebuilt.baseline !== last.baseline || rebuilt.baselineReason !== last.baselineReason;
  if (changed && !refreshed && stillCurrent()) {
    const resolved = await resolvedScope(session, since, deps);
    if (stillCurrent()) {
      publish(scopeChangedEvent(session, resolved));
    }
  }
  return moved.length > 0;
};

export const resolveShallowScopes = async (
  sessions: readonly GitHubSession[],
  dir: string,
  publish: (event: PurrEventPayloadMap["scope-baseline-changed"]) => void,
  onMoved: (session: GitHubSession) => void = () => {},
  depsOf?: (session: GitHubSession) => ScopeDeps,
): Promise<void> => {
  for (const session of sessions) {
    if (session.dir !== dir) continue;
    if (await reconcileScopes(session, () => true, publish, depsOf?.(session))) onMoved(session);
  }
};
