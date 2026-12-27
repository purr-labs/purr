// The sessions of changes local providers serve: one per change, built through its provider when
// its ownership is acquired, keyed by `changeKey`. They live beside GitHub's session manager,
// never in it, and nothing here chooses an identity, takes a lease or reads an account.

import type { WriteRefusalCode } from "@purr/api-types";
import type { DisposerScope } from "../cache.ts";
import { NotOwnerError, type Ledger, type Stamp } from "../ledger.ts";
import type { PrOwners } from "../prOwners.ts";
import { buildLocalSession, rereadLastReview, type LocalSession } from "../review.ts";
import { serialized } from "../reviewWrites.ts";
import {
  ChangeRefusedError,
  changeKey,
  fromProvider,
  unservedChange,
  type ChangeDispatch,
  type ChangeKey,
  type LocalChangeId,
} from "./dispatch.ts";
import { initLocalRepository } from "./local/git.ts";
import { unresolvedInLocalState } from "./local/state.ts";

export interface LocalSessions {
  /**
   * `id`'s session as last built: acquired through `owners` (its state, lock and owner files in
   * its namespace) and built once per ownership through its provider: the change's bound source
   * opened by its registration's handle and recovered, its commits fetched into the change's own
   * clone. A failed build is forgotten, so the next request builds again; a release drops the
   * session. Never rebuilt here, and never admitted: for a pre-open, which serves nothing.
   */
  open(id: LocalChangeId): Promise<LocalSession>;
  /**
   * `id`'s session, admitted for one request: acquired and built as `open` does, admitted on its
   * ledger (a release waits for `end`; once one has begun it is refused, `NotOwnerError`), and
   * only then, under that admission and in the change's lane, rebuilt when stale, so a release
   * waits for the provider work a rebuild does. One that cannot be rebuilt is refused
   * (`LocalSessionStaleError`), never served as current, and its admission ended. Never called
   * from inside the lane.
   */
  enter(id: LocalChangeId): Promise<AdmittedLocalSession>;
  /**
   * Inside the change's lane: rebuilds `id`'s session from its provider (its head and commits as
   * they are now) and makes it the one its ledger serves, for after an operation that moved the
   * change's refs. Until a rebuild succeeds the change is stale. Once its ownership is being
   * released there is nothing to serve, and the next owner builds from the provider's state.
   */
  refresh(id: LocalChangeId): Promise<void>;
  /**
   * For a write that entered the change's lane some other way (a mark's turn, which enters it
   * through `applyReviewWrite`): admitted at its turn as `write` admits one, then `id`'s session,
   * rebuilt first when stale. A rebuild that fails refuses the write (`LocalSessionStaleError`)
   * and leaves the change stale.
   */
  fresh(id: LocalChangeId): Promise<LocalSession>;
  /**
   * Runs `run`, a provider write of `session`'s change, in the change's lane (`serialized`): the
   * one way a local change's writes enter it, each admitted once at its turn. Once a write of
   * this ownership leaves the change's state unresolved (`unresolvedInLocalState`), the
   * provider's live state no longer matches what is on disk, so every later write is refused
   * (`LocalChangeNeedsRecoveryError`) until the change is acquired again, which recovers it and
   * reads the provider's state afresh. A write whose turn comes once its provider no longer
   * serves the change is refused as a request naming it is (`unserved-change`). With `fresh`,
   * `run` is given the change's session as it stands at that turn, rebuilt first when stale (an
   * operation queued ahead of it included); otherwise `session`.
   */
  write<T>(
    session: LocalSession,
    run: (live: LocalSession) => Promise<T>,
    options?: { readonly fresh?: boolean },
  ): Promise<T>;
  /**
   * Whether a write of `ledger`'s ownership left its change's state unresolved: its writes are
   * refused, and its unresolved write settles only once the change is acquired again.
   */
  needsRecovery(ledger: Ledger): boolean;
}

/** A local change's session admitted for one request, until `end` is called. */
export interface AdmittedLocalSession {
  readonly session: LocalSession;
  readonly end: () => void;
}

