import { create } from "zustand";
import type { PrRefPayload, SearchMode, Side } from "@purr/api-types";

import {
  defaultSortDirection,
  isFileSortMode,
  isSortDirection,
  type FileSortMode,
  type SortDirection,
} from "./lib/files.ts";
import { isViewMode, parseHash, type ViewMode } from "./lib/hash.ts";
import type { InboxFilter } from "./lib/inbox.ts";
import { loadPanelLayout } from "./lib/layoutStorage.ts";
import { extendSelection, startSelection, type LineSelection } from "./lib/lineSelection.ts";
import {
  activatePanel,
  activePanelDir,
  activePanelPath,
  closePanel,
  initialLayout,
  openSplit,
  setActiveLocation,
  setActivePath,
  setLocation,
  type PanelLayout,
} from "./lib/panels.ts";

export const isSide = (value: string): value is Side => value === "LEFT" || value === "RIGHT";

export interface ComposerTarget {
  side: Side;
  /** The anchor (END) line of the comment. */
  line: number;
  /** Present for a multi-line comment: the range starts here (< line). */
  startLine?: number;
}

/** The line an inline "new label" form is open on — single-line, unlike comments. */
export interface LabelFormTarget {
  side: Side;
  line: number;
}

/**
 * The Blame panel's target: a specific line (from the gutter's third
 * affordance) or just a file (from the header's History button, with no
 * line selected — the panel shows that file's history with an empty blame
 * section). `side`/`line` are the same "SIDE:number" vocabulary the
 * composer and label form use.
 */
export interface BlameTarget {
  path: string;
  side: Side | null;
  line: number | null;
}

/** The stable key one PR tab is stashed and deduplicated under. */
export const prTabKey = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner}/${repo}#${number}`;

/**
 * The per-PR slice of UI state. The active tab's snapshot lives flattened on
 * the store itself (so components keep their plain selectors); every inactive
 * tab keeps its snapshot in `stash`, restored verbatim when its tab is
 * activated again.
 */
export interface PrSnapshot {
  scope: string; // 'overview', 'head', a commit oid, or a range 'from..to' (lib/scope.ts)
  /** The ACTIVE panel's file — kept in lockstep with `panels` by the actions below. */
  path: string | null;
  /** The ACTIVE panel's folder-view root ("" = whole scope; null = single-file
   * view) — mirrored from `panels` exactly like `path`. */
  dir: string | null;
  /** The split-panel layout inside this PR tab. */
  panels: PanelLayout;
  filter: string;
  hideReviewed: boolean;
  focusLine: string | null; // "SIDE:number"
  context: number;
  composer: ComposerTarget | null;
  /**
   * The path a whole-file comment composer (GitHub's file-level threads) is
   * open on, or null. Separate from `composer` (line-anchored) rather than a
   * variant of it: `composer` is rendered as a `<tr>` INSIDE the diff table
   * by line/pair position, whereas the file composer renders once, above the
   * first hunk, keyed by path alone.
   */
  fileComposerPath: string | null;
  /** The review thread (node id) an open reply box belongs to. */
  replyTo: string | null;
  /** An in-progress gutter line-range selection (multi-line comments). */
  lineSelection: LineSelection | null;
  /** The line an open "new label" inline form belongs to, if any. */
  labelForm: LabelFormTarget | null;
  /** "SIDE:number" of a line to briefly highlight after a Labels-panel jump. */
  flashLine: string | null;
  drawerOpen: boolean;
  /** The review-inbox panel (`i` / header button) — per-tab, like the drawer. */
  inboxOpen: boolean;
  /** The inbox's cursor: the thread (node id) currently expanded in the queue. */
  inboxCursor: string | null;
  /** The Blame panel (gutter affordance / header History button) — per-tab, like the inbox. */
  blamePanelOpen: boolean;
  /** The Blame panel's current target file/line, if open. */
  blameTarget: BlameTarget | null;
  /** The inbox's single-select filter chip; survives tab switches like `hideReviewed`. */
  inboxFilter: InboxFilter;
  /** True once the initial session load has picked a file. */
  booted: boolean;
  /**
   * Collapsed directory keys in tree mode. Session UI state, not persisted —
   * a freshly opened tab defaults to fully expanded.
   */
  collapsedDirs: ReadonlySet<string>;
  /**
   * Paths whose collapsed-by-default large/generated diff was explicitly
   * loaded ("Load diff", or a jump into the file). Session UI state per tab —
   * a reopened tab starts collapsed again (see `lib/largeDiff.ts`).
   */
  loadedLargeDiffs: ReadonlySet<string>;
}

