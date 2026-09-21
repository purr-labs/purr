// The app's UI state.
//
// ---------------------------------------------------------------------------
// PERSISTENCE CONVENTION
//
//   Any UI state that should survive a relaunch is declared in `lib/uiState.ts`'s
//   schema and written through it (`persistGlobal` / `persistPr`). localStorage
//   is only for the pre-paint theme mirror.
//
// `purr` binds a RANDOM port by default, and localStorage is keyed by origin —
// so a relaunch can never see it. Persisted state therefore lives server-side in
// the XDG state dir; `lib/uiState.ts` is the client half and holds the full
// rationale, the schema, and the list of state that deliberately does NOT
// persist. Everything else on this store is session state: it lives for as long
// as the tab does, and a fresh launch is entitled to start it over.
//
// Nothing here reads or writes localStorage directly. New persisted state is a
// key in that schema plus a read at initialisation — the writes are picked up by
// the subscription at the bottom of this file, so an action that moves the user
// does not have to remember to save.
// ---------------------------------------------------------------------------

import { create } from "zustand";
import type { CommitRefPayload, PrIdentity, PrRefPayload, SearchMode, Side } from "@purr/api-types";

import type { LastSeenMark } from "./lib/activity.ts";
import { FOCUSABLE } from "./lib/focusTrap.ts";
import { mergeIdentity } from "./lib/tabIdentity.ts";
import {
  defaultSortDirection,
  isFileSortMode,
  isSortDirection,
  type FileSortMode,
  type SortDirection,
} from "./lib/files.ts";
import { isViewMode, parseHash, type ViewMode } from "./lib/hash.ts";
import type { InboxFilter } from "./lib/inbox.ts";
import { panelLayoutOf } from "./lib/layoutStorage.ts";
import { parsePrRefKey, prRefKey } from "./lib/prRef.ts";
import {
  isSearchMode,
  isProgressMode,
  persistGlobal,
  persistPr,
  persistSession,
  readGlobal,
  readPr,
  readSession,
  type InspectorState,
  type InspectorTab,
  type PrUiState,
  type ProgressMode,
} from "./lib/uiState.ts";
import { extendSelection, startSelection, type LineSelection } from "./lib/lineSelection.ts";
import {
  activatePanel,
  activePanelDir,
  activePanelPath,
  closePanel,
  copyPanelScrollMemory,
  initialLayout,
  openBlobSplit,
  openSplit,
  panelAnchors,
  setActiveLocation,
  setActivePath,
  setLocation,
  type PanelLayout,
} from "./lib/panels.ts";
import { prune, type ScopeLocation } from "./lib/scopeMemory.ts";
import { TOOLTIP_TRIGGER_ATTR } from "./lib/tooltipNesting.ts";

export const isSide = (value: string): value is Side => value === "LEFT" || value === "RIGHT";

export interface ComposerTarget {
  /**
   * The file the composer was opened on — the active panel's at that moment.
   * Recorded rather than re-read from `path` later, because the active panel can
   * move (a scope switch resolves it elsewhere, `j` walks on) while the composer
   * is still open with unsent text, and both the draft key and "does this
   * composer still have a draft?" have to name the file it BELONGS to.
   */
  path: string | null;
  side: Side;
  /** The anchor (END) line of the comment. */
  line: number;
  /** Present for a multi-line comment: the range starts here (< line). */
  startLine?: number;
}

/** The line an inline "new note" form is open on — single-line, unlike comments. */
export interface NoteFormTarget {
  side: Side;
  line: number;
}

/**
 * The Blame panel's target: a specific line (from the gutter's third
 * affordance) or just a file (from the header's History button, with no
 * line selected — the panel shows that file's history with an empty blame
 * section). `side`/`line` are the same "SIDE:number" vocabulary the
 * composer and note form use.
 */
export interface BlameTarget {
  path: string;
  side: Side | null;
  line: number | null;
}

/**
 * The stable key one PR tab is stashed, deduplicated and PERSISTED under.
 * Defined in lib/prRef.ts so `lib/uiState.ts` — which this module imports — can
 * mint the same key without an import cycle.
 */
export const prTabKey = prRefKey;

export type { InspectorState, InspectorTab };

/**
 * The per-PR slice of UI state. The active tab's snapshot lives flattened on
 * the store itself (so components keep their plain selectors); every inactive
 * tab keeps its snapshot in `stash`, restored verbatim when its tab is
 * activated again.
 */
export interface PrSnapshot {
  scope: string; // 'head', a commit oid, or a range 'from..to' (lib/scope.ts)
  /** The ACTIVE panel's file — kept in lockstep with `panels` by the actions below. */
  path: string | null;
  /** The ACTIVE panel's folder-view root ("" = whole scope; null = single-file
   * view) — mirrored from `panels` exactly like `path`. */
  dir: string | null;
  /** The split-panel layout inside this PR tab. */
  panels: PanelLayout;
  /**
   * Where each scope was left, keyed by scope string: the panel contents at
   * the moment we left it (see `lib/scopeMemory.ts`). Written by `switchScope`
   * on the way out of a scope and read on the way back in, which is what makes
   * returning to a commit land on the file you were reading there. Panel ids
   * must match `panels` — `closePanelById` and the refresh path prune.
   */
  locations: Readonly<Record<string, ScopeLocation>>;
  filter: string;
  hideReviewed: boolean;
  focusLine: string | null; // "SIDE:number"
  context: number;
  /**
   * A TRANSIENT widening of `context`, or null. A jump (inbox, search) needs the
   * whole file rendered so its target line exists to scroll to, but that is the
   * jump's requirement, not a preference the user expressed — and writing it to
   * `context` persisted it, so one inbox jump left the durable pref at "full
   * file" and every later relaunch opened that way. Readers take
   * `effectiveContext`; only `context` is persisted, and `cycleContext` clears
   * this because an explicit choice replaces a borrowed one.
   */
  contextOverride: number | null;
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
  /**
   * Unsent composer text, keyed by `lineDraftKey`/`fileDraftKey` — the ONE piece
   * of composer state that outlives its textarea.
   *
   * Comment bodies live in uncontrolled textareas, so anything that unmounts one
   * (a scope switch, a jump from the inbox, a file change, stashing the tab)
   * used to take the typed text with it silently. The composers write their text
   * here on blur and on unmount, and read it back as the textarea's
   * `defaultValue`, so "type, jump somewhere, come back" keeps the prose. Only
   * an explicit dismissal — Escape, Cancel — or a successful post drops a draft.
   *
   * Session state, per PR: `lib/uiState.ts` deliberately persists no
   * in-progress composer (a draft against a diff that moved under it is worse
   * than no draft), and there is no size cap to worry about here.
   */
  drafts: Readonly<Record<string, string>>;
  /** An in-progress gutter line-range selection (multi-line comments). */
  lineSelection: LineSelection | null;
  /** The line an open "new note" inline form belongs to, if any. */
  noteForm: NoteFormTarget | null;
  /** "SIDE:number" of a line to briefly highlight after a Notes-panel jump. */
  flashLine: string | null;
  drawerOpen: boolean;
  /**
   * The Inspector pane (`d` / `i` / header button): a PR-level right-hand column
   * beside the dock holding Conversation, Inbox, and Notes tabs. Per tab, so
   * flipping between PRs remembers each one's own choice; persisted per PR.
   */
  inspector: InspectorState;
  /**
   * Legacy alias for inspector.open: kept in lockstep with inspector.open.
   */
  conversationOpen: boolean;
  /** The review-inbox panel (`i` / header button) — per-tab, like the drawer. */
  inboxOpen: boolean;
  /** The inbox's cursor: the thread (node id) currently expanded in the queue. */
  inboxCursor: string | null;
  /** The Blame panel (gutter affordance / header History button) — per-tab, like the inbox. */
  blamePanelOpen: boolean;
  /** The Blame panel's current target file/line, if open. */
  blameTarget: BlameTarget | null;
  /** Whether the full-file commit heatmap gutter is open. */
  blameGutterOpen: boolean;
  /** Commit SHA currently hovered in the blame heatmap gutter (for block highlight). */
  hoveredBlameOid: string | null;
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
  /**
   * Diff view mode override per SVG path ("rendered" | "raw"). Session UI state per tab.
   * Defaults to "rendered".
   */
  svgDiffMode: Readonly<Record<string, SvgDiffViewMode>>;
}

