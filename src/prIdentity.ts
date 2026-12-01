// The `GET /api/prs/identity` view over the poller's identity records and identity tier
// (docs/superpowers/specs/2026-10-20-cache-discipline-design.md §5.3).
//
// Answers from atomic identity records kept by the poller, asking the identity tier
// for never-observed open PRs that have none (batched up to 50 refs per call).
// Per PR it returns the identity, observedAt, and inaccessible: true where applicable;
// for the batch it returns nextAttemptAt (ISO time, the earliest next attempt among
// requested PRs; null while every requested PR is skipped or when every deadline is null).
// Saved titles remain the floor for PRs never observed.

import type {
  PrIdentitiesPayload,
  PrIdentity,
  PrRefPayload,
  RemoteSearchState,
  RemoteSearchStatus,
} from "@purr/api-types";

import type { Poller } from "./poller.ts";
import { stackDiffers, toStackSummary } from "./poller/events.ts";

export interface PrIdentityDeps {
  poller: Poller;
  saved: (ref: PrRefPayload) => PrIdentity | null;
  /** `ref` is skipped: no account serves it, or its own serving account is signed out. */
  skips: (ref: PrRefPayload) => boolean;
}

export type PrIdentityProvider = (refs: PrRefPayload[]) => Promise<PrIdentitiesPayload>;

/** `owner/repo#number`, the key the route was given and the key the payload answers with. */
const identityKey = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner}/${repo}#${number}`.toLowerCase();

/** Deduplicates `refs` preserving request order. */
const dedupe = (refs: readonly PrRefPayload[]): PrRefPayload[] => {
  const byKey = new Map<string, PrRefPayload>();
  for (const ref of refs) byKey.set(identityKey(ref), ref);
  return [...byKey.values()];
};

/**
 * True when the status tier observed a newer stack header than the cached
 * identity record (e.g. an open PR was added to or removed from a stack, or
 * its layer position/size changed). Used so `GET /api/prs/identity` fetches a
 * fresh full `PrStack` (including `layers`) instead of serving the stale record.
 */
const statusStackDiverged = (poller: Poller, ref: PrRefPayload): boolean => {
  const identityRec = poller.identityRecord(ref);
  if (identityRec === null || "inaccessible" in identityRec.value) return false;
  const statusRec = poller.statusRecord(ref);
  if (statusRec === null || statusRec.seq <= identityRec.seq) return false;
  const statusStack = toStackSummary(statusRec.value.stack);
  if (statusStack === undefined) return false;
  const identityStack = toStackSummary(identityRec.value.stack) ?? null;
  return stackDiffers(identityStack, statusStack);
};

export const createPrIdentityProvider = ({
  poller,
  saved,
  skips,
}: PrIdentityDeps): PrIdentityProvider => {
  const savedFallbacks = (refs: readonly PrRefPayload[]): Record<string, PrIdentity> => {
    const identities: Record<string, PrIdentity> = {};
    for (const ref of refs) {
      const fallback = saved(ref);
      if (fallback) identities[identityKey(ref)] = fallback;
    }
    return identities;
  };

  return async (refs: PrRefPayload[]): Promise<PrIdentitiesPayload> => {
    const requested = dedupe(refs);
    if (requested.length === 0) {
      return { identities: {}, remote: { status: "ok", remaining: null } };
    }

    // Held only when no requested PR can be read: one PR's identity signed out (the default's,
    // say) never holds another identity's PRs.
    if (requested.every(skips)) {
      return {
        identities: savedFallbacks(requested),
        remote: { status: "error", remaining: null },
        nextAttemptAt: null,
      };
    }

    // Step 1: synchronously ensure never-observed PRs (respecting backoff and joining in-flight),
    // and force-refresh PRs whose identity was explicitly invalidated (e.g. POST /refresh)
    // or whose status tier observed a newer stack membership than the cached identity record.
    const unobserved: PrRefPayload[] = [];
    const stale: PrRefPayload[] = [];
    for (const ref of requested) {
      if (poller.identityRecord(ref) === null) {
        unobserved.push(ref);
      } else if (poller.identityTier.isStale(ref) || statusStackDiverged(poller, ref)) {
        stale.push(ref);
      }
    }
    await Promise.all([
      unobserved.length > 0 ? poller.identityTier.ensure(unobserved, "route") : Promise.resolve(),
      stale.length > 0 ? poller.identityTier.ensure(stale, "refresh") : Promise.resolve(),
    ]);

    // Step 2: projection per requested ref
    const identities: Record<string, PrIdentity> = {};
    const inaccessible: string[] = [];

    for (const ref of requested) {
      const key = identityKey(ref);
      const rec = poller.identityRecord(ref);
      if (rec !== null) {
        if ("inaccessible" in rec.value) {
          inaccessible.push(key);
        } else {
          const { selfReady: _selfReady, stackLayers: _stackLayers, ...identityFields } = rec.value;
          identities[key] = {
            ...identityFields,
            observedAt: new Date(rec.observedAt).toISOString(),
          };
        }
      } else {
        const fallback = saved(ref);
        if (fallback) {
          identities[key] = fallback;
        }
      }
    }

    // Step 3: nextAttemptAt is the min deadline over requested refs
    let minDeadline: number | null = null;
    for (const ref of requested) {
      const deadline = poller.identityTier.nextAttemptAt(ref);
      if (deadline !== null) {
        if (minDeadline === null || deadline < minDeadline) {
          minDeadline = deadline;
        }
      }
    }
    const nextAttemptAtIso = minDeadline !== null ? new Date(minDeadline).toISOString() : null;

    // Step 4: remote.status summarizes the most recent attempt among requested refs
    let latestAttempt: ReturnType<typeof poller.identityTier.lastAttempt> = null;
    for (const ref of requested) {
      const attempt = poller.identityTier.lastAttempt(ref);
      if (attempt) {
        if (!latestAttempt || attempt.at > latestAttempt.at) {
          latestAttempt = attempt;
        }
      }
    }

    let status: RemoteSearchStatus = "ok";
    let resetAt = latestAttempt?.resetAt;
    let message: string | undefined;
    if (latestAttempt) {
      if (latestAttempt.kind === "ok" || latestAttempt.kind === "not-found") {
        status = "ok";
      } else if (latestAttempt.kind === "rate-limited") {
        status = "rate-limited";
      } else if (latestAttempt.kind === "budget") {
        status = "budget";
      } else if (latestAttempt.kind === "offline") {
        status = "offline";
      } else {
        status = "error";
        message = latestAttempt.message;
      }
    }

    const remote: RemoteSearchState = {
      status,
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(nextAttemptAtIso !== null ? { nextAttemptAt: nextAttemptAtIso } : {}),
      remaining: latestAttempt?.remaining ?? null,
    };

    return {
      identities,
      remote,
      ...(inaccessible.length > 0 ? { inaccessible } : {}),
      nextAttemptAt: nextAttemptAtIso,
    };
  };
};