export const freshSnapshot = (): PrSnapshot => ({
  scope: "head",
  path: null,
  dir: null,
  panels: initialLayout(),
  filter: "",
  hideReviewed: false,
  focusLine: null,
  context: 3,
  composer: null,
  fileComposerPath: null,
  replyTo: null,
  lineSelection: null,
  labelForm: null,
  flashLine: null,
  drawerOpen: false,
  inboxOpen: false,
  inboxCursor: null,
  inboxFilter: "unresolved",
  blamePanelOpen: false,
  blameTarget: null,
  booted: false,
  collapsedDirs: new Set(),
  loadedLargeDiffs: new Set(),
});

const snapshotOf = (state: PrSnapshot): PrSnapshot => ({
  scope: state.scope,
  path: state.path,
  dir: state.dir,
  panels: state.panels,
  filter: state.filter,
  hideReviewed: state.hideReviewed,
  focusLine: state.focusLine,
  context: state.context,
  composer: state.composer,
  fileComposerPath: state.fileComposerPath,
  replyTo: state.replyTo,
  lineSelection: state.lineSelection,
  labelForm: state.labelForm,
  // Deliberately NOT `state.flashLine`: it's a one-shot animation cue, not
  // durable UI state — stashing it live would replay the highlight when the
  // tab is reactivated later, long after the jump that set it. Always
  // stashed (and so always restored) as null.
  flashLine: null,
  drawerOpen: state.drawerOpen,
  inboxOpen: state.inboxOpen,
  inboxCursor: state.inboxCursor,
  inboxFilter: state.inboxFilter,
  blamePanelOpen: state.blamePanelOpen,
  blameTarget: state.blameTarget,
  booted: state.booted,
  collapsedDirs: state.collapsedDirs,
  loadedLargeDiffs: state.loadedLargeDiffs,
});

export interface UiState extends PrSnapshot {
  /** The open PR — the app's top-level route key. Null shows the landing. */
  pr: PrRefPayload | null;
  /** Every open PR tab, in strip order. `pr` is always one of these (or null). */
  tabs: readonly PrRefPayload[];
  /** Inactive tabs' UI state, keyed by `prTabKey`. */
  stash: Readonly<Record<string, PrSnapshot>>;
  view: ViewMode;
  helpOpen: boolean;
  /**
   * The PR-selector request flag (⌘K / header button). In a PR it opens the
   * dialog; on the landing the inline selector consumes it as a focus request.
   */
  selectorOpen: boolean;
  /** The Settings modal (⌘, / header cogwheel) — global like the PR selector, not per-tab UI state. */
  settingsOpen: boolean;
  /** The Labels panel — global like the PR selector, not per-tab UI state. */
  labelsPanelOpen: boolean;
  /** The diff-search panel — global like the Labels panel, not per-tab UI state. */
  searchPanelOpen: boolean;
  /** The search panel's scope; persisted (see `setSearchMode`), query itself is not. */
  searchMode: SearchMode;
  /** The `context` mode's adjacent-lines count; persisted (see `setSearchCtx`). */
  searchCtx: number;
  toast: string | null;
  /**
   * Fetched scopes (`/range`) whose view failed to load, keyed
   * `<prTabKey>|<scope>` — the rail's since entry renders a visible
   * "couldn't load, click to retry" state off this instead of an unexplained
   * blank row, since that view is PREFETCHED and so can fail while the user is
   * looking at a different scope entirely (no toast is appropriate there).
   */
  scopeErrors: ReadonlySet<string>;
  /** Hides whitespace-only diff changes (server-side `git diff -w`); persisted, applies globally. */
  hideWhitespace: boolean;
  /**
   * Wraps long code lines (pre-wrap) when true, or leaves them unwrapped with
   * per-half horizontal scrolling when false; persisted, applies to both
   * unified and split views.
   */
  wrap: boolean;
  /** Flat vs collapsible directory tree for the file pane; persisted, applies globally. */
  treeView: boolean;
  /** File pane sort: path (default) or diff size; persisted, applies globally. */
  fileSort: FileSortMode;
  /** Which way `fileSort` runs (ascending/descending); persisted, applies globally — see
   * `setFileSort`. */
  fileSortDirection: SortDirection;
  /**
   * Files with an open inline comment EDITOR, counted per path (a thread can
   * hold several editable comments). Edit drafts live in uncontrolled
   * textareas — component-local state — so the folder view pins these paths'
   * sections into its mounted set: unmounting one would silently discard the
   * typed edit. Not part of the per-tab snapshot: editors unmount (and so
   * unregister) whenever their tab is stashed.
   */
  editingPaths: ReadonlyMap<string, number>;
}

