import { queryClient } from "./queryClient.ts";
// Review navigation's controller: `n` / `p` (next / previous unreviewed
// change, across files) and the hunk's "N left" button, as transactions
// (navTransaction.ts) over ready data (navReady.ts) and the pure walk
// (lib/reviewNav.ts). Landing goes through the existing jump plumbing.

import type {
  ChangedSinceReviewEntry,
  DiffHunk,
  FileView,
  MovedSinceReview,
  Side,
} from "@purr/api-types";

import {
  expandAncestors,
  focusCommitFileLine,
  getSessionNow,
  navOrderFiles,
  openNewPlace,
  openTakenLines,
  returnToPrReview,
  selectCommitFile,
  selectFile,
  switchScope,
} from "./actions.ts";
import { visibleFiles } from "./lib/files.ts";
import { listedPath } from "./lib/goneFiles.ts";
import { isGoneKey } from "./lib/gonePath.ts";
import { filesListed } from "./lib/listedFiles.ts";
import { shownEntriesNow, shownMovesNow } from "./queries/shownMoves.ts";
import { isFetchedScope, parseScope, sessionHasCommit } from "./lib/scope.ts";
import {
  commitStep,
  dropAt,
  samePlace,
  stepTarget,
  VISIT_CAP,
  type Place,
} from "./lib/visitList.ts";
import { FULL_CONTEXT, whitespaceMarks } from "./lib/diff.ts";
import { isGated } from "./lib/largeDiff.ts";
import { moveOfLeft } from "./lib/movedReview.ts";
import { isInflight, refreshKey } from "./lib/inflight.ts";
import { effectiveCoverage, hunkTargets, isWhollyReviewed } from "./lib/reviewProgress.ts";
import { placeRows } from "./lib/panels.ts";
import { codeKeyOf, isRemovalKey, type RemovalKey } from "./lib/removals.ts";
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
  isCurrent,
  navMutate,
  openRequest,
  queueStep,
  takeQueued,
  type AckOutcome,
  type NavOutcome,
  type NavTx,
} from "./navTransaction.ts";
import { composedMarks, diffQuery } from "./queries.ts";
import { sessionQuery } from "./queries/session.ts";
import { lineWritesIn, pendingFor } from "./lib/pendingReview.ts";
import {
  effectiveContext,
  focusOnRow,
  loadLargeDiff,
  openBlobPanel,
  openSplitPanel,
  setActivePanel,
  setActivePanelLocation,
  setActivePanelPath,
  showsRemovals,
  showsSource,
  toast,
  useUi,
  type NavCursor,
  type RevealRequest,
} from "./store.ts";

const FAILED_TOAST = "Couldn't load the next change — try again";

/** How long a jump's target-line highlight stays visible. */
const JUMP_FLASH_MS = 1500;
let flashTimer: ReturnType<typeof setTimeout> | null = null;

/** Test-only: clears any pending target-line highlight timer. */
export const clearFlashTimer = (): void => {
  if (flashTimer !== null) {
    clearTimeout(flashTimer);
    flashTimer = null;
  }
};

/** Focuses the row `key` and flashes it; owned exclusively by navigation landings. */
const flashRow = (key: string): void => {
  focusOnRow(key);
  if (flashTimer !== null) clearTimeout(flashTimer);
  useUi.setState({ flashLine: key });
  flashTimer = setTimeout(() => {
    flashTimer = null;
    if (useUi.getState().flashLine === key) useUi.setState({ flashLine: null });
  }, JUMP_FLASH_MS);
};

/**
 * Focuses and flashes a target line in a standalone commit inspection tab
 * (`CommitDiffPane`), sharing the single target-flash timer.
 */
export const flashCommitFocus = (side: Side, line: number): void => {
  const key = `${side}:${line}`;
  if (flashTimer !== null) clearTimeout(flashTimer);
  useUi.setState({
    commitActiveSurface: "diff",
    focusLine: key,
    flashLine: key,
  });
  flashTimer = setTimeout(() => {
    flashTimer = null;
    if (useUi.getState().flashLine === key) useUi.setState({ flashLine: null });
  }, JUMP_FLASH_MS);
};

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
    markdownDiffMode: state.markdownDiffMode,
  };
};

