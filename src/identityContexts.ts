/**
 * Identity contexts: one account, GitHub client and disposer scope per identity the
 * server serves. The default context follows the active identity and is built at boot;
 * a pinned context serves one stored identity and is built on first use. Spec §5, §11.
 */

import type { PrRefPayload } from "@purr/api-types";
import type { Account } from "./account/account.ts";
import { DisposedError, type DisposerScope } from "./cache.ts";
import type { GitHub } from "./github.ts";
import { refKey } from "./processStamps.ts";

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

/** Why a PR's tab is served by another identity than it named (spec §7, §8.1). */
export type TabNotice = {
  kind: "rerouted";
  from: { userId: string; login: string | null };
};

/** A user id that is not stored (never was, or was removed). */
export class UnknownIdentityError extends Error {
  constructor(message = "This identity is not signed in to purr") {
    super(message);
    this.name = "UnknownIdentityError";
  }
}

/** A PR bound to a stored identity that is not the active one, whose account is signed out. */
export class IdentitySignedOutError extends Error {
  constructor(message = "This identity is signed out of purr") {
    super(message);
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

/** A content write on a re-routed tab whose notice is unanswered (spec §8.2): it asks first. */
export class IdentityReroutedError extends Error {
  constructor(message = "This tab was re-routed to another identity; confirm who posts first") {
    super(message);
    this.name = "IdentityReroutedError";
  }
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
   * The resolution rule's first two steps, building nothing: the user's live pinned context,
   * else the default context when the user is the default's stored user, else null.
   */
  liveFor(identity: SessionIdentity): IdentityContext | null;
  /** contextFor + ready + not signed out. Reads a credential only when it builds a context. */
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
  const servedByDefault = (userId: string): boolean =>
    defaultContext.account.storedUserId() === userId;

  /** Drops a live context whose user is no longer stored; its scope goes after the listeners. */
  const retire = (userId: string, ctx: IdentityContext): void => {
    if (pinned.get(userId) !== ctx) return;
    pinned.delete(userId);
    notify(retiredListeners, ctx, "retired");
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
    if (servedByDefault(userId)) return defaultContext;
    if (!isStored(userId)) throw new UnknownIdentityError();
    // The membership check read the settings, so the default's stored user is current now:
    // it may have become this user since the check above (never a pinned context for it).
    if (servedByDefault(userId)) return defaultContext;
    if (defaultDisposed) throw new DisposedError("identity contexts disposed");
    if (!options.pinned) throw new UnknownIdentityError();
    return build(userId, options.pinned);
  };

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
    if (live && loaded.has(live)) return meets(live.account, threshold);
    // The default serves this user: signed in as it was answered above.
    if (servedByDefault(userId)) return threshold === "not-signed-out" && meets(account, threshold);
    return account.identityStatus(userId) !== "needs-sign-in";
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
      return ctx.account.state().kind !== "signed-out";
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
    isLive(ctx: IdentityContext): boolean {
      if (ctx.kind === "default") return ctx === defaultContext;
      const userId = ctx.kind.pinned;
      if (pinned.get(userId) !== ctx) return false;
      if (isStored(userId)) return true;
      retire(userId, ctx);
      return false;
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

/** What a PR's tab acts as: its binding, the context serving it, its notice, its choices. */
export interface ActingAnswer {
  identity: SessionIdentity;
  login: string;
  ctx: IdentityContext;
  notice: TabNotice | null;
  /** Other stored identities that could serve the tab now, in stored order (spec §8.2). */
  choices: { userId: string; login: string }[];
}

/** Which identity serves each PR, and which context served it last. In memory per process; spec §5. */
export interface SessionBindings {
  identityOf(ref: PrRefPayload): SessionIdentity | undefined;
  /**
   * Binds an unbound PR (to `prefer` when usable, else the default identity), re-routes a
   * PR whose user is no longer stored, migrates a PR whose recorded context no longer
   * serves its user, records the serving context, and returns it. Single-flight per PR.
   * Default identity unknown (storedUserId() null: user not known yet, or nothing stored):
   * leaves the PR unbound, records it on the default context and returns that context,
   * whose account answers 401 as today when signed out. A binding made without a
   * preference is provisional: a later call naming a usable identity moves it silently.
   * `exact`: a PR left bound to another user than `prefer` throws IdentityChangedError
   * (what every PR request naming an identity gets; `GET …/acting` learns the binding).
   */
  resolve(
    ref: PrRefPayload,
    prefer?: SessionIdentity,
    options?: { exact?: boolean },
  ): Promise<IdentityContext>;
  /** The context recorded at the PR's last resolution; null when none. Builds nothing. */
  servedBy(ref: PrRefPayload): IdentityContext | null;
  /** The PRs whose recorded context is `ctx`. */
  servedRefs(ctx: IdentityContext): PrRefPayload[];
  /**
   * The context for work no request resolved (polls, observations, acknowledgements; reads
   * only): the PR's record while that context is live, else its binding's context, else the
   * default. A binding whose user was removed reads as the default, the identity its next
   * request re-routes it to; the binding itself moves, with its notice, only then. Records
   * nothing; never throws UnknownIdentityError.
   */
  contextOf(ref: PrRefPayload): IdentityContext;
  /**
   * The context that holds the PR's per-PR state: its record, else the context its binding
   * resolves to if that context exists (unbound: the default). Builds nothing.
   */
  heldBy(ref: PrRefPayload): IdentityContext | null;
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
  migrateDefault(wasServing: string | null): PrRefPayload[];
  notice(ref: PrRefPayload): TabNotice | null;
  /**
   * What the PR's tab acts as now (call it right after `resolve`); null while it is unbound
   * (no default identity). Reads no credential.
   */
  acting(ref: PrRefPayload): ActingAnswer | null;
  /**
   * The tab's explicit choice, single-flight with `resolve`. The PR is resolved first; `from`
   * (the identity the tab believes it acts as) must be its binding, else IdentityChangedError.
   * The bound identity is Keep: the notice is cleared. Another identity must be usable, else
   * IdentityNotSignedInError and nothing moves; then the binding moves and the notice is
   * cleared. The PR leaves its recorded context (its full per-PR reset) only when the chosen
   * identity is served by another context. Returns the context that serves it now.
   */
  rebind(
    ref: PrRefPayload,
    identity: SessionIdentity,
    from?: SessionIdentity,
  ): Promise<IdentityContext>;
  /**
   * The binding and its record alone, with no per-PR reset: what a resolution that raced
   * this caller leaves behind (tests reproduce races with it).
   */
  bind(ref: PrRefPayload, identity: SessionIdentity): void;
}

export interface SessionBindingsHooks {
  /**
   * `ref` leaves `from`, the context recorded as serving it (null: none recorded): the
   * server runs the PR's full per-PR reset there (controllers, viewer slice, session).
   */
  leave(ref: PrRefPayload, from: IdentityContext | null): void;
  /**
   * What the PR's tab acts as changed for another reason than its first binding: its user
   * (a switch, a re-route, a follow in place), its serving context (a migration), or its
   * notice. The server tells the tabs (`pr-acting`).
   */
  changed?(ref: PrRefPayload): void;
}

interface Binding {
  userId: string;
  /** Made without a preference: the first request naming a usable identity moves it. */
  provisional: boolean;
  /** The login settings named when it was bound: a removed user is no longer in them. */
  login: string | null;
}

export const createSessionBindings = (
  contexts: IdentityContexts,
  hooks: SessionBindingsHooks,
): SessionBindings => {
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each PR's bound user, by ref key
  const bound = new Map<string, Binding>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: the context each PR's last resolution recorded, by ref key
  const records = new Map<string, { ref: PrRefPayload; ctx: IdentityContext }>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: unanswered re-route notices, by ref key
  const notices = new Map<string, TabNotice>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: each PR's resolution chain (single-flight)
  const flights = new Map<string, Promise<unknown>>();

  const storedIdentities = () => contexts.default.account.identities();
  const loginOf = (userId: string): string | null =>
    storedIdentities().find((i) => i.userId === userId)?.login ?? null;

  const setBinding = (ref: PrRefPayload, userId: string, provisional: boolean): void => {
    const key = refKey(ref);
    const previous = bound.get(key);
    const login = loginOf(userId) ?? (previous?.userId === userId ? previous.login : null);
    bound.set(key, { userId, provisional, login });
    if (previous !== undefined && previous.userId !== userId) hooks.changed?.(ref);
  };

  /** The PR leaves its recorded context: its per-PR state there goes, and so does the record. */
  const leaveRecord = (ref: PrRefPayload): void => {
    const key = refKey(ref);
    hooks.leave(ref, records.get(key)?.ctx ?? null);
    records.delete(key);
    hooks.changed?.(ref);
  };

  const clearNotice = (ref: PrRefPayload): void => {
    if (notices.delete(refKey(ref))) hooks.changed?.(ref);
  };

  const record = (ref: PrRefPayload, ctx: IdentityContext): IdentityContext => {
    records.set(refKey(ref), { ref, ctx });
    return ctx;
  };

  /**
   * The stored identities other than `userId` that could serve a tab now, in stored order.
   * Read without a credential (`canActNow`): checking an identity no context serves for real
   * would read its keychain entry only to decide whether to show a notice.
   */
  const choicesBesides = (userId: string) =>
    storedIdentities()
      .filter((i) => i.userId !== userId && contexts.canActNow(i.userId, "not-signed-out"))
      .map((i) => ({ userId: i.userId, login: i.login }));

  /** A notice only when there is a choice: another usable identity than the one served. */
  const noticeIfChoice = (ref: PrRefPayload, from: Binding | SessionIdentity, to: string): void => {
    if (from.userId === to) return;
    if (choicesBesides(to).length === 0) return;
    const login = "login" in from ? from.login : null;
    notices.set(refKey(ref), {
      kind: "rerouted",
      from: { userId: from.userId, login: loginOf(from.userId) ?? login },
    });
    hooks.changed?.(ref);
  };

  const resolveNow = async (
    ref: PrRefPayload,
    prefer: SessionIdentity | undefined,
  ): Promise<IdentityContext> => {
    const key = refKey(ref);

    // A preference binds an unbound PR, moves a provisional one silently, and makes a
    // provisional one naming the same user concrete. It never moves a concrete binding.
    // A provisional binding meeting a preference that is not usable is re-routed like an
    // unbound PR: it becomes concrete, with a notice when there is a choice.
    if (prefer) {
      const before = bound.get(key);
      if (before?.userId === prefer.userId) {
        if (before.provisional) bound.set(key, { ...before, provisional: false });
      } else if (before === undefined || before.provisional) {
        const usable = await contexts.usable(prefer);
        const now = bound.get(key);
        if (usable && (now === undefined || now.provisional) && now?.userId !== prefer.userId) {
          if (now !== undefined) leaveRecord(ref);
          setBinding(ref, prefer.userId, false);
        } else if (!usable && now?.provisional && now.userId !== prefer.userId) {
          bound.set(key, { ...now, provisional: false });
          noticeIfChoice(ref, prefer, now.userId);
        }
      }
    }

    let binding = bound.get(key);
    if (binding === undefined) {
      const fallback = contexts.defaultIdentity();
      if (fallback === null) return record(ref, contexts.default);
      setBinding(ref, fallback.userId, prefer === undefined);
      // A preference that is not usable is re-routed to the default identity.
      if (prefer) noticeIfChoice(ref, prefer, fallback.userId);
      binding = bound.get(key)!;
    }

    // Its user is no longer stored: re-routed to the default identity. Recorded on the
    // default, it is rebound in place (record and session stay; the default's own account
    // change reset it); recorded elsewhere, its record moves below.
    if (
      contexts.default.account.storedUserId() !== binding.userId &&
      !storedIdentities().some((i) => i.userId === binding!.userId)
    ) {
      const fallback = contexts.defaultIdentity();
      if (fallback === null) {
        bound.delete(key);
        const recorded = records.get(key)?.ctx;
        if (recorded !== undefined && recorded !== contexts.default) leaveRecord(ref);
        return record(ref, contexts.default);
      }
      noticeIfChoice(ref, binding, fallback.userId);
      setBinding(ref, fallback.userId, false);
      binding = bound.get(key)!;
    }

    // The default changed users while signed out and no reset has run yet: its PR follows
    // the new user in place (see migrateDefault).
    const storedDefault = contexts.default.account.storedUserId();
    if (
      records.get(key)?.ctx === contexts.default &&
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
    const recorded = records.get(key)?.ctx;
    if (recorded !== undefined && recorded !== ctx) leaveRecord(ref);
    return record(ref, ctx);
  };

  /** `exact`: the PR must be bound to `named` (when bound at all). */
  const requireBound = (ref: PrRefPayload, named: SessionIdentity, ctx: IdentityContext): void => {
    const binding = bound.get(refKey(ref));
    if (binding !== undefined && binding.userId !== named.userId) {
      throw new IdentityChangedError(ctx);
    }
  };

  const rebindNow = async (
    ref: PrRefPayload,
    identity: SessionIdentity,
    from: SessionIdentity | undefined,
  ): Promise<IdentityContext> => {
    const key = refKey(ref);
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

  /** Runs `step` after every earlier resolution of the PR: one at a time per PR. */
  const inFlight = <T>(ref: PrRefPayload, step: () => Promise<T>): Promise<T> => {
    const key = refKey(ref);
    const run = (flights.get(key) ?? Promise.resolve()).catch(() => undefined).then(step);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    flights.set(key, settled);
    void settled.then(() => {
      if (flights.get(key) === settled) flights.delete(key);
    });
    return run;
  };

  return {
    identityOf(ref) {
      const binding = bound.get(refKey(ref));
      return binding === undefined ? undefined : { userId: binding.userId };
    },
    resolve(ref, prefer, options) {
      return inFlight(ref, async () => {
        const ctx = await resolveNow(ref, prefer);
        if (options?.exact && prefer) requireBound(ref, prefer, ctx);
        return ctx;
      });
    },
    servedBy(ref) {
      return records.get(refKey(ref))?.ctx ?? null;
    },
    servedRefs(ctx) {
      return [...records.values()].filter((r) => r.ctx === ctx).map((r) => r.ref);
    },
    contextOf(ref) {
      const recorded = records.get(refKey(ref))?.ctx;
      if (recorded !== undefined && contexts.isLive(recorded)) return recorded;
      const binding = bound.get(refKey(ref));
      if (binding === undefined) return contexts.default;
      try {
        return contexts.contextFor(binding);
      } catch (error) {
        if (error instanceof UnknownIdentityError) return contexts.default;
        throw error;
      }
    },
    heldBy(ref) {
      const recorded = records.get(refKey(ref))?.ctx;
      if (recorded !== undefined) return recorded;
      const binding = bound.get(refKey(ref));
      if (binding === undefined) return contexts.default;
      return contexts.liveFor(binding);
    },
    migrateDefault(wasServing) {
      // The membership read refreshes the default's stored user before it is compared.
      const stored = new Set(storedIdentities().map((i) => i.userId));
      const storedDefault = contexts.default.account.storedUserId();
      const moved: PrRefPayload[] = [];
      // Deleting the current entry while iterating a Map is safe.
      for (const [key, { ref, ctx }] of records) {
        if (ctx !== contexts.default) continue;
        const binding = bound.get(key);
        if (binding === undefined || binding.userId === storedDefault) continue;
        if (!stored.has(binding.userId)) continue;
        if (binding.userId === wasServing) {
          leaveRecord(ref);
          moved.push(ref);
        } else if (storedDefault !== null) {
          setBinding(ref, storedDefault, binding.provisional);
        }
      }
      return moved;
    },
    notice(ref) {
      return notices.get(refKey(ref)) ?? null;
    },
    acting(ref) {
      const key = refKey(ref);
      const binding = bound.get(key);
      if (binding === undefined) return null;
      const identity = { userId: binding.userId };
      return {
        identity,
        login: loginOf(binding.userId) ?? binding.login ?? "",
        ctx: records.get(key)?.ctx ?? contexts.contextFor(identity),
        notice: notices.get(key) ?? null,
        choices: choicesBesides(binding.userId),
      };
    },
    rebind(ref, identity, from) {
      return inFlight(ref, () => rebindNow(ref, identity, from));
    },
    bind(ref, identity) {
      const ctx = contexts.contextFor(identity);
      setBinding(ref, identity.userId, false);
      record(ref, ctx);
    },
  };
};