const initialView = (): ViewMode => {
  const fromHash = parseHash(location.hash).view;
  if (fromHash) return fromHash;
  const saved = localStorage.getItem("purr.view");
  return saved && isViewMode(saved) ? saved : "unified";
};

const initialHideWhitespace = (): boolean => localStorage.getItem("purr.whitespace") === "1";

/** Default ON: unwrapped/scrolling code is the opt-in, not the default. */
const initialWrap = (): boolean => localStorage.getItem("purr.wrap") !== "0";

const initialTreeView = (): boolean => localStorage.getItem("purr.filetree") === "1";

const initialFileSort = (): FileSortMode => {
  const saved = localStorage.getItem("purr.filesort");
  return saved && isFileSortMode(saved) ? saved : "path";
};

/** No pre-direction install ever ran a mode in anything but its default direction (path
 * ascending, size descending), so an absent/invalid "purr.filesortdir" migrates silently
 * to that mode's default — the direction it was already behaving as. */
const initialFileSortDirection = (fileSort: FileSortMode): SortDirection => {
  const saved = localStorage.getItem("purr.filesortdir");
  return saved && isSortDirection(saved) ? saved : defaultSortDirection(fileSort);
};

/** Mirrors the server's own default/cap (`src/diffSearch.ts`) for the `ctx` param. */
const SEARCH_DEFAULT_CTX = 3;
export const SEARCH_MAX_CTX = 50;

const isSearchMode = (value: string): value is SearchMode =>
  value === "diff" || value === "context" || value === "repo";

const initialSearchMode = (): SearchMode => {
  const saved = localStorage.getItem("purr.searchMode");
  return saved && isSearchMode(saved) ? saved : "diff";
};

const initialSearchCtx = (): number => {
  const saved = Number(localStorage.getItem("purr.searchCtx"));
  return Number.isInteger(saved) && saved >= 0 && saved <= SEARCH_MAX_CTX
    ? saved
    : SEARCH_DEFAULT_CTX;
};

/**
 * The starting state for a tab with no stashed state: fresh, except the panel
 * layout, which is restored from localStorage when this PR was open before —
 * reopening a PR brings its splits back. The boot pass re-validates the
 * active file against the loaded session.
 */
const snapshotForNewTab = (key: string): PrSnapshot => {
  const snapshot = freshSnapshot();
  const savedPanels = loadPanelLayout(key);
  if (!savedPanels) return snapshot;
  return {
    ...snapshot,
    panels: savedPanels,
    path: activePanelPath(savedPanels),
    dir: activePanelDir(savedPanels),
  };
};

const initialPr = parseHash(location.hash).pr;

