// Reach refresh controller (spec §7, §11; PR 4c-1 Task 6). It keeps each identity's persisted
// reach (`identity-reach.json`) current by reading it through contexts that are already live:
//
// - at a live context's first settled load (and after any account change on it) when the
//   stored snapshot is missing, from another `credentialAt`, or `REACH_REFRESH_INTERVAL_MS` old;
// - on a daily timer while the context stays live;
// - in the background on a surprise (an unseen owner, lost access to a listed repo, a SAML
//   refusal for an org not yet recorded), single-flight per identity and at most once per
//   `SURPRISE_COOLDOWN_MS`, so surprises never loop.
//
// It never builds a context and reads no credential of its own (no launch-time credential
// reads): only `refreshNow` with `allowBuild`, an explicit "Check again" click, may build the
// named identity's context. With fewer than two identities that can act, every automatic hook
// returns before the reach store is opened; an explicit "Check again" needs two stored. One
// stored identity does no reach work at all.
//
// Custom timers (AGENTS.md §7): the server has no scheduling library; one plain `setTimeout`
// per live context (unref'd, cleared when the context retires or the controller is disposed)
// is the smallest fit, as in the poller and the merge-op reconciler.

import type { StoredIdentity } from "./account/settings.ts";
import { GitHubTimeoutError } from "./githubErrors.ts";
import { identityCensus, type IdentityContext, type IdentityContexts } from "./identityContexts.ts";
import { REACH_REFRESH_INTERVAL_MS, withheldSsoOrgsOf, type IdentityReachStore } from "./reach.ts";
import { sameLogin, type ReachDiscoveryRead } from "./routing.ts";

export const SURPRISE_COOLDOWN_MS = 15 * 60 * 1_000;

/**
 * One deadline around a whole reach read: `reachRead` sends up to 14 serial requests (three
 * lists of up to `MAX_REACH_PAGES` pages, then up to `MAX_SSO_ORG_LOOKUPS` org lookups) with no
 * per-request timeout, and its lease may wait on a first load. At the deadline the read is
 * aborted (nothing more is sent) and its answer is never written.
 */
export const REACH_REFRESH_DEADLINE_MS = 60_000;

export interface SurpriseEvent {
  owner: string;
  repo?: string;
  accessError?: boolean;
  saml?: boolean;
}

export interface ReachController {
  /**
   * Explicit user-triggered refresh ("Check again"). Bypasses the surprise cooldown; single-flight
   * per `userId`; when `allowBuild` is true, builds the named stored identity's context if not yet
   * live (explicit user click, Minor ruling). True when the reach store was updated.
   */
  refreshNow(userId: string, options?: { allowBuild?: boolean }): Promise<boolean>;
  surprise(ctx: IdentityContext, event: SurpriseEvent): void;
  dispose(): void;
}

/**
 * What a refresh does besides replacing the snapshot once its read succeeded. Lost repos and
 * SAML orgs noted from refusals need nothing here: `setRefreshed` keeps them (same credential)
 * until a successful read, so surprises never ping-pong.
 */
interface FollowUp {
  /** An unseen owner (a surprise): recorded in `checkedOwners` only once a refresh ran. */
  checkedOwner?: string;
  /** "Check again": SAML orgs noted from refusals are dropped (`replaceNotedSso`). */
  explicit?: boolean;
  /**
   * A scheduled refresh (a day on, or a stale snapshot at first load): SAML orgs noted from
   * refusals are dropped too, so one REST never names heals within a day (`replaceNotedSso`); a
   * refusal that still stands notes it again (one more refresh a day at most).
   */
  scheduled?: boolean;
}

interface Running {
  ctx: IdentityContext;
  generation: number;
  followUp: FollowUp;
  abort: AbortController;
  promise: Promise<boolean>;
}

/**
 * The named SAML orgs (lowercased) a tab shows for `stored` (`withheldSsoOrgsOf`: a snapshot from
 * a replaced credential shows none), so a refresh under a rotated credential that withholds the
 * same org again counts as a change.
 */
const namedSsoOrgs = (store: IdentityReachStore, stored: StoredIdentity): Set<string> =>
  new Set(
    withheldSsoOrgsOf(store, stored).flatMap((org) =>
      org.login === null ? [] : [org.login.toLowerCase()],
    ),
  );

