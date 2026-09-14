// Pure logic for the PR-level split panels: which file panels exist, which is
// active, and how open/close/activate transform them. The Dockview component
// (PrDock) mirrors this state into real dockview panels; keeping the
// transitions here keeps them testable without Dockview's DOM machinery.

export type PanelKind = "diff" | "blob";

export interface PanelState {
  readonly id: string;
  readonly kind?: PanelKind;
  /** The file this panel shows; null renders the "select a file" empty state.
   * In folder view (`dir` non-null) this is the ACTIVE section's file. */
  readonly path: string | null;
  /** Folder-view root ("" = whole scope) — the panel renders every file under
   * it as one document. Null is the ordinary single-file view. */
  readonly dir: string | null;
  /** Revision to inspect for blob panels. */
  readonly rev?: string | null;
  /** Optional line number to scroll to / highlight in blob panels. */
  readonly line?: number | null;
  /** Pinned panels are exempt from PR scopeMemory retargeting. */
  readonly pinned?: boolean;
}

export interface PanelLayout {
  readonly panels: readonly PanelState[];
  /** Id of the active panel — the one keyboard nav and the URL hash track. */
  readonly active: string;
}

// Panel ids are only unique within one browser session, but restored layouts
// carry ids minted by previous sessions; `claimPanelId` bumps the counter past
// them so fresh ids never collide with restored ones.
let counter = 0;

export const newPanelId = (): string => `panel-${++counter}`;

/** Registers an id restored from a serialized layout so new ids skip past it. */
export const claimPanelId = (id: string): void => {
  const match = /^panel-(\d+)$/.exec(id);
  if (match) counter = Math.max(counter, Number(match[1]));
};

export const initialLayout = (path: string | null = null): PanelLayout => {
  const id = newPanelId();
  return { panels: [{ id, path, dir: null }], active: id };
};

export const activePanelPath = (layout: PanelLayout): string | null =>
  layout.panels.find((panel) => panel.id === layout.active)?.path ?? null;

export const activePanelDir = (layout: PanelLayout): string | null =>
  layout.panels.find((panel) => panel.id === layout.active)?.dir ?? null;

/** Points ONE panel (by id) at a location: a file, and single-file vs folder
 * view. Unknown ids are a no-op — the layout is returned unchanged. */
export const setLocation = (
  layout: PanelLayout,
  id: string,
  path: string | null,
  dir: string | null,
): PanelLayout =>
  layout.panels.some((panel) => panel.id === id)
    ? {
        ...layout,
        panels: layout.panels.map((panel) => (panel.id === id ? { ...panel, path, dir } : panel)),
      }
    : layout;

/** Points the active panel at a location: a file, and single-file vs folder view. */
export const setActiveLocation = (
  layout: PanelLayout,
  path: string | null,
  dir: string | null,
): PanelLayout => setLocation(layout, layout.active, path, dir);

/** Points the active panel at `path` in SINGLE-FILE view — the plain file switch. */
export const setActivePath = (layout: PanelLayout, path: string | null): PanelLayout =>
  setActiveLocation(layout, path, null);

export const activatePanel = (layout: PanelLayout, id: string): PanelLayout =>
  layout.active === id || !layout.panels.some((panel) => panel.id === id)
    ? layout
    : { ...layout, active: id };

/** Adds a new panel showing `path` after the active one, and activates it. */
export const openSplit = (layout: PanelLayout, path: string | null): PanelLayout => {
  const id = newPanelId();
  const index = layout.panels.findIndex((panel) => panel.id === layout.active);
  const panels = [...layout.panels];
  panels.splice(index + 1, 0, { id, path, dir: null });
  return { panels, active: id };
};

/** Adds or focuses a pinned blob panel displaying a file at a commit rev. */
export const openBlobSplit = (
  layout: PanelLayout,
  path: string,
  rev: string,
  line?: number | null,
): PanelLayout => {
  const existing = layout.panels.find((p) => p.kind === "blob" && p.path === path && p.rev === rev);
  if (existing) {
    return {
      panels: layout.panels.map((p) => (p.id === existing.id ? { ...p, line: line ?? p.line } : p)),
      active: existing.id,
    };
  }
  const id = newPanelId();
  const index = layout.panels.findIndex((panel) => panel.id === layout.active);
  const panels = [...layout.panels];
  const insertIndex = index === -1 ? panels.length : index + 1;
  panels.splice(insertIndex, 0, {
    id,
    kind: "blob",
    path,
    dir: null,
    rev,
    line: line ?? null,
    pinned: true,
  });
  return { panels, active: id };
};

/**
 * Removes a panel. Closing the active panel activates its right neighbor
 * (else the left one); closing the last panel leaves a fresh empty panel so
 * a PR view never has zero panels.
 */
export const closePanel = (layout: PanelLayout, id: string): PanelLayout => {
  const index = layout.panels.findIndex((panel) => panel.id === id);
  if (index === -1) return layout;
  const panels = layout.panels.filter((panel) => panel.id !== id);
  if (panels.length === 0) return initialLayout();
  const active =
    layout.active === id
      ? (panels[Math.min(index, panels.length - 1)]?.id ?? layout.active)
      : layout.active;
  return { panels, active };
};