export type SvgDiffViewMode = "rendered" | "raw";

/**
 * The Conversation pane's default open state for a PR seen for the first time:
 * the last value any tab was toggled to, initially OPEN — reviewers read the
 * description before the diff. Read per call (not once with the other
 * `readGlobal()` defaults) so a toggle in one tab is inherited by the next PR
 * opened in the same session, not only after a relaunch.
 */
export const inspectorDefault = (): InspectorState => {
  const g = readGlobal();
  if (g.inspectorDefault) return g.inspectorDefault;
  if (g.conversationDefault !== undefined) return { open: g.conversationDefault, tab: "convo" };
  return { open: true, tab: "convo" };
};

export const freshSnapshot = (): PrSnapshot => {
  const inspector = inspectorDefault();
  return {
    scope: "head",
    path: null,
    dir: null,
    panels: initialLayout(),
    locations: {},
    filter: "",
    hideReviewed: false,
    focusLine: null,
    context: 3,
    contextOverride: null,
    composer: null,
    fileComposerPath: null,
    replyTo: null,
    drafts: {},
    lineSelection: null,
    noteForm: null,
    flashLine: null,
    drawerOpen: false,
    inspector,
    conversationOpen: inspector.open,
    inboxOpen: inspector.open && inspector.tab === "inbox",
    inboxCursor: null,
    inboxFilter: "unresolved",
    blamePanelOpen: false,
    blameTarget: null,
    blameGutterOpen: false,
    hoveredBlameOid: null,
    booted: false,
    collapsedDirs: new Set(),
    loadedLargeDiffs: new Set(),
    svgDiffMode: {},
  };
};

const snapshotOf = (state: PrSnapshot): PrSnapshot => ({
  scope: state.scope,
  path: state.path,
  dir: state.dir,
  panels: state.panels,
  locations: state.locations,
  filter: state.filter,
  hideReviewed: state.hideReviewed,
  focusLine: state.focusLine,
  context: state.context,
  contextOverride: state.contextOverride,
  composer: state.composer,
  fileComposerPath: state.fileComposerPath,
  replyTo: state.replyTo,
  drafts: state.drafts,
  lineSelection: state.lineSelection,
  noteForm: state.noteForm,
  // Deliberately NOT `state.flashLine`: it's a one-shot animation cue, not
  // durable UI state — stashing it live would replay the highlight when the
  // tab is reactivated later, long after the jump that set it. Always
  // stashed (and so always restored) as null.
  flashLine: null,
  drawerOpen: state.drawerOpen,
  inspector: state.inspector,
  conversationOpen: state.conversationOpen,
  inboxOpen: state.inboxOpen,
  inboxCursor: state.inboxCursor,
  inboxFilter: state.inboxFilter,
  blamePanelOpen: state.blamePanelOpen,
  blameTarget: state.blameTarget,
  blameGutterOpen: state.blameGutterOpen,
  hoveredBlameOid: null,
  booted: state.booted,
  collapsedDirs: state.collapsedDirs,
  loadedLargeDiffs: state.loadedLargeDiffs,
  svgDiffMode: state.svgDiffMode,
});

/** The three modal overlays `UiState.activeModal` can name — see its own doc. */
export type ModalKind = "selector" | "settings" | "help";

export interface LightboxImage {
  url: string;
  alt?: string;
  title?: string;
}

export interface UiState extends PrSnapshot {
  /** The open PR — the app's top-level route key. Null shows the landing. */
  pr: PrRefPayload | null;
  /** Image currently displayed in the in-app lightbox modal, or null when closed. */
  lightboxImage: LightboxImage | null;
  /** Every open PR tab, in strip order. `pr` is always one of these (or null). */
  tabs: readonly PrRefPayload[];
  /** The commit currently being inspected in Commit mode, or null when viewing a PR. */
  activeCommit: CommitRefPayload | null;
  /** Open commit inspection tabs. */
  commitTabs: readonly CommitRefPayload[];
  /**
   * Transient target for "Return to review" in Browse mode. Remembers the last
   * foreground review session visited in memory. Cleared when that PR is closed
   * or when the last PR is closed, and never set on background-open or reorder.
   */
  lastReviewRef: PrRefPayload | null;
  /**
   * Whether the top-level route is final. False only during boot, and only when
   * an active tab was RESTORED from the saved session: `purr <pr>` outranks it,
   * and that answer arrives asynchronously from `GET /api/boot`. Until then `pr`
   * is provisional, so no PR-scoped query may fire against it — see
   * `useRoutedPr` in queries.ts.
   */
  routeSettled: boolean;
  /** Inactive tabs' UI state, keyed by `prTabKey`. */
  stash: Readonly<Record<string, PrSnapshot>>;
  view: ViewMode;
  /**
   * At most ONE modal OVERLAY open at a time — the finder's `dialog`
   * variant (⌘K / a toolbar button, mounts the same `PrSelector` everywhere,
   * a PR view or the landing), Settings (⌘, / the header cogwheel), or Help
   * (`?`). Each renders its own backdrop and (selector, settings) its own
   * Tab-trap, so two "open" at once used to stack two of each on screen
   * (verified live) — a single field is what makes that impossible to
   * EXPRESS, not merely prevented by a convention every caller has to
   * remember (F2, third review pass: `resetUi({ selectorOpen: true,
   * settingsOpen: true })` used to compile and render two dialogs).
   * `openExclusiveModal`/`toggleExclusiveModal`/`closeActiveModal` below are
   * the only writers.
   */
  activeModal: ModalKind | null;
  /**
   * The element focused when the FIRST modal in a swap chain opened (finder
   * → ⌘, → Settings keeps the finder's own opener, not Settings' own) —
   * the LAST modal to close restores focus here and clears the field. Owned
   * by the store, not any one modal component: a per-component capture
   * (`document.activeElement` read inside the NEW modal's own mount effect)
   * races the OLD modal's unmount — by the time that effect ran, the old
   * modal's focused element had already been removed from the document,
   * so the capture was never reliably "the real opener" (F1, third review
   * pass). Captured synchronously inside `openExclusiveModal`/
   * `toggleExclusiveModal`, before any re-render, which is what makes it
   * deterministic.
   */
  modalOpener: Element | null;
  /**
   * A SECOND candidate to restore focus to, alongside `modalOpener` — the
   * nearest ancestor of the opener that carries `TOOLTIP_TRIGGER_ATTR`
   * (`lib/tooltipNesting.ts`), captured at the SAME moment as `modalOpener`
   * (whole-batch review, plausible finding): `⌘,` while focus is inside a
   * reviewer popover's `PersonPicker` input blurs that input, which the
   * popover reads as "focus left" and closes — unmounting the very node
   * `modalOpener` pointed to. `.focus()` on a detached node is a silent
   * no-op, so without a surviving fallback, focus fell through to
   * `document.body`. The popover's own TRIGGER (a `ReviewStatusPill`/
   * `AssigneeStrip` pill, marked with the same attribute every tooltip-like
   * trigger carries) is not itself inside the part that unmounts, so it is
   * what `closeActiveModal` reaches for next — see its own doc for the
   * rest of the fallback chain.
   */
  modalOpenerFallback: Element | null;
  /**
   * Bumped every time an explicit gesture OPENS the Conversation pane (`d`, or
   * the header toggle) — App.tsx moves the keyboard into the pane when it
   * changes.
   *
   * A nonce, not the open flag itself: `conversationOpen` is per-PR and lives
   * flattened on the store, so switching to a tab whose pane is open reads as
   * "just opened" to anything watching the flag, and the diff the user was
   * looking at in the OTHER tab would lose focus to a pane they never touched.
   * Only a real toggle bumps this.
   */
  conversationFocusNonce: number;
  /**
   * Bumped by `m` — the merge box's own focus request. A second nonce rather than
   * a reuse of `conversationFocusNonce`: that one puts the keyboard on the PANE
   * (so arrow keys scroll the conversation), and `m` means "take me to the merge
   * button", which is a different destination inside the same pane. Same
   * nonce-not-flag reasoning as above: a tab switch must not read as a request.
   */
  mergeFocusNonce: number;
  /** The Notes panel — global like the PR selector, not per-tab UI state. */
  notesPanelOpen: boolean;
  /** The diff-search panel — global like the Notes panel, not per-tab UI state. */
  searchPanelOpen: boolean;
  /** Whether the sessions dropdown is open — transient, global like the PR selector. */
  sessionsMenuOpen: boolean;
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
  groupByDirectory: boolean;
  /** Whether the sidebar is open; persisted, applies globally. */
  sidebarOpen: boolean;
  /** File pane sort: path (default) or diff size; persisted, applies globally. */
  fileSort: FileSortMode;
  /** Progress tracker mode: files, size, size-excl-generated; persisted, applies globally. */
  progressMode: ProgressMode;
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
  /**
   * The tab indicator's per-tab watermark, keyed by `prTabKey` — see
   * `markSeen` for the advance rules and `lib/activity.ts` for what a tab's
   * dot/tooltip derive from it. A TOP-LEVEL map across every open tab (not
   * part of the flattened per-tab `PrSnapshot` above), because the tab strip
   * needs every OPEN tab's mark simultaneously — an INACTIVE tab's dot
   * depends on it too, not just the active tab's. Persisted per-PR via
   * `lib/uiState.ts`'s `PrUiState.lastSeen` (`persistPr`, called directly by
   * `markSeen` below, the same pattern `setView`/`setFileSort` use for
   * global fields — the generic per-tab subscription at the bottom of this
   * file only ever watches the ACTIVE tab's flattened `PrSnapshot` fields,
   * which this isn't one of).
   */
  lastSeen: Readonly<Record<string, LastSeenMark>>;
  /**
   * Every OPEN tab's identity snapshot — title, author, state, branches —
   * keyed by `prTabKey`. Restored from `SessionUiState.tabIdentities` at boot
   * (synchronously, with the strip itself: the first paint already shows every
   * tab's title, online or offline, with zero requests) and updated only
   * through `upsertTabIdentity`. An absent key is a tab purr knows nothing
   * about yet — tier 0 of the card, the ref alone.
   *
   * A TOP-LEVEL map across every open tab, like `lastSeen` and for the same
   * reason: the strip needs every tab's identity at once, not just the active
   * tab's. Persisted through the session-bucket subscription at the bottom of
   * this file (not `persistPr`), pruned to `tabs` on every write.
   */
  identities: Readonly<Record<string, PrIdentity>>;
}

