// The sessions of changes local providers serve: one per change, built once through its
// provider, keyed by `changeKey`. They live beside GitHub's session manager, never in it, and
// nothing here chooses an identity, takes a lease or reads an account.

import type { DisposerScope } from "../cache.ts";
import { createLedger, type Stamp } from "../ledger.ts";
import { processEpoch } from "../processStamps.ts";
import { buildLocalSession, type LocalSession } from "../review.ts";
import { changeKey, fromProvider, type ChangeDispatch, type LocalChangeId } from "./dispatch.ts";
import { initLocalRepository } from "./local/git.ts";

export interface LocalSessions {
  /**
   * `id`'s session, built once through its provider: the change's bound source opened by its
   * registration's handle, its commits fetched into the change's own clone. A failed build is
   * forgotten, so the next request builds again.
   */
  open(id: LocalChangeId): Promise<LocalSession>;
  /** `id`'s session when one is built or building. */
  peek(id: LocalChangeId): Promise<LocalSession> | undefined;
}

export const createLocalSessions = ({
  dispatch,
  scope,
  onPublish,
}: {
  dispatch: ChangeDispatch;
  /** The scope every local session's caches live in. */
  scope: DisposerScope;
  /** Called with each review publication of a change's ledger. */
  onPublish?: (id: LocalChangeId, stamp: Stamp) => void;
}): LocalSessions => {
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each local change's one session build, by change key
  const built = new Map<string, Promise<LocalSession>>();

  const build = async (id: LocalChangeId): Promise<LocalSession> => {
    const registration = dispatch.registrationOf(id);
    const handle = await registration.lookup(id.name, id.number);
    if (!handle) throw new Error(`${id.provider} serves no change ${id.locator}`);
    const source = await handle.open();
    // The registration's column is the one column: the change's operations answer that object.
    if (source.operations.capabilities !== registration.capabilities) {
      throw new Error(`${id.locator}'s operations do not answer ${id.provider}'s column`);
    }
    // The change's own repository in its provider's namespace, which its provider fills.
    const dir = await initLocalRepository(id.provider, id.name, id.number);
    // Held in memory: the change's review state is persisted with its namespace's state.
    const ledger = createLedger({
      key: changeKey(id),
      repo: `${id.display.owner}/${id.display.repo}`,
      number: id.number,
      epoch: processEpoch,
      state: { collapsed: [], notes: [], marks: [], acks: [], names: [] },
      save: () => {},
    });
    const session = await buildLocalSession(id, source, { ledger, dir, scope });
    // The change is served from it once built, as an open attaches a GitHub session.
    ledger.attach(session);
    if (onPublish) ledger.onPublish((stamp) => onPublish(id, stamp));
    return session;
  };

  return {
    open: (id) => {
      const key = changeKey(id);
      let session = built.get(key);
      if (!session) {
        // Every failure of the build (the lookup, the open, the fetch) is the provider's.
        session = fromProvider(id.provider, () => build(id));
        session.catch(() => built.delete(key));
        built.set(key, session);
      }
      return session;
    },
    peek: (id) => built.get(changeKey(id)),
  };
};
