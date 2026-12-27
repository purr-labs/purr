// Which changes are open in this purr: those in the tabs its windows last sent, and those a window
// leases (`prOwners.ts`). One that was in either and now is in neither was closed.

export interface OpenChanges {
  /**
   * A window sent the tabs there are, which `tabs` names the changes of. Resolves once all is done
   * about those that are open, and those that were closed by it.
   */
  listed: (tabs: Iterable<string>) => Promise<void>;
  /** Looks which changes were closed since it last did: to call when the leases changed. */
  look: () => Promise<void>;
  /** Those open here, by their locators, and those closed that could not be marked yet. */
  here: () => ReadonlySet<string>;
  /** Marks all of those now, as before purr goes or looks for what may be deleted. */
  settle: () => Promise<void>;
}

export const createOpenChanges = (options: {
  /** The tabs as they were saved, for until a window sends them. */
  saved: () => ReadonlySet<string>;
  /** What windows lease now. */
  leased: () => Iterable<string>;
  /** Marks `change` as open until now; false when that failed. */
  mark: (change: string) => Promise<boolean>;
  onClosed: (change: string) => void;
}): OpenChanges => {
  let tabs: ReadonlySet<string> | null = null;
  let open: ReadonlySet<string> | null = null;
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: by change, its last mark asked for, until it is made: one that failed is made again
  const unmarked = new Map<string, symbol>();

  // Not read again from the file: another purr can have written over this one's part of it.
  const shown = (): ReadonlySet<string> =>
    new Set([...(tabs ??= options.saved()), ...options.leased()]);

  const here = (): ReadonlySet<string> => new Set([...shown(), ...unmarked.keys()]);

  const mark = async (change: string): Promise<void> => {
    const asked = Symbol(change);
    unmarked.set(change, asked);
    const isMarked = await options.mark(change);
    if (isMarked && unmarked.get(change) === asked) unmarked.delete(change);
  };

  const markAll = async (changes: Iterable<string>): Promise<void> => {
    await Promise.all([...changes].map(mark));
  };

  const look = async (): Promise<void> => {
    const before = [...(open ?? [])];
    const now = (open = shown());
    const closed = before.filter((change) => !now.has(change));
    for (const change of closed) options.onClosed(change);
    // Marked too: another purr that lost sight of it may have begun its week before.
    await markAll(closed);
  };

  return {
    listed: async (sent) => {
      const closedBefore = look();
      const listed = new Set(sent);
      tabs = listed;
      await Promise.all([closedBefore, look(), markAll(listed)]);
    },
    look,
    here,
    settle: async () => await markAll(here()),
  };
};