export const useUi = create<UiState>(() => ({
  pr: initialPr,
  tabs: initialPr ? [initialPr] : [],
  stash: {},
  // A deep link into a PR restores that PR's saved panel layout right away.
  ...(initialPr ? snapshotForNewTab(prTabKey(initialPr)) : freshSnapshot()),
  scope: parseHash(location.hash).commit ?? "head",
  view: initialView(),
  helpOpen: false,
  selectorOpen: false,
  settingsOpen: false,
  labelsPanelOpen: false,
  searchPanelOpen: false,
  searchMode: initialSearchMode(),
  searchCtx: initialSearchCtx(),
  toast: null,
  scopeErrors: new Set<string>(),
  hideWhitespace: initialHideWhitespace(),
  wrap: initialWrap(),
  treeView: initialTreeView(),
  fileSort: initialFileSort(),
  fileSortDirection: initialFileSortDirection(initialFileSort()),
  editingPaths: new Map(),
}));

/* ------------------------------------------------------------ PR tabs */

const sameKey = (a: PrRefPayload, b: PrRefPayload): boolean => prTabKey(a) === prTabKey(b);

/** Stashes the active tab's state (if a PR is open) so it can be restored. */
const stashActive = (state: UiState): Record<string, PrSnapshot> =>
  state.pr ? { ...state.stash, [prTabKey(state.pr)]: snapshotOf(state) } : { ...state.stash };

/**
 * Opens (or re-activates) a PR tab. An already open PR is deduplicated: its
 * tab is activated and its stashed state — scope, file, panels, filter — is
 * restored exactly as it was left. A new PR appends a tab with fresh state.
 */
export const openTab = (ref: PrRefPayload): void => {
  useUi.setState((state) => {
    if (state.pr && sameKey(state.pr, ref)) return { selectorOpen: false };
    const stash = stashActive(state);
    const key = prTabKey(ref);
    const restored = stash[key];
    delete stash[key];
    const tabs = state.tabs.some((tab) => sameKey(tab, ref)) ? state.tabs : [...state.tabs, ref];
    return {
      pr: ref,
      tabs,
      stash,
      selectorOpen: false,
      ...(restored ?? snapshotForNewTab(key)),
    };
  });
};

/**
 * Closes a PR tab, dropping its UI state. Closing the active tab activates
 * its right neighbor (else the left one); closing the last tab shows the
 * landing.
 */
export const closeTab = (ref: PrRefPayload): void => {
  useUi.setState((state) => {
    const index = state.tabs.findIndex((tab) => sameKey(tab, ref));
    const isActive = state.pr !== null && sameKey(state.pr, ref);
    if (index === -1 && !isActive) return state;
    const tabs = state.tabs.filter((tab) => !sameKey(tab, ref));
    const stash = { ...state.stash };
    delete stash[prTabKey(ref)];
    if (!isActive) return { tabs, stash };
    const next = tabs[Math.min(Math.max(index, 0), tabs.length - 1)] ?? null;
    if (!next) return { tabs, stash, pr: null, ...freshSnapshot() };
    const key = prTabKey(next);
    const restored = stash[key];
    delete stash[key];
    return { tabs, stash, pr: next, ...(restored ?? freshSnapshot()) };
  });
};

/** Navigates to the landing (browser back / hash cleared), keeping tabs open. */
export const showLanding = (): void => {
  useUi.setState((state) =>
    state.pr === null ? state : { stash: stashActive(state), pr: null, ...freshSnapshot() },
  );
};

/* ------------------------------------------------------------ panels */

/** Points the active panel at `path` in single-file view, resetting line focus and the composer. */
export const setActivePanelPath = (path: string | null): void => {
  useUi.setState((state) => ({
    panels: setActivePath(state.panels, path),
    path,
    dir: null,
    focusLine: null,
    composer: null,
    fileComposerPath: null,
    lineSelection: null,
    labelForm: null,
  }));
};

/**
 * Points the active panel at a full location: `path` plus the folder-view
 * root (`dir` non-null keeps/enters folder view; null is single-file view).
 * Used by folder-view section switches, where `path` moves between sections
 * WITHOUT leaving the document.
 */
export const setActivePanelLocation = (path: string | null, dir: string | null): void => {
  useUi.setState((state) => ({
    panels: setActiveLocation(state.panels, path, dir),
    path,
    dir,
    focusLine: null,
    composer: null,
    fileComposerPath: null,
    lineSelection: null,
    labelForm: null,
  }));
};

