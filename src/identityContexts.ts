/**
 * Identity contexts: one account, GitHub client and disposer scope per identity the
 * server serves. The default context follows the active identity and is built at boot;
 * a pinned context serves one stored identity and is built on first use. Spec §5, §11.
 */

import type {
  ActingChoice,
  ActingNeedsAuthorisingPayload,
  IdentityTone,
  RememberedPayload,
  RememberScope,
  TabNoticeReason,
} from "@purr/api-types";
import { REBOUND_TEXT } from "@purr/api-types";
import type { Account, IdentityStatus } from "./account/account.ts";
import type { StoredIdentity } from "./account/settings.ts";
import { randomUUID } from "node:crypto";
import { DisposedError, type DisposerScope } from "./cache.ts";
import type { GitHub } from "./github.ts";
import { ssoAuthoriseUrl } from "./githubErrors.ts";
import type { IdentityChoices, RememberedChoice } from "./identityChoices.ts";
import { parsePrRef, type PrRef } from "@purr/github-refs";
import type { ByUserId, PrActingRead } from "./providers/github/wireKeys.ts";
import { withheldSsoOrgsOf, type IdentityReachStore } from "./reach.ts";
import {
  redecide,
  sameLogin,
  type RouteOutcome,
  type Router,
  type RoutingStep,
} from "./routing.ts";
import { legacyKey } from "./providers/github/prKeys.ts";

/** A stored user a PR is bound to. */
export type SessionIdentity = { userId: string };

/**
 * Who counts as signed in for the outbox (spec §8.3): an entry whose owner is in the set is
 * queued (shown, counted, replayed by its owner); any other entry is held. The server owns the
 * one predicate (`IdentityContexts.signedIn`); it reads no credential.
 */
export interface SignedInSet {
  has(owner: { host: string; userId: string }): boolean;
}

/**
 * How far an identity must be signed in to act: `signed-in` to post what it owns (the outbox),
 * `not-signed-out` to serve a tab (an unverified account reads, as one identity does today).
 */
export type ActThreshold = "signed-in" | "not-signed-out";

/** What a context is: the default (follows the active identity) or pinned to one user. */
export type ContextKind = "default" | { pinned: string };

export interface IdentityContext {
  readonly kind: ContextKind;
  readonly account: Account;
  readonly github: GitHub;
  readonly scope: DisposerScope;
}

/** Why a PR's tab opened or was moved to its identity (spec §7, §8.1). */
/** A tab notice as the server keeps it: the identity moved off by user id. */
export type TabNotice = PrActingRead["notice"] & object;

/**
 * Why routing picked the identity it did, as a re-routed tab's notice says it (spec §7): a guess
 * says its own reason; else a remembered choice (step 2), involvement in the PR (step 4), the
 * only identity that can see the repo (step 7), or the default.
 */
const routedReason = ({
  guess,
  step,
}: {
  guess: TabNoticeReason | null;
  step: RoutingStep;
}): TabNoticeReason => {
  if (guess !== null) return guess;
  if (step === 2) return "remembered";
  if (step === 4) return "involved";
  if (step === 7) return "reach";
  return "default";
};

/** Whether `ref` is in the scope of a choice remembered for `of`'s repo, or for its owner. */
const inScope = (ref: PrRef, of: PrRef, scope: RememberScope): boolean =>
  ref.owner.toLowerCase() === of.owner.toLowerCase() &&
  (scope === "owner" || ref.repo.toLowerCase() === of.repo.toLowerCase());

const settleFailed = (error: unknown): void => {
  console.error("purr: settling a PR after a remembered choice failed:", error);
};

/** A user id that is not stored (never was, or was removed). */
export class UnknownIdentityError extends Error {
  constructor(message = "This identity is not signed in to purr") {
    super(message);
    this.name = "UnknownIdentityError";
  }
}

/** The default account has yet to follow another purr's change to this user: ask again. */
export class IdentityLoadingError extends Error {
  constructor(message = "This identity is still being loaded; try again") {
    super(message);
    this.name = "IdentityLoadingError";
  }
}

/** A PR bound to a stored identity that is not the active one, whose account is signed out. */
export class IdentitySignedOutError extends Error {
  /** `login`: the stored login of the PR's identity, named in the message when known. */
  constructor(login?: string | null) {
    super(login ? `@${login} is signed out of purr` : "This identity is signed out of purr");
    this.name = "IdentitySignedOutError";
  }
}

/** A PR request named another identity than the one its PR is bound to (spec §8.3). */
export class IdentityChangedError extends Error {
  /** The context the PR is served by: the response is stamped with its account. */
  readonly served: IdentityContext;
  constructor(served: IdentityContext, message = "This tab's identity changed") {
    super(message);
    this.name = "IdentityChangedError";
    this.served = served;
  }
}

/** A switch to an identity that cannot serve now (not stored, or signed out). */
export class IdentityNotSignedInError extends Error {
  constructor(message = "That identity is not signed in to purr") {
    super(message);
    this.name = "IdentityNotSignedInError";
  }
}

/** A content write on a tab whose notice is unanswered (spec §8.2): it asks first. */
export class IdentityUnansweredError extends Error {
  constructor(message = "Confirm which identity posts on this tab first") {
    super(message);
    this.name = "IdentityUnansweredError";
  }
}

/**
 * A write naming a binding incarnation (`X-Purr-Incarnation`) its PR is no longer bound as: it
 * started under a binding that has ended, and nothing of it runs.
 */
export class ReboundError extends Error {
  constructor(message = REBOUND_TEXT) {
    super(message);
    this.name = "ReboundError";
  }
}

/**
 * A forget naming another choice than the one remembered now for the PR's repo (a stale tab:
 * another window changed or forgot it). Nothing is removed.
 */
export class RememberedChangedError extends Error {
  constructor(message = "The remembered identity changed; check it again") {
    super(message);
    this.name = "RememberedChangedError";
  }
}

/** Whom something is read as, taken before it is asked for (`IdentityContexts.readingAs`). */
export interface AccountReading {
  readonly ctx: IdentityContext;
  /** Null while GitHub hasn't said who it is. */
  readonly userId: string | null;
  readonly revision: string;
}

export interface IdentityContexts {
  /** Global routes only; a PR is served by `contextFor` of its binding. */
  readonly default: IdentityContext;
  /**
   * The resolution rule, in order: the user's live pinned context; the default context when
   * the user is the default account's stored user (no settings read); else, once the user
   * is confirmed stored, a new pinned context. Never builds a pinned context for the
   * default's stored user. Throws UnknownIdentityError for a user that is not stored.
   */
  contextFor(identity: SessionIdentity): IdentityContext;
  /**
   * The context whose revision and caches are the user's now, building nothing: their live pinned
   * context, else the default context while it serves them (`Account.servedUserId`), else null. So
   * null for a user another purr just made active, until the default account has loaded them.
   */
  liveFor(identity: SessionIdentity): IdentityContext | null;
  /**
   * Whether the default account is about to load `userId`, or is loading them: another purr made
   * them active, and nothing the account holds is theirs yet. Reads the settings.
   */
  isFollowing(userId: string): boolean;
  /**
   * Has the default account follow the stored active identity when another purr changed it, which
   * otherwise waits for its next lease: an answer from memory takes none, and neither does a list
   * for an account that is signed out. Resolves once it has followed, or could not; null when there
   * is nothing to follow. Reads the settings, and no credential where nothing changed.
   */
  follow(): Promise<void> | null;
  /** Whether `follow` would have something to follow. Reads the settings, and starts nothing. */
  hasToFollow(): boolean;
  /** `follow`, for every live context: a pinned one follows a new sign-in of its own user. */
  followAll(): void;
  /** Whom an answer read as `ctx` from now on is of. */
  readingAs(ctx: IdentityContext): AccountReading;
  /**
   * Whether what was read as `reading` may still go out: its account is stored with the sign-in it
   * was read by, is served by the same context, and that has the same user and revision. Every
   * answer over accounts asks it last, once for each account and with no wait after it. Reads the
   * settings, no credential.
   */
  stands(reading: AccountReading): boolean;
  /**
   * contextFor + ready + not signed out. Waits for the default account to follow another purr's
   * switch only when that is to `identity`; rejects with `IdentityLoadingError` when it could not
   * yet. Reads a credential only when it builds a context, or follows.
   */
  usable(identity: SessionIdentity): Promise<boolean>;
  /** The host's default identity: the default account's stored user, else null. */
  defaultIdentity(): SessionIdentity | null;
  /**
   * The owners whose outbox entries are queued rather than held (spec §8.3). Reads no
   * credential. The default's signed-in principal counts; an owner a loaded pinned context
   * serves counts while that account is signed in, so a dead credential is seen once a
   * replay has built its context; any other owner counts while it is stored and its status
   * is not `needs-sign-in`.
   */
  readonly signedIn: SignedInSet;
  /**
   * Whether `userId` meets `threshold` now, without reading a credential: the default's own
   * principal (`signed-in` only: a legacy install keeps no entry); else, once stored, the
   * state of a pinned context whose first load settled; else the default's state when it
   * serves the user; else the stored status (not `needs-sign-in`). What `signedIn` and the
   * switch list both ask.
   */
  canActNow(userId: string, threshold: ActThreshold): boolean;
  /** The context owning `account`, live or retired; undefined when none does. */
  forAccount(account: Account): IdentityContext | undefined;
  /** default first, then live pinned contexts in creation order. */
  live(): readonly IdentityContext[];
  /** Whether `ctx` still serves: the default always does; a pinned one until its user is removed. */
  isLive(ctx: IdentityContext): boolean;
  /**
   * The user `ctx` serves by the settings as stored now (another process may have changed
   * them): a pinned context its own user while still pinned and stored, the default the stored
   * active user once it has loaded them; null when none. A read: retires and builds nothing.
   */
  servedNow(ctx: IdentityContext): string | null;
  /**
   * Whether `ctx`'s first load settled: the default always; a pinned one once its account's
   * `ready` settled (until then it reads as signed out). Reads no credential.
   */
  loaded(ctx: IdentityContext): boolean;
  onCreated(listener: (ctx: IdentityContext) => void): () => void;
  onRetired(listener: (ctx: IdentityContext) => void): () => void;
}

