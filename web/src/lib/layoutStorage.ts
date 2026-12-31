// The SHAPE of a per-PR split-panel layout as it is persisted: which file
// panels are open (paths + active panel, `active` being the panel focus) and
// Dockview's serialized geometry.
//
// Parsing only — WHERE a layout is stored is `uiState.ts`'s business. It used
// to be localStorage, which loses every layout the moment purr relaunches on a
// different random port (localStorage is keyed by origin); layouts now ride the
// per-PR bucket of the server-side ui-state store as its `layout` key. Keeping
// the shape check here means uiState.ts holds the schema and this module holds
// the one non-scalar value in it.

import type { SerializedDockview } from "dockview";

import { claimPanelId, type PanelLayout, type PanelState } from "./panels.ts";

export interface SavedLayout {
  version?: 2;
  /** `DockviewApi.toJSON()` output — geometry only as far as purr cares. */
  dock: SerializedDockview | null;
  panels: PanelState[];
  /** The focused panel's id — restoring it is what "keep my panel focus" means. */
  active: string;
}

/** A panel as serialized — `dir` may be absent in layouts saved before the folder view. */
interface SavedPanel {
  id: string;
  kind?: unknown;
  path: string | null;
  dir?: unknown;
  stop?: unknown;
  rev?: unknown;
  line?: unknown;
  pinned?: unknown;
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
  ...(typeof value.stop === "string" ? { stop: value.stop } : {}),
  ...(value.kind === "blob" ? { kind: "blob" as const } : {}),
  ...(typeof value.rev === "string" ? { rev: value.rev } : {}),
  ...(typeof value.line === "number" ? { line: value.line } : {}),
  ...(typeof value.pinned === "boolean" ? { pinned: value.pinned } : {}),
});

/**
 * Validates a stored layout value, or null when it isn't one. Values arrive
 * from the ui-state store, which treats them as opaque JSON (and from a
 * migrated localStorage entry) — so every field is re-checked here.
 */
export const parseSavedLayout = (parsed: unknown): SavedLayout | null => {
  if (typeof parsed !== "object" || parsed === null) return null;
  if (!("panels" in parsed) || !("active" in parsed)) return null;
  if (
    "version" in parsed &&
    parsed.version !== 1 &&
    parsed.version !== 2 &&
    parsed.version !== undefined
  ) {
    return null;
  }
  const { panels, active } = parsed;
  if (!Array.isArray(panels) || panels.length === 0 || !panels.every(isSavedPanel)) return null;
  if (typeof active !== "string" || !panels.some((panel) => panel.id === active)) return null;
  // The dock blob is opaque here; dockview's own `fromJSON` validates it
  // (and PrDock calls that inside a try/catch with a manual-seed fallback).
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const dock = ("dock" in parsed ? parsed.dock : null) as SerializedDockview | null;
  return { version: 2, dock, panels: panels.map(toPanelState), active };
};

/** A saved layout's panel list, with its ids claimed so new ids never collide. */
export const panelLayoutOf = (saved: SavedLayout): PanelLayout => {
  saved.panels.forEach((panel) => claimPanelId(panel.id));
  return { panels: saved.panels, active: saved.active };
};
