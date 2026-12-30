import { queryClient } from "./queryClient.ts";
// Review navigation's controller: `n` / `p` (next / previous unreviewed
// change, across files) and the hunk's "N left" button, as transactions
// (navTransaction.ts) over ready data (navReady.ts) and the pure walk
// (lib/reviewNav.ts). Landing goes through the existing jump plumbing.

import type { DiffHunk, FileView, Side, Walkthrough, WalkStop } from "@purr/api-types";

import {
  expandAncestors,
  focusCommitFileLine,
  getSessionNow,
  navOrderFiles,
  returnToPrReview,
  selectCommitFile,
  selectFile,
  switchScope,
} from "./actions.ts";
import { compilePathFilter, filesInScope } from "./lib/files.ts";
import { isFetchedScope, parseScope, sessionHasCommit } from "./lib/scope.ts";
import {
  asFile,
  commitStep,
  dropAt,
  samePlace,
  stepTarget,
  VISIT_CAP,
  type Place,
} from "./lib/visitList.ts";
import { FULL_CONTEXT, whitespaceMarks } from "./lib/diff.ts";
import { isGated } from "./lib/largeDiff.ts";
import { isInflight, refreshKey } from "./lib/inflight.ts";
import { effectiveCoverage, hunkTargets } from "./lib/reviewProgress.ts";
import { placeRows, type StopRef } from "./lib/panels.ts";
import {
  nextTarget,
  type FileData,
  type NavFile,
  type NavResult,
  type Position,
} from "./lib/reviewNav.ts";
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
import { isOnStop, isStopStillShown, pathsOfStop, shownStop, stopNow } from "./shownStop.ts";
import { stopAt } from "./lib/walkPath.ts";
import { walkthroughNow } from "./queries/walkthrough.ts";
import { bringOnPage, openBeyond, openHere } from "./walk.ts";
import { leavingFrom, noteJump } from "./walkPlace.ts";
import { isDoneIn, isShared, type ShownStop } from "./lib/walkPart.ts";
import { lineWritesIn, pendingFor } from "./lib/pendingReview.ts";
import {
  effectiveContext,
  focusOn,
  loadLargeDiff,
  openBlobPanel,
  openSplitPanel,
  setActivePanel,
  setActivePanelLocation,
  setActivePanelPath,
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

/** Focuses a gutter line and flashes it; owned exclusively by navigation landings. */
const flashLine = (side: Side, line: number): void => {
  focusOn(side, line);
  const key = `${side}:${line}`;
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
    stop: shownStop(),
  };
};

const toNavFile = (
  file: FileView,
  queued: ReadonlySet<string>,
  loaded: ReadonlySet<string>,
): NavFile => ({
  path: file.path,
  reviewed: file.reviewed,
  lineless: file.lineless === true,
  gated: isGated(file, loaded),
  outstanding: (file.coverage?.outstanding ?? 0) > 0,
  queued: queued.has(file.path),
  nothingToReview: file.nothingToReview === true,
});

/** The view's files in navigation order, with each one's facts. */
const navFiles = (i: NavInputs): { files: FileView[]; nav: NavFile[] } => {
  const files = navOrderFiles(i.stop);
  // Files a pending line write in this view touches: their rows decide
  // (spec §2.2). A pending file check is already in `reviewed`, composed on
  // read with the session.
  const queued = new Set(
    lineWritesIn(pendingFor(i.pr), i.scope).flatMap((entry) =>
      entry.change.kind === "lines" ? entry.change.changes.map((change) => change.path) : [],
    ),
  );
  const loaded = useUi.getState().loadedLargeDiffs;
  const { stop } = i;
  const nav = files.map((file) => {
    const facts = toNavFile(file, queued, loaded);
    // The server's verdict is about the whole file: of one that other stops share, what is left
    // may be all theirs.
    return stop && isShared(stop, file.path)
      ? {
          ...facts,
          reviewed: isDoneIn(stop, file, composedMarks(i.pr, i.scope)),
          outstanding: false,
        }
      : facts;
  });
  return { files, nav };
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

/** A target to land on: a line, a review thread's row (wherever the pane places it), or a file's start. */
export type NavTarget =
  | { kind: "line"; path: string; side: Side; line: number }
  | { kind: "thread"; path: string; threadId: string }
  | { kind: "file"; path: string };

const targetOfKey = (key: string): { side: Side; line: number } => {
  const [side, line] = key.split(":");
  return { side: side === "LEFT" ? "LEFT" : "RIGHT", line: Number(line) };
};

const targetOf = (result: Extract<NavResult, { kind: "line" | "file" }>): NavTarget => {
  if (result.kind === "file") return { kind: "file", path: result.path };
  return { kind: "line", path: result.path, ...targetOfKey(result.key) };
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
  const opened = pr ? openRequest(tx, target.kind) : null;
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
          target:
            target.kind === "line"
              ? { kind: "line", key: `${target.side}:${String(target.line)}` }
              : { kind: "file" },
        }
      : null;
    if (target.kind === "line") {
      useUi.setState({
        navCursor: cursor,
        ...(pr && opened
          ? {
              revealRequest: {
                prTab: pr.locator,
                panelId,
                path: target.path,
                scroll: "line" as const,
                target: `${target.side}:${String(target.line)}`,
                token: tx.token,
                id: opened.id,
              },
            }
          : {}),
      });
      flashLine(target.side, target.line);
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
      flashLine(row.side, row.line);
    } else {
      useUi.setState({ revealRequest: { ...request, scroll: "file-start", thread: undefined } });
      toast("This thread's line isn't in this view — see the file's “not in this view” block");
    }
  });
};

