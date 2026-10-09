// Review navigation's controller: `n` / `p` (next / previous unreviewed
// change, across files) and the hunk's "N left" button, as transactions
// (navTransaction.ts) over ready data (navReady.ts) and the pure walk
// (lib/reviewNav.ts). Landing goes through the existing jump plumbing.
// See docs/superpowers/specs/2026-10-05-review-navigation-design.md §2–§3.

import type { DiffHunk, DiffResponse, FileView, SessionPayload, Side } from "@purr/api-types";

import { focusAndFlash, getSessionNow, navOrderFiles, selectFile, switchScope } from "./actions.ts";
import { filesInScope, visibleFiles } from "./lib/files.ts";
import { isFetchedScope, parseScope } from "./lib/scope.ts";
import { commitStep, dropAt, stepTarget, VISIT_CAP, type Place } from "./lib/visitList.ts";
import { whitespaceMarks } from "./lib/diff.ts";
import { collapseReason } from "./lib/largeDiff.ts";
import { isInflight, refreshKey } from "./lib/inflight.ts";
import { effectiveCoverage, hunkTargets } from "./lib/reviewProgress.ts";
import { nextTarget, type NavFile, type NavResult, type Position } from "./lib/reviewNav.ts";
import { activePanelId, capturePlace, paneApi, paneKey, recordVisit } from "./navRegistry.ts";
import {
  fileData,
  generations,
  readyFile,
  readyScope,
  sameGenerations,
  type NavInputs,
} from "./navReady.ts";
import {
  beginNav,
  currentNav,
  endNav,
  expectAck,
  isCurrent,
  LANDING_DEADLINE_MS,
  navMutate,
  queueStep,
  takeQueued,
  type AckOutcome,
  type NavOutcome,
  type NavTx,
} from "./navTransaction.ts";
import { composedMarks, diffQueryOptions, sessionKey } from "./queries.ts";
import { lineWritesIn, pendingFor } from "./lib/pendingReview.ts";
import { queryClient } from "./queryClient.ts";
import {
  effectiveContext,
  prTabKey,
  setActivePanel,
  setActivePanelLocation,
  setActivePanelPath,
  toast,
  useUi,
  type NavCursor,
} from "./store.ts";

const FAILED_TOAST = "Couldn't load the next change — try again";

/** The view navigation runs in, read from the store now. */
const inputs = (): NavInputs | null => {
  const state = useUi.getState();
  if (!state.pr) return null;
  return {
    pr: state.pr,
    scope: state.scope,
    context: effectiveContext(state),
    hideWhitespace: state.hideWhitespace,
    view: state.view,
  };
};

/** The user's intent a navigation serves: if any of it changes, the navigation is cancelled. */
const intentOf = (): string => {
  const s = useUi.getState();
  return JSON.stringify([
    s.pr ? prTabKey(s.pr) : null,
    s.scope,
    s.panels.active,
    s.dir,
    s.filter,
    s.view,
    s.hideWhitespace,
    effectiveContext(s),
  ]);
};

const toNavFile = (
  file: FileView,
  queued: ReadonlySet<string>,
  loaded: ReadonlySet<string>,
): NavFile => ({
  path: file.path,
  reviewed: file.reviewed,
  lineless: file.lineless === true,
  gated: collapseReason(file) !== null && !loaded.has(file.path),
  outstanding: (file.coverage?.outstanding ?? 0) > 0,
  queued: queued.has(file.path),
  nothingToReview: file.nothingToReview === true,
});

/** The view's files in navigation order, with each one's facts. */
const navFiles = (i: NavInputs): { files: FileView[]; nav: NavFile[] } => {
  const files = navOrderFiles();
  // Files a pending line write in this view touches: their rows decide
  // (spec §2.2). A pending file check is already in `reviewed`, composed on
  // read with the session.
  const queued = new Set(
    lineWritesIn(pendingFor(i.pr), i.scope).flatMap((entry) =>
      entry.change.kind === "lines" ? entry.change.changes.map((change) => change.path) : [],
    ),
  );
  const loaded = useUi.getState().loadedLargeDiffs;
  return { files, nav: files.map((file) => toNavFile(file, queued, loaded)) };
};

/**
 * Where the walk starts (spec §2.4): the cursor, the focused line in view, the
 * first visible row, or nowhere. `captured` is the pane's place as the command
 * began (its departure): nothing has moved the pane since but the reader, and
 * the reader moving cancels the command, so it is not measured again.
 */