/**
 * Points ONE panel (by id) at a location. Only when that panel IS the active
 * one do the top-level mirrors (`path`/`dir`) and the per-line UI state
 * (focus, composer, selection, label form) follow — a section click in an
 * INACTIVE folder-view panel must not touch the active panel's state (Dockview
 * activates on focus, which fires after mousedown, so at mousedown time the
 * OLD panel is still active).
 */
export const setPanelLocation = (id: string, path: string | null, dir: string | null): void => {
  useUi.setState((state) => {
    const panels = setLocation(state.panels, id, path, dir);
    if (panels === state.panels) return state;
    if (state.panels.active !== id) return { panels };
    return {
      panels,
      path,
      dir,
      focusLine: null,
      composer: null,
      fileComposerPath: null,
      lineSelection: null,
      labelForm: null,
    };
  });
};

/** Opens `path` in a new split panel next to the active one, and activates it. */
export const openSplitPanel = (path: string | null): string => {
  const panels = openSplit(useUi.getState().panels, path);
  useUi.setState({
    panels,
    path: activePanelPath(panels),
    dir: activePanelDir(panels),
    focusLine: null,
    composer: null,
    fileComposerPath: null,
    lineSelection: null,
    labelForm: null,
  });
  return panels.active;
};

/** Makes a panel active: `path` (and so the hash and keyboard nav) follow it. */
export const setActivePanel = (id: string): void => {
  useUi.setState((state) => {
    const panels = activatePanel(state.panels, id);
    if (panels === state.panels) return state;
    return {
      panels,
      path: activePanelPath(panels),
      dir: activePanelDir(panels),
      focusLine: null,
      composer: null,
      fileComposerPath: null,
      lineSelection: null,
      labelForm: null,
    };
  });
};

export const closePanelById = (id: string): void => {
  useUi.setState((state) => {
    const panels = closePanel(state.panels, id);
    if (panels === state.panels) return state;
    return {
      panels,
      path: activePanelPath(panels),
      dir: activePanelDir(panels),
      focusLine: null,
      composer: null,
      fileComposerPath: null,
      lineSelection: null,
      labelForm: null,
    };
  });
};

/** Replaces the whole panel layout — used when a serialized layout is restored. */
export const adoptPanelLayout = (panels: PanelLayout): void => {
  useUi.setState({ panels, path: activePanelPath(panels), dir: activePanelDir(panels) });
};

/** Opens the whole-file comment composer for `path` (closing the line composer, if any). */
export const openFileComposer = (path: string): void => {
  useUi.setState({ fileComposerPath: path, composer: null });
};

export const closeFileComposer = (): void => useUi.setState({ fileComposerPath: null });

/* ------------------------------------------------------ line selection */

/**
 * Gutter mousedown: starts a selection at one line of one file, or — with
 * shift held — extends the current one (falling back to the focused line as
 * the anchor when the focus is in the same file and side).
 */
export const beginLineSelection = (
  path: string,
  side: Side,
  line: number,
  extend: boolean,
): void => {
  useUi.setState((state) => {
    if (!extend) {
      return { lineSelection: startSelection(path, side, line), focusLine: `${side}:${line}` };
    }
    const anchor =
      state.lineSelection ??
      (state.path === path && state.focusLine?.startsWith(`${side}:`)
        ? startSelection(path, side, Number(state.focusLine.slice(side.length + 1)))
        : null);
    return { lineSelection: extendSelection(anchor, path, side, line) };
  });
};

/** Gutter drag: extends the in-progress selection to the hovered line. */
export const dragLineSelection = (path: string, side: Side, line: number): void => {
  useUi.setState((state) =>
    state.lineSelection
      ? { lineSelection: extendSelection(state.lineSelection, path, side, line) }
      : state,
  );
};

export const clearLineSelection = (): void => {
  useUi.setState((state) => (state.lineSelection ? { lineSelection: null } : state));
};

/** Sets the focused gutter line, shared by click-to-focus and Labels-panel jumps. */
export const focusOn = (side: Side, line: number): void =>
  useUi.setState({ focusLine: `${side}:${line}` });

