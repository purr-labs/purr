// Which changes are open in this purr: those in the tabs its windows last sent, and those a window
// leases (`prOwners.ts`). One that was in either and now is in neither was closed.

export interface OpenChanges {
  /** A window sent the tabs there are, which `tabs` names the changes of. */
  listed: (tabs: Iterable<string>) => void;
  /** Looks which changes were closed since it last did: to call when the leases changed. */
  look: () => void;
  /** Those open here, by their locators. */
  here: () => ReadonlySet<string>;
}

export const createOpenChanges = (options: {
  /** The tabs as they were saved, for until a window sends them. */
  saved: () => ReadonlySet<string>;
  /** What windows lease now. */
  leased: () => Iterable<string>;
  /** `change` is in the tabs that were just sent. */
  onListed: (change: string) => void;
  onClosed: (change: string) => void;
}): OpenChanges => {
  let tabs: ReadonlySet<string> | null = null;
  let open: ReadonlySet<string> | null = null;

  // Not read again from the file: another purr can have written over this one's part of it.
  const here = (): ReadonlySet<string> =>
    new Set([...(tabs ??= options.saved()), ...options.leased()]);

  const look = (): void => {
    const before = open;
    open = here();
    for (const change of before ?? []) if (!open.has(change)) options.onClosed(change);
  };

  return {
    listed: (sent) => {
      look();
      tabs = new Set(sent);
      look();
      for (const change of tabs) options.onListed(change);
    },
    look,
    here,
  };
};
