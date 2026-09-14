// Pure logic for the PR-level split panels: which file panels exist, which is
// active, and how open/close/activate transform them. The Dockview component
// (PrDock) mirrors this state into real dockview panels; keeping the
// transitions here keeps them testable without Dockview's DOM machinery.

import type { PrRefPayload } from "@purr/api-types";
import { prRefKey } from "./prRef.ts";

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

export interface VisibleAnchor {
  key: string;
  sectionPath: string | null;
  offsetTop: number;
}

export interface CapturedContext {
  focusLine: string | null;
  focusedOffsetTop: number | null;
  focusedInView: boolean;
  focusedSectionPath: string | null;
  anchors: VisibleAnchor[];
}

export const scrollMemory = new Map<string, number>();
export const panelAnchors = new Map<string, CapturedContext>();

export const captureContextAnchors = (
  containerEl: HTMLElement,
  currentFocusLine: string | null,
): CapturedContext => {
  const containerRect = containerEl.getBoundingClientRect();
  let focusedOffsetTop: number | null = null;
  let focusedInView = false;
  let focusedSectionPath: string | null = null;

  if (currentFocusLine) {
    const focusedEl = containerEl.querySelector<HTMLElement>(
      `[data-line-key="${currentFocusLine}"], [data-left-key="${currentFocusLine}"], [data-right-key="${currentFocusLine}"]`,
    );
    if (focusedEl) {
      focusedSectionPath =
        focusedEl.closest("[data-section-path]")?.getAttribute("data-section-path") ?? null;
      const rect = focusedEl.getBoundingClientRect();
      if (containerRect.height > 0) {
        focusedOffsetTop = rect.top - containerRect.top;
        focusedInView = rect.bottom > containerRect.top && rect.top < containerRect.bottom;
      } else {
        focusedInView = true;
        focusedOffsetTop = 0;
      }
    }
  }

  const rows = containerEl.querySelectorAll<HTMLElement>("tr[data-right-key], tr[data-left-key]");
  const anchors: VisibleAnchor[] = [];

  for (const row of rows) {
    const key = row.getAttribute("data-right-key") ?? row.getAttribute("data-left-key");
    if (!key) continue;
    const sectionPath =
      row.closest("[data-section-path]")?.getAttribute("data-section-path") ?? null;
    const rect = row.getBoundingClientRect();

    if (containerRect.height > 0) {
      if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) {
        anchors.push({
          key,
          sectionPath,
          offsetTop: rect.top - containerRect.top,
        });
      }
    } else {
      anchors.push({
        key,
        sectionPath,
        offsetTop: 0,
      });
    }
  }

  return {
    focusLine: currentFocusLine,
    focusedOffsetTop,
    focusedInView,
    focusedSectionPath,
    anchors,
  };
};

export const copyPanelScrollMemory = (
  prRef: PrRefPayload | null,
  sourcePanelId: string | null,
  targetPanelId: string,
  targetPath?: string | null,
): string | null => {
  const prKey = prRef ? prRefKey(prRef) : "none";
  const sourceMemoryKey = `${prKey}|${sourcePanelId ?? "main"}`;
  const targetMemoryKey = `${prKey}|${targetPanelId}`;
  const sourcePrefix = `${sourceMemoryKey}|`;
  const targetPrefix = `${targetMemoryKey}|`;

  let copied = false;
  for (const [key, val] of scrollMemory.entries()) {
    if (key.startsWith(sourcePrefix)) {
      const suffix = key.slice(sourcePrefix.length);
      scrollMemory.set(`${targetPrefix}${suffix}`, val);
      copied = true;
    }
  }

  if (!copied) {
    for (const [key, val] of scrollMemory.entries()) {
      if (key.startsWith(`${prKey}|`)) {
        const parts = key.split("|");
        if (parts.length >= 3) {
          const contentKey = parts.slice(2).join("|");
          scrollMemory.set(`${targetPrefix}${contentKey}`, val);
        }
      }
    }
  }

  const saved = panelAnchors.get(sourceMemoryKey);
  if (saved) {
    panelAnchors.set(targetMemoryKey, saved);
    if (saved.focusLine) {
      if (!targetPath || !saved.focusedSectionPath || targetPath === saved.focusedSectionPath) {
        return saved.focusLine;
      }
    }
    if (targetPath) {
      const match = saved.anchors.find((a) => a.sectionPath === targetPath);
      if (match) return match.key;
    }
    if (saved.anchors.length > 0) {
      return saved.anchors[0]!.key;
    }
  }
  return null;
};
