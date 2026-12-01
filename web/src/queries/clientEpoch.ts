// Monotonic account-reset epochs for fencing in-flight local git/snapshot reads
// (diff, highlight), session reads, and mutation lifetimes across an account
// reset, because local git query keys and externally seeded bulk responses do
// not carry the account revision. Tab close is fenced by query/mutation removal
// and query identity, not by these epochs.
//
// A PR's tab may act as another identity than the active one (spec §7), so a
// PR-scoped consumer reads its PR's own counter: a global account change moves
// only the counters of the PRs the default account serves, and a PR's own
// reset (`resetPr`) moves only its own. Counters are never dropped, so a PR's
// counter never repeats a value a read already captured.
import { getAccountRevision, revisionOfPr } from "../api.ts";

let globalEpoch = 1;
const prEpochs = new Map<string, number>();

/** With a PR: that PR's own counter. Without: the counter for non-PR consumers only. */
export const getClientEpoch = (pr?: string): number =>
  pr === undefined ? globalEpoch : (prEpochs.get(pr) ?? 0);

/** With a PR: bumps that PR's counter only. Without: bumps the non-PR counter only. */
export const bumpClientEpoch = (pr?: string): number => {
  if (pr === undefined) {
    globalEpoch += 1;
    return globalEpoch;
  }
  const next = (prEpochs.get(pr) ?? 0) + 1;
  prEpochs.set(pr, next);
  return next;
};

const revisionOf = (pr?: string): string | null =>
  pr === undefined ? getAccountRevision() : revisionOfPr(pr);

/**
 * Captures the reset epoch and the revision an answer about `pr` goes under
 * (the global ones for a non-PR read); the returned check says whether both
 * still hold when the answer lands. A PR served by another identity keeps
 * its answers across a global account change.
 */
export const captureAccountFence = (pr?: string): (() => boolean) => {
  const epoch = getClientEpoch(pr);
  const revision = revisionOf(pr);
  return () => getClientEpoch(pr) === epoch && revisionOf(pr) === revision;
};

export const getEpoch = getClientEpoch;
export const bumpEpoch = bumpClientEpoch;