/** Registers an open inline comment editor on `path` (see `editingPaths`). */
export const registerEditing = (path: string): void => {
  useUi.setState((state) => {
    const next = new Map(state.editingPaths);
    next.set(path, (next.get(path) ?? 0) + 1);
    return { editingPaths: next };
  });
};

/** Unregisters one open editor on `path`, dropping the pin at zero. */
export const unregisterEditing = (path: string): void => {
  useUi.setState((state) => {
    const count = state.editingPaths.get(path);
    if (count === undefined) return state;
    const next = new Map(state.editingPaths);
    if (count <= 1) next.delete(path);
    else next.set(path, count - 1);
    return { editingPaths: next };
  });
};

/**
 * Marks a collapsed-by-default large/generated diff as loaded for this tab's
 * session. Also called by every "jump to a line" action — a jump target
 * inside a collapsed file must render, so the jump loads it (a no-op for
 * files that never collapse: membership only matters to collapsed ones).
 */
export const loadLargeDiff = (path: string): void => {
  useUi.setState((state) => {
    if (state.loadedLargeDiffs.has(path)) return state;
    const next = new Set(state.loadedLargeDiffs);
    next.add(path);
    return { loadedLargeDiffs: next };
  });
};

/** Toggles the review inbox for the active tab (header button / `i`). */
export const toggleInbox = (): void => useUi.setState((state) => ({ inboxOpen: !state.inboxOpen }));

/** Moves the inbox cursor to `id` (null collapses the expanded thread). */
export const setInboxCursor = (id: string | null): void => useUi.setState({ inboxCursor: id });

export const setInboxFilter = (inboxFilter: InboxFilter): void => useUi.setState({ inboxFilter });

/** Opens the inline "new label" form on one line, closing any other open form. */
export const openLabelForm = (side: Side, line: number): void =>
  useUi.setState({ labelForm: { side, line } });

export const closeLabelForm = (): void => useUi.setState({ labelForm: null });

/* ------------------------------------------------------------ globals */

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export const toast = (message: string): void => {
  useUi.setState({ toast: message });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => useUi.setState({ toast: null }), 2600);
};

export const setView = (view: ViewMode): void => {
  useUi.setState({ view });
  localStorage.setItem("purr.view", view);
};

export const setHideWhitespace = (hideWhitespace: boolean): void => {
  useUi.setState({ hideWhitespace });
  localStorage.setItem("purr.whitespace", hideWhitespace ? "1" : "0");
};

export const setWrap = (wrap: boolean): void => {
  useUi.setState({ wrap });
  localStorage.setItem("purr.wrap", wrap ? "1" : "0");
};

export const setTreeView = (treeView: boolean): void => {
  useUi.setState({ treeView });
  localStorage.setItem("purr.filetree", treeView ? "1" : "0");
};

/**
 * Clicking a sort option: picking the ALREADY-active mode toggles its direction (asc ↔
 * desc); picking the other mode switches to it in its sensible default direction (path
 * ascending, size descending — see `defaultSortDirection`). Both mode and direction
 * persist.
 */
export const setFileSort = (fileSort: FileSortMode): void => {
  const { fileSort: current, fileSortDirection: currentDirection } = useUi.getState();
  const fileSortDirection: SortDirection =
    current === fileSort
      ? currentDirection === "asc"
        ? "desc"
        : "asc"
      : defaultSortDirection(fileSort);
  useUi.setState({ fileSort, fileSortDirection });
  localStorage.setItem("purr.filesort", fileSort);
  localStorage.setItem("purr.filesortdir", fileSortDirection);
};

export const setSearchMode = (searchMode: SearchMode): void => {
  useUi.setState({ searchMode });
  localStorage.setItem("purr.searchMode", searchMode);
};

export const setSearchCtx = (searchCtx: number): void => {
  useUi.setState({ searchCtx });
  localStorage.setItem("purr.searchCtx", String(searchCtx));
};

/** Toggles one directory's collapsed state in tree mode. */
export const toggleDir = (key: string): void => {
  useUi.setState((state) => {
    const next = new Set(state.collapsedDirs);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return { collapsedDirs: next };
  });
};
