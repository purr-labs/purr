import { queryClient } from "./queryClient.ts";
// The panes review navigation can ask for the reader's place: each diff pane
// registers its own synchronous capture (and, for Back/Forward, its restore)
// under its reader-place memory key, `${prTabKey}|${panelId}`.

import type { CapturedContext } from "./lib/panels.ts";
import { recordJump, restoreAnchor, type Place } from "./lib/visitList.ts";
import type { NavTx } from "./navTransaction.ts";
import { diffQuery, sessionQuery } from "./queries.ts";
import { effectiveContext, prTabKey, useUi, type RestoreIntent } from "./store.ts";

export interface PaneApi {
  /** Captures the pane's reader context now, from the DOM, and returns it. */
  capture: () => CapturedContext | null;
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
  return pr ? `${prTabKey(pr)}|${panelId}` : null;
};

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
  if (!pr || !path) return null;
  const panelId = activePanelId();
  const location = { scope, panelId, dir, path };
  const key = paneKey(panelId);
  const context = key ? (paneApi(key)?.capture() ?? null) : null;
  const session = queryClient.getQueryData(sessionQuery(pr).queryKey);
  const snapshotId = session?.snapshotId ?? "unbound";
  const diff = queryClient.getQueryData(
    diffQuery(pr, snapshotId, scope, path, effectiveContext(state), state.hideWhitespace).queryKey,
  );
  const anchor = context ? restoreAnchor(context) : null;
  if (!context || !anchor || !diff) return { ...location, kind: "file-start" };
  return { ...location, kind: "anchored", revs: diff.revs, context, anchor };
};

/** Records a landed jump in the tab's history: where it left from, then where it landed. */
export const recordVisit = (tx: NavTx): void => {
  const destination = capturePlace();
  if (!destination) return;
  useUi.setState((s) => ({
    visits: recordJump(s.visits, tx.departure ?? destination, destination),
  }));
};