/* ------------------------------------------------------- persisted defaults
 *
 * `lib/uiState.ts` has already fetched the whole store by the time this module
 * is evaluated (main.tsx awaits it before importing the app), so these reads are
 * synchronous and the first paint is the RESTORED state — never defaults that
 * snap a frame later.
 */

const saved = readGlobal();

const hashLocation = parseHash(location.hash);

const initialView = (): ViewMode =>
  // A `view=` in the URL is the link's own choice and outranks the saved pref.
  hashLocation.view ?? (saved.view && isViewMode(saved.view) ? saved.view : "unified");

/** Default ON: unwrapped/scrolling code is the opt-in, not the default. */
const initialWrap = (): boolean => saved.wrap ?? true;

const initialSidebarOpen = (): boolean => {
  if (saved.sidebarOpen !== undefined) return saved.sidebarOpen;
  try {
    const raw = localStorage.getItem("purr.sidebarOpen");
    if (raw !== null) return raw === "1" || raw === "true";
  } catch {
    // ignore
  }
  return true;
};

const initialFileSort = (): FileSortMode =>
  saved.fileSort && isFileSortMode(saved.fileSort) ? saved.fileSort : "path";

const initialProgressMode = (): ProgressMode =>
  saved.progressMode && isProgressMode(saved.progressMode) ? saved.progressMode : "files";

/** No pre-direction install ever ran a mode in anything but its default direction (path
 * ascending, size descending), so an absent/invalid saved direction falls back
 * to that mode's default — the direction it was already behaving as. */
const initialFileSortDirection = (fileSort: FileSortMode): SortDirection =>
  saved.fileSortDirection && isSortDirection(saved.fileSortDirection)
    ? saved.fileSortDirection
    : defaultSortDirection(fileSort);

/** Mirrors the server's own default/cap (`src/diffSearch.ts`) for the `ctx` param. */
const SEARCH_DEFAULT_CTX = 3;
export const SEARCH_MAX_CTX = 50;

const initialSearchMode = (): SearchMode =>
  saved.searchMode && isSearchMode(saved.searchMode) ? saved.searchMode : "diff";

const initialSearchCtx = (): number => {
  const ctx = saved.searchCtx;
  return ctx !== undefined && Number.isInteger(ctx) && ctx >= 0 && ctx <= SEARCH_MAX_CTX
    ? ctx
    : SEARCH_DEFAULT_CTX;
};

/**
 * The starting state for a tab with no stashed state: the PR's persisted state
 * where it has any (scope, file, folder view, split layout, hideReviewed, inbox
 * filter, context), else fresh. This is the "pick up where I left off" path, and
 * it runs for a restored tab, a deep link, and a PR reopened later in the same
 * session alike. The boot pass (`useFileBoot`) re-validates the file against the
 * loaded session, so a path that no longer exists in the PR falls back cleanly.
 */
const snapshotForNewTab = (key: string): PrSnapshot => {
  const snapshot = freshSnapshot();
  const state = readPr(key);
  const layout = state.layout ? panelLayoutOf(state.layout) : null;
  const panels = layout ?? snapshot.panels;
  return {
    ...snapshot,
    ...(state.scope !== undefined ? { scope: state.scope } : {}),
    // Scope memory names panel ids, and the layout it was recorded against may
    // be gone (one that failed to parse, or one saved before those panels were
    // closed) — so it is pruned to the layout actually being restored rather
    // than trusted to agree with it.
    locations: prune(state.locations ?? {}, null, new Set(panels.panels.map((panel) => panel.id))),
    ...(state.hideReviewed !== undefined ? { hideReviewed: state.hideReviewed } : {}),
    ...(state.inboxFilter !== undefined ? { inboxFilter: state.inboxFilter } : {}),
    ...(state.context !== undefined ? { context: state.context } : {}),
    ...(state.inspector !== undefined
      ? {
          inspector: state.inspector,
          conversationOpen: state.inspector.open,
          inboxOpen: state.inspector.open && state.inspector.tab === "inbox",
          notesPanelOpen: state.inspector.open && state.inspector.tab === "notes",
        }
      : state.conversationOpen !== undefined
        ? {
            inspector: { open: state.conversationOpen, tab: "convo" },
            conversationOpen: state.conversationOpen,
            inboxOpen: false,
            notesPanelOpen: false,
          }
        : {}),
    // The saved layout carries the active panel's own file and folder root, so
    // it wins over the flat `path`/`dir` keys (which are what a tab persisted
    // before its dock ever mounted has).
    ...(layout
      ? { panels: layout, path: activePanelPath(layout), dir: activePanelDir(layout) }
      : { path: state.path ?? null, dir: state.dir ?? null }),
  };
};

/* ------------------------------------------------------- the boot session
 *
 * The saved tab strip and the URL, reconciled. A deep-linked PR is always the
 * active tab and is appended to the strip if it wasn't already in it; otherwise
 * the saved active tab is restored. `purr <pr>`'s pre-opened PR is NOT known
 * yet (it arrives from `GET /api/boot`) — see `restoredActiveTab` below.
 */

const linkedPr = hashLocation.pr;
// The strip is THIS instance's own (see `SessionUiState`), so two purr windows
// running at once no longer overwrite each other's tabs.
const savedSession = readSession();
const savedTabs = savedSession.tabs ?? [];

const initialTabs: readonly PrRefPayload[] =
  linkedPr && !savedTabs.some((tab) => prTabKey(tab) === prTabKey(linkedPr))
    ? [...savedTabs, linkedPr]
    : savedTabs;

