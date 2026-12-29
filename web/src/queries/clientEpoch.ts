// Monotonic account-reset epochs for fencing in-flight local git/snapshot reads
// (diff, highlight), session reads, and mutation lifetimes across an account
// reset, because local git query keys and externally seeded bulk responses do
// not carry the account revision. Tab close is fenced by query/mutation removal
// and query identity, not by these epochs.
//
// A PR's tab may act as another identity than the active one (spec §7), so a
// PR-scoped consumer reads its PR's own counter: a global account change moves
// only the counters of the PRs the default account serves, and a PR's own
// reset (`resetPr`) moves only its own. Each server has a counter for what is
// read of it outside any PR. Counters are never dropped, so none ever repeats
// a value a read already captured.
import { revisionOfPr } from "../api.ts";
import { globalReadHost, type ReadScope } from "../lib/prRef.ts";
import { defaultRevisionOf } from "../lib/hostRevisions.ts";

const hostEpochs = new Map<string, number>();
const prEpochs = new Map<string, number>();

/** The counter for what is read of `host` outside any PR. */
export const getHostEpoch = (host: string): number => hostEpochs.get(host) ?? 1;

export const bumpHostEpoch = (host: string): number => {
  const next = getHostEpoch(host) + 1;
  hostEpochs.set(host, next);
  return next;
};

/** One PR's own counter. */
export const getClientEpoch = (pr: string): number => prEpochs.get(pr) ?? 0;

export const bumpClientEpoch = (pr: string): number => {
  const next = getClientEpoch(pr) + 1;
  prEpochs.set(pr, next);
  return next;
};

const captureFence = (
  epochNow: () => number,
  revisionNow: () => string | null,
): (() => boolean) => {
  const epoch = epochNow();
  const revision = revisionNow();
  return () => epochNow() === epoch && revisionNow() === revision;
};

/**
 * Captures the reset epoch and the revision an answer about `pr` goes under;
 * the returned check says whether both still hold when the answer lands. A PR
 * served by another identity keeps its answers across a global account change.
 */
export const captureAccountFence = (pr: string): (() => boolean) =>
  captureFence(
    () => getClientEpoch(pr),
    () => revisionOfPr(pr),
  );

/** `captureAccountFence` for what is read under `scope`: a server's own when it names no PR. */
export const captureScopeFence = (scope: ReadScope): (() => boolean) => {
  if (scope.kind === "pr") return captureAccountFence(scope.pr.locator);
  const host = globalReadHost(scope);
  return captureFence(
    () => getHostEpoch(host),
    () => defaultRevisionOf(host),
  );
};