const startPosition = (captured?: Place | null): Position => {
  const state = useUi.getState();
  const panelId = activePanelId();
  const cursor = state.navCursor;
  if (
    cursor &&
    cursor.panelId === panelId &&
    cursor.scope === state.scope &&
    (cursor.path === state.path || state.dir !== null)
  ) {
    return cursor.target.kind === "file"
      ? { kind: "file", path: cursor.path }
      : { kind: "row", path: cursor.path, key: cursor.target.key, inclusive: false };
  }
  const key = paneKey(panelId);
  // A file-start departure carries no context (no anchor, or no diff cached
  // yet): measure the pane then.
  const context =
    captured?.kind === "anchored"
      ? captured.context
      : key
        ? (paneApi(key)?.capture() ?? null)
        : null;
  if (context && state.path) {
    if (context.focusLine && context.focusedInView) {
      return {
        kind: "row",
        path: context.focusedSectionPath ?? state.path,
        key: context.focusLine,
        inclusive: false,
      };
    }
    const first = context.anchors[0];
    if (first) {
      return {
        kind: "row",
        path: first.sectionPath ?? state.path,
        key: first.key,
        inclusive: true,
      };
    }
  }
  return { kind: "none" };
};

/** A target to land on: a line, or a file's start. */
export type NavTarget =
  | { kind: "line"; path: string; side: Side; line: number }
  | { kind: "file"; path: string };

const targetOf = (result: Extract<NavResult, { kind: "line" | "file" }>): NavTarget => {
  if (result.kind === "file") return { kind: "file", path: result.path };
  const [side, line] = result.key.split(":");
  return {
    kind: "line",
    path: result.path,
    side: side === "LEFT" ? "LEFT" : "RIGHT",
    line: Number(line),
  };
};

/**
 * Lands on `target` in `panelId` for `tx`: activates the panel, selects the
 * file, reveals its section, then focuses the line or scrolls to the file's
 * start, and waits for the pane to acknowledge it.
 */
export const landOn = async (
  tx: NavTx,
  target: NavTarget,
  panelId: string,
): Promise<AckOutcome> => {
  const state = useUi.getState();
  if (!isCurrent(tx) || !state.pr) return "cancelled";
  const prTab = prTabKey(state.pr);
  const ack = expectAck(
    tx,
    {
      panelId,
      path: target.path,
      target: target.kind === "line" ? `${target.side}:${String(target.line)}` : "FILE",
    },
    LANDING_DEADLINE_MS,
  );
  // The same line flashing already would not re-run the pane's flash: clear
  // it for a frame so the landing's own flash is seen.
  const key = target.kind === "line" ? `${target.side}:${String(target.line)}` : null;
  if (key !== null && useUi.getState().flashLine === key) {
    navMutate(() => useUi.setState({ flashLine: null }));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (!isCurrent(tx)) return "cancelled";
  }
  navMutate(() => {
    if (useUi.getState().panels.active !== panelId) setActivePanel(panelId);
    selectFile(target.path);
    const cursor: NavCursor = {
      scope: useUi.getState().scope,
      panelId,
      path: target.path,
      target:
        target.kind === "line"
          ? { kind: "line", key: `${target.side}:${String(target.line)}` }
          : { kind: "file" },
    };
    if (target.kind === "line") {
      useUi.setState({
        navCursor: cursor,
        revealRequest: { prTab, panelId, path: target.path, scroll: "line", token: tx.token },
      });
      focusAndFlash(target.side, target.line);
    } else {
      useUi.setState({
        navCursor: cursor,
        focusLine: null,
        flashLine: null,
        revealRequest: { prTab, panelId, path: target.path, scroll: "file-start", token: tx.token },
      });
    }
  });
  return ack;
};

const NONE_TOASTS = {
  reviewed: "Everything in this view is reviewed",
  "not-shown": "No unreviewed changes are shown",
  only: "This is the only unreviewed change",
} as const;

/** At most this many restarts when the data under a navigation changes (spec §3.3). */
const MAX_RESTARTS = 2;