export type JumpDestination =
  | {
      kind: "diff";
      /** Scope to switch to before landing; defaults to the current scope. */
      scope?: string;
      path: string;
      /**
       * A line; a review thread, landed on the row the diff places its card on
       * (`resolveThreadReveal`); or the file's start.
       */
      target:
        | { kind: "line"; side: Side; line: number }
        | { kind: "thread"; id: string }
        | { kind: "file-start" }
        /** The page of `stop` itself: nothing of its files need be on it. */
        | { kind: "page" };
      /**
       * The review thread this jump shows, when it is one: only the PR review
       * shows threads, so a jump from a commit tab returns there first.
       */
      thread?: string;
      /** Transiently widen rendered context to FULL_CONTEXT so unchanged lines exist. */
      widenContext?: boolean;
      /** The stop of a walkthrough to show the file in; else the panel keeps what it shows. */
      stop?: StopRef;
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
  options: {
    record?: boolean;
    waitForAck?: boolean;
    /** It goes along the path of a walkthrough: else it leaves that, and the place is kept. */
    isOnPath?: boolean;
  } = {},
): Promise<void> => {
  const initState = useUi.getState();
  const startPr = initState.pr;
  const startTab = startPr ? startPr.locator : null;
  const shouldRecord =
    (options.record ?? true) && startPr !== null && initState.activeCommit === null;
  const departure = shouldRecord ? capturePlace() : null;
  const tx = beginNav("jump", { record: shouldRecord, departure });
  const left = options.isOnPath
    ? null
    : leavingFrom(departure ?? (isOnStop() ? capturePlace() : null));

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
      if (!options.isOnPath) noteJump(left, false);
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
        if (dest.stop !== undefined) {
          if (useUi.getState().panels.active !== targetPanelId) setActivePanel(targetPanelId);
          setActivePanelLocation(dest.path, "", dest.stop);
        }
      });
      const navTarget: NavTarget =
        dest.target.kind === "line"
          ? { kind: "line", path: dest.path, side: dest.target.side, line: dest.target.line }
          : dest.target.kind === "thread"
            ? { kind: "thread", path: dest.path, threadId: dest.target.id }
            : { kind: "file", path: dest.path };
      landing =
        dest.target.kind === "page"
          ? Promise.resolve("ok")
          : landOn(tx, navTarget, targetPanelId, {
              folderMode: dest.split ? "single-file" : (dest.folderMode ?? "keep"),
              setCursor: false,
              loadGated: dest.loadGated ?? true,
              afterSelect: dest.afterSelect,
            });
      if (!options.isOnPath) {
        noteJump(left, dest.target.kind === "file-start" || dest.target.kind === "page");
      }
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
  closed: "What is left of this group is not shown",
} as const;

/** At most this many restarts when the data under a navigation changes (spec §3.3). */
const MAX_RESTARTS = 2;

const WRAPPED_TOASTS = {
  1: "Wrapped to the first unreviewed change",
  [-1]: "Wrapped to the last unreviewed change",
} as const;

/**
 * On into another stop of the walkthrough, at its first unreviewed change (its last for `p`); null
 * when no other has one.
 */