/** The saved active tab, but only if it is still one of the restored tabs. */
const savedActive =
  initialTabs.find(
    (tab) => savedSession.activeTab != null && prTabKey(tab) === savedSession.activeTab,
  ) ?? null;

const initialPr: PrRefPayload | null = linkedPr ?? savedActive;

/**
 * True when the tab active at boot came from the RESTORED session rather than
 * from a deep link. `usePrRoute` in App.tsx keys off this: an explicit `#pr=`
 * is the user's own destination and settles the route outright, whereas a
 * restored tab must still yield to `purr <pr>`'s pre-opened PR — which becomes
 * active while every other restored tab stays open.
 */
export const restoredActiveTab: boolean = linkedPr === null && savedActive !== null;

const initialSnapshot: PrSnapshot = initialPr
  ? snapshotForNewTab(prTabKey(initialPr))
  : freshSnapshot();

/**
 * Every restored tab's watermark, read straight off `lib/uiState.ts`'s
 * already-fetched per-PR cache (`readPr`) — synchronous and available for
 * every tab, not just the active one, exactly like the tab strip itself
 * needs (see `UiState.lastSeen`'s doc). A tab with no persisted mark is
 * simply absent here — "never seen", not a default entry.
 */
const initialLastSeen = (): Readonly<Record<string, LastSeenMark>> => {
  const result: Record<string, LastSeenMark> = {};
  for (const tab of initialTabs) {
    const key = prTabKey(tab);
    const mark = readPr(key).lastSeen;
    if (mark) result[key] = mark;
  }
  return result;
};

/**
 * Every restored tab's identity snapshot, off the already-fetched session
 * bucket — synchronous, so the strip's FIRST paint carries every tab's title
 * with no request of any kind (design §5's boot row). A tab with no snapshot is
 * simply absent: an old ui-state file (no `tabIdentities` key at all) starts
 * every tab at tier 0 until the batched identity call answers, which is exactly
 * the honest state.
 */
const initialIdentities = (): Readonly<Record<string, PrIdentity>> => {
  const savedIdentities = savedSession.tabIdentities;
  if (!savedIdentities) return {};
  const result: Record<string, PrIdentity> = {};
  for (const tab of initialTabs) {
    const key = prTabKey(tab);
    const identity = savedIdentities[key];
    if (identity) result[key] = identity;
  }
  return result;
};

export const useUi = create<UiState>(() => ({
  pr: initialPr,
  lightboxImage: null,
  tabs: initialTabs,
  activeCommit: null,
  commitTabs: [],
  lastReviewRef: initialPr,
  // A restored active tab is PROVISIONAL until `GET /api/boot` says whether
  // `purr <pr>` named a different PR (see `usePrRoute`). Every PR-scoped query
  // waits for this, or the restored tab's session — and its cold clone, a
  // synchronous git call on the server — would start for a PR the CLI is about
  // to override.
  routeSettled: !restoredActiveTab,
  stash: {},
  // A deep link or a restored tab brings that PR's saved scope, file, folder
  // view and split layout back with it.
  ...initialSnapshot,
  // The hash's `commit=` is the link's own scope and outranks the saved one. A
  // LEGACY `commit=overview` link (from when the Conversation was a scope) is
  // read as `commit: null` plus `conversation: true` — it still names a scope,
  // the head one, so it has to outrank the saved scope too rather than falling
  // through to it.
  scope: hashLocation.commit ?? (hashLocation.conversation ? "head" : initialSnapshot.scope),
  view: initialView(),
  activeModal: null,
  modalOpener: null,
  modalOpenerFallback: null,
  conversationFocusNonce: 0,
  mergeFocusNonce: 0,
  notesPanelOpen: false,
  searchPanelOpen: false,
  sessionsMenuOpen: false,
  searchMode: initialSearchMode(),
  searchCtx: initialSearchCtx(),
  toast: null,
  scopeErrors: new Set<string>(),
  hideWhitespace: saved.hideWhitespace ?? false,
  wrap: initialWrap(),
  sidebarOpen: initialSidebarOpen(),
  treeView: saved.treeView ?? false,
  groupByDirectory:
    saved.groupByDirectory !== undefined ? saved.groupByDirectory : initialFileSort() !== "size",
  fileSort: initialFileSort(),
  progressMode: initialProgressMode(),
  fileSortDirection: initialFileSortDirection(initialFileSort()),
  editingPaths: new Map(),
  lastSeen: initialLastSeen(),
  identities: initialIdentities(),
}));

/* ------------------------------------------------------------ PR tabs */

const sameKey = (a: PrRefPayload, b: PrRefPayload): boolean => prTabKey(a) === prTabKey(b);

/**
 * The `identities` half of an `openTab`/`openTabBackground` patch: the same
 * newest-wins merge `upsertTabIdentity` does, applied INSIDE the one `setState`
 * that adds the tab — a separate call would either fire before the tab exists
 * (and be ignored by the `tabs` guard) or cost a second render.
 */
const identityPatch = (
  state: UiState,
  ref: PrRefPayload,
  identity: PrIdentity | undefined,
): Pick<UiState, "identities"> | Record<string, never> => {
  if (!identity) return {};
  const key = prTabKey(ref);
  const merged = mergeIdentity(state.identities[key], identity);
  if (merged === state.identities[key]) return {};
  return { identities: { ...state.identities, [key]: merged } };
};

/** Stashes the active tab's state (if a PR is open) so it can be restored. */
const stashActive = (state: UiState): Record<string, PrSnapshot> =>
  state.pr ? { ...state.stash, [prTabKey(state.pr)]: snapshotOf(state) } : { ...state.stash };

/**
 * Opens (or re-activates) a PR tab. An already open PR is deduplicated: its
 * tab is activated and its stashed state — scope, file, panels, filter — is
 * restored exactly as it was left. A new PR appends a tab with fresh state.
 */
/**
 * Merges `next` into a tab's identity snapshot, newest field wins
 * (`mergeIdentity`). A no-op — the same map reference — when nothing actually
 * changes, which is what keeps the persistence subscription below quiet: an
 * activity poll every 30s reports the same title for every open tab, and a
 * merge that always allocated would PUT the whole map every 30s.
 *
 * A key not (or no longer) in `tabs` is ignored: `closeTab` prunes, and a
 * late-landing response for a tab the user has since closed must not resurrect
 * an entry the next persist would then have to prune again.
 */
export const upsertTabIdentity = (ref: PrRefPayload, next: PrIdentity): void => {
  useUi.setState((state) => {
    const key = prTabKey(ref);
    if (!state.tabs.some((tab) => prTabKey(tab) === key)) return state;
    const merged = mergeIdentity(state.identities[key], next);
    if (merged === state.identities[key]) return state;
    return { identities: { ...state.identities, [key]: merged } };
  });
};

export const openTab = (ref: PrRefPayload, identity?: PrIdentity): void => {
  useUi.setState((state) => {
    if (state.pr && sameKey(state.pr, ref)) {
      return {
        activeModal: null,
        modalOpener: null,
        modalOpenerFallback: null,
        lastReviewRef: ref,
        ...identityPatch(state, ref, identity),
      };
    }
    const stash = stashActive(state);
    const key = prTabKey(ref);
    const restored = stash[key];
    delete stash[key];
    const tabs = state.tabs.some((tab) => sameKey(tab, ref)) ? state.tabs : [...state.tabs, ref];
    return {
      pr: ref,
      tabs,
      stash,
      lastReviewRef: ref,
      ...identityPatch(state, ref, identity),
      // Opening a PR always closes whatever modal was open — the finder,
      // typically — WITHOUT trying to restore focus to its opener: the
      // whole surface is about to be replaced by the PR view, so there is
      // nothing meaningful left to restore focus TO (unlike Escape/backdrop/
      // toggle-off, `closeActiveModal`'s other callers, which close without
      // navigating anywhere).
      activeModal: null,
      modalOpener: null,
      modalOpenerFallback: null,
      ...(restored ?? snapshotForNewTab(key)),
    };
  });
};

