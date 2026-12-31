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

/** One panel's contents: its file, its folder-view root (null = single file), and its stop. */
export interface PanelLocation {
  readonly path: string | null;
  readonly dir: string | null;
  readonly stop?: string;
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
 * - `"current"` (the default) keeps the file the user is on now: switching
 *   from a commit to All changes (or another commit) keeps you on the file
 *   you were reading, and the remembered location only applies when the new
 *   scope doesn't have that file;
 * - `"remembered"` restores where the scope was left even over a file the new
 *   scope has.
 */
export type ScopePreference = "remembered" | "current";

/**
 * How many scopes' locations are kept. A PR with hundreds of commits has
 * hundreds of legitimate scopes, every one of which `prune` considers valid, so
 * without a cap the map grows for as long as the reviewer keeps switching — and
 * it is PERSISTED, behind a server-side 128KB per-value limit that rejects the
 * whole coalesced per-PR patch (scope, path, layout and all) when it trips.
 * Thirty-two is far more than the handful of scopes anyone moves between in one
 * session, and two orders of magnitude under that limit.
 */
export const MAX_REMEMBERED_SCOPES = 32;

/**
 * Records `location` for `scope`, keeping the map bounded and in
 * least-recently-left-first order: the scope just left goes to the END (an
 * existing entry is moved there, not updated in place), so the oldest entries
 * are the ones dropped when the cap is reached.
 *
 * Insertion order is the recency data — no timestamp field to persist, and JSON
 * round-trips key order, so the ordering survives a relaunch.
 */
export const record = (
  locations: Readonly<Record<string, ScopeLocation>>,
  scope: string,
  location: ScopeLocation,
): Readonly<Record<string, ScopeLocation>> => {
  const kept = Object.entries(locations).filter(([key]) => key !== scope);
  const overflow = Math.max(0, kept.length + 1 - MAX_REMEMBERED_SCOPES);
  return Object.fromEntries([...kept.slice(overflow), [scope, location]]);
};

/** Snapshots a layout as the location to come back to. */
export const remember = (layout: PanelLayout): ScopeLocation => ({
  active: layout.active,
  panels: Object.fromEntries(
    layout.panels.map(({ id, path, dir, stop }) => [
      id,
      { path, dir, ...(stop === undefined ? {} : { stop }) },
    ]),
  ),
});

/**
 * Whether a layout holds anything worth remembering — a scope left with no file
 * AND no folder view open (a filter that matched nothing, a tab before its first
 * pick) has no location to restore, and saving it would only shadow an older,
 * real one.
 *
 * `dir` counts on its own: a folder view whose sections are all filtered out has
 * `path: null` but is still a place to come back to, and dropping it would
 * silently reopen the scope in single-file view.
 */
export const worthRemembering = (layout: PanelLayout): boolean =>
  layout.panels.some((panel) => panel.path !== null || panel.dir !== null);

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
  const { path, dir, stop } = location;
  const visible = path !== null && files.some((file) => file.path === path);
  if (dir === null) return visible ? { path, dir: null } : null;
  // Without its file there is no telling whether the walkthrough still has the stop.
  if (stop !== undefined && !visible) return null;
  const inDir = files.filter((file) => underDir(file.path, dir));
  if (inDir.length === 0) return null;
  if (visible && path !== null && underDir(path, dir)) return { path, dir, stop };
  return { path: firstPick(inDir), dir };
};

/**
 * The contents every panel should show in the scope being entered, in the
 * precedence the navigation model specifies:
 *
 *   1. an explicit jump target — NOT handled here: the caller applies it to the
 *      active panel AFTER the switch, overriding whatever this resolved;
 *   2. keep current — the panel's current file, if it exists in the new scope;
 *   3. remembered — where this panel was when the scope was last left, if that
 *      location still applies;
 *   4. fallback — the first unreviewed visible file, else the first, else null.
 *
 * `prefer: "remembered"` swaps 2 and 3, and restores the active panel from the
 * remembered location too, when that panel still exists; by default the active
 * panel stays the one the user is in.
 */
export const resolvePanels = (
  remembered: ScopeLocation | undefined,
  layout: PanelLayout,
  files: readonly FileView[],
  prefer: ScopePreference = "current",
): PanelLayout => {
  const fallback: PanelLocation = { path: firstPick(files), dir: null };
  const panels = layout.panels.map((panel) => {
    if (panel.pinned || panel.kind === "blob") return panel;
    const memory = remembered?.panels[panel.id];
    const current: PanelLocation = panel;
    const order = prefer === "current" ? [current, memory] : [memory, current];
    const resolved =
      order.reduce<PanelLocation | null>(
        (found, candidate) => found ?? (candidate ? applicable(candidate, files) : null),
        null,
      ) ?? fallback;
    return { ...panel, path: resolved.path, dir: resolved.dir, stop: resolved.stop };
  });
  const active =
    prefer === "remembered" && remembered && panels.some((panel) => panel.id === remembered.active)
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
      const stop = "stop" in panel && typeof panel.stop === "string" ? panel.stop : undefined;
      panels[id] = { path, dir, ...(stop === undefined ? {} : { stop }) };
    }
    if (Object.keys(panels).length > 0) out[scope] = { active: entry.active, panels };
  }
  return out;
};
