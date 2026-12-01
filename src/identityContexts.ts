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

/** Which identity serves something: the default (active) one, or one stored user. */
export type SessionIdentity = "default" | { userId: string };

export const sameIdentity = (a: SessionIdentity, b: SessionIdentity): boolean =>
  a === "default" || b === "default" ? a === b : a.userId === b.userId;

export interface IdentityContext {
  readonly identity: SessionIdentity;
  readonly account: Account;
  readonly github: GitHub;
  readonly scope: DisposerScope;
}

/** A user id that is not stored (never was, or was removed). */
export class UnknownIdentityError extends Error {
  constructor(message = "This identity is not signed in to purr") {
    super(message);
    this.name = "UnknownIdentityError";
  }
}

export interface IdentityContexts {
  readonly default: IdentityContext;
  /** "default" → default; {userId} → that user's live pinned context, built on first use (or after retirement, once the user is stored again). */
  contextFor(identity: SessionIdentity): IdentityContext;
  /** The context owning `account`, live or retired; undefined when none does. */
  forAccount(account: Account): IdentityContext | undefined;
  /** default first, then live pinned contexts in creation order. */
  live(): readonly IdentityContext[];
  /** Whether `ctx` still serves: the default always does; a pinned one until its user is removed. */
  isLive(ctx: IdentityContext): boolean;
  onCreated(listener: (ctx: IdentityContext) => void): () => void;
  onRetired(listener: (ctx: IdentityContext) => void): () => void;
}

type ContextParts = Omit<IdentityContext, "identity">;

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

export const createIdentityContexts = (options: {
  default: ContextParts;
  /** Absent: contextFor({userId}) throws UnknownIdentityError. */
  pinned?: (userId: string) => ContextParts;
}): IdentityContexts => {
  const defaultContext: IdentityContext = { identity: "default", ...options.default };
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: live pinned contexts by user id, in creation order
  const pinned = new Map<string, IdentityContext>();
  // oxlint-disable-next-line purr/no-adhoc-state -- index: every context ever built, live or retired, by its account
  const byAccount = new WeakMap<Account, IdentityContext>([
    [defaultContext.account, defaultContext],
  ]);
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: lifecycle listeners
  const createdListeners = new Set<(ctx: IdentityContext) => void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: lifecycle listeners
  const retiredListeners = new Set<(ctx: IdentityContext) => void>();

  // Pinned scopes hang off the default scope: once it is gone, none may be built.
  let defaultDisposed = false;
  defaultContext.scope.add(() => {
    defaultDisposed = true;
  });

  // Every account shares one settings store: the default account reads what is stored.
  const storedUserIds = (): Set<string> =>
    new Set(defaultContext.account.identities().map((i) => i.userId));
  const isStored = (userId: string): boolean => storedUserIds().has(userId);

  /** Drops a live context whose user is no longer stored; its scope goes after the listeners. */
  const retire = (userId: string, ctx: IdentityContext): void => {
    if (pinned.get(userId) !== ctx) return;
    pinned.delete(userId);
    notify(retiredListeners, ctx, "retired");
    ctx.scope.dispose();
  };

  const build = (userId: string, factory: (userId: string) => ContextParts): IdentityContext => {
    const ctx: IdentityContext = { identity: { userId }, ...factory(userId) };
    defaultContext.scope.add(() => ctx.scope.dispose());
    // A pinned account whose entry is still stored recovers by following it, so it is kept.
    // A signed-out one reloads without a transition when its entry vanishes, so `live()` and
    // `contextFor` also sweep.
    const unsubscribe = ctx.account.onChange(() => {
      if (!isStored(userId)) retire(userId, ctx);
    });
    ctx.scope.add(unsubscribe);
    byAccount.set(ctx.account, ctx);
    pinned.set(userId, ctx);
    notify(createdListeners, ctx, "created");
    return ctx;
  };

  return {
    default: defaultContext,
    contextFor(identity: SessionIdentity): IdentityContext {
      if (identity === "default") return defaultContext;
      const { userId } = identity;
      if (defaultDisposed) throw new DisposedError("identity contexts disposed");
      const existing = pinned.get(userId);
      if (!isStored(userId)) {
        if (existing) retire(userId, existing);
        throw new UnknownIdentityError();
      }
      if (existing) return existing;
      if (!options.pinned) throw new UnknownIdentityError();
      return build(userId, options.pinned);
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
      if (ctx.identity === "default") return ctx === defaultContext;
      const { userId } = ctx.identity;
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

/** Which identity serves each PR's session. In-memory per process; spec §5. */
export interface SessionBindings {
  /** "default" unless bound. */
  identityOf(ref: PrRefPayload): SessionIdentity;
  /** contexts.contextFor(identityOf(ref)); throws UnknownIdentityError for a removed user. */
  contextOf(ref: PrRefPayload): IdentityContext;
  /** Validates through contexts.contextFor (UnknownIdentityError). */
  bind(ref: PrRefPayload, identity: SessionIdentity): void;
}

export const createSessionBindings = (contexts: IdentityContexts): SessionBindings => {
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: PRs bound to a stored identity, by ref key ("default" is not stored)
  const bound = new Map<string, { userId: string }>();
  const identityOf = (ref: PrRefPayload): SessionIdentity => bound.get(refKey(ref)) ?? "default";
  return {
    identityOf,
    contextOf: (ref) => contexts.contextFor(identityOf(ref)),
    bind(ref, identity) {
      contexts.contextFor(identity);
      if (identity === "default") bound.delete(refKey(ref));
      else bound.set(refKey(ref), { userId: identity.userId });
    },
  };
};