interface Removals {
  /** What a later push took from each file since its review, where the view's rows have a place for it. */
  entries: ReadonlyMap<string, ChangedSinceReviewEntry>;
  /** By file, how many of the lines it took are asked for where they moved to (`shownEntriesNow`). */
  moved: ReadonlyMap<string, number>;
}

const removalsOf = (scope: string): Removals => {
  const session = scope === "head" ? getSessionNow() : undefined;
  const state = useUi.getState();
  const all = session?.summary.changedSinceReview ?? [];
  const entries = new Map<string, ChangedSinceReviewEntry>();
  const moved = new Map<string, number>();
  shownEntriesNow(session).forEach((entry, i) => {
    const path = listedPath(entry);
    const lines = linesInDiff(entry);
    if (lines > 0 && showsSource(state, path)) entries.set(path, entry);
    moved.set(path, linesInDiff(all[i]!) - lines);
  });
  return { entries, moved };
};

/** The lines of `entry` that have a row in the diff, or a changed line there: all but its new name or mode. */
const linesInDiff = ({ items }: ChangedSinceReviewEntry): number =>
  items.reduce((sum, { left }) => sum + left, 0);

const toNavFile = (
  file: FileView,
  queued: ReadonlySet<string>,
  loaded: ReadonlySet<string>,
  removed: ChangedSinceReviewEntry | undefined,
  moved: number,
  isCounted: boolean,
): NavFile => {
  const { covered = 0, total = 0, outstanding = 0 } = file.coverage ?? {};
  const isLineless = file.lineless === true;
  const isElsewhere = outstanding > moved + (removed ? linesInDiff(removed) : 0);
  const hasRemovals = removed !== undefined && showsRemovals(useUi.getState(), file.path);
  // A lineless file is itself something to review.
  const isRemovedOnly =
    removed !== undefined && !hasRemovals && !isElsewhere && !isLineless && covered === total;
  // All it has left is asked for in another place.
  const isMovedOnly = moved > 0 && !removed && !isElsewhere && !isLineless && covered === total;
  const nothingToReview = file.nothingToReview === true || isMovedOnly;
  const gated = isGated(file, loaded);
  const facts = {
    path: file.path,
    lineless: isLineless,
    gated,
    outstanding: isElsewhere,
    hasRemovals,
    isGone: isGoneKey(file.path),
    queued: queued.has(file.path),
  };
  // What was counted as done, but not of all the lines that show now.
  if (!isCounted && !isLineless && (file.reviewed || nothingToReview || isRemovedOnly)) {
    return { ...facts, reviewed: false, uncounted: !gated, removedOnly: isRemovedOnly && !gated };
  }
  return { ...facts, reviewed: file.reviewed, removedOnly: isRemovedOnly, nothingToReview };
};