type ContextParts = Omit<IdentityContext, "kind">;

const notify = (
  listeners: ReadonlySet<(ctx: IdentityContext) => void>,
  ctx: IdentityContext,
  what: string,
): void => {
  for (const listener of listeners) {
    try {
      listener(ctx);
    } catch (error) {
      console.error(`purr: identity context ${what} listener threw:`, error);
    }
  }
};

/** Whether `account`'s state meets `threshold`. */
const meets = (account: Account, threshold: ActThreshold): boolean =>
  threshold === "signed-in"
    ? account.state().kind === "signed-in"
    : account.state().kind !== "signed-out";

export const createIdentityContexts = (options: {
  default: ContextParts;
  /** Absent: contextFor of a user the default does not serve throws UnknownIdentityError. */
  pinned?: (userId: string) => ContextParts;
}): IdentityContexts => {
  const defaultContext: IdentityContext = { kind: "default", ...options.default };
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: live pinned contexts by user id, in creation order
  const pinned = new Map<string, IdentityContext>();
  // oxlint-disable-next-line purr/no-adhoc-state -- index: every context ever built, live or retired, by its account
  const byAccount = new WeakMap<Account, IdentityContext>([
    [defaultContext.account, defaultContext],
  ]);
  // oxlint-disable-next-line purr/no-adhoc-state -- index: pinned contexts whose account finished its first load
  const loaded = new WeakSet<IdentityContext>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: lifecycle listeners
  const createdListeners = new Set<(ctx: IdentityContext) => void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: lifecycle listeners
  const retiredListeners = new Set<(ctx: IdentityContext) => void>();

  // Pinned scopes hang off the default scope: once it is gone, none may be built.
  let defaultDisposed = false;
  defaultContext.scope.add(() => {
    defaultDisposed = true;
  });

  // Every account shares one settings store: the default account reads what is stored. The
  // file store re-reads only when the file's stat signature changes, so a check is one stat.
  const storedUserIds = (): Set<string> =>
    new Set(defaultContext.account.identities().map((i) => i.userId));
  const isStored = (userId: string): boolean =>
    defaultContext.account.identities().some((i) => i.userId === userId);
  /** In memory: the user the default account's last settings read named. */
  const storedAsDefault = (userId: string): boolean =>
    defaultContext.account.storedUserId() === userId;
  /** Whether the default account's state, revision and caches are `userId`'s, who is stored. */
  const servedByDefault = (userId: string): boolean =>
    defaultContext.account.servedUserId() === userId &&
    (storedAsDefault(userId) || isStored(userId));

  /**
   * Drops a live context whose user is no longer stored; its account is retired and its scope
   * goes after the listeners (which still see the state it had). From then on nothing bound to
   * it (a client, a write's later steps) dispatches another request as the removed user.
   * Kept when its account, reading the settings again, finds its user stored after all, or can't
   * read them (`retirable`): the next check decides.
   */
  const retire = (userId: string, ctx: IdentityContext): void => {
    if (pinned.get(userId) !== ctx || !ctx.account.retirable()) return;
    pinned.delete(userId);
    notify(retiredListeners, ctx, "retired");
    ctx.account.retire();
    ctx.scope.dispose();
  };

  const build = (userId: string, factory: (userId: string) => ContextParts): IdentityContext => {
    const ctx: IdentityContext = { kind: { pinned: userId }, ...factory(userId) };
    defaultContext.scope.add(() => ctx.scope.dispose());
    // A pinned account whose entry is still stored recovers by following it, so it is kept.
    // A signed-out one reloads without a transition when its entry vanishes, so `live()` and
    // `contextFor` also sweep.
    const unsubscribe = ctx.account.onChange(() => {
      if (!isStored(userId)) retire(userId, ctx);
    });
    ctx.scope.add(unsubscribe);
    // Until its first load settles, a new account reads as signed out: `signedIn` must not.
    const settle = (): void => {
      loaded.add(ctx);
    };
    void ctx.account.ready.then(settle, settle);
    byAccount.set(ctx.account, ctx);
    pinned.set(userId, ctx);
    notify(createdListeners, ctx, "created");
    return ctx;
  };

  const contextFor = ({ userId }: SessionIdentity): IdentityContext => {
    const existing = pinned.get(userId);
    if (existing) {
      if (isStored(userId)) return existing;
      retire(userId, existing);
      throw new UnknownIdentityError();
    }
    if (storedAsDefault(userId)) return defaultContext;
    if (!isStored(userId)) throw new UnknownIdentityError();
    // The membership check read the settings, so the default's stored user is current now:
    // it may have become this user since the check above (never a pinned context for it).
    if (storedAsDefault(userId)) return defaultContext;
    if (defaultDisposed) throw new DisposedError("identity contexts disposed");
    if (!options.pinned) throw new UnknownIdentityError();
    return build(userId, options.pinned);
  };

  /** A pinned account that follows a new sign-in of its user is loading as it was at first. */
  const isLoaded = (ctx: IdentityContext): boolean =>
    ctx.kind === "default" ||
    (loaded.has(ctx) && !(ctx.account.state().kind === "signed-out" && ctx.account.behind()));

  const canActNow = (userId: string, threshold: ActThreshold): boolean => {
    const { account } = defaultContext;
    // The default's own principal, stored or not (a legacy install keeps no entry). First:
    // a stale signed-out pinned context for the same user must not hold what it posts.
    const state = account.state();
    if (threshold === "signed-in" && state.kind === "signed-in") {
      if (state.principal.userId === userId) return true;
    }
    if (!isStored(userId)) return false;
    // A pinned context's state counts once its first load settled; before that (a keychain
    // prompt) the stored status below decides, so nothing flickers to held or unlisted.
    const live = pinned.get(userId);
    if (live && isLoaded(live)) return meets(live.account, threshold);
    // The default serves this user: signed in as it was answered above.
    if (servedByDefault(userId)) return threshold === "not-signed-out" && meets(account, threshold);
    return account.identityStatus(userId) !== "needs-sign-in";
  };

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: the lease each account follows by
  const following = new Map<IdentityContext, Promise<void>>();
  const followAs = (ctx: IdentityContext): Promise<void> | null => {
    if (!ctx.account.behind()) return null;
    const running = following.get(ctx);
    if (running) return running;
    const settle = (): void => {
      following.delete(ctx);
    };
    const lease = ctx.account.lease().then(settle, settle);
    following.set(ctx, lease);
    return lease;
  };
  const follow = (): Promise<void> | null => followAs(defaultContext);

  const isFollowing = (userId: string): boolean => {
    const { account } = defaultContext;
    return account.behind() && storedAsDefault(userId) && account.servedUserId() !== userId;
  };

  const readingAs = (ctx: IdentityContext): AccountReading => {
    const { account } = ctx;
    const state = account.state();
    const userId =
      account.servedUserId() ?? (state.kind === "signed-in" ? state.principal.userId : null);
    return { ctx, userId, revision: account.revision() };
  };

  const isLive = (ctx: IdentityContext): boolean => {
    if (ctx.kind === "default") return ctx === defaultContext;
    const userId = ctx.kind.pinned;
    if (pinned.get(userId) !== ctx) return false;
    if (isStored(userId)) return true;
    retire(userId, ctx);
    return false;
  };

  const signedIn: SignedInSet = {
    has: ({ host, userId }) =>
      host === defaultContext.account.host().host && canActNow(userId, "signed-in"),
  };

  return {
    default: defaultContext,
    contextFor,
    liveFor({ userId }: SessionIdentity): IdentityContext | null {
      const existing = pinned.get(userId);
      if (existing) {
        if (isStored(userId)) return existing;
        retire(userId, existing);
      }
      return servedByDefault(userId) ? defaultContext : null;
    },
    signedIn,
    canActNow,
    async usable(identity: SessionIdentity): Promise<boolean> {
      let ctx: IdentityContext;
      try {
        ctx = contextFor(identity);
      } catch (error) {
        if (error instanceof UnknownIdentityError) return false;
        throw error;
      }
      await ctx.account.ready;
      if (ctx === defaultContext && isFollowing(identity.userId)) {
        await follow();
        if (isFollowing(identity.userId)) throw new IdentityLoadingError();
      }
      return ctx.account.state().kind !== "signed-out";
    },
    isFollowing,
    follow,
    hasToFollow: () => defaultContext.account.behind(),
    followAll(): void {
      void follow();
      for (const ctx of pinned.values()) void followAs(ctx);
    },
    readingAs,
    stands({ ctx, userId, revision }: AccountReading): boolean {
      if (ctx.kind !== "default" && pinned.get(ctx.kind.pinned) !== ctx) return false;
      const now = readingAs(ctx);
      if (now.revision !== revision || now.userId !== userId) return false;
      if (userId !== null && ctx.account.signInStands(userId)) return true;
      if (ctx.kind !== "default") return false;
      // The default may serve a user no entry names: a legacy install, or nobody signed in. Not
      // one whose entry another purr removed.
      defaultContext.account.identities();
      return !defaultContext.account.behind();
    },
    defaultIdentity(): SessionIdentity | null {
      const userId = defaultContext.account.storedUserId();
      return userId === null ? null : { userId };
    },
    forAccount(account: Account): IdentityContext | undefined {
      return byAccount.get(account);
    },
    live(): readonly IdentityContext[] {
      // One read of the stored identities per sweep, and none with no pinned context.
      if (pinned.size > 0) {
        const stored = storedUserIds();
        for (const [userId, ctx] of pinned) {
          if (!stored.has(userId)) retire(userId, ctx);
        }
      }
      return [defaultContext, ...pinned.values()];
    },
    servedNow(ctx: IdentityContext): string | null {
      if (ctx.kind === "default") {
        if (ctx !== defaultContext) return null;
        // `identities()` reads the settings as stored now (one stat while unchanged), and
        // `storedUserId()` answers from that read.
        const { account } = defaultContext;
        account.identities();
        const stored = account.storedUserId();
        return account.servedUserId() === stored ? stored : null;
      }
      const userId = ctx.kind.pinned;
      return pinned.get(userId) === ctx && isStored(userId) ? userId : null;
    },
    isLive,
    loaded(ctx: IdentityContext): boolean {
      return isLoaded(ctx);
    },
    onCreated(listener: (ctx: IdentityContext) => void): () => void {
      createdListeners.add(listener);
      return () => createdListeners.delete(listener);
    },
    onRetired(listener: (ctx: IdentityContext) => void): () => void {
      retiredListeners.add(listener);
      return () => retiredListeners.delete(listener);
    },
  };
};

