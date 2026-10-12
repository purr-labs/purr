// The folder sections each pane's reader collapsed by hand. Published by
// FolderDiff (component state stays its owner) and read by find, which does
// not search what the pane does not show. Modelled on reviewModels.ts.

const byPanel = new Map<string, ReadonlySet<string>>();
const listeners = new Set<() => void>();
const EMPTY: ReadonlySet<string> = new Set();

/** Publishes `paths` as `panelId`'s collapsed sections; the returned call withdraws them. */
export const publishCollapsedSections = (
  panelId: string,
  paths: ReadonlySet<string>,
): (() => void) => {
  byPanel.set(panelId, paths);
  listeners.forEach((listener) => listener());
  return () => {
    if (byPanel.get(panelId) !== paths) return;
    byPanel.delete(panelId);
    listeners.forEach((listener) => listener());
  };
};

/** `panelId`'s collapsed sections (empty when none are published). */
export const collapsedSections = (panelId: string): ReadonlySet<string> =>
  byPanel.get(panelId) ?? EMPTY;

export const subscribeCollapsedSections = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