const stepBeyond = async (
  tx: NavTx,
  from: ShownStop,
  direction: 1 | -1,
): Promise<NavOutcome | null> => {
  const beyond = openBeyond(from.stop, direction);
  if (beyond === null) return null;
  const { path } = beyond;
  const file = filesInScope(getSessionNow()!, useUi.getState().scope).find(
    (one) => one.path === path,
  );
  // What is left closed for its size is opened by the reader, at its head. What is still open since
  // the last review is no row of the file.
  const isClosed =
    file === undefined ||
    beyond.stop.kind === "outstanding" ||
    isGated(file, useUi.getState().loadedLargeDiffs);
  const targets = isClosed ? [] : ((await rowsIn(from.walk, beyond.stop, path))?.targets ?? []);
  if (!isCurrent(tx)) return "cancelled";
  if (!isStopStillShown(from)) {
    toast(FAILED_TOAST);
    return "failed";
  }
  if (beyond.isWrapped) toast(WRAPPED_TOASTS[direction]);
  navMutate(beyond.enter);
  // A row of The rest shows no file until the reader looks.
  if (pathsOfStop({ walk: from.walk, stop: beyond.stop }).length === 0) return "landed";
  const key = direction === 1 ? targets[0] : targets.at(-1);
  const target: NavTarget =
    key === undefined ? { kind: "file", path } : { kind: "line", path, ...targetOfKey(key) };
  const outcome = await landOn(tx, target, activePanelId());
  if (outcome === "ok") return "landed";
  return outcome === "cancelled" ? "cancelled" : "failed";
};