/**
 * Stored identities that can act now (`not-signed-out`), in stored order, without reading a
 * credential. What routing (`gather`) and the switch list (`choicesBesides`)
 * all start from.
 */
export const actingCandidates = (contexts: IdentityContexts): StoredIdentity[] =>
  actingAmong(contexts, contexts.default.account.identities());

/** The rule `actingCandidates` and the census share: `not-signed-out`, read without a credential. */
const actingAmong = (
  contexts: IdentityContexts,
  stored: readonly StoredIdentity[],
): StoredIdentity[] => stored.filter((i) => contexts.canActNow(i.userId, "not-signed-out"));

/**
 * What the process already knows of a stored identity, without reading a credential:
 * - `acting`: it can act now and a live context serves it;
 * - `not-loaded`: it can act as far as is known (stored, no live context yet, nothing known
 *   against it), so it counts as acting;
 * - `needs-sign-in`: its live context is signed out (rejected, revoked, a dead refresh, none);
 * - `keychain-refused`: its live context is signed out because the keychain refused its entry,
 *   which Try again (`POST …/auth/keychain-retry`) can recover.
 */
export type IdentityHealth = "acting" | "not-loaded" | "needs-sign-in" | "keychain-refused";

/**
 * The one answer to "how many identities, and which can act": every gate asks it rather than
 * counting. `severalStored` decides what the user sees and what a payload contains;
 * `severalActing` decides work that only makes sense with a real choice between accounts
 * (reach refreshes, routing reads). One stored identity: both false, and nothing else is read.
 */
export interface IdentityCensus {
  /** Every stored identity, in stored order. */
  readonly stored: readonly StoredIdentity[];
  /** Those that can act now (`actingCandidates`), in stored order. */
  readonly acting: readonly StoredIdentity[];
  /** A stored identity's known health; a user that is not stored reads `needs-sign-in`. */
  healthOf(userId: string): IdentityHealth;
  /** The status Settings lists `userId` with (`IdentityPayload.status`), from its health. */
  statusOf(userId: string): IdentityStatus;
  readonly severalStored: boolean;
  readonly severalActing: boolean;
  readonly anyActing: boolean;
}

export const identityCensus = (contexts: IdentityContexts): IdentityCensus => {
  const { account } = contexts.default;
  const stored = account.identities();
  const acting = actingAmong(contexts, stored);
  const healthOf = (userId: string): IdentityHealth => {
    if (!stored.some((i) => i.userId === userId)) return "needs-sign-in";
    const canAct = acting.some((i) => i.userId === userId);
    const live = contexts.liveFor({ userId });
    if (live === null) return canAct ? "not-loaded" : "needs-sign-in";
    // Still loading: what the stored status says (as `canActNow` does), so nothing flickers.
    if (!contexts.loaded(live)) return canAct ? "not-loaded" : "needs-sign-in";
    if (canAct) return "acting";
    const state = live.account.state();
    return state.kind === "signed-out" && state.reason === "keychain"
      ? "keychain-refused"
      : "needs-sign-in";
  };
  return {
    stored,
    acting,
    healthOf,
    statusOf(userId: string): IdentityStatus {
      // One health answer for every identity, the default's user included: it comes from the
      // context that serves the user (a retained pinned context before the default account).
      const health = healthOf(userId);
      if (health === "needs-sign-in" || health === "keychain-refused") return "needs-sign-in";
      // The active identity is shown as such on top of that answer.
      return account.identityStatus(userId) === "available" ? "available" : "active";
    },
    severalStored: stored.length >= 2,
    severalActing: acting.length >= 2,
    anyActing: acting.length > 0,
  };
};

/**
 * A live pinned context (never the default) signed out because the keychain refused it. Only
 * the acting answer and the restore binding ask; Settings and the keychain Try again loop keep
 * the account's broader `keychainRetry` (it also covers a rotation the keychain would not save).
 */
export const keychainRefused = (ctx: IdentityContext): boolean => {
  if (ctx.kind === "default") return false;
  const state = ctx.account.state();
  return state.kind === "signed-out" && state.reason === "keychain";
};

/** What a PR's tab acts as: its binding, the context serving it, its notice, its choices. */
export interface ActingAnswer {
  identity: SessionIdentity;
  login: string;
  label: string | null;
  color: IdentityTone | null;
  ctx: IdentityContext;
  notice: TabNotice | null;
  /** Other stored identities that could serve the tab now, in stored order (spec §8.2). */
  choices: ByUserId<ActingChoice>[];
  /**
   * The choice remembered for the PR's repo (else its owner) when its identity is stored; null
   * when none applies, and always null with no `choices` (no choices file is read then).
   */
  remembered: ByUserId<RememberedPayload> | null;
  /**
   * The acting candidates whose stored reach records the PR's owner as needing SAML authorising
   * (any snapshot age, not from a replaced credential), each with its validated
   * `/orgs/<login>/sso` link; always empty with no `choices` (no reach file is read then).
   */
  needsAuthorising: ByUserId<ActingNeedsAuthorisingPayload>[];
}

/**
 * What became of a `rebind`'s remember: written; refused (a newer or unreadable choices file,
 * never overwritten); failed (the write threw); or skipped (none asked, or nothing to choose
 * between). A refused or failed one fails nothing: the Keep or switch landed all the same.
 */
export type RememberOutcome = "written" | "refused" | "failed" | "skipped";

/** What `rebind` did: the context serving the PR now, and what became of its remember. */
export interface RebindAnswer {
  ctx: IdentityContext;
  remember: RememberOutcome;
}

/**
 * One incarnation of a PR's binding: a user served by one context in one principal epoch (its
 * account's generation), from bind to end.
 */
export interface BindingIncarnation {
  /** Opaque: this process's nonce, a number it never gives again, and the principal epoch. */
  readonly incarnation: string;
  readonly identity: SessionIdentity;
  readonly ctx: IdentityContext;
  /** The context's account generation it started in: any principal transition moves it. */
  readonly generation: number;
}