/**
 * Opens a PR tab in the BACKGROUND — the dashboard's ⌘/Ctrl-click and
 * ⇧Enter row actions ("open it, but stay here"; design §3.4). Adds the tab
 * to the strip if it isn't already open; never touches `pr` (the active
 * tab) or anyone's stash, unlike `openTab`, which always activates.
 */
export const openTabBackground = (ref: PrRefPayload, identity?: PrIdentity): void => {
  useUi.setState((state) => {
    const patch = identityPatch(state, ref, identity);
    if (state.tabs.some((tab) => sameKey(tab, ref))) {
      return Object.keys(patch).length > 0 ? patch : state;
    }
    // The tab has to exist for `identityPatch`'s own key to mean anything, and
    // it does: the patch is keyed off `ref`, not off the current `tabs`.
    return { tabs: [...state.tabs, ref], ...patch };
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
    // The snapshot goes with the tab: `tabIdentities` is pruned to `tabs` on
    // every write, so leaving it here would only mean persisting an entry the
    // next read would drop anyway.
    const identities = { ...state.identities };
    delete identities[prTabKey(ref)];
    const lastReviewRef =
      state.lastReviewRef && sameKey(state.lastReviewRef, ref) ? null : state.lastReviewRef;
    if (!isActive) return { tabs, stash, identities, lastReviewRef };
    const next = tabs[Math.min(Math.max(index, 0), tabs.length - 1)] ?? null;
    if (!next)
      return { tabs, stash, identities, pr: null, lastReviewRef: null, ...freshSnapshot() };
    const key = prTabKey(next);
    const restored = stash[key];
    delete stash[key];
    // `snapshotForNewTab`, not `freshSnapshot`: the neighbour being activated
    // may never have been open in THIS session (it was restored into the strip
    // at boot), in which case its saved place is all there is to go on.
    return {
      tabs,
      stash,
      identities,
      pr: next,
      lastReviewRef: next,
      ...(restored ?? snapshotForNewTab(key)),
    };
  });
};

/**
 * Moves the tab at `from` to index `to`, splicing the strip (NOT swapping the
 * two entries): dragging tab 1 to the end has to slide 2..N left by one, which
 * a swap would instead scramble.
 *
 * Deliberately the ONLY thing this touches is `tabs`. Everything else in the
 * store that is per-tab is keyed by `prTabKey`, never by position — `stash`,
 * `identities`, `lastSeen`, `pr` (the active tab is a REF, not an index) — so
 * reordering the strip is exactly a permutation of one array and nothing else
 * has to be kept in step. Persistence is the same: the subscription at the
 * bottom of this file already fires on `state.tabs !== previous.tabs` and
 * writes `tabs`/`activeTab`/`tabIdentities` as ONE coalesced session PUT, so a
 * move needs no persist call of its own (and cannot drift from one).
 *
 * A no-op — the SAME `tabs` reference, so no render and no PUT — when the move
 * would not change the order: equal indices, or either index out of range.
 * Out-of-range is treated as "nothing to do" rather than clamped: every caller
 * derives its indices from the strip it is looking at, and a clamped
 * out-of-range move is a silent reorder the user did not ask for.
 */
export const moveTab = (from: number, to: number): void => {
  useUi.setState((state) => {
    const { tabs } = state;
    if (from === to) return state;
    if (from < 0 || from >= tabs.length) return state;
    if (to < 0 || to >= tabs.length) return state;
    const next = [...tabs];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    return { tabs: next };
  });
};

/**
 * The sibling `moveTab` needs for dragging a whole stack group (design
 * §4.2): removes every tab whose `prTabKey` is in `keys`, PRESERVING THEIR
 * RELATIVE ORDER (not the order `keys` lists them in), then splices that
 * block back in at `to`, computed against the REMAINING array and clamped
 * to its bounds. Same scoping rule as `moveTab`: only `tabs` changes, since
 * `identities`/`stash`/`pr` are all keyed by ref, not position.
 */
export const moveTabs = (keys: readonly string[], to: number): void => {
  useUi.setState((state) => {
    const { tabs } = state;
    const keySet = new Set(keys);
    const moving = tabs.filter((tab) => keySet.has(prTabKey(tab)));
    if (moving.length === 0) return state;
    const remaining = tabs.filter((tab) => !keySet.has(prTabKey(tab)));
    const clamped = Math.max(0, Math.min(to, remaining.length));
    return { tabs: [...remaining.slice(0, clamped), ...moving, ...remaining.slice(clamped)] };
  });
};

/** Navigates to the landing (browser back / hash cleared), keeping tabs open. */
export const showLanding = (): void => {
  useUi.setState((state) =>
    state.pr === null ? state : { stash: stashActive(state), pr: null, ...freshSnapshot() },
  );
};

/**
 * Advances a tab's watermark to exactly `mark` — the CALLER stamps `seenAt`
 * (from the payload it actually displayed, never wall-clock "now"; see
 * `PrTabs.tsx`'s `markSeenFromPayload` and `refreshPr` in `actions.ts`) and
 * supplies `updatedAt`/`headOid` off whatever activity snapshot it has in
 * hand. Called on tab activation, on Refresh, and on a poll response while
 * the tab is active and past the focus grace (design §4.3) — never on
 * scroll position and never as a standalone "mark as seen" affordance.
 * Persists directly via `persistPr` (same pattern `setView`/`setFileSort`
 * use for global fields) rather than through the generic per-tab
 * subscription at the bottom of this file, which only ever watches the
 * ACTIVE tab's flattened `PrSnapshot` — `lastSeen` is neither flattened nor
 * active-tab-only. A malformed `key` (should never happen — every caller
 * derives it from `prTabKey`) just skips the persist; the in-memory
 * `lastSeen` map still updates either way.
 */
export const markSeen = (key: string, mark: LastSeenMark): void => {
  useUi.setState((state) => ({ lastSeen: { ...state.lastSeen, [key]: mark } }));
  const ref = parsePrRefKey(key);
  if (ref) persistPr(ref, { lastSeen: mark });
};

/**
 * The context the diff should RENDER with: a jump's transient widening if one is
 * in force, else the user's own setting. Everything that renders or fetches a
 * diff reads this; only `context` is persisted (see `contextOverride`).
 */
export const effectiveContext = (state: UiState): number => state.contextOverride ?? state.context;

/* ------------------------------------------------------------ panels */

/** Points the active panel at `path` in single-file view, resetting line focus and the composer. */
export const setActivePanelPath = (path: string | null): void => {
  useUi.setState((state) => {
    const isSamePath = state.path === path;
    return {
      panels: setActivePath(state.panels, path),
      path,
      dir: null,
      focusLine: isSamePath ? state.focusLine : null,
      composer: isSamePath ? state.composer : null,
      fileComposerPath: isSamePath ? state.fileComposerPath : null,
      lineSelection: isSamePath ? state.lineSelection : null,
      noteForm: isSamePath ? state.noteForm : null,
    };
  });
};

/**
 * Points the active panel at a full location: `path` plus the folder-view
 * root (`dir` non-null keeps/enters folder view; null is single-file view).
 * Used by folder-view section switches, where `path` moves between sections
 * WITHOUT leaving the document.
 */
export const setActivePanelLocation = (path: string | null, dir: string | null): void => {
  useUi.setState((state) => {
    const isSamePath = state.path === path;
    return {
      panels: setActiveLocation(state.panels, path, dir),
      path,
      dir,
      focusLine: isSamePath ? state.focusLine : null,
      composer: isSamePath ? state.composer : null,
      fileComposerPath: isSamePath ? state.fileComposerPath : null,
      lineSelection: isSamePath ? state.lineSelection : null,
      noteForm: isSamePath ? state.noteForm : null,
    };
  });
};