/** One step of `n` / `p`: find the target over ready data, then land on it. */
const runStep = async (tx: NavTx, direction: 1 | -1): Promise<NavOutcome> => {
  const i = inputs();
  if (!i) return "failed";
  const intent = intentOf();
  const stillOurs = (): boolean => isCurrent(tx) && intentOf() === intent;
  let restarts = 0;
  for (;;) {
    const scope = await readyScope(i);
    if (!stillOurs()) return "cancelled";
    if (scope !== "ready") {
      toast(FAILED_TOAST);
      return "failed";
    }
    const base = generations(i);
    const changed = (): boolean =>
      !sameGenerations(base, generations(i)) || isInflight(refreshKey(i.pr));
    let result: NavResult | null = null;
    let restart = false;
    for (;;) {
      const { files, nav } = navFiles(i);
      const byPath = new Map(files.map((file) => [file.path, file]));
      // Where the walk starts is read once per pass: a capture measures the pane.
      const from = startPosition(tx.departure);
      const walk = (): NavResult =>
        nextTarget(
          nav,
          (path) => {
            const file = byPath.get(path);
            return file ? fileData(i, file) : { state: "unloaded" };
          },
          from,
          direction,
        );
      const r = walk();
      if (r.kind !== "need") {
        // Before landing, the walk again over the current data: a write that
        // settled meanwhile is honoured.
        const again = walk();
        if (JSON.stringify(again) !== JSON.stringify(r)) {
          restart = true;
          break;
        }
        result = r;
        break;
      }
      const file = byPath.get(r.path);
      if (!file || (await readyFile(i, file)) === "failed") {
        if (!stillOurs()) return "cancelled";
        toast(FAILED_TOAST);
        return "failed";
      }
      if (!stillOurs()) return "cancelled";
      if (changed()) {
        restart = true;
        break;
      }
    }
    if (restart) {
      restarts++;
      if (restarts > MAX_RESTARTS) {
        toast(FAILED_TOAST);
        return "failed";
      }
      continue;
    }
    if (!result) return "failed";
    if (result.kind === "none") {
      toast(NONE_TOASTS[result.reason]);
      return "failed";
    }
    if (result.wrapped) {
      toast(
        direction === 1
          ? "Wrapped to the first unreviewed change"
          : "Wrapped to the last unreviewed change",
      );
    }
    const outcome = await landOn(tx, targetOf(result), activePanelId());
    if (outcome === "ok") return "landed";
    return outcome === "cancelled" ? "cancelled" : "failed";
  }
};

/** `n` (1) / `p` (-1): the next / previous unreviewed change, across files (spec §2). */
export const navigateUnreviewed = async (
  direction: 1 | -1,
  { repeat = false }: { repeat?: boolean } = {},
): Promise<void> => {
  const running = currentNav();
  if (running?.kind === "step") {
    // One queued press behind a running step; repeats and further presses drop.
    if (!repeat) queueStep(running, direction);
    return;
  }
  const tx = beginNav("step", { record: true, departure: capturePlace() });
  const outcome = await runStep(tx, direction);
  if (outcome === "landed" && isCurrent(tx)) recordVisit(tx);
  // Taken before settling: settling drops whatever is still queued.
  const next = outcome === "landed" && isCurrent(tx) ? takeQueued(tx) : null;
  endNav(tx, outcome);
  if (next !== null) void navigateUnreviewed(next);
};

/** The hunk's "N left" button: its first unreviewed line, in `panelId` (spec §2.8). */
export const navigateHunk = async (
  path: string,
  hunk: DiffHunk,
  panelId: string,
): Promise<void> => {
  const i = inputs();
  if (!i) return;
  const tx = beginNav("jump", { record: true, departure: capturePlace() });
  const diff = queryClient.getQueryData<DiffResponse>(
    diffQueryOptions(i.pr, i.scope, path, i.context, i.hideWhitespace).queryKey,
  );
  const marks = composedMarks(i.pr, i.scope);
  const shown = diff?.files.find((f) => (f.path ?? f.oldPath) === path) ?? diff?.files[0];
  const viewFile = navOrderFiles().find((f) => f.path === path);
  const coverage =
    diff && shown
      ? effectiveCoverage({
          revs: diff.revs,
          marks,
          fileReviewed: viewFile?.reviewed ?? false,
          path,
          hunks: shown.hunks,
        })
      : null;
  const first =
    coverage?.state === "ready" && shown
      ? hunkTargets(hunk, coverage.coverage, i.view, whitespaceMarks(shown))[0]
      : undefined;
  if (!first) {
    endNav(tx, "failed");
    return;
  }
  const outcome = await landOn(tx, { kind: "line", path, ...first }, panelId);
  if (outcome === "ok" && isCurrent(tx)) recordVisit(tx);
  endNav(tx, outcome === "ok" ? "landed" : outcome === "cancelled" ? "cancelled" : "failed");
};

// ------------------------------------------------------------- Back / Forward

/** Longer than the reader place's restore window, so the pane's own verdict arrives first. */
const RESTORE_DEADLINE_MS = 4500;

type Validity = "ok" | "gone-scope" | "gone-file" | "failed";

/** Whether a Place can still be restored (spec §2.7): its view still in the PR, its file still in that view. */
const placeValid = async (place: Place): Promise<Validity> => {
  const state = useUi.getState();
  if (!state.pr) return "failed";
  const parsed = parseScope(place.scope);
  if (!parsed) return "gone-scope";
  const session = queryClient.getQueryData<SessionPayload>(sessionKey(state.pr));
  if (!session) return "failed";
  if (parsed.kind === "commit" && !session.commits.some((commit) => commit.oid === parsed.oid)) {
    return "gone-scope";
  }
  if (isFetchedScope(place.scope)) {
    const ready = await readyScope({
      pr: state.pr,
      scope: place.scope,
      context: effectiveContext(state),
      hideWhitespace: state.hideWhitespace,
      view: state.view,
    });
    if (ready !== "ready") return ready.failed === "refused" ? "gone-scope" : "failed";
  }
  const composed = getSessionNow();
  if (!composed) return "failed";
  const files = visibleFiles(filesInScope(composed, place.scope), useUi.getState().filter, false);
  return files.some((file) => file.path === place.path) ? "ok" : "gone-file";
};