/** A change moved and its session could not be rebuilt yet: the request may be retried. */
export class LocalSessionStaleError extends Error {
  readonly code = "change_stale" satisfies WriteRefusalCode;
  override readonly cause: unknown;
  constructor(locator: string, cause: unknown) {
    super(`${locator} changed and could not be read again yet; try again`, { cause });
    this.name = "LocalSessionStaleError";
    this.cause = cause;
  }
}

/** An earlier write left the change's state unresolved: no write runs until it is recovered. */
export class LocalChangeNeedsRecoveryError extends Error {
  readonly code = "change_needs_recovery" satisfies WriteRefusalCode;
  constructor(locator: string) {
    super(`${locator} has a write that could not be settled; it is recovered when next opened`);
    this.name = "LocalChangeNeedsRecoveryError";
  }
}

/**
 * A change's session as its lane last left it: the last one built (`lastGood`), and whether an
 * operation moved the change since with no rebuild succeeding after (`stale`). Changed only
 * inside the change's lane.
 */
interface Served {
  lastGood: LocalSession;
  stale: boolean;
}

export const createLocalSessions = ({
  dispatch,
  owners,
  scope,
  onPublish,
}: {
  dispatch: Pick<ChangeDispatch, "registrationOf">;
  /** Who owns which change: the same registry GitHub's PRs are owned through. */
  owners: PrOwners;
  /** The scope every local session's caches live in. */
  scope: DisposerScope;
  /** Called with each review publication of a change's ledger. */
  onPublish?: (id: LocalChangeId, stamp: Stamp) => void;
}): LocalSessions => {
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each local change's one session build per ownership, by change key
  const built = new Map<ChangeKey, Promise<Served>>();

  // oxlint-disable-next-line purr/no-adhoc-state -- registry: the ownerships (ledgers) a write left unresolved, until the change is acquired again
  const unresolved = new WeakSet<Ledger>();

  // A released change's session goes with its ownership: the next request acquires it again.
  scope.add(
    owners.onRelease((_ledger, change) => {
      if (change.kind === "local") built.delete(changeKey(change));
    }),
  );

  /** `id`'s session on its freshly acquired `ledger`, which nothing has seen yet. */
  const build = async (id: LocalChangeId, ledger: Ledger): Promise<LocalSession> => {
    const registration = dispatch.registrationOf(id);
    const handle = await registration.lookup(id.name, id.number);
    if (!handle) throw new Error(`${id.provider} serves no change ${id.locator}`);
    const source = await handle.open();
    // The registration's column is the one column: the change's operations answer that object.
    if (source.operations.capabilities !== registration.capabilities) {
      throw new Error(`${id.locator}'s operations do not answer ${id.provider}'s column`);
    }
    const declared = Object.keys(source.declared ?? {}).toSorted();
    const declares = [...(registration.declares ?? [])].toSorted();
    if (declared.join("\n") !== declares.join("\n")) {
      throw new Error(`${id.locator}'s operations are not the ones ${id.provider} declares`);
    }
    // What a stopped process left half done is settled before anything reads the change.
    await source.recover?.();
    // The change's own repository in its provider's namespace, which its provider fills.
    const dir = await initLocalRepository(id.provider, id.name, id.number);
    const session = await buildLocalSession(id, source, { ledger, dir, scope });
    // Its "since my review" anchor, before anyone reads it.
    await rereadLastReview(session);
    // The change is served from it once built, as an open attaches a GitHub session.
    ledger.attach(session);
    if (onPublish) ledger.onPublish((stamp) => onPublish(id, stamp));
    return session;
  };

  const acquireAndBuild = async (id: LocalChangeId): Promise<LocalSession> => {
    let made: LocalSession | undefined;
    // Every failure of the build (the lookup, the open, the recovery, the fetch) is the
    // provider's; the ownership's own refusals are not.
    await owners.acquireChange(id, {
      prepare: async (ledger) => {
        made = await fromProvider(id.provider, () => build(id, ledger));
      },
    });
    if (!made) throw new Error(`${id.locator} is owned here with no session`);
    return made;
  };

  /**
   * In the change's lane: `served`'s session rebuilt from its provider and served from now, as a
   * GitHub rebuild's swap is. The change is stale until it succeeds; once its ownership is being
   * released the rebuilt session cannot be installed (`NotOwnerError`), and it stays stale.
   */
  const rebuild = async (id: LocalChangeId, served: Served): Promise<void> => {
    served.stale = true;
    const { ledger, source, dir } = served.lastGood;
    const next = await fromProvider(id.provider, async () => {
      const rebuilt = await buildLocalSession(id, source, { ledger, dir, scope });
      await rereadLastReview(rebuilt);
      return rebuilt;
    });
    await ledger.publish({ install: () => ledger.replace(next), interaction: false });
    served.lastGood = next;
    served.stale = false;
  };

  /** In the change's lane: `served`'s session, rebuilt first when stale; refused when it cannot be. */
  const freshIn = async (id: LocalChangeId, served: Served): Promise<LocalSession> => {
    if (served.stale) {
      try {
        await rebuild(id, served);
      } catch (error) {
        // Being released: the write is refused as for another owner, never run on `lastGood`.
        if (error instanceof NotOwnerError) throw error;
        throw new LocalSessionStaleError(id.locator, error);
      }
    }
    return served.lastGood;
  };

  /**
   * Admits a write of `session`'s change at its turn in the change's lane: refused when a write
   * of its ownership left the change's state unresolved, or when its provider no longer serves
   * the change (one admitted before then is refused as a request naming it now is).
   */
  const admitTurn = async (session: LocalSession): Promise<void> => {
    if (unresolved.has(session.ledger)) {
      throw new LocalChangeNeedsRecoveryError(session.change.locator);
    }
    const id = session.change;
    const registration = dispatch.registrationOf(id);
    const handle = await fromProvider(id.provider, () => registration.lookup(id.name, id.number));
    if (handle === null) throw new ChangeRefusedError(unservedChange(id.provider, id.locator));
  };

  /** `id`'s served session; throws when it has none (the caller holds its ownership). */
  const servedOf = (id: LocalChangeId): Promise<Served> => {
    const served = built.get(changeKey(id));
    if (!served) throw new Error(`${id.locator} has no session`);
    return served;
  };

  /** `id`'s served session, acquired and built once per ownership. */
  const builtOf = (id: LocalChangeId): Promise<Served> => {
    const key = changeKey(id);
    const building = built.get(key);
    if (building) return building;
    const made = acquireAndBuild(id).then((lastGood): Served => ({ lastGood, stale: false }));
    made.catch(() => {
      if (built.get(key) === made) built.delete(key);
    });
    built.set(key, made);
    return made;
  };

  return {
    open: async (id) => (await builtOf(id)).lastGood,
    enter: async (id) => {
      const served = await builtOf(id);
      const end = served.lastGood.ledger.admit();
      try {
        // Made current under the admission, in the change's lane, behind its writes, never
        // beside another rebuild.
        const session = served.stale
          ? await serialized(served.lastGood, () => freshIn(id, served))
          : served.lastGood;
        return { session, end };
      } catch (error) {
        end();
        throw error;
      }
    },
    refresh: async (id) => {
      try {
        await rebuild(id, await servedOf(id));
      } catch (error) {
        // Being released: the operation needs nothing served, and the next owner builds afresh.
        if (!(error instanceof NotOwnerError)) throw error;
      }
    },
    fresh: async (id) => {
      const served = await servedOf(id);
      await admitTurn(served.lastGood);
      return freshIn(id, served);
    },
    needsRecovery: (ledger) => unresolved.has(ledger),
    write: (session, run, options) =>
      serialized(session, async () => {
        await admitTurn(session);
        const id = session.change;
        const live = options?.fresh ? await freshIn(id, await servedOf(id)) : session;
        try {
          return await run(live);
        } catch (error) {
          if (unresolvedInLocalState(error)) unresolved.add(session.ledger);
          throw error;
        }
      }),
  };
};
