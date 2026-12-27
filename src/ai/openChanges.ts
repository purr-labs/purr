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
  /** Those open here, by their locators. */
  here: () => ReadonlySet<string>;
}

export const createOpenChanges = (options: {
  /** The tabs as they were saved, for until a window sends them. */
  saved: () => ReadonlySet<string>;
  /** What windows lease now. */
  leased: () => Iterable<string>;
  /** `change` is in the tabs that were just sent. */
  onListed: (change: string) => Promise<void>;
  onClosed: (change: string) => Promise<void>;
}): OpenChanges => {
  let tabs: ReadonlySet<string> | null = null;
  let open: ReadonlySet<string> | null = null;

  // Not read again from the file: another purr can have written over this one's part of it.
  const here = (): ReadonlySet<string> =>
    new Set([...(tabs ??= options.saved()), ...options.leased()]);

  const look = async (): Promise<void> => {
    const before = [...(open ?? [])];
    const now = (open = here());
    await Promise.all(before.filter((change) => !now.has(change)).map(options.onClosed));
  };

  return {
    listed: async (sent) => {
      const closedBefore = look();
      const listed = new Set(sent);
      tabs = listed;
      await Promise.all([closedBefore, look(), ...[...listed].map(options.onListed)]);
    },
    look,
    here,
  };
};