/** The view's files in navigation order, with each one's facts, and the removals their rows show. */
const navFiles = (
  i: NavInputs,
): {
  files: FileView[];
  nav: NavFile[];
  removals: ReadonlyMap<string, ChangedSinceReviewEntry>;
} => {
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
  const { entries: removals, moved } = removalsOf(i.scope);
  const isCounted = i.hideWhitespace || getSessionNow()?.mode !== "hidden";
  const nav = files.map((file) =>
    toNavFile(file, queued, loaded, removals.get(file.path), moved.get(file.path) ?? 0, isCounted),
  );
  return {
    files,
    nav,
    removals: new Map([...removals].filter(([path]) => showsRemovals(useUi.getState(), path))),
  };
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
        ? (paneApi(key)?.capture?.() ?? null)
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
    // Reviewed since the reader went to it, a removal is gone with its row: from where it was,
    // while that is on screen.
    const focused = state.focusLine;
    if (
      focused !== null &&
      isRemovalKey(focused) &&
      placeRows(context).some(({ key: row }) => row === codeKeyOf(focused))
    ) {
      return { kind: "row", path: state.path, key: focused, inclusive: false };
    }
    const first = placeRows(context)[0];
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

/**
 * A target to land on: a line, a removal's folded row, a review thread's row (wherever the pane
 * places it), or a file's start.
 */
export type NavTarget =
  | { kind: "line"; path: string; side: Side; line: number }
  | { kind: "removal"; path: string; key: RemovalKey }
  | { kind: "thread"; path: string; threadId: string }
  | { kind: "file"; path: string };

const targetOf = (result: Extract<NavResult, { kind: "line" | "file" }>): NavTarget => {
  if (result.kind === "file") return { kind: "file", path: result.path };
  if (isRemovalKey(result.key)) return { kind: "removal", path: result.path, key: result.key };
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
 *
 * All synchronous store updates run immediately inside `navMutate`, so callers
 * and tests observe the selected file, focus line, and reveal request at once.
 */
export const landOn = (
  tx: NavTx,
  target: NavTarget,
  panelId: string,
  options: {
    folderMode?: "keep" | "single-file";
    setCursor?: boolean;
    loadGated?: boolean;
    afterSelect?: () => void;
  } = {},
): Promise<AckOutcome> => {
  if (!isCurrent(tx)) return Promise.resolve("cancelled");
  const { folderMode = "keep", setCursor = true, loadGated = false, afterSelect } = options;
  const pr = useUi.getState().pr;
  const opened = pr ? openRequest(tx, target.kind === "removal" ? "line" : target.kind) : null;
  const rowKey =
    target.kind === "line"
      ? `${target.side}:${String(target.line)}`
      : target.kind === "removal"
        ? target.key
        : null;
  navMutate(() => {
    if (useUi.getState().panels.active !== panelId) setActivePanel(panelId);
    if (folderMode === "single-file") {
      setActivePanelPath(target.path);
      expandAncestors(target.path);
    } else {
      selectFile(target.path);
    }
    if (loadGated) loadLargeDiff(target.path);
    const cursor: NavCursor | null = setCursor
      ? {
          scope: useUi.getState().scope,
          panelId,
          path: target.path,
          target: rowKey === null ? { kind: "file" } : { kind: "line", key: rowKey },
        }
      : null;
    if (rowKey !== null) {
      useUi.setState({
        navCursor: cursor,
        ...(pr && opened
          ? {
              revealRequest: {
                prTab: pr.locator,
                panelId,
                path: target.path,
                scroll: "line" as const,
                target: rowKey,
                token: tx.token,
                id: opened.id,
              },
            }
          : {}),
      });
      flashRow(rowKey);
    } else if (target.kind === "thread") {
      // The pane answers once it has placed the thread (`resolveThreadReveal`).
      useUi.setState({
        navCursor: cursor,
        focusLine: null,
        flashLine: null,
        ...(pr && opened
          ? {
              revealRequest: {
                prTab: pr.locator,
                panelId,
                path: target.path,
                scroll: "thread" as const,
                thread: target.threadId,
                token: tx.token,
                id: opened.id,
              },
            }
          : {}),
      });
    } else {
      useUi.setState({
        navCursor: cursor,
        focusLine: null,
        flashLine: null,
        ...(pr && opened
          ? {
              revealRequest: {
                prTab: pr.locator,
                panelId,
                path: target.path,
                scroll: "file-start" as const,
                token: tx.token,
                id: opened.id,
              },
            }
          : {}),
      });
    }
    afterSelect?.();
  });
  return opened ? opened.outcome : Promise.resolve("failed");
};

/**
 * Answers a thread landing (`scroll: "thread"`) once the pane has placed the
 * thread: lands on `row`, focused and flashed like any line landing, or opens
 * the file's start, pointing at the unplaced block, when the thread has no row
 * in this diff. Ignored once the request is no longer the current one.
 */
export const resolveThreadReveal = (
  request: RevealRequest,
  row: { side: Side; line: number } | null,
): void => {
  if (useUi.getState().revealRequest !== request) return;
  navMutate(() => {
    if (row) {
      useUi.setState({
        revealRequest: {
          ...request,
          scroll: "line",
          target: `${row.side}:${String(row.line)}`,
          thread: undefined,
        },
      });
      flashRow(`${row.side}:${String(row.line)}`);
    } else {
      useUi.setState({ revealRequest: { ...request, scroll: "file-start", thread: undefined } });
      toast("This thread's line isn't in this view — see the file's “not in this view” block");
    }
  });
};

/** Lands a jump to a removal on `row`, the one the pane shows it by (`landingOf`). */
export const resolveRemovalReveal = (request: RevealRequest, row: string): void => {
  if (useUi.getState().revealRequest !== request) return;
  navMutate(() => {
    useUi.setState(({ navCursor }) => ({
      revealRequest: { ...request, target: row },
      navCursor:
        navCursor?.target.kind === "line" && navCursor.target.key === request.target
          ? { ...navCursor, target: { kind: "line", key: row } }
          : navCursor,
    }));
    flashRow(row);
  });
};

export type JumpDestination =
  | {
      kind: "diff";
      /** Scope to switch to before landing; defaults to the current scope. */
      scope?: string;
      path: string;
      /**
       * A line; a removal's folded row; a review thread, landed on the row the diff places its card on
       * (`resolveThreadReveal`); or the file's start.
       */
      target:
        | { kind: "line"; side: Side; line: number }
        | { kind: "removal"; key: RemovalKey }
        | { kind: "thread"; id: string }
        | { kind: "file-start" };
      /**
       * The review thread this jump shows, when it is one: only the PR review
       * shows threads, so a jump from a commit tab returns there first.
       */
      thread?: string;
      /** Transiently widen rendered context to FULL_CONTEXT so unchanged lines exist. */
      widenContext?: boolean;
      /** `"keep"` (default) keeps Folder View when under `dir`; `"single-file"` exits Folder View. */
      folderMode?: "keep" | "single-file";
      /** Open a new split panel beside the active one and land in it. */
      split?: boolean;
      /** Explicit panel to land in (e.g. hunk header button in an inactive/specific panel). */
      panelId?: string;
      /** Whether to auto-load a gated large/generated diff; defaults to `true` for jumps. */
      loadGated?: boolean;
      /** UI state to apply atomically once the target panel/file is active (e.g. composer, replyTo). */
      afterSelect?: () => void;
    }
  | {
      kind: "blob";
      scope?: string;
      path: string;
      rev: string;
      line?: number | null;
    };

/**
 * The single entry point for every explicit jump in Purr (notes, inbox threads,
 * search hits, symbol outline, Go-to-Definition, comment links, changed-since,
 * moved-since, undo locations, failed-comment reveals, hunk "N left", and
 * file-at-commit snapshots).
 *
 * Captures `departure` once at entry (before any sync or async resolution),
 * validates transaction currency across awaits, executes landing through
 * `landOn` / `openBlobPanel`, and records `[departure, destination]` in `visits`
 * once the landing is acknowledged — so jumping and Back/Forward registration
 * cannot drift apart.
 */
export const jump = (
  resolve: () => JumpDestination | null | Promise<JumpDestination | null>,
  options: { record?: boolean; waitForAck?: boolean } = {},
): Promise<void> => {
  const initState = useUi.getState();
  const startPr = initState.pr;
  const startTab = startPr ? startPr.locator : null;
  const shouldRecord =
    (options.record ?? true) && startPr !== null && initState.activeCommit === null;
  const departure = shouldRecord ? capturePlace() : null;
  const tx = beginNav("jump", { record: shouldRecord, departure });

  const apply = (dest: JumpDestination | null): void => {
    if (!isCurrent(tx)) return;
    if (dest === null) {
      endNav(tx, "failed");
      return;
    }
    // A commit tab doesn't show review threads: a thread jump lands in the PR
    // review, whose diff draws its card.
    if (
      useUi.getState().activeCommit !== null &&
      dest.kind === "diff" &&
      dest.thread !== undefined
    ) {
      navMutate(returnToPrReview);
    }
    const activeCommit = useUi.getState().activeCommit;
    if (activeCommit !== null) {
      navMutate(() => {
        if (dest.kind === "blob") {
          openBlobPanel(dest.path, dest.rev, dest.line);
          return;
        }
        if (dest.split && (dest.target.kind !== "line" || dest.target.side !== "LEFT")) {
          openBlobPanel(
            dest.path,
            activeCommit.oid,
            dest.target.kind === "line" ? dest.target.line : null,
          );
          return;
        }
        if (dest.loadGated ?? true) loadLargeDiff(dest.path);
        if (dest.widenContext) useUi.setState({ contextOverride: FULL_CONTEXT });
        if (dest.target.kind === "line") {
          focusCommitFileLine(dest.path, dest.target.line, {
            side: dest.target.side,
            fullContext: dest.widenContext,
          });
        } else {
          selectCommitFile(dest.path);
        }
        dest.afterSelect?.();
      });
      endNav(tx, "landed");
      return;
    }

    let landing: Promise<AckOutcome>;
    if (dest.kind === "blob") {
      let moved = false;
      navMutate(() => {
        if (dest.scope !== undefined && useUi.getState().scope !== dest.scope) {
          switchScope(dest.scope, { claimActivePanel: true });
        }
        openBlobPanel(dest.path, dest.rev, dest.line);
        const currentBlob = capturePlace();
        moved = currentBlob?.kind === "blob" && (!departure || !samePlace(departure, currentBlob));
      });
      if (!moved) {
        endNav(tx, "failed");
        return;
      }
      landing = Promise.resolve("ok");
    } else {
      let targetPanelId = dest.panelId ?? useUi.getState().panels.active;
      navMutate(() => {
        if (dest.scope !== undefined && useUi.getState().scope !== dest.scope) {
          switchScope(dest.scope, { claimActivePanel: true });
        }
        if (dest.widenContext) {
          useUi.setState({ contextOverride: FULL_CONTEXT });
        }
        if (dest.split) {
          targetPanelId = openSplitPanel(dest.path);
          expandAncestors(dest.path);
        } else {
          targetPanelId = dest.panelId ?? useUi.getState().panels.active;
        }
      });
      const navTarget: NavTarget =
        dest.target.kind === "line"
          ? { kind: "line", path: dest.path, side: dest.target.side, line: dest.target.line }
          : dest.target.kind === "removal"
            ? { kind: "removal", path: dest.path, key: dest.target.key }
            : dest.target.kind === "thread"
              ? { kind: "thread", path: dest.path, threadId: dest.target.id }
              : { kind: "file", path: dest.path };
      landing = landOn(tx, navTarget, targetPanelId, {
        folderMode: dest.split ? "single-file" : (dest.folderMode ?? "keep"),
        setCursor: false,
        loadGated: dest.loadGated ?? true,
        afterSelect: dest.afterSelect,
      });
    }
    void landing.then((outcome) => {
      const currentPr = useUi.getState().pr;
      const sameTab = startTab !== null && currentPr !== null && currentPr.locator === startTab;
      if (outcome === "ok" && isCurrent(tx) && shouldRecord && sameTab) {
        recordVisit(tx);
      }
      endNav(tx, outcome === "ok" ? "landed" : outcome === "cancelled" ? "cancelled" : "failed");
    });
  };

  const resolved = navMutate(() => resolve());
  if (resolved instanceof Promise) {
    return resolved.then(
      (dest) => {
        apply(dest);
        if (options.waitForAck) return tx.done.then(() => undefined);
        return undefined;
      },
      (err) => {
        endNav(tx, "failed");
        throw err;
      },
    );
  }
  apply(resolved);
  if (options.waitForAck) return tx.done.then(() => undefined);
  return Promise.resolve();
};

const NONE_TOASTS = {
  reviewed: "Everything in this view is reviewed",
  "not-shown": "No unreviewed changes are shown",
  only: "This is the only unreviewed change",
} as const;

/**
 * Nothing is left but lines the setting hides: showing them goes to the first. They show in the
 * whole pull request, or the next step would find nothing again; the setting stays as it is.
 */
const toastRemovedOnly = ({ files, path }: Extract<NavResult, { reason: "removed-only" }>): void =>
  toast(
    files === 1
      ? "1 file left has only lines removed or restored since your review"
      : `${files} files left have only lines removed or restored since your review`,
    {
      label: "Show removed lines",
      run: () => {
        const { pr } = useUi.getState();
        if (!pr) return;
        useUi.setState({ removalsRevealedFor: { prTab: pr.locator, path: null } });
        const entry = removalsOf("head").entries.get(path);
        if (entry) openTakenLines(entry);
      },
    },
  );

/**
 * What the view's files are left with that a push moved to a file the view does not list, as with a
 * filter or in a folder: none of its files asks for it.
 */
const movedOut = (scope: string): { files: number; first: MovedSinceReview } | null => {
  const session = scope === "head" ? getSessionNow() : undefined;
  const { moved } = removalsOf(scope);
  const entries = session?.summary.changedSinceReview ?? [];
  // With the gone files that are not listed because all of theirs moved.
  const inView = new Set(navOrderFiles(entries).map(({ path }) => path));
  const left = entries.filter((entry) => {
    const path = listedPath(entry);
    return inView.has(path) && (moved.get(path) ?? 0) > 0;
  });
  const out = shownMovesNow(session).filter(({ target }) => !inView.has(target.path));
  const places = left.flatMap((entry) => moveOfLeft(entry, out) ?? []);
  return places[0] ? { files: places.length, first: places[0] } : null;
};

const toastMovedOut = ({ files, first }: NonNullable<ReturnType<typeof movedOut>>): void =>
  toast(
    files === 1
      ? "1 file left has only lines that moved out of this view"
      : `${files} files left have only lines that moved out of this view`,
    {
      label: "Show new place",
      run: () => {
        // A push since can have put it elsewhere, or taken it away.
        const now = shownMovesNow(getSessionNow()).find(({ id }) => id === first.id);
        const move = now ?? movedOut("head")?.first;
        if (move) openNewPlace(move);
        else void navigateUnreviewed(1);
      },
    },
  );

/** At most this many restarts when the data under a navigation changes (spec §3.3). */
const MAX_RESTARTS = 2;

/** One step of `n` / `p`: find the target over ready data, then land on it. */
const runStep = async (tx: NavTx, direction: 1 | -1): Promise<NavOutcome> => {
  const i = inputs();
  if (!i) return "failed";
  let restarts = 0;
  for (;;) {
    const scope = await readyScope(i);
    if (!isCurrent(tx)) return "cancelled";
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
      const { files, nav, removals } = navFiles(i);
      const byPath = new Map(files.map((file) => [file.path, file]));
      // Where the walk starts is read once per pass: a capture measures the pane.
      const from = startPosition(tx.departure);
      const walk = (): NavResult =>
        nextTarget(
          nav,
          (path) => {
            const file = byPath.get(path);
            return file ? fileData(i, file, removals.get(path)) : { state: "unloaded" };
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
        if (!isCurrent(tx)) return "cancelled";
        toast(FAILED_TOAST);
        return "failed";
      }
      if (!isCurrent(tx)) return "cancelled";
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
      i.markdownDiffMode = useUi.getState().markdownDiffMode;
      continue;
    }
    if (!result) return "failed";
    if (result.kind === "none") {
      const out = result.reason === "reviewed" ? movedOut(i.scope) : null;
      if (result.reason === "removed-only") toastRemovedOnly(result);
      else if (out) toastMovedOut(out);
      else toast(NONE_TOASTS[result.reason]);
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
export const navigateHunk = (path: string, hunk: DiffHunk, panelId: string): Promise<void> => {
  const i = inputs();
  if (!i) return Promise.resolve();
  return jump(
    () => {
      const session = queryClient.getQueryData(sessionQuery(i.pr).queryKey);
      const snapshotId = session?.snapshotId ?? "unbound";
      const diff = queryClient.getQueryData(
        diffQuery(i.pr, snapshotId, i.scope, path, i.context, i.hideWhitespace).queryKey,
      );
      const marks = composedMarks(i.pr, i.scope);
      const shown = diff?.files.find((f) => (f.path ?? f.oldPath) === path) ?? diff?.files[0];
      const viewFile = navOrderFiles().find((f) => f.path === path);
      const coverage =
        diff && shown
          ? effectiveCoverage({
              revs: diff.revs,
              marks,
              fileReviewed: isWhollyReviewed(viewFile, session, marks),
              path,
              hunks: shown.hunks,
            })
          : null;
      const first =
        coverage?.state === "ready" && shown
          ? hunkTargets(hunk, coverage.coverage, i.view, whitespaceMarks(shown))[0]
          : undefined;
      if (!first) return null;
      return {
        kind: "diff",
        path,
        panelId,
        loadGated: false,
        target: { kind: "line", side: first.side, line: first.line },
      };
    },
    { waitForAck: true },
  );
};

// ------------------------------------------------------------- Back / Forward

type Validity = "ok" | "gone-scope" | "gone-file" | "failed";

/** Whether a Place can still be restored (spec §2.7): its view still in the PR, its file still in that view. */
const placeValid = async (place: Place): Promise<Validity> => {
  const state = useUi.getState();
  if (!state.pr) return "failed";
  if (place.kind === "blob") return "ok";
  const parsed = parseScope(place.scope);
  if (!parsed) return "gone-scope";
  const session = queryClient.getQueryData(sessionQuery(state.pr).queryKey);
  if (!session) return "failed";
  if (parsed.kind === "commit" && !sessionHasCommit(session, parsed.oid)) {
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
  const files = visibleFiles(
    filesListed(useUi.getState(), composed, place.scope),
    useUi.getState().filter,
    false,
  );
  return files.some((file) => file.path === place.path) ? "ok" : "gone-file";
};

/** Puts the reader back at `place` (switching view and panel first), acknowledged by the pane. */
const restorePlace = async (tx: NavTx, place: Place): Promise<AckOutcome> => {
  const state = useUi.getState();
  if (!state.pr || !isCurrent(tx)) return "cancelled";
  if (place.kind === "blob") {
    navMutate(() => {
      openBlobPanel(place.path, place.rev, place.line);
    });
    return "ok";
  }
  const prTab = state.pr.locator;
  const diffPanel =
    state.panels.panels.find((panel) => panel.id === place.panelId && panel.kind !== "blob") ??
    state.panels.panels.find(
      (panel) => panel.id === state.panels.active && panel.kind !== "blob",
    ) ??
    state.panels.panels.find((panel) => panel.kind !== "blob") ??
    null;
  let panelId = diffPanel?.id ?? state.panels.active;
  navMutate(() => {
    if (!diffPanel) {
      panelId = openSplitPanel(place.path);
    } else if (useUi.getState().panels.active !== panelId) {
      setActivePanel(panelId);
    }
    if (useUi.getState().scope !== place.scope) {
      switchScope(place.scope, { claimActivePanel: true });
    }
    if (place.contextOverride !== undefined) {
      useUi.setState({ contextOverride: place.contextOverride });
    }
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
    markdownDiffMode: now.markdownDiffMode,
  };
  const file = filesListed(now, getSessionNow(), place.scope).find((f) => f.path === place.path);
  if (!file || (await readyFile(i, file)) === "failed") {
    return isCurrent(tx) ? "failed" : "cancelled";
  }
  if (!isCurrent(tx)) return "cancelled";
  const session = queryClient.getQueryData(sessionQuery(i.pr).queryKey);
  const snapshotId = session?.snapshotId ?? "unbound";
  const shown = queryClient.getQueryData(
    diffQuery(i.pr, snapshotId, i.scope, place.path, i.context, i.hideWhitespace).queryKey,
  );
  if (!shown || shown.revs.left !== place.revs.left || shown.revs.right !== place.revs.right) {
    toast("The file changed since — showing its start");
    return landOn(tx, { kind: "file", path: place.path }, panelId);
  }
  const anchor = place.anchor;
  const pinKey =
    anchor.kind === "thread"
      ? (placeRows(place.context)[0]?.key ?? place.context.focusLine)
      : anchor.key;
  const { id, outcome: restored } = openRequest(tx, "restore");
  navMutate(() =>
    useUi.setState({
      focusLine: place.context.focusLine,
      flashLine: null,
      navCursor: null,
      // Only opens a section; the restore's own request is answered by its pane.
      revealRequest: {
        prTab,
        panelId,
        path: place.path,
        scroll: "expand",
        token: tx.token,
        id: {},
      },
      restorePin:
        pinKey !== null
          ? { prTab, panelId, path: place.path, key: pinKey, token: tx.token, id }
          : null,
      restoreIntent: { prTab, panelId, place, token: tx.token, id },
    }),
  );
  const outcome = await restored;
  if (outcome !== "failed" || !isCurrent(tx)) return outcome;
  toast("Couldn't restore the exact spot");
  return landOn(tx, { kind: "file", path: place.path }, panelId);
};

/** Back (-1) / Forward (+1) through the tab's visit list (spec §2.7). */
const stepHistory = async (by: -1 | 1): Promise<void> => {
  for (let tries = 0; tries <= VISIT_CAP; tries++) {
    const visits = useUi.getState().visits;
    const current = capturePlace();
    const to = stepTarget(visits, by, current);
    if (to === null) return;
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

export const goBack = (): Promise<void> => {
  const state = useUi.getState();
  if (state.activeCommit !== null) {
    if (state.tabs.length > 0 || state.lastReviewRef !== null) {
      returnToPrReview();
    }
    return Promise.resolve();
  }
  return stepHistory(-1);
};
export const goForward = (): Promise<void> => stepHistory(1);