/**
 * Points ONE panel (by id) at a location. Only when that panel IS the active
 * one do the top-level mirrors (`path`/`dir`) and the per-line UI state
 * (focus, composer, selection, note form) follow — a section click in an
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
      noteForm: null,
    };
  });
};

/** Opens `path` in a new split panel next to the active one, and activates it. */
export const openSplitPanel = (path: string | null): string => {
  const currentPanels = useUi.getState().panels;
  const sourcePanelId = currentPanels.active;
  const sourcePath = activePanelPath(currentPanels);
  const currentFocusLine = useUi.getState().focusLine;
  const pr = useUi.getState().pr;
  const panels = openSplit(currentPanels, path);
  const newPanelId = panels.active;

  let inheritedFocus: string | null = null;
  if (sourcePanelId && newPanelId) {
    inheritedFocus = copyPanelScrollMemory(pr, sourcePanelId, newPanelId, path);
  }

  const focusLine =
    path !== null && path === sourcePath && currentFocusLine !== null
      ? currentFocusLine
      : inheritedFocus;

  useUi.setState({
    panels,
    path: activePanelPath(panels),
    dir: activePanelDir(panels),
    focusLine: focusLine ?? null,
    composer: null,
    fileComposerPath: null,
    lineSelection: null,
    noteForm: null,
  });
  return panels.active;
};

/** Opens a pinned historical blob panel for `path` at `rev`. */
export const openBlobPanel = (path: string, rev: string, line?: number | null): string => {
  const currentPanels = useUi.getState().panels;
  const sourcePanelId = currentPanels.active;
  const pr = useUi.getState().pr;
  const panels = openBlobSplit(currentPanels, path, rev, line);
  const newPanelId = panels.active;

  if (sourcePanelId && newPanelId && sourcePanelId !== newPanelId) {
    copyPanelScrollMemory(pr, sourcePanelId, newPanelId, path);
  }

  useUi.setState({
    panels,
    focusLine: line != null ? `RIGHT:${line}` : null,
    composer: null,
    fileComposerPath: null,
    lineSelection: null,
    noteForm: null,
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
      noteForm: null,
    };
  });
};

export const closePanelById = (id: string): void => {
  useUi.setState((state) => {
    const panels = closePanel(state.panels, id);
    if (panels === state.panels) return state;

    const survivingId = panels.active;
    const isSameActive = state.panels.active === survivingId;
    const isSamePath = activePanelPath(panels) === state.path;
    const prKey = state.pr ? prRefKey(state.pr) : "none";
    const survivingAnchors =
      panelAnchors.get(`${prKey}|${survivingId}`) ?? panelAnchors.get(`${prKey}|main`);
    const nextFocusLine =
      (isSameActive || isSamePath ? state.focusLine : null) ?? survivingAnchors?.focusLine ?? null;

    return {
      panels,
      // A closed panel's id can never come back (ids are minted, never reused),
      // so every scope's memory of it is dead weight — and would otherwise be
      // restored onto a panel that no longer exists.
      locations: prune(state.locations, null, new Set(panels.panels.map((panel) => panel.id))),
      path: activePanelPath(panels),
      dir: activePanelDir(panels),
      focusLine: nextFocusLine,
      composer: isSameActive || isSamePath ? state.composer : null,
      fileComposerPath: isSameActive || isSamePath ? state.fileComposerPath : null,
      lineSelection: isSameActive || isSamePath ? state.lineSelection : null,
      noteForm: isSameActive || isSamePath ? state.noteForm : null,
    };
  });
};

/** Replaces the whole panel layout — used when a serialized layout is restored. */
export const adoptPanelLayout = (panels: PanelLayout): void => {
  useUi.setState({ panels, path: activePanelPath(panels), dir: activePanelDir(panels) });
};

/** Opens the whole-file comment composer for `path` (closing the line composer, if any). */
/**
 * The draft key for a line (or range) composer: its file plus its anchor, so two
 * composers on different lines — or on the same line of different files — keep
 * their own text, and reopening the same anchor finds it again.
 */
export const lineDraftKey = (
  path: string | null,
  side: Side,
  line: number,
  startLine?: number,
): string => `line|${path ?? ""}|${side}:${startLine === undefined ? "" : `${startLine}-`}${line}`;

/** The draft key for a whole-file comment composer. */
export const fileDraftKey = (path: string): string => `file|${path}`;

/** Records unsent composer text (blur, unmount); empty text clears the entry. */
export const saveDraft = (key: string, text: string): void => {
  useUi.setState((state) => {
    const trimmed = text.trim();
    if ((state.drafts[key] ?? "") === trimmed) return state;
    const drafts = { ...state.drafts };
    if (trimmed === "") delete drafts[key];
    else drafts[key] = trimmed;
    return { drafts };
  });
};

/** Drops a draft — an explicit dismissal, or a body that has been posted. */
export const clearDraft = (key: string): void => {
  useUi.setState((state) => {
    if (state.drafts[key] === undefined) return state;
    const drafts = { ...state.drafts };
    delete drafts[key];
    return { drafts };
  });
};