/** Which identity serves each PR, and which context served it last. In memory per process; spec §5. */
export interface SessionBindings {
  identityOf(ref: PrRef): SessionIdentity | undefined;
  /**
   * Binds an unbound PR (to `prefer` when usable, else the default identity), re-routes a
   * PR whose user is no longer stored, or an unbound or provisional one meeting an unusable
   * `prefer` (through routing, spec §7; else to the default identity; an unbound or `"fallback"`
   * one naming a pinned identity the keychain refused binds to it instead), migrates a PR whose
   * recorded context no longer serves its user, records the serving context, and returns it.
   * Single-flight per PR.
   * Default identity unknown (storedUserId() null: user not known yet, or nothing stored):
   * leaves the PR unbound, records it on the default context and returns that context,
   * whose account answers 401 as today when signed out. A binding made without a
   * preference is provisional: a later call naming a usable identity moves it silently.
   * `exact`: a PR left bound to another user than `prefer` throws IdentityChangedError
   * (what every PR request naming an identity gets; `GET …/acting` learns the binding).
   * `route`: on `GET …/acting` with no preference, routes an unbound or `"fallback"` PR.
   * `write`: `"content"` (a route whose `mutation` is `"github"`) or `"other"`. A GitHub-mutating write — named or not — or
   * any named write on an unbound or `"fallback"` PR routes it first when routing has a choice,
   * ignoring `prefer` (once per PR: it becomes `"routed"`). A tab binds through its acting read
   * before it writes, so such a write comes from a tab whose binding is gone (a restart, a
   * dropped guess), was taken by a header-less read, or had no acting answer yet; its identity
   * is the server's to decide (spec §8.1), never the write's. With `exact` and `prefer`, routing
   * to another identity throws IdentityChangedError (never re-routed, AGENTS.md §6); routing a
   * guess sets the notice, so a content write is held as unanswered (spec §8.2). With nothing
   * for routing to choose (one identity), 4a's path.
   */
  resolve(
    ref: PrRef,
    prefer?: SessionIdentity,
    options?: { exact?: boolean; route?: { via?: readonly string[] }; write?: "content" | "other" },
  ): Promise<IdentityContext>;
  /** The context recorded at the PR's last resolution; null when none. Builds nothing. */
  servedBy(ref: PrRef): IdentityContext | null;
  /**
   * The PR's live binding as a scoped read uses it: its incarnation, its user and the context
   * its last resolution recorded; null when it has no binding or no record. A new user or
   * serving context, an eviction or a drop ends an incarnation, and so does any principal
   * transition of its context (a sign-out, a sign-in, a re-authentication, the default moving
   * to another user, a retirement), at that transition; none is ever given again, in this
   * process or another. One whose context no longer serves its user by the settings as stored
   * now (another process's edit, before any transition or sweep here) is ended when read, and
   * deleted, so a restore never revives it. A read that checks its incarnation again knows the
   * binding it started under still stands. Never resolves, routes, binds, builds or retires
   * anything.
   */
  incarnationOf(ref: PrRef): BindingIncarnation | null;
  /** The PRs whose recorded context is `ctx`. */
  servedRefs(ctx: IdentityContext): PrRef[];
  /**
   * The context for work no request resolved (polls, observations, acknowledgements; reads
   * only): the PR's record while that context is live, else its binding's context, else the
   * live context a window's hint names (`noteRemembered`), else the default. A binding whose
   * user was removed reads as the default, the identity its next request re-routes it to; the
   * binding itself moves, with its notice, only then. Records nothing; never throws
   * UnknownIdentityError.
   */
  contextOf(ref: PrRef): IdentityContext;
  /**
   * The context that holds the PR's per-PR state: its record, else the context its binding
   * resolves to if that context exists (unbound: the live context its hint names, else the
   * default). Builds nothing.
   */
  heldBy(ref: PrRef): IdentityContext | null;
  /**
   * The default changed users. `wasServing`: the user it served, not signed out, before the
   * change (null: it was signed out). Each PR recorded on the default whose bound user is
   * still stored and is no longer the default's stored user:
   * - bound to `wasServing`: leaves it (its per-PR state goes, its record is cleared; its
   *   binding stays), to be served as its own user;
   * - otherwise (the default was signed out): follows the default's new user in place, as
   *   a removal does; record and session stay, and the default's own change resets them.
   * A PR whose user is no longer stored is left for `resolve` to re-route in place.
   * Idempotent. Returns the PRs it moved off the default.
   */
  migrateDefault(wasServing: string | null, opts?: { unconfirmed?: boolean }): PrRef[];
  notice(ref: PrRef): TabNotice | null;
  /**
   * Whether automatic background GitHub writes for this PR (such as migrating legacy local
   * drafts during session open) are safe to run: false while an unanswered notice stands or
   * while a multi-identity PR is still on an unrouted `"fallback"` binding.
   */
  confirmedForWrites(ref: PrRef): boolean;
  /**
   * What the PR's tab acts as now (call it right after `resolve`); null while it is unbound
   * (no default identity). Reads no credential.
   */
  acting(ref: PrRef): ActingAnswer | null;
  /**
   * The tab's explicit choice, single-flight with `resolve`. The PR is resolved first; `from`
   * (the identity the tab believes it acts as) must be its binding, else IdentityChangedError.
   * The bound identity is Keep: the notice is cleared. Another identity must be usable, else
   * IdentityNotSignedInError and nothing moves; then the binding moves and the notice is
   * cleared. The PR leaves its recorded context (its full per-PR reset) only when the chosen
   * identity is served by another context.
   * `remember` (spec §7): once the Keep or switch landed, the identity is remembered for the
   * PR's repo or owner (only when another identity could serve: one identity writes no choices
   * file). A refused or failed write fails nothing (`remember`). A written one settles the
   * other bound PRs in scope in the background, each in its own flight (see `settleScope`).
   */
  rebind(
    ref: PrRef,
    identity: SessionIdentity,
    from?: SessionIdentity,
    remember?: RememberScope,
  ): Promise<RebindAnswer>;
  /**
   * Forgets the choice remembered for the PR's repo (the entry `lookup` answers), single-flight
   * with `resolve`, when it is `expected` (the one the tab shows); else RememberedChangedError
   * and nothing is removed. The PRs in that scope then settle in the background, as after a
   * remember (`settleScope`). Nothing with one identity.
   */
  forget(ref: PrRef, expected: RememberedChoice): Promise<void>;
  /** Every bound PR. */
  boundRefs(): PrRef[];
  /**
   * The window's latest tab identities, called only for an accepted lease (an empty map when the
   * presence carried none): replaces that window's hints. A hint counts for an unbound PR some
   * window shows, from a live window, only through `contexts.liveFor` (never builds). Two windows
   * naming different identities: the most recent update wins. Returns nothing; moves are reported
   * through `hooks.backgroundMoved`.
   */
  noteRemembered(window: string, acting: ReadonlyMap<string, string>): void;
  /**
   * The binding and its record alone, with no per-PR reset: what a resolution that raced
   * this caller leaves behind (tests reproduce races with it).
   */
  bind(ref: PrRef, identity: SessionIdentity): void;
  /**
   * A use of the PR's binding outside its resolution chain: a request served as what `resolve`
   * answered, from the resolve until its response ends. It counts as a flight in progress, so
   * no eviction drops the binding (and its notice) between the resolve and what the request
   * does with it. Answers the release; releasing evicts nothing (the next moment does).
   */
  hold(ref: PrRef): () => void;
  /**
   * Evicts, memory only, each PR in `refs` (default: every PR held here) that is evictable now:
   * no window shows it (`hooks.shown`), it has no session (`hooks.sessionKeys`) and no flight is
   * in progress (`resolve`, `rebind`, `forget`, a settle, a `hold`). Its binding, record and
   * unanswered notice go; nothing else does (no `leave`: its per-PR state, owed Viewed records
   * included, stays). A reopen binds it again as at boot. Also run at each flight's end.
   * Answers the PRs evicted.
   */
  evictIdle(refs?: Iterable<PrRef>): PrRef[];
}

export interface SessionBindingsHooks {
  /**
   * `ref` leaves `from`, the context recorded as serving it (null: none recorded): the
   * server runs the PR's full per-PR reset there (controllers, viewer slice, session).
   */
  leave(ref: PrRef, from: IdentityContext | null): void;
  /**
   * What the PR's tab acts as changed for another reason than its first binding: its user
   * (a switch, a re-route, a follow in place), its serving context (a migration), or its
   * notice. The server tells the tabs (`pr-acting`).
   */
  changed?(ref: PrRef): void;
  /**
   * Whether some window shows a tab for the PR (the server: it leases the PR). Absent: every
   * PR counts as shown, so a remembered choice never drops a binding.
   */
  shown?(ref: PrRef): boolean;
  /**
   * The keys (`legacyKey`) of the PRs with a session, open or opening (the server: its session
   * manager's). Read once per eviction sweep. Absent: every PR counts as having one, so nothing
   * is ever evicted.
   */
  sessionKeys?(): ReadonlySet<string>;
  /**
   * These PRs' `contextOf` changed (before ≠ after) where `leave` did not already cover it: a
   * first bind, an unrecorded binding dropped, a hint change, or the creation or retirement of
   * the context a hint names. (A recorded PR that moves always leaves its record.) The server
   * forgets them in the poller, reads them again as their new identity and tells their tabs.
   * Absent: nothing is tracked (and no lifecycle listener is registered).
   */
  backgroundMoved?(refs: readonly PrRef[]): void;
  /** Whether a window's presence lease is live (`owners.windowLive`). Absent: every window is. */
  windowLive?(window: string): boolean;
}

interface Binding {
  ref: PrRef;
  userId: string;
  /** false: named or chosen. "fallback": header-less default (4a). "routed": chosen by routing. */
  provisional: false | "fallback" | "routed";
  /** The login settings named when it was bound: a removed user is no longer in them. */
  login: string | null;
  /**
   * Set when routing bound it: why routing picked it. A routed PR is not routed again in the
   * process (spec §11), so a re-route away from an unusable preference reuses it.
   */
  routedReason?: TabNoticeReason;
}

/**
 * The context a PR's last resolution recorded, and its binding's incarnation while one stands
 * (`renew`): none while the PR is unbound or its context does not serve its user. Leaving the
 * record ends the incarnation with it.
 */
interface ServingRecord {
  readonly ref: PrRef;
  readonly ctx: IdentityContext;
  readonly live?: BindingIncarnation;
}