/** One step of `n` / `p`: find the target over ready data, then land on it. */
const runStep = async (tx: NavTx, direction: 1 | -1): Promise<NavOutcome> => {
  const i = inputs();
  if (!i) return "failed";
  let restarts = 0;
  for (;;) {
    const scope = await readyScope(i);
    if (!isCurrent(tx)) return "cancelled";
    // Files and lines are of one answer, the one there is once the scope is ready.
    i.stop = shownStop();
    if (i.stop !== null) i.hideWhitespace = i.stop.ws === "hidden";
    if (scope !== "ready" || (i.stop === null && isOnStop())) {
      toast(FAILED_TOAST);
      return "failed";
    }
    const base = generations(i);
    const changed = (): boolean =>
      !sameGenerations(base, generations(i)) || isInflight(refreshKey(i.pr));
    let result: NavResult | null = null;
    let restart = false;
    for (;;) {
      if (i.stop?.stop.kind === "outstanding") {
        // Each file there is a step of its own (`openBeyond`).
        result = { kind: "none", reason: openHere() === null ? "reviewed" : "only" };
        break;
      }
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
    if (i.stop !== null && (result.kind === "none" || result.wrapped)) {
      const beyond = await stepBeyond(tx, i.stop, direction);
      if (beyond !== null) return beyond;
    }
    if (result.kind === "none") {
      const here = i.stop === null ? null : openHere();
      if (here === null || (result.reason === "only" && !here.isClosed)) {
        toast(NONE_TOASTS[result.reason]);
        return "failed";
      }
      // What is left is here, where no line of it is shown: the reader is taken to the start of it.
      toast(NONE_TOASTS[here.isClosed ? "closed" : "not-shown"]);
      if (here.path === null) return "landed";
      const landed = await landOn(tx, { kind: "file", path: here.path }, activePanelId());
      return landed === "ok" ? "landed" : landed;
    }
    if (result.wrapped) toast(WRAPPED_TOASTS[direction]);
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
              fileReviewed: viewFile?.reviewed ?? false,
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

/** `hidden`: the filter takes its file out, and nothing else is in the way. */
type Validity = "ok" | "gone-scope" | "gone-file" | "hidden" | "failed";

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
  const { test } = compilePathFilter(useUi.getState().filter);
  const stop = stopAt(walkthroughNow(place.scope), stopNow(place));
  // The page of a stop with no file on it is there while the filter shows one of them.
  if (place.kind === "page" && stop !== null) {
    return stop.files.some((file) => test(file.path)) ? "ok" : "hidden";
  }
  // What is open since the last review can be in a file that is in the diff no more.
  const isThere =
    filesInScope(composed, place.scope).some((file) => file.path === place.path) ||
    (stop?.kind === "outstanding" && stop.files.some((file) => file.path === place.path));
  if (!isThere) return "gone-file";
  return test(place.path) ? "ok" : "hidden";
};

/** Puts the reader back at `place` (switching view and panel first), acknowledged by the pane. */
const restorePlace = async (tx: NavTx, kept: Place): Promise<AckOutcome> => {
  const state = useUi.getState();
  if (!state.pr || !isCurrent(tx)) return "cancelled";
  if (kept.kind === "blob") {
    navMutate(() => {
      openBlobPanel(kept.path, kept.rev, kept.line);
    });
    return "ok";
  }
  const place = kept.stop !== undefined && stopNow(kept) === undefined ? asFile(kept) : kept;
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
    if (place.dir !== null) setActivePanelLocation(place.path, place.dir, place.stop);
    else setActivePanelPath(place.path);
    // Of a group that was closed since, or of which another file stands for all now.
    if (place.stop !== undefined && place.kind !== "page") bringOnPage(place.stop.id, place.path);
  });
  if (place.kind === "page") {
    const at = shownStop();
    const [first] = at === null ? [] : pathsOfStop(at);
    // The reader can have opened the group since: then its page begins with a file.
    return first === undefined ? "ok" : landOn(tx, { kind: "file", path: first }, panelId);
  }
  if (place.kind === "file-start") return landOn(tx, { kind: "file", path: place.path }, panelId);
  const now = useUi.getState();
  const i: NavInputs = {
    pr: state.pr,
    scope: place.scope,
    context: effectiveContext(now),
    hideWhitespace: now.hideWhitespace,
    view: now.view,
    markdownDiffMode: now.markdownDiffMode,
    stop: shownStop(),
  };
  const file = filesInScope(getSessionNow()!, place.scope).find((f) => f.path === place.path);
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

/**
 * Puts the reader back at a place that was kept for them; it is no step of the history. `begin`
 * runs once it is known to be there. `hidden` is for the caller to say; the others are said.
 */
export const returnTo = async (
  place: Place,
  begin?: () => void,
): Promise<AckOutcome | "gone" | "hidden"> => {
  const tx = beginNav("history", { record: false, departure: null });
  const validity = await placeValid(place);
  if (!isCurrent(tx)) return "cancelled";
  if (validity !== "ok") {
    endNav(tx, "failed");
    if (validity === "hidden") return "hidden";
    if (validity === "failed") {
      toast(FAILED_TOAST);
      return "failed";
    }
    toast("The place you left is no longer in this pull request");
    return "gone";
  }
  begin?.();
  const outcome = await restorePlace(tx, place);
  endNav(tx, outcome === "ok" ? "landed" : outcome);
  return outcome;
};

/** What the rows of `path` in `stop` are, once its diff is there; null when it does not come. */
const rowsIn = async (
  walk: Walkthrough,
  stop: WalkStop,
  path: string,
): Promise<Extract<FileData, { state: "ready" }> | null> => {
  const i = inputs();
  const file = filesInScope(getSessionNow()!, useUi.getState().scope).find(
    (one) => one.path === path,
  );
  if (i === null || file === undefined) return null;
  i.stop = { walk, stop, ws: i.hideWhitespace ? "hidden" : "shown" };
  if ((await readyFile(i, file)) === "failed") return null;
  const data = fileData(i, file);
  return data.state === "ready" ? data : null;
};

/** The first change of `path` in `stop` that is not reviewed. */
export const firstUnreviewed = async (
  walk: Walkthrough,
  stop: WalkStop,
  path: string,
): Promise<{ side: Side; line: number } | null> => {
  const first = (await rowsIn(walk, stop, path))?.targets[0];
  return first === undefined ? null : targetOfKey(first);
};

/** Whether a line has a row in what `stop` shows of `path`, with the lines around there are now. */
export const isLineDrawn = async (
  walk: Walkthrough,
  stop: WalkStop,
  path: string,
  { side, line }: { side: Side; line: number },
): Promise<boolean> =>
  (await rowsIn(walk, stop, path))?.rows.includes(`${side}:${String(line)}`) ?? false;

/** Back (-1) / Forward (+1) through the tab's visit list (spec §2.7). */
const stepHistory = async (by: -1 | 1): Promise<void> => {
  for (let tries = 0; tries <= VISIT_CAP; tries++) {
    const visits = useUi.getState().visits;
    const current = capturePlace();
    const to = stepTarget(visits, by, current);
    if (to === null) return;
    const tx = beginNav("history", { record: false, departure: current });
    const left = leavingFrom(current);
    const place = visits.stack[to]!;
    const validity = await placeValid(place);
    if (!isCurrent(tx)) return;
    if (validity === "gone-scope" || validity === "gone-file" || validity === "hidden") {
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
      noteJump(left, true);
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
