// Per-PR persistence of the split-panel layout: which file panels are open
// (paths + active panel) and Dockview's serialized geometry. Written to
// localStorage on every layout change and read back when the PR is reopened —
// after a tab close, a reload, or a later session.

import type { SerializedDockview } from "dockview";

import { claimPanelId, type PanelLayout, type PanelState } from "./panels.ts";

export interface SavedLayout {
  /** `DockviewApi.toJSON()` output — geometry only as far as purr cares. */
  dock: SerializedDockview | null;
  panels: PanelState[];
  active: string;
}

const storageKey = (prKey: string): string => `purr.layout.${prKey}`;

/** A panel as serialized — `dir` may be absent in layouts saved before the folder view. */
interface SavedPanel {
  id: string;
  path: string | null;
  dir?: unknown;
}

const isSavedPanel = (value: unknown): value is SavedPanel =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "string" &&
  "path" in value &&
  (value.path === null || typeof value.path === "string");

/** Fills in `dir` for layouts saved before the folder view existed. */
const toPanelState = (value: SavedPanel): PanelState => ({
  id: value.id,
  path: value.path,
  dir: typeof value.dir === "string" ? value.dir : null,
});

export const saveLayout = (prKey: string, saved: SavedLayout): void => {
  try {
    localStorage.setItem(storageKey(prKey), JSON.stringify(saved));
  } catch {
    // Quota/serialization failures just lose layout persistence, nothing else.
  }
};

export const loadLayout = (prKey: string): SavedLayout | null => {
  try {
    const raw = localStorage.getItem(storageKey(prKey));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    if (!("panels" in parsed) || !("active" in parsed)) return null;
    const { panels, active } = parsed;
    if (!Array.isArray(panels) || panels.length === 0 || !panels.every(isSavedPanel)) return null;
    if (typeof active !== "string" || !panels.some((panel) => panel.id === active)) return null;
    // The dock blob is opaque here; dockview's own `fromJSON` validates it
    // (and PrDock calls that inside a try/catch with a manual-seed fallback).
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const dock = ("dock" in parsed ? parsed.dock : null) as SerializedDockview | null;
    return { dock, panels: panels.map(toPanelState), active };
  } catch {
    return null;
  }
};

/** The saved panel layout for a PR, with its ids claimed so new ids never collide. */
export const loadPanelLayout = (prKey: string): PanelLayout | null => {
  const saved = loadLayout(prKey);
  if (!saved) return null;
  saved.panels.forEach((panel) => claimPanelId(panel.id));
  return { panels: saved.panels, active: saved.active };
};