export const openFileComposer = (path: string, panelId?: string): void => {
  useUi.setState((state) => {
    let panels = state.panels;
    let currentPath = path;
    let dir = state.dir;

    if (panelId && state.panels.active !== panelId) {
      panels = activatePanel(panels, panelId);
      const panel = panels.panels.find((p) => p.id === panelId);
      if (panel) {
        if (panel.dir !== null && panel.path !== path) {
          panels = setLocation(panels, panelId, path, panel.dir);
        }
        currentPath = path;
        dir = panel.dir;
      }
    }

    return {
      panels,
      path: currentPath,
      dir,
      fileComposerPath: path,
      composer: null,
    };
  });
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
  panelId?: string,
): void => {
  useUi.setState((state) => {
    let panels = state.panels;
    let currentPath = path;
    let dir = state.dir;

    const isPanelSwitch = Boolean(panelId && state.panels.active !== panelId);
    if (isPanelSwitch) {
      panels = activatePanel(panels, panelId!);
      const panel = panels.panels.find((p) => p.id === panelId);
      if (panel) {
        if (panel.dir !== null && panel.path !== path) {
          panels = setLocation(panels, panelId!, path, panel.dir);
        }
        currentPath = path;
        dir = panel.dir;
      }
    }

    if (!extend || isPanelSwitch) {
      return {
        panels,
        path: currentPath,
        dir,
        lineSelection: startSelection(path, side, line),
        focusLine: `${side}:${line}`,
      };
    }
    const anchor =
      state.lineSelection ??
      (state.path === path && state.focusLine?.startsWith(`${side}:`)
        ? startSelection(path, side, Number(state.focusLine.slice(side.length + 1)))
        : null);
    return {
      panels,
      path: currentPath,
      dir,
      lineSelection: extendSelection(anchor, path, side, line),
    };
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

/** Sets the focused gutter line, shared by click-to-focus and Notes-panel jumps. */
export const focusOn = (side: Side, line: number, targetPath?: string, panelId?: string): void =>
  useUi.setState((state) => {
    let panels = state.panels;
    let path = targetPath ?? state.path;
    let dir = state.dir;

    if (panelId && state.panels.active !== panelId) {
      panels = activatePanel(panels, panelId);
      const panel = panels.panels.find((p) => p.id === panelId);
      if (panel) {
        if (targetPath && panel.dir !== null && panel.path !== targetPath) {
          panels = setLocation(panels, panelId, targetPath, panel.dir);
        }
        path = targetPath ?? panel.path;
        dir = panel.dir;
      }
    }

    return {
      panels,
      path,
      dir,
      focusLine: `${side}:${line}`,
    };
  });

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

/**
 * Toggles the Conversation tab / Inspector for the active tab (`d` / toolbar toggle).
 * If the inspector is closed, opens it on the Conversation tab.
 * If open on another tab (Inbox, Notes), switches to the Conversation tab.
 * If open on Conversation tab, closes the inspector.
 */
export const toggleConversation = (): void => {
  useUi.setState((state) => {
    let nextOpen: boolean;
    let nextTab: InspectorTab = "convo";
    if (state.inspector.open) {
      if (state.inspector.tab === "convo") {
        nextOpen = false;
      } else {
        nextOpen = true;
        nextTab = "convo";
      }
    } else {
      nextOpen = true;
      nextTab = "convo";
    }
    const nextInspector: InspectorState = { open: nextOpen, tab: nextTab };
    persistGlobal({ inspectorDefault: nextInspector, conversationDefault: nextOpen });
    return {
      inspector: nextInspector,
      conversationOpen: nextOpen,
      inboxOpen: false,
      notesPanelOpen: false,
      conversationFocusNonce: nextOpen
        ? state.conversationFocusNonce + 1
        : state.conversationFocusNonce,
    };
  });
};

/**
 * Sets the active tab on the Inspector and ensures it is open.
 */
export const setInspectorTab = (tab: InspectorTab): void => {
  useUi.setState((state) => {
    const nextInspector: InspectorState = { open: true, tab };
    persistGlobal({ inspectorDefault: nextInspector, conversationDefault: true });
    return {
      inspector: nextInspector,
      conversationOpen: tab === "convo",
      inboxOpen: tab === "inbox",
      notesPanelOpen: tab === "notes",
      conversationFocusNonce:
        tab === "convo" ? state.conversationFocusNonce + 1 : state.conversationFocusNonce,
    };
  });
};

/**
 * Toggles the Inspector open/closed, preserving or restoring its tab.
 */
export const toggleInspector = (): void => {
  useUi.setState((state) => {
    const nextOpen = !state.inspector.open;
    const tab = state.inspector.tab;
    const nextInspector: InspectorState = { open: nextOpen, tab };
    persistGlobal({ inspectorDefault: nextInspector, conversationDefault: nextOpen });
    return {
      inspector: nextInspector,
      conversationOpen: nextOpen && tab === "convo",
      inboxOpen: nextOpen && tab === "inbox",
      notesPanelOpen: nextOpen && tab === "notes",
    };
  });
};

/**
 * `m`: opens the Conversation pane if it is closed, then asks the merge box to
 * take the keyboard. The merge box has no header chrome of its own — this key and
 * the toggle's tooltip are how it is discoverable (§2).
 *
 * The pane's own focus nonce is deliberately NOT bumped: `m` means "take me to
 * the merge button", and putting the keyboard on the pane first would then have
 * to be undone. Opening also writes the global default, exactly as
 * `toggleConversation` does — a pane the user opened via `m` is still a pane they
 * opened.
 */
export const focusMergeBox = (): void => {
  useUi.setState((state) => {
    const nextInspector: InspectorState = { open: true, tab: "convo" };
    persistGlobal({ inspectorDefault: nextInspector, conversationDefault: true });
    return {
      inspector: nextInspector,
      conversationOpen: true,
      inboxOpen: false,
      notesPanelOpen: false,
      mergeFocusNonce: state.mergeFocusNonce + 1,
    };
  });
};

/**
 * Opens `which` — closing whichever OTHER modal happened to be open, for
 * free, just by naming a different value for the same field (F2, third
 * review pass: exclusivity used to be three independent booleans a caller
 * had to remember to co-ordinate; now it is a property of the TYPE).
 *
 * The opener (and its fallback — see `modalOpenerFallback`'s own doc) is
 * captured HERE, synchronously, in the same tick as the click/keydown that
 * triggered this — not later, inside the new modal's own mount effect,
 * which would race the OLD modal's unmount (F1, third review pass; see
 * `modalOpener`'s own doc). Only when there is NO modal open yet: a swap
 * (finder → ⌘, → Settings) keeps the ORIGINAL opener, so Settings still
 * hands focus back to the search button, not to the finder.
 */
export const openExclusiveModal = (which: ModalKind): void =>
  useUi.setState((state) => {
    if (state.activeModal !== null) return { activeModal: which };
    const opener = document.activeElement;
    return {
      activeModal: which,
      modalOpener: opener,
      modalOpenerFallback:
        opener instanceof Element ? opener.closest(`[${TOOLTIP_TRIGGER_ATTR}]`) : null,
    };
  });

/**
 * The keyboard TOGGLE for one of the three (⌘K, ⌘,, `?`): closes it if it is
 * the one already open (delegates to `closeActiveModal`, which restores
 * focus to the opener), opens it exclusively otherwise — so pressing ⌘,
 * while the finder is open closes the finder and opens Settings in one
 * gesture, never stacking both, and pressing ⌘, again closes Settings and
 * hands focus back to whoever opened the chain.
 */
export const toggleExclusiveModal = (which: ModalKind): void => {
  if (useUi.getState().activeModal === which) {
    closeActiveModal();
    return;
  }
  openExclusiveModal(which);
};

export const openLightbox = (image: LightboxImage): void => {
  useUi.setState({ lightboxImage: image });
};

export const closeLightbox = (): void => {
  useUi.setState({ lightboxImage: null });
};

/** Every element a focus trap would
 * consider — reused here for the LAST-resort fallback below. */

/**
 * Restores focus to whichever of `modalOpener`/`modalOpenerFallback` is
 * still actually IN THE DOCUMENT, falling further back to the active PR
 * tab and then to anything focusable at all, rather than leaving focus
 * fall through to `document.body` (whole-batch review, plausible finding):
 * a popover's own content can unmount out from under `modalOpener` before
 * the modal it opened even closes — `⌘,` while focus is inside a reviewer
 * popover's `PersonPicker` input blurs it, which the popover reads as
 * "focus left" and closes, unmounting the very node `modalOpener` pointed
 * to — and `.focus()` on a detached node is a silent no-op.
 */
export const setSessionsMenuOpen = (open: boolean): void =>
  useUi.setState({ sessionsMenuOpen: open });

export const toggleSessionsMenu = (): void =>
  useUi.setState((state) => ({ sessionsMenuOpen: !state.sessionsMenuOpen }));

/**
 * Focus-restoring last-resort chain: when a modal closes and NEITHER its
 * captured opener nor the opener's tooltip-trigger fallback survives in the
 * DOM, fall back to the sessions switcher trigger, and then to `#root`'s
 * first focusable element.
 */
const focusSurvivingOpener = (opener: Element | null, fallback: Element | null): void => {
  for (const candidate of [opener, fallback]) {
    if (candidate instanceof HTMLElement && document.contains(candidate)) {
      candidate.focus();
      return;
    }
  }
  // The sessions dropdown trigger: survives anything a modal or popover could do.
  const trigger = document.querySelector<HTMLElement>(".tb-sessions-trigger");
  if (trigger) {
    trigger.focus();
    return;
  }
  // `#root`'s first focusable, not the bare document's: a test harness (or,
  // in principle, a browser extension) can append focusable nodes outside
  // the app's own mount point, which are not this app's concern to land on.
  const root = document.getElementById("root") ?? document.body;
  root.querySelector<HTMLElement>(FOCUSABLE)?.focus();
};

/**
 * Closes whichever modal is open (a no-op if none is) and restores focus —
 * the ONE place that decides "this chain is closed" also decides "focus
 * goes back here", so nothing downstream (Escape, a backdrop click,
 * `SettingsModal`/`PrSelector`'s own close buttons) needs its own
 * capture-and-restore effect, and none of them can get the timing wrong
 * the way the removed per-component versions did (F1, third review pass).
 */
export const closeActiveModal = (): void =>
  useUi.setState((state) => {
    if (state.activeModal === null) return state;
    focusSurvivingOpener(state.modalOpener, state.modalOpenerFallback);
    return { activeModal: null, modalOpener: null, modalOpenerFallback: null };
  });

/** Toggles the review inbox for the active tab (header button / `i`). */
export const toggleInbox = (): void => {
  useUi.setState((state) => {
    let nextOpen: boolean;
    let nextTab: InspectorTab;
    if (state.inspector.open && state.inspector.tab === "inbox") {
      nextOpen = false;
      nextTab = "convo";
    } else {
      nextOpen = true;
      nextTab = "inbox";
    }
    const nextInspector: InspectorState = { open: nextOpen, tab: nextTab };
    persistGlobal({ inspectorDefault: nextInspector, conversationDefault: nextOpen });
    return {
      inspector: nextInspector,
      conversationOpen: nextOpen && nextTab === "convo",
      inboxOpen: nextOpen && nextTab === "inbox",
      notesPanelOpen: false,
    };
  });
};

/** Moves the inbox cursor to `id` (null collapses the expanded thread). */
export const setInboxCursor = (id: string | null): void => useUi.setState({ inboxCursor: id });

export const setInboxFilter = (inboxFilter: InboxFilter): void => useUi.setState({ inboxFilter });

/** Opens the inline "new note" form on one line, closing any other open form. */
export const openNoteForm = (
  side: Side,
  line: number,
  targetPath?: string,
  panelId?: string,
): void =>
  useUi.setState((state) => {
    let panels = state.panels;
    let path = targetPath ?? state.path;
    let dir = state.dir;

    if (panelId && state.panels.active !== panelId) {
      panels = activatePanel(panels, panelId);
      const panel = panels.panels.find((p) => p.id === panelId);
      if (panel) {
        if (targetPath && panel.dir !== null && panel.path !== targetPath) {
          panels = setLocation(panels, panelId, targetPath, panel.dir);
        }
        path = targetPath ?? panel.path;
        dir = panel.dir;
      }
    } else if (targetPath && state.path !== targetPath) {
      if (state.dir !== null) {
        panels = setActiveLocation(panels, targetPath, state.dir);
        path = targetPath;
      }
    }

    return {
      panels,
      path,
      dir,
      focusLine: `${side}:${line}`,
      noteForm: { side, line },
      composer: null,
    };
  });

export const closeNoteForm = (): void => useUi.setState({ noteForm: null });

/* ------------------------------------------------------------ globals */

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export const toast = (message: string): void => {
  useUi.setState({ toast: message });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => useUi.setState({ toast: null }), 2600);
};

export const setView = (view: ViewMode): void => {
  useUi.setState({ view });
  persistGlobal({ view });
};

export const setHideWhitespace = (hideWhitespace: boolean): void => {
  useUi.setState({ hideWhitespace });
  persistGlobal({ hideWhitespace });
};

export const setWrap = (wrap: boolean): void => {
  useUi.setState({ wrap });
  persistGlobal({ wrap });
};

export const setTreeView = (treeView: boolean): void => {
  useUi.setState({ treeView });
  persistGlobal({ treeView });
};

export const setSidebarOpen = (sidebarOpen: boolean): void => {
  useUi.setState({ sidebarOpen });
  persistGlobal({ sidebarOpen });
  try {
    localStorage.setItem("purr.sidebarOpen", sidebarOpen ? "1" : "0");
  } catch {
    // localStorage might be unavailable
  }
};

export const toggleSidebar = (): void => {
  setSidebarOpen(!useUi.getState().sidebarOpen);
};

export const toggleBlameGutter = (): void => {
  useUi.setState((state) => ({ blameGutterOpen: !state.blameGutterOpen }));
};

export const setHoveredBlameOid = (oid: string | null): void => {
  useUi.setState({ hoveredBlameOid: oid });
};

export const setProgressMode = (progressMode: ProgressMode): void => {
  useUi.setState({ progressMode });
  persistGlobal({ progressMode });
};

/**
 * Clicking a sort option: picking the ALREADY-active mode toggles its direction (asc ↔
 * desc); picking the other mode switches to it in its sensible default direction (path
 * ascending, size descending — see `defaultSortDirection`). Both mode and direction
 * persist.
 */
export const setFileSort = (fileSort: FileSortMode): void => {
  const {
    fileSort: current,
    fileSortDirection: currentDirection,
    groupByDirectory: currentGrouping,
  } = useUi.getState();
  const fileSortDirection: SortDirection =
    current === fileSort
      ? currentDirection === "asc"
        ? "desc"
        : "asc"
      : defaultSortDirection(fileSort);
  const groupByDirectory =
    saved.groupByDirectory !== undefined ? currentGrouping : fileSort !== "size";
  useUi.setState({ fileSort, fileSortDirection, groupByDirectory });
  persistGlobal({ fileSort, fileSortDirection, groupByDirectory });
};

export const setGroupByDirectory = (groupByDirectory: boolean): void => {
  useUi.setState({ groupByDirectory });
  persistGlobal({ groupByDirectory });
};

export const setSearchMode = (searchMode: SearchMode): void => {
  useUi.setState({ searchMode });
  persistGlobal({ searchMode });
};

export const setSearchCtx = (searchCtx: number): void => {
  useUi.setState({ searchCtx });
  persistGlobal({ searchCtx });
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

/** Sets the diff view mode ("rendered" | "raw") for an SVG file. */
export const setSvgMode = (path: string, mode: SvgDiffViewMode): void => {
  useUi.setState((state) => {
    if (state.svgDiffMode[path] === mode) return state;
    return {
      svgDiffMode: {
        ...state.svgDiffMode,
        [path]: mode,
      },
    };
  });
};

/** Toggles the diff view mode between "rendered" and "raw" for an SVG file. */
export const toggleSvgMode = (path: string): void => {
  useUi.setState((state) => {
    const current = state.svgDiffMode[path] ?? "rendered";
    const next: SvgDiffViewMode = current === "rendered" ? "raw" : "rendered";
    return {
      svgDiffMode: {
        ...state.svgDiffMode,
        [path]: next,
      },
    };
  });
};

/* -------------------------------------------------------- persistence wiring
 *
 * ONE subscription, rather than a `persistPr` call in every action that can move
 * the user: scope, file and folder view change from actions.ts, the file pane,
 * the commit rail, folder-section clicks, search and note jumps, and j/k — and
 * every one of them has to be remembered. Watching the resulting state instead
 * catches them all, and cannot drift as actions are added.
 *
 * Only the ACTIVE tab is watched, because only the active tab's snapshot is
 * flattened onto the store; a stashed tab's state cannot change while stashed,
 * and it was persisted while it was active. The split LAYOUT is persisted by
 * PrDock instead — only Dockview knows its geometry.
 */
/** `identities`, pruned to the tabs that are actually open — what gets
 * persisted, so the stored map can never outgrow the strip (design §4.1). */
const identitiesForTabs = (state: UiState): Readonly<Record<string, PrIdentity>> => {
  const out: Record<string, PrIdentity> = {};
  for (const tab of state.tabs) {
    const key = prTabKey(tab);
    const identity = state.identities[key];
    if (identity) out[key] = identity;
  }
  return out;
};

useUi.subscribe((state, previous) => {
  if (state.sidebarOpen !== previous.sidebarOpen) {
    persistGlobal({ sidebarOpen: state.sidebarOpen });
    try {
      localStorage.setItem("purr.sidebarOpen", state.sidebarOpen ? "1" : "0");
    } catch {
      // ignore
    }
  }
  if (
    state.tabs !== previous.tabs ||
    state.pr !== previous.pr ||
    state.identities !== previous.identities
  ) {
    persistSession({
      tabs: state.tabs,
      activeTab: state.pr ? prTabKey(state.pr) : null,
      // Coalesced with the `tabs` write it belongs to: one PUT for the whole
      // strip, however many snapshots changed (§4.1's own reason for living in
      // the session bucket). `persistSession`'s `changedOnly` then drops the
      // key entirely when the map is byte-identical to what is stored.
      tabIdentities: identitiesForTabs(state),
    });
  }
  const { pr } = state;
  if (!pr) return;
  const patch: Partial<PrUiState> = {};
  if (state.scope !== previous.scope) patch.scope = state.scope;
  if (state.path !== previous.path) patch.path = state.path;
  if (state.dir !== previous.dir) patch.dir = state.dir;
  if (state.hideReviewed !== previous.hideReviewed) patch.hideReviewed = state.hideReviewed;
  if (state.inboxFilter !== previous.inboxFilter) patch.inboxFilter = state.inboxFilter;
  if (state.context !== previous.context) patch.context = state.context;
  if (
    state.inspector.open !== previous.inspector?.open ||
    state.inspector.tab !== previous.inspector?.tab
  ) {
    patch.inspector = state.inspector;
  }
  if (state.conversationOpen !== previous.conversationOpen) {
    patch.conversationOpen = state.conversationOpen;
  }
  if (state.locations !== previous.locations) patch.locations = state.locations;
  if (Object.keys(patch).length > 0) persistPr(pr, patch);
});
