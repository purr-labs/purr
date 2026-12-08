// The sessions of changes local providers serve: one per change, built through its provider when
// its ownership is acquired, keyed by `changeKey`. They live beside GitHub's session manager,
// never in it, and nothing here chooses an identity, takes a lease or reads an account.

import type { DisposerScope } from "../cache.ts";
import { NotOwnerError, type Ledger, type Stamp } from "../ledger.ts";
import type { PrOwners } from "../prOwners.ts";
import { buildLocalSession, rereadLastReview, type LocalSession } from "../review.ts";
import { changeKey, fromProvider, type ChangeDispatch, type LocalChangeId } from "./dispatch.ts";
import { initLocalRepository } from "./local/git.ts";

export interface LocalSessions {
  /**
   * `id`'s session: acquired through `owners` (its state, lock and owner files in its namespace)
   * and built once per ownership through its provider: the change's bound source opened by its
   * registration's handle and recovered, its commits fetched into the change's own clone. A failed
   * build is forgotten, so the next request builds again; a release drops the session.
   */
  open(id: LocalChangeId): Promise<LocalSession>;
  /** `id`'s session when one is built or building. */
  peek(id: LocalChangeId): Promise<LocalSession> | undefined;
  /**
   * Rebuilds `id`'s open session from its provider (its head and commits as they are now) and
   * makes it the one its ledger serves: for after an operation that moved the change's refs.
   * The caller holds the change's ownership; once it is being released there is nothing to serve,
   * and the next owner builds from the provider's state. A failed rebuild leaves the change
   * stale: its next `open` rebuilds it again before answering.
   */
  refresh(id: LocalChangeId): Promise<void>;
}

/**
 * A change's session as built: `stale` once a rebuild after an operation failed, so its next open
 * rebuilds it before serving it.
 */
interface Built {
  readonly session: Promise<LocalSession>;
  readonly stale: boolean;
}

export const createLocalSessions = ({
  dispatch,
  owners,
  scope,
  onPublish,
}: {
  dispatch: ChangeDispatch;
  /** Who owns which change: the same registry GitHub's PRs are owned through. */
  owners: PrOwners;
  /** The scope every local session's caches live in. */
  scope: DisposerScope;
  /** Called with each review publication of a change's ledger. */
  onPublish?: (id: LocalChangeId, stamp: Stamp) => void;
}): LocalSessions => {
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each local change's one session build per ownership, by change key
  const built = new Map<string, Built>();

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

  /** `current` rebuilt from its provider and served from now: as a GitHub rebuild's swap is. */
  const rebuild = async (id: LocalChangeId, current: LocalSession): Promise<LocalSession> => {
    const { ledger, source, dir } = current;
    const next = await fromProvider(id.provider, async () => {
      const rebuilt = await buildLocalSession(id, source, { ledger, dir, scope });
      await rereadLastReview(rebuilt);
      return rebuilt;
    });
    try {
      await ledger.publish({ install: () => ledger.replace(next), interaction: false });
    } catch (error) {
      // Being released: there is nothing left to serve, and the next owner builds afresh.
      if (error instanceof NotOwnerError) return current;
      throw error;
    }
    return next;
  };

  /**
   * Rebuilds the session `from` answers, served once rebuilt. A failed rebuild leaves the change
   * stale (`from`'s session kept), so its next open tries again before serving anything.
   */
  const rebuildFrom = (id: LocalChangeId, from: Promise<LocalSession>): Promise<LocalSession> => {
    const key = changeKey(id);
    const session = from.then((current) => rebuild(id, current));
    const entry: Built = { session, stale: false };
    built.set(key, entry);
    session.catch(() => {
      if (built.get(key) === entry) built.set(key, { session: from, stale: true });
    });
    return session;
  };

  return {
    open: (id) => {
      const key = changeKey(id);
      const entry = built.get(key);
      if (entry?.stale) return rebuildFrom(id, entry.session);
      if (entry) return entry.session;
      const building = acquireAndBuild(id);
      const made: Built = { session: building, stale: false };
      building.catch(() => {
        if (built.get(key) === made) built.delete(key);
      });
      built.set(key, made);
      return building;
    },
    peek: (id) => built.get(changeKey(id))?.session,
    refresh: async (id) => {
      const entry = built.get(changeKey(id));
      if (!entry) throw new Error(`${id.locator} has no session to refresh`);
      await rebuildFrom(id, entry.session);
    },
  };
};