/** Puts the reader back at `place` (switching view and panel first), acknowledged by the pane. */
const restorePlace = async (tx: NavTx, place: Place): Promise<AckOutcome> => {
  const state = useUi.getState();
  if (!state.pr || !isCurrent(tx)) return "cancelled";
  const prTab = prTabKey(state.pr);
  const panelId = state.panels.panels.some((panel) => panel.id === place.panelId)
    ? place.panelId
    : state.panels.active;
  navMutate(() => {
    if (useUi.getState().panels.active !== panelId) setActivePanel(panelId);
    if (useUi.getState().scope !== place.scope) switchScope(place.scope, { prefer: "current" });
    if (place.dir !== null) setActivePanelLocation(place.path, place.dir);
    else setActivePanelPath(place.path);
  });
  if (place.kind === "file-start") return landOn(tx, { kind: "file", path: place.path }, panelId);
  const now = useUi.getState();
  const i: NavInputs = {
    pr: state.pr,
    scope: place.scope,
    context: effectiveContext(now),
    hideWhitespace: now.hideWhitespace,
    view: now.view,
  };
  const file = filesInScope(getSessionNow()!, place.scope).find((f) => f.path === place.path);
  if (!file || (await readyFile(i, file)) === "failed") {
    return isCurrent(tx) ? "failed" : "cancelled";
  }
  if (!isCurrent(tx)) return "cancelled";
  const shown = queryClient.getQueryData<DiffResponse>(
    diffQueryOptions(i.pr, i.scope, place.path, i.context, i.hideWhitespace).queryKey,
  );
  if (!shown || shown.revs.left !== place.revs.left || shown.revs.right !== place.revs.right) {
    toast("The file changed since — showing its start");
    return landOn(tx, { kind: "file", path: place.path }, panelId);
  }
  const anchor = place.anchor;
  const pinKey =
    anchor.kind === "thread"
      ? (place.context.anchors[0]?.key ?? place.context.focusLine)
      : anchor.key;
  const ack = expectAck(tx, { panelId, path: place.path, target: "RESTORE" }, RESTORE_DEADLINE_MS);
  navMutate(() =>
    useUi.setState({
      focusLine: place.context.focusLine,
      flashLine: null,
      navCursor: null,
      revealRequest: { prTab, panelId, path: place.path, scroll: "expand", token: tx.token },
      restorePin:
        pinKey !== null ? { prTab, panelId, path: place.path, key: pinKey, token: tx.token } : null,
      restoreIntent: { prTab, panelId, place, token: tx.token },
    }),
  );
  const outcome = await ack;
  if (outcome !== "failed" || !isCurrent(tx)) return outcome;
  toast("Couldn't restore the exact spot");
  return landOn(tx, { kind: "file", path: place.path }, panelId);
};

/** Back (-1) / Forward (+1) through the tab's visit list (spec §2.7). */
const stepHistory = async (by: -1 | 1): Promise<void> => {
  for (let tries = 0; tries <= VISIT_CAP; tries++) {
    const visits = useUi.getState().visits;
    const to = stepTarget(visits, by);
    if (to === null) return;
    const current = capturePlace();
    const tx = beginNav("history", { record: false, departure: current });
    const place = visits.stack[to]!;
    const validity = await placeValid(place);
    if (!isCurrent(tx)) return;
    if (validity === "gone-scope" || validity === "gone-file") {
      useUi.setState((s) => ({ visits: dropAt(s.visits, to) }));
      toast(
        validity === "gone-scope"
          ? "That view is no longer in this PR"
          : "That file is no longer in this view",
      );
      endNav(tx, "failed");
      continue;
    }
    if (validity === "failed") {
      toast(FAILED_TOAST);
      endNav(tx, "failed");
      return;
    }
    const outcome = await restorePlace(tx, place);
    if (outcome === "ok" && isCurrent(tx)) {
      // The entry left now holds where the reader really was, so the way
      // back (or forward) returns there.
      useUi.setState((s) => ({
        visits: commitStep(s.visits, current ?? s.visits.stack[s.visits.at]!, to),
      }));
    }
    endNav(tx, outcome === "ok" ? "landed" : outcome === "cancelled" ? "cancelled" : "failed");
    return;
  }
};

export const goBack = (): Promise<void> => stepHistory(-1);
export const goForward = (): Promise<void> => stepHistory(1);
