import { queryClient } from "./queryClient.ts";
// The panes review navigation can ask for the reader's place: each diff pane
// registers its own synchronous capture (and, for Back/Forward, its restore)
// under its reader-place memory key, `${locator}|${panelId}`.

import type { CommitRefPayload } from "@purr/api-types";

import { parseDraftKey } from "./lib/drafts.ts";
import type { CapturedContext } from "./lib/panels.ts";
import { COMMIT_MAIN_PANEL_ID } from "./lib/reviewModels.ts";
import { pinPlace, recordJump, restoreAnchor, type Place } from "./lib/visitList.ts";
import type { NavTx } from "./navTransaction.ts";
import { diffQuery, sessionQuery } from "./queries.ts";
import { effectiveContext, useUi, type RestoreIntent } from "./store.ts";

import type { PrTab } from "./lib/prRef.ts";
export interface PaneApi {
  /** Captures the pane's reader context now, from the DOM, and returns it. */
  capture?: () => CapturedContext | null;
  /** Captures a blob pane's currently displayed snapshot (including blame-before steps). */
  captureBlob?: () => { path: string; rev: string; line: number | null } | null;
  /** Carries out a Back/Forward restore of a reading position (spec §3.7). */
  restore?: (intent: RestoreIntent) => void;
}

const panes = new Map<string, PaneApi>();

/** Registers a pane's API; the returned function unregisters it (if still the one registered). */
export const registerPane = (key: string, api: PaneApi): (() => void) => {
  panes.set(key, api);
  return () => {
    if (panes.get(key) === api) panes.delete(key);
  };
};

export const paneApi = (key: string): PaneApi | undefined => panes.get(key);

/** The reader-place memory key of a panel in the open PR tab. */
export const paneKey = (panelId: string): string | null => {
  const { pr } = useUi.getState();
  return pr ? `${pr.locator}|${panelId}` : null;
};

/** The same of a commit tab's diff. */
export const commitPaneKey = (
  { repoPath, oid, parent }: CommitRefPayload,
  panelId: string = COMMIT_MAIN_PANEL_ID,
): string => `commit:${repoPath}@${oid}^${parent ?? ""}|${panelId}`;

/** The active panel's id, `main` when there is no split. */
export const activePanelId = (): string => useUi.getState().panels.active;

/**
 * Where the reader is in the active panel, as a Place: a reading position
 * when the pane holds a row or thread anchor for a loaded diff, else the
 * file's start. Null with no PR or no file open.
 */
export const capturePlace = (): Place | null => {
  const state = useUi.getState();
  const { pr, scope, dir, path } = state;
  if (!pr) return null;
  const panelId = activePanelId();
  const key = paneKey(panelId);
  const activePanel = state.panels.panels.find((p) => p.id === panelId);
  if (activePanel?.kind === "blob") {
    const liveBlob = key ? (paneApi(key)?.captureBlob?.() ?? null) : null;
    const blobPath = liveBlob?.path ?? activePanel.path;
    const blobRev = liveBlob?.rev ?? activePanel.rev;
    if (!blobPath || !blobRev) return null;
    return {
      kind: "blob",
      panelId,
      path: blobPath,
      rev: blobRev,
      line: liveBlob ? liveBlob.line : (activePanel.line ?? null),
    };
  }
  const context = key ? (paneApi(key)?.capture?.() ?? null) : null;
  const anchor = context ? restoreAnchor(context) : null;
  const effectivePath =
    dir !== null ? (anchor?.sectionPath ?? context?.visibleSectionPath ?? path) : path;
  if (!effectivePath) return null;
  const location = { scope, panelId, dir, path: effectivePath };
  const session = queryClient.getQueryData(sessionQuery(pr).queryKey);
  const snapshotId = session?.snapshotId ?? "unbound";
  const diff = queryClient.getQueryData(
    diffQuery(pr, snapshotId, scope, effectivePath, effectiveContext(state), state.hideWhitespace)
      .queryKey,
  );
  if (!context || !anchor || !diff) {
    return { ...location, kind: "file-start", contextOverride: state.contextOverride };
  }
  return {
    ...location,
    kind: "anchored",
    revs: diff.revs,
    context,
    anchor,
    contextOverride: state.contextOverride,
  };
};

/** Records a landed jump in the tab's history: where it left from, then where it landed. */
export const recordVisit = (tx: NavTx): void => {
  const destination = capturePlace();
  if (!destination) return;
  useUi.setState((s) => ({
    visits: recordJump(s.visits, tx.departure ?? destination, destination),
  }));
};

/**
 * Captures the reading `Place` for an in-progress or reopened draft composer.
 * When DOM layout geometry is not yet measured (yielding `file-start`) while the
 * diff is in cache and the focused/anchored line is known, upgrades to an
 * `anchored` focus place so `g` (`goBack`) restores exact line focus.
 */
export const captureDraftPlace = (draftKey?: string): Place | null => {
  const captured = capturePlace();
  if (!captured || captured.kind !== "file-start") return captured;
  const state = useUi.getState();
  if (!state.pr) return captured;
  const parsed = draftKey ? parseDraftKey(draftKey) : null;
  const focusKey =
    state.focusLine ??
    (parsed?.kind === "line" && (!parsed.path || parsed.path === captured.path)
      ? `${parsed.side}:${parsed.line}`
      : null);
  if (!focusKey) return captured;
  const session = queryClient.getQueryData(sessionQuery(state.pr).queryKey);
  const snapshotId = session?.snapshotId ?? "unbound";
  const diff = queryClient.getQueryData(
    diffQuery(
      state.pr,
      snapshotId,
      captured.scope,
      captured.path,
      effectiveContext(state),
      state.hideWhitespace,
    ).queryKey,
  );
  if (!diff) return captured;
  const sectionPath = captured.dir !== null ? captured.path : null;
  return {
    ...captured,
    kind: "anchored",
    revs: diff.revs,
    context: {
      focusLine: focusKey,
      focusedOffsetTop: 0,
      focusedInView: true,
      focusedSectionPath: sectionPath,
      anchors: [],
    },
    anchor: {
      kind: "focus",
      sectionPath,
      key: focusKey,
      offsetTop: 0,
    },
  };
};

/**
 * Pins `place` into `pr`'s visit history (the active tab's `visits`, or its
 * stashed snapshot when `pr` has already been stashed by a tab/landing switch).
 */
export const pinVisitedPlace = (pr: PrTab | null, place: Place | null): void => {
  if (!place) return;
  useUi.setState((state) => {
    if (!pr || (state.pr && state.pr.locator === pr.locator)) {
      const next = pinPlace(state.visits, place);
      return next === state.visits ? state : { visits: next };
    }
    const tab = pr.locator;
    const snapshot = state.stash[tab];
    if (!snapshot) return state;
    const next = pinPlace(snapshot.visits, place);
    return next === snapshot.visits
      ? state
      : { stash: { ...state.stash, [tab]: { ...snapshot, visits: next } } };
  });
};

/** Captures and pins the active panel's current reading position into `visits`. */
export const pinCurrentPlace = (draftKey?: string): void => {
  const { pr } = useUi.getState();
  if (!pr) return;
  pinVisitedPlace(pr, captureDraftPlace(draftKey));
};