/**
 * The next binding incarnation, in principal epoch `generation`: one counter for the whole
 * process that only goes up, so no incarnation is ever given again, whichever bindings,
 * eviction or rebind came between; behind this process's own nonce, so none from an earlier
 * process (the counter restarts) matches.
 */
const incarnationNonce = randomUUID();
let lastIncarnation = 0;
const nextIncarnation = (generation: number): string =>
  `${incarnationNonce}.${++lastIncarnation}.${generation}`;

/** Whether `ctx` can serve a hinted PR: its account is not signed out (nor still loading). */
const serves = (ctx: IdentityContext): boolean => ctx.account.state().kind !== "signed-out";

/**
 * `deps.router`: routes a new tab's PR (`resolve`'s `route`) and a re-route (spec §7); absent,
 * every binding is 4a's default. `deps.choices`: the host's remembered choices, the same lazily
 * opened store the router reads; read only to check a guess against a choice remembered while
 * routing ran. `deps.reach`: the host's persisted reach, the same lazily opened store; read only
 * for an acting answer with choices (its SAML needs-authorising orgs for the PR's owner).
 */
export const createSessionBindings = (
  contexts: IdentityContexts,
  hooks: SessionBindingsHooks,
  deps?: { router?: Router; choices?: () => IdentityChoices; reach?: () => IdentityReachStore },
): SessionBindings => {
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each PR's bound user, by ref key
  const bound = new Map<string, Binding>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: the context each PR's last resolution recorded, and its binding's incarnation, by ref key
  const records = new Map<string, ServingRecord>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: unanswered tab identity notices, by ref key
  const notices = new Map<string, TabNotice>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: each PR's resolution chain (single-flight)
  const flights = new Map<string, Promise<unknown>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: each PR's uses held outside its flights (`hold`), counted
  const holds = new Map<string, number>();
  /**
   * Each window's latest tab identities (PR key → the PR and the user its tab names), by window
   * id in update order: an update re-inserts its window, so the most recent one is last. Kept
   * per window because several windows share one server and each update replaces only its own
   * window's; which updates are accepted (`seq`) and which windows still lease stay with the
   * server's lease registry (`prOwners`), asked through `hooks.windowLive`.
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each window's tab identity hints, by window id
  const hints = new Map<string, Map<string, { ref: PrRef; userId: string }>>();
  /** Background moves are tracked only for a host that hears of them. */
  const tracking = hooks.backgroundMoved !== undefined;
  /**
   * The PRs whose resolution (`movingAsync`) is under way: it reports the PR's move when it
   * ends, so a context created meanwhile leaves the PR to it. One at a time per PR (its flight).
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: PRs whose resolution compares their context at its end
  const comparing = new Set<string>();

  /**
   * After the PR's binding or record changed: a binding whose user, serving context or
   * principal epoch is new starts a new incarnation; one with either gone, or recorded on a
   * context that does not serve its user now (retired, or the default serving another), has
   * none.
   */
  const renew = (key: string): void => {
    const recorded = records.get(key);
    if (recorded === undefined) return;
    const { ref, ctx, live: was } = recorded;
    const userId = bound.get(key)?.userId;
    if (userId === undefined || contexts.servedNow(ctx) !== userId) {
      if (was !== undefined) records.set(key, { ref, ctx });
      return;
    }
    const generation = ctx.account.generation();
    if (was?.identity.userId === userId && was.generation === generation) return;
    const live = {
      incarnation: nextIncarnation(generation),
      identity: { userId },
      ctx,
      generation,
    };
    records.set(key, { ref, ctx, live });
  };

  /**
   * Ends every incarnation on `ctx`, at its principal transition or retirement: whatever was
   * read under them was read as a principal that no longer stands. Their bindings' next
   * resolution starts new ones.
   */
  const endIncarnationsOn = (ctx: IdentityContext): void => {
    for (const [key, { ref, live }] of records) {
      if (live?.ctx === ctx) records.set(key, { ref, ctx });
    }
  };
  /** Ends `ctx`'s incarnations at each of its account's transitions, from now on. */
  const followTransitions = (ctx: IdentityContext): void => {
    ctx.scope.add(
      ctx.account.registerScoped({
        name: "binding incarnations",
        reset: () => endIncarnationsOn(ctx),
      }),
    );
  };
  for (const ctx of contexts.live()) followTransitions(ctx);
  contexts.onCreated(followTransitions);
  contexts.onRetired(endIncarnationsOn);

  const storedIdentities = () => contexts.default.account.identities();
  const loginOf = (userId: string): string | null =>
    storedIdentities().find((i) => i.userId === userId)?.login ?? null;

  const setBinding = (
    ref: PrRef,
    userId: string,
    provisional: Binding["provisional"],
    reason?: TabNoticeReason,
  ): void => {
    const key = legacyKey(ref);
    const previous = bound.get(key);
    const login = loginOf(userId) ?? (previous?.userId === userId ? previous.login : null);
    bound.set(key, {
      ref,
      userId,
      provisional,
      login,
      ...(reason ? { routedReason: reason } : {}),
    });
    renew(key);
    if (previous !== undefined && previous.userId !== userId) hooks.changed?.(ref);
  };

  /** The user the most recent live window's hint names for the PR key; lapsed windows go. */
  const hintedUserOf = (key: string): string | null => {
    let userId: string | null = null;
    const prunedRefs = new Map<string, PrRef>();
    for (const [window, acting] of hints) {
      if (!(hooks.windowLive?.(window) ?? true)) {
        for (const [refK, entry] of acting) {
          if (!bound.has(refK)) prunedRefs.set(refK, entry.ref);
        }
        hints.delete(window);
        continue;
      }
      userId = acting.get(key)?.userId ?? userId;
    }
    if (prunedRefs.size > 0 && hooks.backgroundMoved) {
      const moved = [...prunedRefs.values()];
      queueMicrotask(() => {
        const stillUnbound = moved.filter((ref) => !bound.has(legacyKey(ref)));
        if (stillUnbound.length > 0) hooks.backgroundMoved?.(stillUnbound);
      });
    }
    return userId;
  };

  /**
   * The context an unbound PR's hint gives: the named user's live context (`liveFor`: builds
   * nothing, reads no credential) while it can serve, when some window shows the PR; else null.
   * A live context that is signed out (a refused keychain, a rejected token) or still loading
   * leaves the PR on the default; the PR moves once it serves (the `onCreated` listener below).
   */
  const hinted = (ref: PrRef): IdentityContext | null => {
    if (hints.size === 0) return null;
    const userId = hintedUserOf(legacyKey(ref));
    if (userId === null || !(hooks.shown?.(ref) ?? true)) return null;
    const ctx = contexts.liveFor({ userId });
    return ctx !== null && serves(ctx) ? ctx : null;
  };

  /** The unbound PRs whose winning hint names `userId`. */
  const hintedRefsOf = (userId: string): PrRef[] => {
    const refs = new Map<string, PrRef>();
    for (const acting of hints.values()) {
      for (const [key, hint] of acting) {
        if (hint.userId === userId && !bound.has(key)) refs.set(key, hint.ref);
      }
    }
    return [...refs].filter(([key]) => hintedUserOf(key) === userId).map(([, ref]) => ref);
  };

  const contextOf = (ref: PrRef): IdentityContext => {
    const key = legacyKey(ref);
    const recorded = records.get(key)?.ctx;
    if (recorded !== undefined && contexts.isLive(recorded)) return recorded;
    const binding = bound.get(key);
    if (binding === undefined) return hinted(ref) ?? contexts.default;
    try {
      return contexts.contextFor(binding);
    } catch (error) {
      if (error instanceof UnknownIdentityError) return contexts.default;
      throw error;
    }
  };

  /** `contextOf`, or null when none can be had now (the contexts are disposed). */
  const contextNow = (ref: PrRef): IdentityContext | null => {
    try {
      return contextOf(ref);
    } catch {
      return null;
    }
  };

  /** Reports the PRs whose `contextOf` is no longer what `before` (in the same order) held. */
  const reportMoves = (
    refs: readonly PrRef[],
    before: readonly (IdentityContext | null)[],
  ): void => {
    const moved = refs.filter((ref, i) => {
      const after = contextNow(ref);
      return before[i] !== null && after !== null && after !== before[i];
    });
    if (moved.length > 0) hooks.backgroundMoved?.(moved);
  };

  /**
   * What `moving` compares: the PR's `contextOf` before a change, or null when nothing need be
   * compared. A PR with a record already has every move covered: its record changes context only
   * through `leaveRecord` or `drop`, whose `leave` resets it and whose `changed` tells its tabs.
   * What is left is a PR with no record: a first bind, or an unrecorded binding dropped.
   */
  const contextBefore = (ref: PrRef): IdentityContext | null =>
    records.has(legacyKey(ref)) ? null : contextNow(ref);

  /** Runs `change` on the PR and reports it when its `contextOf` moved (by effect, I5). */
  const moving = <T>(ref: PrRef, change: () => T): T => {
    if (!tracking) return change();
    const before = contextBefore(ref);
    try {
      return change();
    } finally {
      reportMoves([ref], [before]);
    }
  };
  const movingAsync = async <T>(ref: PrRef, change: () => Promise<T>): Promise<T> => {
    if (!tracking) return change();
    const key = legacyKey(ref);
    const before = contextBefore(ref);
    comparing.add(key);
    try {
      return await change();
    } finally {
      comparing.delete(key);
      reportMoves([ref], [before]);
    }
  };

  /** The PR leaves its recorded context: its per-PR state there goes, and so does the record. */
  const leaveRecord = (ref: PrRef): void => {
    const key = legacyKey(ref);
    hooks.leave(ref, records.get(key)?.ctx ?? null);
    records.delete(key);
    hooks.changed?.(ref);
  };

  const clearNotice = (ref: PrRef): void => {
    if (notices.delete(legacyKey(ref))) hooks.changed?.(ref);
  };

  /** Records `ctx` as serving the PR: its binding's incarnation stands while its context does. */
  const record = (ref: PrRef, ctx: IdentityContext): IdentityContext => {
    const key = legacyKey(ref);
    const was = records.get(key);
    records.set(key, was?.ctx === ctx && was.live ? { ref, ctx, live: was.live } : { ref, ctx });
    renew(key);
    return ctx;
  };

  /**
   * The stored identities other than `userId` that could serve a tab now, in stored order.
   * Read without a credential (`canActNow`): checking an identity no context serves for real
   * would read its keychain entry only to decide whether to show a notice.
   */
  const choicesBesides = (userId: string): ByUserId<ActingChoice>[] =>
    actingCandidates(contexts)
      .filter((i) => i.userId !== userId)
      .map((i) => ({
        userId: i.userId,
        login: i.login,
        color: i.color,
        label: i.label ?? null,
      }));

  /** Acting candidates whose stored reach says `ref.owner` withholds itself by SAML. */
  const needsAuthorisingFor = (ref: PrRef): ByUserId<ActingNeedsAuthorisingPayload>[] => {
    if (!deps?.reach) return [];
    const reach = deps.reach();
    const profile = contexts.default.account.host();
    return actingCandidates(contexts).flatMap((identity) =>
      withheldSsoOrgsOf(reach, identity).flatMap((org) =>
        org.login !== null && sameLogin(org.login, ref.owner)
          ? [
              {
                userId: identity.userId,
                login: identity.login,
                org: org.login,
                url: ssoAuthoriseUrl(profile, org.login),
              },
            ]
          : [],
      ),
    );
  };

  /** A notice only when there is a choice: another usable identity than the one served. */
  const noticeIfChoice = (
    ref: PrRef,
    from: Binding | SessionIdentity,
    to: string,
    reason: TabNoticeReason = "default",
  ): void => {
    if (from.userId === to) return;
    if (choicesBesides(to).length === 0) {
      clearNotice(ref);
      return;
    }
    const login = "login" in from ? from.login : null;
    notices.set(legacyKey(ref), {
      reason,
      from: { userId: from.userId, login: loginOf(from.userId) ?? login },
    });
    hooks.changed?.(ref);
  };

  /**
   * Routes `ref` (spec §8.1); null when the router has nothing to choose. A winner with no live
   * context whose credential turns out dead is re-decided once with no new reads (a second dead
   * winner is bound as is, and meets 4a's identity-signed-out).
   */
  const routeOf = async (
    ref: PrRef,
    input: { via?: readonly string[]; exclude?: string },
  ): Promise<RouteOutcome | null> => {
    const routed = (await deps?.router?.route(ref, input)) ?? null;
    if (routed === null) return null;
    const { outcome } = routed;
    const winner = routed.input.candidates.find((c) => c.userId === outcome.userId);
    if (winner && !winner.live && !(await contexts.usable({ userId: outcome.userId }))) {
      return redecide(routed.input, outcome.userId);
    }
    return outcome;
  };

  /**
   * A re-route (spec §7): the PR moves off `from` (removed, or named but not usable) to the
   * identity routing picks among the others, concrete, with the notice when there is a choice.
   * False when routing had nothing to choose: the caller keeps 4a's re-route to the default.
   * A binding that moved while routing ran is left as it is (true). Runs inside whichever
   * request met the re-route, a write included.
   */
  const reroute = async (
    ref: PrRef,
    from: Binding | SessionIdentity,
    before: Binding | undefined,
  ): Promise<boolean> => {
    const outcome = await routeOf(ref, { exclude: from.userId });
    if (outcome === null) return false;
    if (bound.get(legacyKey(ref)) !== before) return true;
    setBinding(ref, outcome.userId, false);
    noticeIfChoice(ref, from, outcome.userId, routedReason(outcome));
    return true;
  };

  /**
   * Routes an unbound or "fallback" PR once (spec §8.1) and binds it "routed", with the guess
   * notice when there is a choice and no remembered choice landed meanwhile. False when routing
   * had nothing to choose; a binding that moved while routing ran is left as it is.
   */
  const routeUnrouted = async (
    ref: PrRef,
    input: { via?: readonly string[] },
  ): Promise<boolean> => {
    const key = legacyKey(ref);
    const outcome = await routeOf(ref, input);
    if (outcome === null) return false;
    const current = bound.get(key);
    if (current !== undefined && current.provisional !== "fallback") return true;
    if (current !== undefined && current.userId !== outcome.userId) leaveRecord(ref);
    setBinding(ref, outcome.userId, "routed", routedReason(outcome));
    if (outcome.guess !== null && choicesBesides(outcome.userId).length > 0) {
      const remembered = deps?.choices?.().lookup(ref.owner, ref.repo)?.userId ?? null;
      if (remembered !== outcome.userId) {
        notices.set(key, { reason: outcome.guess, from: null });
        // A new binding's acting response carries the guess. A "fallback" binding may
        // already be shown elsewhere (another window, the boot pre-open's tab): tell them.
        if (current !== undefined) hooks.changed?.(ref);
      }
    }
    return true;
  };

  const resolveNow = async (
    ref: PrRef,
    named: SessionIdentity | undefined,
    route?: { via?: readonly string[] },
    write?: "content" | "other",
    followed = false,
  ): Promise<IdentityContext> => {
    const key = legacyKey(ref);
    let prefer = named;

    // A content write (named or not) or any named write on an unrouted PR routes first when
    // routing has a choice, ignoring any named identity (see `resolve`'s `write`); `exact` then
    // refuses another identity, and a guess notice holds a content write. With nothing for
    // routing to choose, 4a's path runs below.
    if (deps?.router && (write === "content" || (write === "other" && prefer))) {
      const before = bound.get(key);
      if (
        (before === undefined || before.provisional === "fallback") &&
        (await routeUnrouted(ref, {}))
      )
        prefer = undefined;
    }

    // A preference binds an unbound PR, moves a provisional ("fallback" or "routed") one
    // silently and clears its notice, and makes a provisional one naming the same user
    // concrete while keeping its notice. It never moves a concrete binding.
    // An unbound or "fallback" PR meeting a preference that is not usable is re-routed away
    // from it (spec §7): it becomes concrete, with a notice when there is a choice. With
    // nothing for routing to choose, a provisional binding stays where it is and an unbound
    // one goes to the default identity below. A "routed" binding is not routed again (once
    // per PR per process, spec §11): it stays, concrete, its notice giving routing's reason.
    // The restore binding: an unbound or "fallback" PR whose preference is a pinned identity the
    // keychain refused binds to it as a usable one would, with no re-route and no notice. A
    // refused keychain read is recoverable by Try again, and moving the tab would lose the
    // identity it remembers (the same shape as routing's second dead winner, bound as is). The
    // context is the one `usable` just built: no further credential read.
    if (prefer) {
      const before = bound.get(key);
      if (before?.userId === prefer.userId) {
        if (before.provisional) bound.set(key, { ...before, provisional: false });
      } else if (before === undefined || before.provisional) {
        const usable = await contexts.usable(prefer);
        const now = bound.get(key);
        const live = usable ? null : contexts.liveFor(prefer);
        const restore =
          live !== null &&
          keychainRefused(live) &&
          (now === undefined || now.provisional === "fallback");
        if (
          (usable || restore) &&
          (now === undefined || now.provisional) &&
          now?.userId !== prefer.userId
        ) {
          if (now !== undefined) leaveRecord(ref);
          clearNotice(ref);
          setBinding(ref, prefer.userId, false);
        } else if (
          !usable &&
          (now === undefined || now.provisional) &&
          now?.userId !== prefer.userId
        ) {
          const moved = now?.provisional === "routed" ? false : await reroute(ref, prefer, now);
          if (!moved && now !== undefined && bound.get(key) === now) {
            bound.set(key, { ...now, provisional: false });
            noticeIfChoice(ref, prefer, now.userId, now.routedReason);
          }
        }
      }
    }

    let binding = bound.get(key);
    if (
      route &&
      deps?.router &&
      !prefer &&
      (binding === undefined || binding.provisional === "fallback")
    ) {
      await routeUnrouted(ref, route.via === undefined ? {} : { via: route.via });
      binding = bound.get(key);
    }

    if (binding === undefined) {
      const fallback = contexts.defaultIdentity();
      if (fallback === null) return record(ref, contexts.default);
      setBinding(ref, fallback.userId, prefer === undefined ? "fallback" : false);
      // A preference that is not usable, with nothing for routing to choose: the default.
      if (prefer) noticeIfChoice(ref, prefer, fallback.userId);
      binding = bound.get(key)!;
    }

    // Its user is no longer stored: re-routed (spec §7) to the identity routing picks among
    // the others, else to the default identity. Rebound to the user its record's context
    // serves (the default), it stays in place (record and session stay; the default's own
    // account change reset it); otherwise its record moves below.
    if (
      contexts.default.account.storedUserId() !== binding.userId &&
      !storedIdentities().some((i) => i.userId === binding!.userId)
    ) {
      const fallback = contexts.defaultIdentity();
      if (fallback === null) {
        bound.delete(key);
        renew(key);
        clearNotice(ref);
        const recorded = records.get(key)?.ctx;
        if (recorded !== undefined && recorded !== contexts.default) leaveRecord(ref);
        return record(ref, contexts.default);
      }
      if (!(await reroute(ref, binding, binding))) {
        noticeIfChoice(ref, binding, fallback.userId);
        setBinding(ref, fallback.userId, false);
      }
      binding = bound.get(key)!;
    }

    // The default changed users while signed out and no reset has run yet: a provisional PR
    // follows the new user in place (see migrateDefault). A concrete binding stays on its user.
    const storedDefault = contexts.default.account.storedUserId();
    if (
      records.get(key)?.ctx === contexts.default &&
      binding.provisional &&
      storedDefault !== null &&
      binding.userId !== storedDefault &&
      contexts.default.account.state().kind === "signed-out"
    ) {
      setBinding(ref, storedDefault, binding.provisional);
      binding = bound.get(key)!;
    }

    // Migration: a record that no longer serves the binding (the default changed users, or
    // a pinned context retired) leaves; the context that serves it now is recorded.
    const ctx = contexts.contextFor(binding);
    // The default still serves the user before the binding's: nothing it holds is this user's.
    if (ctx === contexts.default && contexts.isFollowing(binding.userId)) {
      if (followed) throw new IdentityLoadingError();
      await contexts.follow();
      return await resolveNow(ref, named, route, write, true);
    }
    const recorded = records.get(key)?.ctx;
    if (recorded !== undefined && recorded !== ctx) leaveRecord(ref);
    return record(ref, ctx);
  };

  /** `exact`: the PR must be bound to `named` (when bound at all). */
  const requireBound = (ref: PrRef, named: SessionIdentity, ctx: IdentityContext): void => {
    const binding = bound.get(legacyKey(ref));
    if (binding !== undefined && binding.userId !== named.userId) {
      throw new IdentityChangedError(ctx);
    }
  };

  const rebindNow = async (
    ref: PrRef,
    identity: SessionIdentity,
    from: SessionIdentity | undefined,
  ): Promise<IdentityContext> => {
    const key = legacyKey(ref);
    const served = await resolveNow(ref, from);
    // Defensive: the request entry already refused a stale tab; this covers a switch that
    // landed between that check and this flight (three requests racing).
    if (from) requireBound(ref, from, served);
    const current = bound.get(key);
    if (current?.userId === identity.userId) {
      // Keep is the tab's explicit choice: a provisional binding becomes concrete.
      if (current.provisional) bound.set(key, { ...current, provisional: false });
      clearNotice(ref);
      return served;
    }
    if (!(await contexts.usable(identity))) throw new IdentityNotSignedInError();
    const ctx = contexts.contextFor(identity);
    // Only a move to another context drops what the PR holds there (Keep returned above).
    if (records.get(key)?.ctx !== ctx) leaveRecord(ref);
    clearNotice(ref);
    setBinding(ref, identity.userId, false);
    return record(ref, ctx);
  };

  /** An unanswered guess: a new tab's notice (`from: null`), not a re-route's. */
  const guessed = (key: string): boolean => notices.get(key)?.from === null;

  /**
   * Remembers `userId` for `ref`'s repo or owner. Skipped when there is nothing to choose
   * between (no other identity could serve: no choices file is touched, spec §12).
   */
  const rememberChoice = (ref: PrRef, userId: string, scope: RememberScope): RememberOutcome => {
    if (!deps?.choices || choicesBesides(userId).length === 0) return "skipped";
    try {
      return deps.choices().remember(ref.owner, ref.repo, scope, userId) ? "written" : "refused";
    } catch (error) {
      console.error("purr: could not write the remembered identity choice:", error);
      return "failed";
    }
  };

  /** The choice remembered for `ref`'s repo or owner, when its identity is stored. */
  const rememberedFor = (ref: PrRef): ByUserId<RememberedPayload> | null => {
    const found = deps?.choices?.().lookup(ref.owner, ref.repo) ?? null;
    if (found === null) return null;
    const login = loginOf(found.userId);
    return login === null ? null : { scope: found.scope, userId: found.userId, login };
  };

  /**
   * The PR is forgotten: no binding, no notice, its record left (its full per-PR reset) when
   * it has one. Its next acting read routes it again. Clients holding its answer re-read it,
   * record or not.
   */
  const drop = (ref: PrRef): void => {
    const key = legacyKey(ref);
    bound.delete(key);
    notices.delete(key);
    const recorded = records.get(key);
    if (recorded !== undefined) {
      hooks.leave(ref, recorded.ctx);
      records.delete(key);
    }
    hooks.changed?.(ref);
  };

  /**
   * A choice remembered for `scope` around `of` was written or forgotten (spec §7). Every bound
   * PR in scope re-reads (its answer's `remembered` changed); open tabs never move. Each other
   * PR, in its own flight, by the choice that applies to it now (its repo's, else its owner's:
   * an owner choice under a repo entry for someone else answers nothing):
   * - bound to that choice's identity with an unanswered guess: the choice answers it;
   * - otherwise with an unanswered guess and shown by no window: dropped, so reopening it
   *   routes by the choice that applies now.
   * `of` itself is the asking tab's PR, settled by its own answer: it only re-reads.
   * Each flight is queued before the first await, so a caller need not wait for them.
   */
  const settleScope = async (of: PrRef, scope: RememberScope): Promise<void> => {
    const ofKey = legacyKey(of);
    const settling: Promise<void>[] = [];
    for (const [key, { ref }] of bound) {
      if (!inScope(ref, of, scope)) continue;
      if (key === ofKey) {
        hooks.changed?.(ref);
        continue;
      }
      settling.push(
        inFlight(ref, async () => {
          const binding = bound.get(key);
          if (binding === undefined) return;
          if (guessed(key) && binding.userId === rememberedFor(ref)?.userId) clearNotice(ref);
          else if (guessed(key) && !(hooks.shown?.(ref) ?? true)) moving(ref, () => drop(ref));
          else hooks.changed?.(ref);
        }),
      );
    }
    for (const result of await Promise.allSettled(settling)) {
      if (result.status === "rejected") settleFailed(result.reason);
    }
  };

  /** Runs `step` after every earlier resolution of the PR: one at a time per PR. */
  const inFlight = <T>(ref: PrRef, step: () => Promise<T>): Promise<T> => {
    const key = legacyKey(ref);
    const run = (flights.get(key) ?? Promise.resolve()).catch(() => undefined).then(step);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    flights.set(key, settled);
    void settled.then(() => {
      if (flights.get(key) !== settled) return;
      flights.delete(key);
      evictIfIdle(key);
    });
    return run;
  };

  /**
   * Whether the PR's binding can go (spec S4-05): no window shows it, it has no session, and no
   * flight (nor held use) is in progress.
   */
  const evictable = (
    key: string,
    ref: PrRef,
    sessionKeys: () => ReadonlySet<string> | undefined,
  ): boolean =>
    !flights.has(key) &&
    !holds.has(key) &&
    !(hooks.shown?.(ref) ?? true) &&
    !(sessionKeys()?.has(key) ?? true);

  /** The session keys read at most once, and only when a PR gets that far. */
  const sessionKeysOnce = (): (() => ReadonlySet<string> | undefined) => {
    let keys: ReadonlySet<string> | undefined;
    let read = false;
    return () => {
      if (!read) {
        keys = hooks.sessionKeys?.();
        read = true;
      }
      return keys;
    };
  };

  /**
   * Forgets the PR's binding, record and unanswered notice: memory only. Never `drop` or
   * `leaveRecord`, whose `leave` resets the PR's per-PR state (owed Viewed records go with it).
   * Its next resolution binds it as at boot: a guess is routed and asked about again.
   */
  const evict = (key: string): PrRef | null => {
    const ref = bound.get(key)?.ref ?? records.get(key)?.ref ?? null;
    if (ref === null) return null;
    const before = tracking ? contextNow(ref) : null;
    bound.delete(key);
    records.delete(key);
    notices.delete(key);
    if (tracking) reportMoves([ref], [before]);
    // As after a drop: a client still holding its answer re-reads it.
    hooks.changed?.(ref);
    return ref;
  };

  const evictIfIdle = (key: string, sessionKeys = sessionKeysOnce()): PrRef | null => {
    const ref = bound.get(key)?.ref ?? records.get(key)?.ref;
    return ref !== undefined && evictable(key, ref, sessionKeys) ? evict(key) : null;
  };

  /**
   * The unbound PRs `hinted` gives `userId`'s context while it serves: its winning hint, shown,
   * and no record (which `contextOf` reads first).
   */
  const hintServedRefsOf = (userId: string): PrRef[] =>
    hintedRefsOf(userId).filter(
      (ref) => !records.has(legacyKey(ref)) && (hooks.shown?.(ref) ?? true),
    );

  // A pinned context starting or stopping serving (its first load settling, a sign-in, Try
  // again, a sign-out), or its retirement, moves the PRs hinted to its user. The context object
  // stays the same while its account changes, so `movingAsync`'s before/after cannot see these.
  // Reported from a later turn (`ready`'s callback, a microtask), never inside
  // `liveFor`/`isLive`, which can retire a context synchronously. The PRs a retiring context
  // served are the host's to forget at once, inside the retirement (`onRetired`): before any
  // read as their new identity starts, which a later forget would drop.
  if (tracking) {
    contexts.onCreated((ctx) => {
      if (ctx.kind === "default") return;
      const userId = ctx.kind.pinned;
      // Whether its hinted PRs were last reported on it. It starts loading, which reads signed
      // out: a context that settles signed out moves nothing yet. A PR whose resolution is
      // under way (its own tab binding it, which may be what built this context) is left to
      // that resolution's `movingAsync`, which reports it once, whatever it ends as. Its other
      // flights (a remembered choice settling or forgotten) report no move. Each PR must have
      // landed where `serving` says: one this context, retired meanwhile, no longer gives (its
      // retirement reported it) did not move now.
      let serving = false;
      const follow = (): void => {
        if (serves(ctx) === serving) return;
        serving = !serving;
        const moved = hintServedRefsOf(userId).filter(
          (ref) => !comparing.has(legacyKey(ref)) && (contextNow(ref) === ctx) === serving,
        );
        if (moved.length > 0) hooks.backgroundMoved?.(moved);
      };
      void ctx.account.ready.then(follow, follow);
      // Released with the context's scope, at its retirement.
      ctx.scope.add(ctx.account.onChange(() => queueMicrotask(follow)));
    });
    contexts.onRetired((ctx) => {
      if (ctx.kind === "default") return;
      const userId = ctx.kind.pinned;
      // Only a context that was serving held its hinted PRs; a signed-out one moved none.
      if (!serves(ctx)) return;
      queueMicrotask(() => {
        const refs = hintServedRefsOf(userId);
        reportMoves(
          refs,
          refs.map(() => ctx),
        );
      });
    });
  }

  return {
    identityOf(ref) {
      const binding = bound.get(legacyKey(ref));
      return binding === undefined ? undefined : { userId: binding.userId };
    },
    resolve(ref, prefer, options) {
      return inFlight(ref, () =>
        movingAsync(ref, async () => {
          const ctx = await resolveNow(ref, prefer, options?.route, options?.write);
          if (options?.exact && prefer) requireBound(ref, prefer, ctx);
          return ctx;
        }),
      );
    },
    servedBy(ref) {
      return records.get(legacyKey(ref))?.ctx ?? null;
    },
    servedRefs(ctx) {
      return [...records.values()].filter((r) => r.ctx === ctx).map((r) => r.ref);
    },
    contextOf,
    incarnationOf(ref) {
      const key = legacyKey(ref);
      const live = records.get(key)?.live;
      if (live === undefined) return null;
      // Valid only while its context serves the user it recorded, by the settings as stored
      // now: a change no transition here reported yet (another process's edit, a pinned user
      // removed before the sweep that retires it) ends it at once. Ended for good: a restore
      // never brings it back, and the binding's next resolution starts a new one.
      if (contexts.servedNow(live.ctx) === live.identity.userId) return live;
      records.set(key, { ref, ctx: live.ctx });
      return null;
    },
    heldBy(ref) {
      const recorded = records.get(legacyKey(ref))?.ctx;
      if (recorded !== undefined) return recorded;
      const binding = bound.get(legacyKey(ref));
      if (binding === undefined) return hinted(ref) ?? contexts.default;
      return contexts.liveFor(binding);
    },
    migrateDefault(wasServing, opts) {
      // The membership read refreshes the default's stored user before it is compared.
      const stored = new Set(storedIdentities().map((i) => i.userId));
      const storedDefault = contexts.default.account.storedUserId();
      const moved: PrRef[] = [];
      // Deleting the current entry while iterating a Map is safe.
      for (const [key, { ref, ctx }] of records) {
        if (ctx !== contexts.default) continue;
        const binding = bound.get(key);
        if (binding === undefined || binding.userId === storedDefault) continue;
        if (!stored.has(binding.userId)) continue;
        if (opts?.unconfirmed && binding.userId === wasServing && storedDefault !== null) {
          // Replacing an unconfirmed default identity ("Choose another", spec §5/§13):
          // rebind concretely in place without leaving the default so `viewedSync.owedTo`
          // survives and `GET .../acting` does not re-route back to the rejected identity.
          clearNotice(ref);
          setBinding(ref, storedDefault, false);
          hooks.changed?.(ref);
          continue;
        }
        if (binding.userId === wasServing || !binding.provisional) {
          leaveRecord(ref);
          moved.push(ref);
        } else if (storedDefault !== null) {
          setBinding(ref, storedDefault, binding.provisional);
        }
      }
      return moved;
    },
    notice(ref) {
      return notices.get(legacyKey(ref)) ?? null;
    },
    confirmedForWrites(ref) {
      const key = legacyKey(ref);
      if (notices.has(key)) return false;
      const binding = bound.get(key);
      if (binding === undefined) return storedIdentities().length <= 1;
      if (binding.provisional === "fallback" && choicesBesides(binding.userId).length > 0) {
        return false;
      }
      return true;
    },
    acting(ref) {
      const key = legacyKey(ref);
      const binding = bound.get(key);
      if (binding === undefined) return null;
      const identity = { userId: binding.userId };
      const stored = contexts.default.account.identities().find((i) => i.userId === binding.userId);
      const choices = choicesBesides(binding.userId);
      return {
        identity,
        login: loginOf(binding.userId) ?? binding.login ?? "",
        label: stored?.label ?? null,
        color: stored?.color ?? null,
        ctx: records.get(key)?.ctx ?? contexts.contextFor(identity),
        notice: notices.get(key) ?? null,
        choices,
        // One memoized stat of the choices file, and none with nothing to choose between.
        remembered: choices.length > 0 ? rememberedFor(ref) : null,
        // Likewise one memoized stat of the reach file, none with nothing to choose between.
        needsAuthorising: choices.length > 0 ? needsAuthorisingFor(ref) : [],
      };
    },
    async rebind(ref, identity, from, remember) {
      const answer = await inFlight(ref, () =>
        movingAsync(ref, async () => ({
          ctx: await rebindNow(ref, identity, from),
          remember:
            remember === undefined
              ? ("skipped" as const)
              : rememberChoice(ref, identity.userId, remember),
        })),
      );
      // Outside the PR's own flight (settling takes each other PR's), and not awaited: the
      // answer does not wait on another PR's routing.
      if (answer.remember === "written" && remember !== undefined) {
        void settleScope(ref, remember).catch(settleFailed);
      }
      return answer;
    },
    async forget(ref, expected) {
      const found = await inFlight(ref, async () => {
        const binding = bound.get(legacyKey(ref));
        if (!deps?.choices || binding === undefined) return null;
        if (choicesBesides(binding.userId).length === 0) return null;
        const choices = deps.choices();
        const current = choices.lookup(ref.owner, ref.repo);
        if (current?.scope !== expected.scope || current.userId !== expected.userId) {
          throw new RememberedChangedError();
        }
        // The same synchronous turn as the check: what is removed is what was checked.
        return choices.forget(ref.owner, ref.repo);
      });
      if (found !== null) void settleScope(ref, found.scope).catch(settleFailed);
    },
    boundRefs() {
      return [...bound.values()].map((binding) => binding.ref);
    },
    bind(ref, identity) {
      moving(ref, () => {
        const ctx = contexts.contextFor(identity);
        setBinding(ref, identity.userId, false);
        record(ref, ctx);
      });
    },
    hold(ref) {
      const key = legacyKey(ref);
      holds.set(key, (holds.get(key) ?? 0) + 1);
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        const left = (holds.get(key) ?? 1) - 1;
        if (left > 0) holds.set(key, left);
        else holds.delete(key);
      };
    },
    evictIdle(refs) {
      const keys =
        refs === undefined
          ? new Set([...bound.keys(), ...records.keys()])
          : new Set([...refs].map(legacyKey));
      const evicted: PrRef[] = [];
      // One read of the sessions per sweep (evicting a binding opens or drops none).
      const sessionKeys = sessionKeysOnce();
      for (const key of keys) {
        const ref = evictIfIdle(key, sessionKeys);
        if (ref !== null) evicted.push(ref);
      }
      return evicted;
    },
    noteRemembered(window, acting) {
      const next = new Map<string, { ref: PrRef; userId: string }>();
      for (const [key, userId] of acting) {
        const ref = parsePrRef(key, { origin: contexts.default.account.host().web });
        if (ref !== null) next.set(legacyKey(ref), { ref, userId });
      }
      // An unchanged map (the 30-second resend) keeps the window's place: re-inserting it
      // would let two windows naming different identities take turns winning.
      const previous = hints.get(window);
      if (
        previous !== undefined &&
        previous.size === next.size &&
        [...next].every(([key, hint]) => previous.get(key)?.userId === hint.userId)
      ) {
        return;
      }
      // Only an unbound PR's background context follows a hint.
      const touched = new Map([...(previous ?? []), ...next]);
      const refs = [...touched].filter(([key]) => !bound.has(key)).map(([, hint]) => hint.ref);
      const before = tracking ? refs.map(contextNow) : [];
      hints.delete(window);
      if (next.size > 0) hints.set(window, next);
      if (tracking) reportMoves(refs, before);
    },
  };
};