export const createReachController = (deps: {
  contexts: IdentityContexts;
  store: () => IdentityReachStore; // lazy: automatic work calls it only with `severalActing`
  now?: () => number;
  refreshIntervalMs?: number;
  surpriseCooldownMs?: number;
  /**
   * `userId`'s reach was written. `ssoOwners`: the owners (lowercased) that entered or left its
   * named `needsAuthorising`, the only part a tab's acting answer shows (empty when none did),
   * so a SAML org noted at once and kept by the refresh that follows is told once.
   */
  /**
   * A refresh landed: the SAML owners that entered or left needsAuthorising, and whether the
   * identity's effective team memberships changed (what `teamsOf` answers).
   */
  onUpdated?: (userId: string, ssoOwners: ReadonlySet<string>, teamsChanged?: boolean) => void;
}): ReachController => {
  const { contexts } = deps;
  const now = deps.now ?? Date.now;
  const interval = deps.refreshIntervalMs ?? REACH_REFRESH_INTERVAL_MS;
  const cooldown = deps.surpriseCooldownMs ?? SURPRISE_COOLDOWN_MS;

  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each live context's daily refresh timer
  const timers = new Map<IdentityContext, ReturnType<typeof setTimeout>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: the single-flight refresh per user id
  const running = new Map<string, Running>();
  /**
   * Every context not retired. One can be kept while it is not live (the settings can't be read
   * right then): it keeps its daily timer, and the next try finds out whether it serves again.
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: account-change subscriptions per watched context
  const watched = new Map<IdentityContext, () => void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: the surprise cooldown, when each user's last surprise refresh started
  const lastSurpriseAt = new Map<string, number>();
  let disposed = false;

  /** A real choice between accounts: the gate every hook passes before the store. */
  const severalActing = (): boolean => identityCensus(contexts).severalActing;

  const userIdOf = (ctx: IdentityContext): string | null =>
    ctx.kind === "default" ? (contexts.defaultIdentity()?.userId ?? null) : ctx.kind.pinned;

  const storedOf = (userId: string): StoredIdentity | null =>
    contexts.default.account.identities().find((i) => i.userId === userId) ?? null;

  const clearTimer = (ctx: IdentityContext): void => {
    const timer = timers.get(ctx);
    if (timer === undefined) return;
    clearTimeout(timer);
    timers.delete(ctx);
  };

  const arm = (ctx: IdentityContext, delay: number): void => {
    clearTimer(ctx);
    const timer = setTimeout(() => {
      timers.delete(ctx);
      evaluate(ctx);
    }, delay);
    timer.unref?.();
    timers.set(ctx, timer);
  };

  /** The read, raced against `signal` so a lease that never clears cannot hold the refresh. */
  const readWithin = (
    ctx: IdentityContext,
    userId: string,
    signal: AbortSignal,
  ): Promise<ReachDiscoveryRead> => {
    // Orgs already named need no `/organizations/:id` lookup.
    const knownOrgNames = new Map<string, string>();
    for (const org of deps.store().get(userId)?.needsAuthorising ?? []) {
      if (org.id !== undefined && org.login !== null) knownOrgNames.set(org.id, org.login);
    }
    const stopped = new Promise<ReachDiscoveryRead>((resolve) => {
      const stop = (): void => resolve({ kind: "failed", error: signal.reason });
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
    return Promise.race([ctx.github.reachRead({ knownOrgNames, signal }), stopped]);
  };

  const run = async (
    ctx: IdentityContext,
    stored: StoredIdentity,
    generation: number,
    signal: AbortSignal,
    followUp: FollowUp,
  ): Promise<boolean> => {
    const read = await readWithin(ctx, stored.userId, signal);
    if (read.kind !== "ok") return false;
    // Written only while the same account generation, still live and signed in, serves it.
    if (
      disposed ||
      signal.aborted ||
      !contexts.isLive(ctx) ||
      ctx.account.generation() !== generation ||
      ctx.account.state().kind !== "signed-in"
    ) {
      return false;
    }
    const store = deps.store();
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const ssoBefore = namedSsoOrgs(store, stored);
    const teamsBefore = store.teamsOf(stored.userId, nowMs, stored.credentialAt);
    store.setRefreshed(
      stored.userId,
      {
        refreshedAt: nowIso,
        credentialAt: stored.credentialAt ?? null,
        complete: read.complete,
        orgs: read.orgs,
        repos: read.repos,
        privateRepos: read.privateRepos,
        teams: read.teams,
        needsAuthorising: read.needsAuthorising,
      },
      nowMs,
      { replaceNotedSso: followUp.explicit === true || followUp.scheduled === true },
    );
    if (followUp.checkedOwner !== undefined) {
      store.noteOwnerChecked(stored.userId, followUp.checkedOwner, nowIso);
    }
    const ssoAfter = namedSsoOrgs(store, stored);
    const ssoChanged = new Set([
      ...[...ssoBefore].filter((org) => !ssoAfter.has(org)),
      ...[...ssoAfter].filter((org) => !ssoBefore.has(org)),
    ]);
    const teamsAfter = store.teamsOf(stored.userId, nowMs, stored.credentialAt);
    const teamsChanged =
      teamsBefore.size !== teamsAfter.size ||
      [...teamsAfter].some((team) => !teamsBefore.has(team));
    deps.onUpdated?.(stored.userId, ssoChanged, teamsChanged);
    return true;
  };

  /**
   * The refresh of `stored` through `ctx`, single-flight per user: a caller joins the one
   * running through the same context and account generation when it asks nothing that one
   * does not already do. Any other running one is aborted and replaced: from an older
   * generation or another context its answer would be discarded, and "Check again" wants a
   * read that starts after the click and drops noted SAML orgs. The replacement inherits the
   * replaced follow-up, so an owner check still lands.
   */
  const refresh = (
    ctx: IdentityContext,
    stored: StoredIdentity,
    requested: FollowUp = {},
  ): Promise<boolean> => {
    const generation = ctx.account.generation();
    const current = running.get(stored.userId);
    let followUp = requested;
    if (current !== undefined) {
      if (
        current.ctx === ctx &&
        current.generation === generation &&
        (requested.checkedOwner === undefined ||
          requested.checkedOwner === current.followUp.checkedOwner) &&
        (requested.explicit !== true || current.followUp.explicit === true) &&
        (requested.scheduled !== true ||
          current.followUp.scheduled === true ||
          current.followUp.explicit === true)
      ) {
        return current.promise;
      }
      current.abort.abort();
      const checkedOwner = requested.checkedOwner ?? current.followUp.checkedOwner;
      followUp = {
        ...(checkedOwner !== undefined ? { checkedOwner } : {}),
        ...(requested.explicit === true || current.followUp.explicit === true
          ? { explicit: true }
          : {}),
        ...(requested.scheduled === true || current.followUp.scheduled === true
          ? { scheduled: true }
          : {}),
      };
    }
    const abort = new AbortController();
    const deadline = setTimeout(() => {
      abort.abort(
        new GitHubTimeoutError(`Reach refresh timed out after ${REACH_REFRESH_DEADLINE_MS}ms`),
      );
    }, REACH_REFRESH_DEADLINE_MS);
    deadline.unref?.();
    const entry: Running = {
      ctx,
      generation,
      followUp,
      abort,
      promise: run(ctx, stored, generation, abort.signal, followUp)
        .catch((error: unknown) => {
          console.error("purr: reach refresh failed:", error);
          return false;
        })
        .finally(() => {
          clearTimeout(deadline);
          const replacedBy = running.get(stored.userId);
          if (replacedBy === entry) running.delete(stored.userId);
          // Whatever the outcome, the next scheduled try is a day away: a failing read (even a
          // context's first-load read) never retries in a loop; only a surprise, an account
          // change or "Check again" refreshes sooner. A refresh replaced through this same
          // context leaves the timer to its replacement; one replaced through another context
          // of the same user still arms this context's own timer.
          if (replacedBy !== undefined && replacedBy !== entry && replacedBy.ctx === ctx) return;
          if (watched.has(ctx)) arm(ctx, interval);
        }),
    };
    running.set(stored.userId, entry);
    return entry.promise;
  };

  /**
   * Refreshes `ctx` now when its user's snapshot is missing, from another `credentialAt`, or
   * a day old; else arms the timer for the rest of the day.
   */
  const evaluate = (ctx: IdentityContext): void => {
    clearTimer(ctx);
    if (disposed) return;
    // Asked first: it retires a context whose user is gone, which is then no longer watched.
    if (!contexts.isLive(ctx)) {
      if (watched.has(ctx)) arm(ctx, interval);
      return;
    }
    if (!severalActing()) return;
    const userId = userIdOf(ctx);
    const stored = userId === null ? null : storedOf(userId);
    if (stored === null || ctx.account.state().kind !== "signed-in") return;
    const existing = deps.store().get(stored.userId);
    if (
      existing !== null &&
      existing.refreshedAt !== null &&
      existing.credentialAt === (stored.credentialAt ?? null)
    ) {
      const age = now() - Date.parse(existing.refreshedAt);
      if (age >= 0 && age < interval) {
        arm(ctx, interval - age);
        return;
      }
    }
    void refresh(ctx, stored, { scheduled: true });
  };

  /** Follows `ctx`: evaluated once its first load settles and after every account change. */
  const watch = (ctx: IdentityContext): void => {
    if (disposed || watched.has(ctx)) return;
    const later = (): void => {
      // Never inside the account's own transition.
      void Promise.resolve().then(() => evaluate(ctx));
    };
    watched.set(ctx, ctx.account.onChange(later));
    void ctx.account.ready.then(later, later);
  };

  const forget = (ctx: IdentityContext): void => {
    clearTimer(ctx);
    watched.get(ctx)?.();
    watched.delete(ctx);
    for (const entry of running.values()) {
      if (entry.ctx === ctx) entry.abort.abort();
    }
  };

  const unsubscribeCreated = contexts.onCreated(watch);
  const unsubscribeRetired = contexts.onRetired(forget);
  for (const ctx of contexts.live()) watch(ctx);

  return {
    async refreshNow(userId, options = {}) {
      // An explicit click maintains what is shown, so two stored identities are enough: the
      // warning it checks is shown then even while only one of them can act.
      if (disposed || !identityCensus(contexts).severalStored || storedOf(userId) === null) {
        return false;
      }
      let ctx: IdentityContext | null;
      try {
        ctx = options.allowBuild ? contexts.contextFor({ userId }) : contexts.liveFor({ userId });
      } catch (error) {
        console.error("purr: reach refresh could not serve the identity:", error);
        return false;
      }
      if (ctx === null) return false;
      try {
        await ctx.account.ready;
      } catch {
        return false;
      }
      const stored = storedOf(userId);
      if (
        stored === null ||
        disposed ||
        !contexts.isLive(ctx) ||
        ctx.account.state().kind !== "signed-in"
      ) {
        return false;
      }
      return refresh(ctx, stored, { explicit: true });
    },

    surprise(ctx, event) {
      if (disposed || !contexts.isLive(ctx) || !severalActing()) return;
      const userId = userIdOf(ctx);
      const stored = userId === null ? null : storedOf(userId);
      if (stored === null) return;
      const store = deps.store();
      const currentNow = now();
      const { owner, repo } = event;

      // Read before `needsAuthorising` changes: is this org's refusal already recorded?
      const snapshotBefore = store.get(stored.userId);
      const alreadyNeedsAuthorising =
        owner !== "" &&
        (snapshotBefore?.needsAuthorising.some(
          (org) => org.login !== null && sameLogin(org.login, owner),
        ) ??
          false);
      // Noted here for every caller (a PR route's SAML refusal records nothing itself); a
      // routing read's refusal is recorded by the router as well, after this, which is a no-op.
      if (event.saml === true && owner !== "") {
        store.noteNeedsAuthorising(
          stored.userId,
          { login: owner.toLowerCase() },
          stored.credentialAt,
        );
        if (!alreadyNeedsAuthorising) {
          deps.onUpdated?.(stored.userId, new Set([owner.toLowerCase()]));
        }
      }

      const unseenOwner =
        owner !== "" &&
        !sameLogin(owner, stored.login) &&
        !store.hasSeenOwner(stored.userId, owner, currentNow);
      const lostRepo =
        event.accessError === true &&
        repo !== undefined &&
        (snapshotBefore?.repos.includes(repo.toLowerCase()) ?? false) &&
        !store.hasFreshNotVisibleRepo(stored.userId, repo, currentNow, stored.credentialAt)
          ? repo
          : undefined;
      const newSaml = event.saml === true && owner !== "" && !alreadyNeedsAuthorising;
      if (!unseenOwner && lostRepo === undefined && !newSaml) return;

      // Single-flight and cooldown before anything is recorded: a surprise that does not
      // refresh leaves no `checkedOwners` or `notVisibleRepos` entry behind. A recorded lost
      // repo then outlives every refresh while fresh (`setRefreshed`), so later failures skip.
      if (running.has(stored.userId)) return;
      if (currentNow - (lastSurpriseAt.get(stored.userId) ?? -Infinity) < cooldown) return;
      if (ctx.account.state().kind !== "signed-in") return;
      lastSurpriseAt.set(stored.userId, currentNow);
      // Recorded here for a caller that does not record refusals; a routing read's refusal is
      // recorded by the router either way (routing infers from it), so for those this one write
      // only comes first.
      if (lostRepo !== undefined) {
        store.noteRepoNotVisible(
          stored.userId,
          lostRepo,
          new Date(currentNow).toISOString(),
          stored.credentialAt,
        );
      }
      void refresh(ctx, stored, unseenOwner ? { checkedOwner: owner } : {});
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeCreated();
      unsubscribeRetired();
      for (const ctx of watched.keys()) forget(ctx);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const entry of running.values()) entry.abort.abort();
    },
  };
};
