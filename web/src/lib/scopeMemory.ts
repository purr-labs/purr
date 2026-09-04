// Per-scope location memory: where each scope was left, and how the panel
// contents for a scope being (re)entered are resolved from that.
//
// Panels belong to the PR; their CONTENTS are re-resolved per scope. The
// Dockview geometry never changes on a scope switch — a layout that reshuffled
// when you pressed `]` would be worse than a file that changed — so all that
// is remembered per scope is which file (and folder-view root) each panel
// pointed at, plus which panel was active.
//
// Pure: every function here takes the layout and the new scope's visible file
// list and returns plain data. `actions.ts`'s `switchScope` is the one caller
// that wires it to the store.

import type { FileView } from "@purr/api-types";

import { underDir } from "./folderView.ts";
import type { PanelLayout } from "./panels.ts";

/** One panel's contents: its file, and its folder-view root (null = single file). */
export interface PanelLocation {
  readonly path: string | null;
  readonly dir: string | null;
}

/** Where one scope was left: the panel contents at the moment we left it. */
export interface ScopeLocation {
  /** Id of the panel that was active in this scope. */
  readonly active: string;
  readonly panels: Readonly<Record<string, PanelLocation>>;
}

/**
 * Which candidate wins when both a remembered location and the panel's current
 * one are valid in the scope being entered:
 *
 * - `"remembered"` (the default) restores where the scope was left — what makes
 *   returning to a commit come back to the file you were reading in it;
 * - `"current"` keeps the file the user is on now, for a gesture that named it
 *   ("blame this line at that commit" — see `jumpToBlameCommit`).
 *
 * A first visit to a scope has nothing remembered, so both behave the same:
 * keep the current file if it exists there, which is what makes "follow this
 * file across commits" work.
 */
export type ScopePreference = "remembered" | "current";

/** Snapshots a layout as the location to come back to. */
export const remember = (layout: PanelLayout): ScopeLocation => ({
  active: layout.active,
  panels: Object.fromEntries(
    layout.panels.map((panel) => [panel.id, { path: panel.path, dir: panel.dir }]),
  ),
});

/** Whether a layout holds anything worth remembering — a scope left with no
 * file open (a filter that matched nothing, a tab before its first pick) has
 * no location to restore, and saving it would only shadow an older, real one. */
export const worthRemembering = (layout: PanelLayout): boolean =>
  layout.panels.some((panel) => panel.path !== null);

const firstPick = (files: readonly FileView[]): string | null =>
  files.find((file) => !file.reviewed)?.path ?? files[0]?.path ?? null;

/**
 * A candidate location as it applies to `files` (the new scope's visible list,
 * filter and hide-reviewed already applied), or null when it doesn't apply at
 * all.
 *
 * A folder view survives with a different file: as long as the document's root
 * still has visible files, the document stays open and its active section is
 * re-picked inside it — the same rule the pre-memory scope switch used, and the
 * one that keeps `dir` from silently collapsing to a single file.
 */
const applicable = (location: PanelLocation, files: readonly FileView[]): PanelLocation | null => {
  const { path, dir } = location;
  const visible = path !== null && files.some((file) => file.path === path);
  if (dir === null) return visible ? { path, dir: null } : null;
  const inDir = files.filter((file) => underDir(file.path, dir));
  if (inDir.length === 0) return null;
  if (visible && path !== null && underDir(path, dir)) return { path, dir };
  return { path: firstPick(inDir), dir };
};

/**
 * The contents every panel should show in the scope being entered, in the
 * precedence the navigation model specifies:
 *
 *   1. an explicit jump target — NOT handled here: the caller applies it to the
 *      active panel AFTER the switch, overriding whatever this resolved;
 *   2. remembered — where this panel was when the scope was last left, if that
 *      location still applies;
 *   3. keep current — the panel's current file, if it exists in the new scope;
 *   4. fallback — the first unreviewed visible file, else the first, else null.
 *
 * `prefer: "current"` swaps 2 and 3. The active panel is restored from the
 * remembered location too, when that panel still exists.
 */
export const resolvePanels = (
  remembered: ScopeLocation | undefined,
  layout: PanelLayout,
  files: readonly FileView[],
  prefer: ScopePreference = "remembered",
): PanelLayout => {
  const fallback: PanelLocation = { path: firstPick(files), dir: null };
  const panels = layout.panels.map((panel) => {
    const memory = remembered?.panels[panel.id];
    const current: PanelLocation = { path: panel.path, dir: panel.dir };
    const order = prefer === "current" ? [current, memory] : [memory, current];
    const resolved =
      order.reduce<PanelLocation | null>(
        (found, candidate) => found ?? (candidate ? applicable(candidate, files) : null),
        null,
      ) ?? fallback;
    return { ...panel, path: resolved.path, dir: resolved.dir };
  });
  const active =
    remembered && panels.some((panel) => panel.id === remembered.active)
      ? remembered.active
      : layout.active;
  return { panels, active };
};

/**
 * Drops memory that can no longer be restored: entries for scopes this session
 * no longer has (a commit a force-push threw away, a range that is no longer
 * loaded — pass `null` to keep every scope, e.g. when only a panel closed), and
 * panel ids the layout no longer has. An entry left with no panels goes too.
 *
 * Returns the SAME object when nothing needed dropping, so a store write can be
 * skipped.
 */
export const prune = (
  locations: Readonly<Record<string, ScopeLocation>>,
  scopes: ReadonlySet<string> | null,
  panelIds: ReadonlySet<string>,
): Readonly<Record<string, ScopeLocation>> => {
  const next: Record<string, ScopeLocation> = {};
  let changed = false;
  for (const [scope, location] of Object.entries(locations)) {
    if (scopes !== null && !scopes.has(scope)) {
      changed = true;
      continue;
    }
    const entries = Object.entries(location.panels).filter(([id]) => panelIds.has(id));
    if (entries.length === 0) {
      changed = true;
      continue;
    }
    if (entries.length !== Object.keys(location.panels).length) changed = true;
    next[scope] = { active: location.active, panels: Object.fromEntries(entries) };
  }
  return changed ? next : locations;
};

/**
 * Validates a `locations` value from the durable ui-state store, or undefined
 * when it isn't one. It rides that store as opaque JSON (and the state file is
 * hand-editable), so every level is re-checked here — the same treatment
 * `parseSavedLayout` gives the split layout it must agree with. A malformed
 * ENTRY is dropped rather than failing the whole map: losing one scope's
 * remembered place is a smaller loss than losing all of them.
 */
export const parseLocations = (
  value: unknown,
): Readonly<Record<string, ScopeLocation>> | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out: Record<string, ScopeLocation> = {};
  for (const [scope, entry] of Object.entries(value)) {
    if (typeof entry !== "object" || entry === null) continue;
    if (!("active" in entry) || typeof entry.active !== "string") continue;
    if (!("panels" in entry) || typeof entry.panels !== "object" || entry.panels === null) continue;
    const panels: Record<string, PanelLocation> = {};
    for (const [id, panel] of Object.entries(entry.panels)) {
      if (typeof panel !== "object" || panel === null) continue;
      const path = "path" in panel ? panel.path : null;
      const dir = "dir" in panel ? panel.dir : null;
      if (path !== null && typeof path !== "string") continue;
      if (dir !== null && typeof dir !== "string") continue;
      panels[id] = { path, dir };
    }
    if (Object.keys(panels).length > 0) out[scope] = { active: entry.active, panels };
  }
  return out;
};
