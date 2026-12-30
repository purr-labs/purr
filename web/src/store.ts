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
import type {
  AiAskedPlace,
  BlobOutline,
  CommitRefPayload,
  PrIdentity,
  PrLocated,
  PrRefPayload,
  RabbitHoleDirection,
  RabbitHoleFilterMode,
  RabbitHolePlacement,
  RabbitHoleReturnContext,
  SearchMode,
  Side,
} from "@purr/api-types";
import { PROVIDER_CAPABILITY_NAMES } from "@purr/api-types";
import { findUsesQuery } from "@purr/symbols";

import type { LastSeenMark } from "./lib/activity.ts";
import { hasDetails, prReadScope, scopePr, type PrTab, type ReadScope } from "./lib/prRef.ts";
import { FOCUSABLE } from "./lib/focusTrap.ts";
import { mergeIdentity } from "./lib/tabIdentity.ts";
import {
  defaultSortDirection,
  EMPTY_FILE_FILTER,
  fileFilter,
  isFileSortMode,
  isSortDirection,
  type FileFilter,
  type FileSortMode,
  type SortDirection,
} from "./lib/files.ts";
import {
  conversationDraftKey,
  editDraftKey,
  EMPTY_DRAFT_META,
  fileDraftKey,
  flushActiveDrafts,
  composerDraftKey,
  lineDraftKey,
  replyDraftKey,
  type DraftMeta,
  type DraftRevs,
} from "./lib/drafts.ts";
import { isLegacyPrParam, isViewMode, parseHash, type ViewMode } from "./lib/hash.ts";
import type { InboxFilter } from "./lib/inbox.ts";
import { panelLayoutOf } from "./lib/layoutStorage.ts";
import { holdPanes } from "./lib/paneHolds.ts";

import {
  hadPriorGlobalWithoutReleases,
  isImageDiffMode,
  isImageZoomMode,
  isProgressMode,
  isRenderedDiffViewMode,
  isPanelMode,
  type PanelMode,
  persistGlobal,
  persistPr,
  NO_TOGGLES,
  persistSession,
  readBootWhitespaceMode,
  readGlobal,
  readPr,
  readSession,
  type ImageDiffMode,
  type ImageZoomMode,
  type InspectorState,
  type InspectorTab,
  type PrUiState,
  type ProgressMode,
  type RenderedDiffViewMode,
  type SearchToggles,
} from "./lib/uiState.ts";
import {
  mergeSeenReleaseIds,
  RELEASES,
  resolveInitialSeenReleaseIds,
  type DiscoveryHintId,
  type HelpTab,
} from "./lib/discovery.ts";
import type { ShortcutGateSnapshot } from "./lib/shortcuts.ts";
import {
  tourBaselineOf,
  tourRecordOf,
  tourStepsOf,
  type TourProgress,
  type TourStepId,
} from "./lib/demoTour.ts";
import { EMPTY_ASK, type AskState } from "./lib/askDrafts.ts";
import { extendSelection, startSelection, type LineSelection } from "./lib/lineSelection.ts";
import type { SideRevs } from "./lib/rowRevs.ts";
import type { EditSource, SameEditOffer, SameEdits } from "./lib/sameEdits.ts";
import { groupTabs, type TabGroupColor, type TabGroupRecord } from "./lib/tabGroups.ts";
import { applyBranchRules, makeContiguous, type ServerOf } from "./lib/branchGroups.ts";
import { severalHosts } from "./lib/hostRevisions.ts";
import { applyTitleRules } from "./lib/titleGroups.ts";
import {
  activatePanel,
  activePanelDir,
  activePanelPath,
  activePanelStopRef,
  isSameStopRef,
  leaveStops,
  cleanPanelMemory,
  closePanel,
  copyPanelScrollMemory,
  initialLayout,
  openBlobSplit,
  nextCommitBlobPanel,
  pushPanelBlobVisit,
  stepPanelBlobVisit,
  type BlobVisit,
  type PanelState,
  openSplit,
  panelAnchors,
  setActiveLocation,
  setActivePath,
  setSection,
  type PanelLayout,
  type StopRef,
} from "./lib/panels.ts";
import { prune, type ScopeLocation } from "./lib/scopeMemory.ts";
import {
  pruneCollapseOverrides,
  type CollapseOverrides,
  type CommentsMode,
} from "./lib/threadCollapse.ts";
import {
  dropSearches,
  includeOf,
  searchFromView,
  searchTabKey,
  selectSearch,
  selectSearchMode,
  selectSearchOpen,
  selectSearchToggles,
  type SearchTab,
  type SearchTabs,
} from "./lib/searchTabs.ts";
import { TOOLTIP_TRIGGER_ATTR } from "./lib/tooltipNesting.ts";
import { nextSymbolFoldState, nextSymbolViewState } from "./lib/symbolExpand.ts";
import { EMPTY_VISITS, type Place, type VisitList } from "./lib/visitList.ts";
import {
  freshWalk,
  NOT_ASKED,
  type WalkAsk,
  type WalkBeside,
  type WalkOffer,
  type WalkSeen,
  type WalkState,
} from "./lib/walkState.ts";
import type { KnownEnd } from "./lib/walkKnown.ts";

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
  /** Present for a multi-line comment: the range starts here (< line on same side, or on startSide). */
  startLine?: number;
  /** Present for a cross-side multi-line comment (e.g. LEFT -> RIGHT on an edited unified markdown row). */
  startSide?: Side;
  /** Present for a cross-side LEFT -> RIGHT comment: the first selected RIGHT line for RIGHT-only fallback. */
  rightStartLine?: number;
  /** Present when the LEFT part of such a range has more lines than `startLine`: the last one. */
  leftEndLine?: number;
  /**
   * The revs of the rows the composer was opened on (`DiffResponse.revs`),
   * recorded when it first renders: its line is numbered in those rows'
   * blobs, and a push that refetches them while the draft is open must not
   * renumber it. The comment's anchor is resolved from these.
   */
  revs?: DraftRevs;
  /**
   * The versions its lines were selected in, when they were: a push may lie in between. Null when
   * those are not known, or not one: which lines the reader meant cannot be told then.
   */
  selectedRevs?: SideRevs | null;
  /**
   * Optional canonical draft key when resuming a blob-mapped draft in a scope
   * whose mapped coordinates differ from the original authoring anchor.
   */
  draftKey?: string;
  /**
   * Optional panel id when opened on a secondary surface (e.g. `"rabbit-hole"`).
   */
  panelId?: string;
}

/** The lines a comment box is about, as a question to AI names them; null when it cannot. */
export const placeOfComposer = (target: ComposerTarget): AiAskedPlace | null => {
  const { path, side, line, startLine = line, startSide = side } = target;
  if (target.selectedRevs === null) return null;
  const revs = target.selectedRevs ?? target.revs;
  const isBoth = startSide === "LEFT" && side === "RIGHT";
  const first = isBoth ? (target.rightStartLine ?? line) : startLine;
  const range = { from: Math.min(first, line), to: Math.max(first, line) };
  return {
    path: path ?? "",
    ...(isBoth ? { left: { from: startLine, to: target.leftEndLine ?? startLine } } : {}),
    ...(side === "LEFT" ? { left: range } : { right: range }),
    ...(revs ? { revs: { left: revs.left, right: revs.right } } : {}),
  };
};

/** Text typed in a note form: its label and its details (a comment has no label). */
export interface UnfinishedNote {
  readonly name: string;
  readonly body: string;
}

/** A row by what it reads, not by its revision. */
export interface UnfinishedPlace {
  readonly path: string;
  readonly side: Side;
  readonly line: number;
  /** The file's blob, or `commit:<sha>` where it is unknown. */
  readonly content: string;
}

/** The line an inline "new note" form is open on — single-line, unlike comments. */
export interface NoteFormTarget {
  side: Side;
  line: number;
  /** The file it was opened in: the one its note is saved on, whatever is open by then. */
  path: string | null;
  panelId?: string;
  /**
   * What its row reads (`UnfinishedPlace.content`), recorded when it first renders: a push that
   * refetches the file while the form is open changes neither its text nor the row the text is
   * kept for.
   */
  content?: string;
  /** It was asked for before its rows had loaded: it shows once the rows read `content`. */
  awaitsRows?: boolean;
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

export type { InspectorState, InspectorTab, TabGroupColor, TabGroupRecord };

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
  filter: FileFilter;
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
   * Persisted per PR alongside `draftMeta` (`lib/uiState.ts` `PrUiState`):
   * `draftMeta` carries the authoring scope and git blob revisions so line
   * drafts map across commits, renames, and pushes via `placeAnchor` instead of
   * guessing raw line numbers.
   */
  drafts: Readonly<Record<string, string>>;
  /** Companion blob/scope metadata keyed identically to `drafts`. */
  draftMeta: Readonly<Record<string, DraftMeta>>;
  /**
   * Text typed in a note form, or in the trace's comment on a changed ancestor, and neither
   * saved nor dismissed, by `unfinishedNoteKey`. For this run only, not persisted.
   */
  unfinishedNotes: Readonly<Record<string, UnfinishedNote>>;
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
  /**
   * The thread whose inbox reply composer is open — only ever the cursor
   * thread, since moving the cursor closes it. The inbox's twin of `replyTo`.
   */
  inboxReplyTo: string | null;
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
  /** Collapse-all state of this PR's threads; persisted per PR (`lib/threadCollapse.ts`). */
  commentsMode: CommentsMode;
  /** Per-thread collapse choices by thread id; persisted per PR. */
  collapsedThreads: CollapseOverrides;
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
   * Per-file symbol expansion and fold state (§3). Session UI state per tab.
   */
  symbolView: Readonly<Record<string, SymbolFileViewState>>;
  /**
   * What the reader opened of other stops' lines in a stop of a walkthrough: the folds
   * (`DiffHunk.elsewhere`) by the file and stop they are in (`foldsKey` in lib/walkPart.ts).
   */
  openedFolds: Readonly<Record<string, readonly string[]>>;
  /** Where the reader is in the walkthrough of each scope. Session only: marks keep what is done. */
  walks: Readonly<Record<string, WalkState>>;
  /** What they did about having one written, by scope. Session only: the server has the rest. */
  walkAsks: Readonly<Record<string, WalkAsk>>;
  /** How walkthroughs of any scope ended that the reader knows of (`closeNotice`). */
  walkKnown: readonly KnownEnd[];
  /** What each panel on a stop has on screen, noted at rest and only for a picture that says it. */
  walkSeen: Readonly<Record<string, WalkSeen>>;
  /** The pictures each panel on a stop offers for the step it is at. */
  walkOffers: Readonly<Record<string, WalkOffer>>;
  /** What of a walkthrough is shown over a panel's page; null for nothing. */
  walkBeside: WalkBeside | null;
  /** Back/Forward history of navigation jumps (lib/visitList.ts). Per tab, session only. */
  visits: VisitList;
  /**
   * The last target review navigation landed on (`n`/`p`), so the next press
   * steps past it even when it has no focusable row (a file target). A gesture
   * or click clears it; a stashed tab drops it, like `flashLine`.
   */
  navCursor: NavCursor | null;
}

export type { ImageDiffMode, ImageZoomMode, RenderedDiffViewMode };

export interface SymbolFileViewState {
  /** The RIGHT blob (`newOutline.blob`) these symbol IDs belong to (B2). */
  readonly blob?: string | null;
  /** Expanded RIGHT symbol IDs (`${startLine}:${kind}:${name}`). */
  readonly expanded: readonly string[];
  /** Unfolded RIGHT member symbol IDs (`${startLine}:${kind}:${name}`). */
  readonly unfolded: readonly string[];
}

/** Where review navigation last landed (see `PrSnapshot.navCursor`). */
export interface NavCursor {
  scope: string;
  panelId: string;
  path: string;
  target: { kind: "line"; key: string } | { kind: "file" };
}

/**
 * A request, owned by one navigation command (`token`), to reveal a file in a
 * panel: expand its Folder View section, and for `file-start` scroll its start
 * into view. The pane or section that carries it out acknowledges it.
 */
export interface RevealRequest {
  prTab: string;
  panelId: string;
  path: string;
  /**
   * `expand`: only open a collapsed section (a restore positions the pane itself).
   * `thread`: land on `thread`'s row once the pane has placed it; the pane turns
   * it into a `line` or `file-start` request (`resolveThreadReveal`).
   */
  scroll: "line" | "file-start" | "expand" | "thread";
  /** A line landing's row key (`SIDE:n`): what the pane must show to answer it. */
  target?: string;
  /** A thread landing's review thread id. */
  thread?: string;
  /** The command that owns it. */
  token: object;
  /** The request a pane or section answers (`ackRequest`). */
  id: object;
}

/** Keeps the chunk holding `key` mounted while a restore needs it (spec §3.7). */
export interface RestorePin {
  prTab: string;
  panelId: string;
  path: string;
  key: string;
  /** The command that owns it. */
  token: object;
  /** The request a pane or section answers (`ackRequest`). */
  id: object;
}

/** A Back/Forward restore of a reading position, for the pane showing it (spec §3.7). */
export interface RestoreIntent {
  prTab: string;
  panelId: string;
  place: Extract<Place, { kind: "anchored" }>;
  /** The command that owns it. */
  token: object;
  /** The request a pane or section answers (`ackRequest`). */
  id: object;
}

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
    filter: EMPTY_FILE_FILTER,
    hideReviewed: false,
    focusLine: null,
    context: 3,
    contextOverride: null,
    composer: null,
    fileComposerPath: null,
    replyTo: null,
    drafts: {},
    draftMeta: EMPTY_DRAFT_META,
    unfinishedNotes: {},
    lineSelection: null,
    noteForm: null,
    flashLine: null,
    drawerOpen: false,
    inspector,
    conversationOpen: inspector.open,
    inboxOpen: inspector.open && inspector.tab === "inbox",
    inboxCursor: null,
    inboxReplyTo: null,
    inboxFilter: "unresolved",
    commentsMode: "open",
    collapsedThreads: {},
    blamePanelOpen: false,
    blameTarget: null,
    blameGutterOpen: false,
    hoveredBlameOid: null,
    booted: false,
    collapsedDirs: new Set(),
    loadedLargeDiffs: new Set(),
    symbolView: {},
    openedFolds: {},
    walks: {},
    walkAsks: {},
    walkKnown: [],
    walkSeen: {},
    walkOffers: {},
    walkBeside: null,
    visits: EMPTY_VISITS,
    navCursor: null,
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
  draftMeta: state.draftMeta,
  unfinishedNotes: state.unfinishedNotes,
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
  inboxReplyTo: state.inboxReplyTo,
  inboxFilter: state.inboxFilter,
  commentsMode: state.commentsMode,
  collapsedThreads: state.collapsedThreads,
  blamePanelOpen: state.blamePanelOpen,
  blameTarget: state.blameTarget,
  blameGutterOpen: state.blameGutterOpen,
  hoveredBlameOid: null,
  booted: state.booted,
  collapsedDirs: state.collapsedDirs,
  loadedLargeDiffs: state.loadedLargeDiffs,
  symbolView: state.symbolView,
  openedFolds: state.openedFolds,
  walks: state.walks,
  walkAsks: state.walkAsks,
  walkKnown: state.walkKnown,
  // Of the page as it stood, which is drawn anew.
  walkSeen: {},
  walkOffers: {},
  walkBeside: null,
  visits: state.visits,
  // Not the live cursor: it names a place in this tab's panes as they stood,
  // and the next press after a return starts from the reader's own place.
  navCursor: null,
});

/**
 * What has become of the PR purr was started on (`purr <pr>`):
 * - `wanted`: it opens as soon as it can.
 * - `late`: the window was shown before anyone could say what it is. It stays closed, unless it
 *   turns out to have been waiting for a sign-in or for a server that could not start.
 * - `done`: it was opened or refused, there was none, or the reader went somewhere themselves.
 */
export type LaunchTarget = "wanted" | "late" | "done";

/** The three modal overlays `UiState.activeModal` can name — see its own doc. */
export type ModalKind = "selector" | "settings" | "help";

export interface LightboxImage {
  url?: string;
  /** Pre-sanitized SVG markup for inline vector previews (e.g. Mermaid diagrams). */
  svgHtml?: string;
  alt?: string;
  title?: string;
}

/** What the review drawer opens on: an unsent draft's row, by its key, or the overall comment. */
export type DrawerTarget = { draft: string } | "review-body";

/** A toast's optional button: its label and what choosing it does. */
export interface ToastAction {
  label: string;
  run: () => void;
  key?: string;
}

/** The toast on screen. */
export interface ToastState {
  message: string;
  action?: ToastAction;
}

/**
 * A commit tab: what it shows, and the tab's own id. Stepping Earlier or
 * Later changes what a tab shows, so a tab is its id, never the commit it
 * happens to show. Client state only: no route ever sees it.
 */
/** What a moved-code comparison dialog shows: from `change`'s review, or commit tab `commit`. */
export interface MoveComparisonShown {
  readonly change: string;
  readonly commit: string | null;
}

export type CommitTab = CommitRefPayload & {
  tab: string;
  /**
   * Read scope the commit tab was opened from: the origin PR, carrying the ref fields the client
   * holds for it (`needsAccount` etc.), or explicit global.
   */
  scope?: ReadScope;
  /** Pinned snapshot sidebar open inside this commit tab, isolated from PR panels. */
  blob?: PanelState;
  /** Which surface was active when leaving this commit tab. */
  activeSurface?: "diff" | "blob";
};

export interface FindCurrent {
  section: string;
  side: Side;
  line: number;
  start: number;
}

/** Find's row projection, written only by the panel's find controller. */
export interface FindPanelState {
  open: boolean;
  query: string;
  current: FindCurrent | null;
}

export type CellIdentity =
  | {
      readonly kind: "diff";
      readonly pane: string;
      readonly path: string;
      readonly side: Side;
      readonly line: number | null;
    }
  | {
      readonly kind: "blob";
      readonly panelId: string;
      readonly path: string;
      readonly rev: string;
      readonly line: number;
    };

export type OccurrenceAt = CellIdentity & {
  readonly line: number;
  readonly textLength: number;
  readonly anchorOffset: number;
  readonly focusOffset: number;
};

/** Settled code-selection occurrence highlight state. */
export interface OccurrenceState {
  readonly term: string;
  readonly wholeWord: boolean;
  readonly slotKey: string;
  readonly at: OccurrenceAt | null;
}

/** Window-local snapshot notice and an in-flight Refresh's held notices. */
export interface SnapshotUiRecord {
  notice?: { pinned?: string };
  hadSession?: boolean;
  refresh?: {
    token: unknown;
    held: readonly (
      | { kind: "event"; snapshotId: string }
      | { kind: "conflict"; requested?: string }
    )[];
  };
}

/** What the Artifacts tab was asked to open. */
export interface ArtifactsOpenRequest {
  readonly locator: string;
  readonly key: string;
  readonly fingerprint?: string;
}

export interface UiState extends PrSnapshot {
  /** Ephemeral snapshot notices and in-progress Refresh holds per PR key. */
  snapshotUi: Readonly<Record<string, SnapshotUiRecord>>;
  /** Per-panel find state, keyed by panel id ("main" when none). */
  find: Record<string, FindPanelState>;
  /** Settled selection occurrence highlight across code panes, or null when inactive. */
  occurrence: OccurrenceState | null;
  /** The open PR — the app's top-level route key. Null shows the landing. */
  pr: PrTab | null;
  /** Image currently displayed in the in-app lightbox modal, or null when closed. */
  lightboxImage: LightboxImage | null;
  /** Every open PR tab, in strip order. `pr` is always one of these (or null). */
  tabs: readonly PrTab[];
  /** Custom PR tab groups. */
  tabGroups: readonly TabGroupRecord[];
  /** Branch names dismissed from auto-grouping by headRefName. */
  dismissedBranches: readonly string[];
  /** PR titles dismissed from auto-grouping by PR title. */
  dismissedTitles: readonly string[];
  /** Stack group keys that are collapsed in the session strip. */
  collapsedStackKeys: readonly string[];
  /** Global preference: whether to auto-group PRs sharing a branch. */
  autoGroupByBranch: boolean;
  /** Global preference: whether to auto-group PRs sharing a PR title. */
  autoGroupByTitle: boolean;
  /** The commit tab currently shown in Commit mode, or null when viewing a PR. */
  activeCommit: CommitTab | null;
  /** Open commit inspection tabs. */
  commitTabs: readonly CommitTab[];
  /** Side blob panel opened inside CommitViewer ("File after", unchanged definition/search hit). */
  commitBlobPanelId: string | null;
  /** Which pane inside CommitViewer currently holds keyboard focus for Find / F12. */
  commitActiveSurface: "diff" | "blob";
  /**
   * Transient target for "Return to review" in Browse mode. Remembers the last
   * foreground review session visited in memory. Cleared when that PR is closed
   * or when the last PR is closed, and never set on background-open or reorder.
   */
  lastReviewRef: PrTab | null;
  /**
   * Whether the top-level route is final. False only during boot, and only when
   * an active tab was RESTORED from the saved session: `purr <pr>` outranks it,
   * and that answer arrives asynchronously from `GET /api/launch`. Until then `pr`
   * is provisional, so no PR-scoped query may fire against it — see
   * `useRoutedPr` in queries.ts.
   */
  routeSettled: boolean;
  /**
   * What `usePrRoute` does with the launch. Whatever takes the reader to a PR, a commit or the
   * landing makes it `done`, in the same update; a tab purr closes itself (`dropTab`) does not.
   */
  launchTarget: LaunchTarget;
  /**
   * The boot location hash whose legacy `owner/repo/number` link the server is reading
   * (`routeToHash` in App.tsx), null when none is: until it is answered, nothing else routes
   * (the launch, a restored tab, the hash's own sync).
   */
  pendingLink: string | null;
  /** Inactive tabs' UI state, keyed by locator. */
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
  /** Transient initial query for `PrSelector` when opened as Command Palette (`"> "`). */
  selectorInitialQuery: string;
  /** Whether the `PrSelector` dialog is currently in Command Mode (`⇧⌘P` / `>`). */
  selectorCommandMode: boolean;
  /** Transient initial tab for `Help` when opened via `openHelpTab`. */
  helpInitialTab: HelpTab | null;
  /** Review navigation's pending reveal, restore pin and restore (see their types). */
  revealRequest: RevealRequest | null;
  restorePin: RestorePin | null;
  restoreIntent: RestoreIntent | null;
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
  /** Set by "Show" on a failed conversation comment; consumed and cleared on focus. */
  conversationReplyFocusRequest: boolean;
  /**
   * The artifact a Conversation card row asked the Artifacts tab to open, with the PR it was asked
   * on (a panel for another PR ignores and clears it); the tab consumes it once its list answers,
   * then clears it. A search result names the version that matched by its `fingerprint`; where in it
   * is `artifactFind`'s to hold (lib/artifactFind.ts).
   */
  artifactsOpenRequest: ArtifactsOpenRequest | null;
  /** What the review drawer was opened on, until it closes; null opens it at its top. */
  drawerTarget: DrawerTarget | null;
  /** The Notes panel — global like the PR selector, not per-tab UI state. */
  notesPanelOpen: boolean;
  /** Each tab's search, by `searchTabKey`; a tab has none before its first open. Session-only. */
  searches: SearchTabs;
  /** Bumped by each request to open search, so an open panel takes focus; switching tabs doesn't. */
  searchFocusNonce: number;
  /**
   * What each tab asks AI, by locator and then by the account the tab is read as ("" without
   * one), whose questions another account does not see. Session-only: it goes with the tab.
   */
  asks: Readonly<Record<string, Readonly<Record<string, AskState>>>>;
  /** Whether the sessions dropdown is open — transient, global like the PR selector. */
  sessionsMenuOpen: boolean;
  /**
   * The PR (its `prKey`) whose identity chip menu is open, or null —
   * transient like `sessionsMenuOpen`. In the store so the palette's "Switch
   * this tab's identity…" opens it without reaching into the DOM.
   */
  identityMenuOpenFor: string | null;
  /** The changed-since-review panel (spec §7.3): open for one PR, showing every entry or `only` those head paths', or null. */
  sinceNotice: {
    prKey: string;
    only: readonly string[] | null;
    from?: SinceNoticeStop;
  } | null;
  /** The newest mark whose edit other places may have too, and the places on offer (`SameEditOffer`). */
  sameEdits: SameEdits;
  /**
   * The first write's source confirmation (spec §13), or null: every write
   * refused with 409 `account-unconfirmed` awaits this ONE promise, and the
   * dialog that settles it renders while it is set. A custom mechanism
   * (AGENTS.md §7): see `awaitIdentityConfirmation` for why.
   */
  pendingConfirmation: PendingConfirmation | null;
  /**
   * The identity question for one PR's writes (spec §8.2), or null: every
   * write of that PR refused with 409 `identity-unanswered` awaits this ONE
   * promise, and the question that settles it renders while it is set. The
   * same mechanism as `pendingConfirmation`, for the same reason.
   */
  pendingIdentityQuestion: PendingIdentityQuestion | null;
  /** The search panel's last picked mode; persisted (see `setSearchMode`), queries are not. */
  searchMode: PanelMode;
  /** The `context` mode's adjacent-lines count; persisted (see `setSearchCtx`). */
  searchCtx: number;
  /** Search's remembered options; a prefilled tab may override them (`toggleOverride`). */
  searchToggles: SearchToggles;
  toast: ToastState | null;
  /** Whether to show CI annotations directly in the diff; persisted, default true. */
  showCiAnnotations: boolean;
  /** Whether an HTML artifact opens in Preview, running its scripts; persisted globally, default false. */
  artifactPreviewByDefault: boolean;
  /** Whether to show dependency insights in the diff; persisted, default true. */
  showDependencyInsights: boolean;
  /** Rendered vs raw diff mode for Markdown files; persisted, applies globally. */
  markdownDiffMode: RenderedDiffViewMode;
  /** Rendered vs raw diff mode for SVG files; persisted, applies globally. */
  svgDiffMode: RenderedDiffViewMode;
  /** Rendered vs raw diff mode for standalone Mermaid (.mmd/.mermaid) files; persisted, applies globally. */
  mermaidDiffMode: RenderedDiffViewMode;
  /** Image diff comparison mode ("2-up" | "swipe" | "onion-skin"); persisted, applies globally. */
  imageDiffMode: ImageDiffMode;
  /** Image diff zoom level ("fit" | "1x" | "2x" | "4x" | "8x"); persisted, applies globally. */
  imageZoom: ImageZoomMode;
  /** Whether the bottom context keybar is visible; persisted globally, default true. */
  showKeybar: boolean;
  showWalkPicture: boolean;
  /** How high the bar of a walkthrough is, in px; 0 while there is none. Never persisted. */
  guideBarHeight: number;
  /** Whether contextual workflow hints and the first-run Guide pill are visible; persisted globally, default true. */
  showDiscoveryHints: boolean;
  /** Feature discovery hints the user has explicitly dismissed; persisted globally. */
  dismissedHints: readonly DiscoveryHintId[];
  /** True once the user has opened or dismissed the Guide; persisted globally. */
  guideSeen: boolean;
  /** Seen What's New release IDs (`null` before first-boot baseline seed); persisted globally. */
  seenReleaseIds: readonly string[] | null;
  /** The demo tour's steps the user has done, per demo scenario (`tourStepsOf`); persisted globally. */
  tourSteps: TourProgress;
  /** Whether the landing's offer of the demo was dismissed; persisted globally. */
  tourOfferDismissed: boolean;
  /**
   * Tour changes opened by a ref this window learned, until their session first answers
   * (`useTourFollow`): one refused as replaced since is followed to the change of the same demo
   * scenario offered now.
   */
  tourFollowed: readonly TourFollow[];
  /** Hides whitespace-only diff changes (derived server-side from the shown diff); persisted, applies globally. */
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
   * The tab indicator's per-tab watermark, keyed by locator — see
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
   * keyed by locator. Restored from `SessionUiState.tabIdentities` at boot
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
  /**
   * The identity id each PR's tab is served as, from its acting answer, keyed
   * by locator — what a restored tab names on its first acting request
   * (`SessionUiState.tabActing`). Written only by `adoptActing`
   * (`queries/acting.ts`) through `setTabActing`, and dropped when its tab
   * closes (which also removes the PR's acting answer). Kept for a PR with
   * no tab too (an inbox action reads its acting answer, and a tab opened
   * while that answer is still cached reuses it without re-adopting it);
   * only open tabs' entries are persisted, by the session subscription at
   * the bottom of this file.
   */
  tabActing: Readonly<Record<string, string>>;
  /**
   * One-shot row identities (`BrowsePrRow.via`, relayed unchanged) from the dashboard row that
   * opened each PR's tab (spec §8.1 step 3), keyed by locator. In memory
   * only — never persisted — and cleared only when `adoptActing` adopts an
   * answer or `closeTab` closes the tab, so `actingQuery` retries keep it.
   */
  tabRouteVia: Readonly<Record<string, readonly string[]>>;
  rabbitHole: RabbitHoleSeed | null;
  /**
   * What the open moved-code comparison dialog compares, or null: the change whose diff it came
   * from, and the commit tab it was opened over (`activeCommit`'s oid), else null for the change's
   * own review. Set by the dialog itself while it is shown (`showMoveComparison`).
   */
  moveComparisonOpen: MoveComparisonShown | null;
  rabbitHoleHistory: readonly RabbitHoleSeed[];
  rabbitHolePlacement: RabbitHolePlacement;
  /** Height in pixels of the docked search panel. */
  searchDockHeight: number;
  rabbitHoleDockHeight: number;
  rabbitHolePeekWidth: number;
  rabbitHolePeekHeight: number;
  rabbitHoleDirection: RabbitHoleDirection;
  rabbitHoleFilter: RabbitHoleFilterMode;
}

export interface RabbitHoleAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right?: number;
}

export interface RabbitHoleSeed {
  commit: string;
  scope: string;
  path: string;
  line: number;
  column: number;
  side?: Side;
  surface: "diff" | "blob" | "commit";
  /** The repository the token was read in (`owner/name`), when the surface names one. */
  repoPath?: string;
  diffOid?: string;
  parent?: string;
  symbolHint?: string;
  paramIndex?: number;
  memberName?: string;
  elementCarrier?: boolean;
  transferLabel?: string;
  returnTo?: RabbitHoleReturnContext;
  returnStack?: RabbitHoleReturnContext[];
  anchorRect?: RabbitHoleAnchorRect | null;
}

/* ------------------------------------------------------- persisted defaults
 *
 * `lib/uiState.ts` has already fetched the whole store by the time this module
 * is evaluated (main.tsx awaits it before importing the app), so these reads are
 * synchronous and the first paint is the RESTORED state — never defaults that
 * snap a frame later.
 */

const saved = readGlobal();

const hashLocation = parseHash(typeof location !== "undefined" ? location.hash : "");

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

const initialMarkdownDiffMode = (): RenderedDiffViewMode => {
  const mode = readGlobal().markdownDiffMode;
  return mode && isRenderedDiffViewMode(mode) ? mode : "rendered";
};

const initialSvgDiffMode = (): RenderedDiffViewMode => {
  const mode = readGlobal().svgDiffMode;
  return mode && isRenderedDiffViewMode(mode) ? mode : "rendered";
};

const initialMermaidDiffMode = (): RenderedDiffViewMode => {
  const mode = readGlobal().mermaidDiffMode;
  return mode && isRenderedDiffViewMode(mode) ? mode : "rendered";
};

const initialImageDiffMode = (): ImageDiffMode => {
  const mode = readGlobal().imageDiffMode;
  return mode && isImageDiffMode(mode) ? mode : "2-up";
};

const initialImageZoom = (): ImageZoomMode => {
  const zoom = readGlobal().imageZoom;
  return zoom && isImageZoomMode(zoom) ? zoom : "fit";
};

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

const initialSearchMode = (): PanelMode =>
  saved.searchMode && isPanelMode(saved.searchMode) ? saved.searchMode : "diff";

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
    ...(state.commentsMode !== undefined ? { commentsMode: state.commentsMode } : {}),
    ...(state.collapsedThreads !== undefined ? { collapsedThreads: state.collapsedThreads } : {}),
    ...(state.walkKnown !== undefined ? { walkKnown: state.walkKnown } : {}),
    ...(state.drafts !== undefined ? { drafts: state.drafts } : {}),
    ...(state.draftMeta !== undefined ? { draftMeta: state.draftMeta } : {}),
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
 * active tab: the restored tab that is that PR, or else a tab opened by the
 * link's locator at once, which loads like any tab whose session builds. A
 * legacy `owner/repo/number` link is the one the server reads first
 * (`unresolvedLinkedPr`), opened once it answers; otherwise the saved active
 * tab is restored. `purr <pr>`'s pre-opened PR is NOT known
 * yet (it arrives from `GET /api/launch`) — see `restoredActiveTab` below.
 */

// The strip is THIS instance's own (see `SessionUiState`), so two purr windows
// running at once no longer overwrite each other's tabs.
const savedSession = readSession();
const savedTabs = savedSession.tabs ?? [];

/**
 * The URL's `pr` as a tab: the restored tab that is that PR, or a tab by the link's locator
 * alone, whose details arrive with its session. Null for no link, or a legacy one.
 */
const linkedPr: PrTab | null =
  hashLocation.pr === null
    ? null
    : (savedTabs.find((tab) => tab.locator === hashLocation.pr) ??
      (isLegacyPrParam(hashLocation.pr) ? null : { locator: hashLocation.pr }));

/**
 * The URL's `pr` when it is a legacy `owner/repo/number` no restored tab is: text the server
 * reads (`routeToHash` in App.tsx), which then opens it.
 */
export const unresolvedLinkedPr: string | null =
  hashLocation.pr !== null && linkedPr === null ? hashLocation.pr : null;

const initialTabs: readonly PrTab[] =
  linkedPr !== null && !savedTabs.some((tab) => tab.locator === linkedPr.locator)
    ? [...savedTabs, linkedPr]
    : savedTabs;

/** The saved active tab, but only if it is still one of the restored tabs. */
const savedActive =
  initialTabs.find(
    (tab) => savedSession.activeTab != null && tab.locator === savedSession.activeTab,
  ) ?? null;

const initialPr: PrTab | null = linkedPr ?? (unresolvedLinkedPr === null ? savedActive : null);

/**
 * True when the tab active at boot came from the RESTORED session rather than
 * from a deep link. `launchTarget` keys off this: an explicit `#pr=`
 * is the user's own destination and settles the route outright, whereas a
 * restored tab must still yield to `purr <pr>`'s pre-opened PR — which becomes
 * active while every other restored tab stays open.
 */
export const restoredActiveTab: boolean = hashLocation.pr === null && savedActive !== null;

const initialSnapshot: PrSnapshot = initialPr
  ? snapshotForNewTab(initialPr.locator)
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
    const key = tab.locator;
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
    const key = tab.locator;
    const identity = savedIdentities[key];
    if (identity) result[key] = identity;
  }
  return result;
};

/**
 * Every restored tab's remembered identity, off the session bucket. An old
 * ui-state file (no `tabActing`) restores none: each tab binds to the default
 * identity, as before tabs had identities.
 */
const initialTabActing = (): Readonly<Record<string, string>> => {
  const savedActing = savedSession.tabActing;
  if (!savedActing) return {};
  const result: Record<string, string> = {};
  for (const tab of initialTabs) {
    const key = tab.locator;
    const identityKey = savedActing[key];
    if (identityKey !== undefined) result[key] = identityKey;
  }
  return result;
};

export const useUi = create<UiState>(() => ({
  snapshotUi: {},
  pr: initialPr,
  lightboxImage: null,
  tabs: initialTabs,
  activeCommit: null,
  commitTabs: [],
  commitBlobPanelId: null,
  commitActiveSurface: "diff",
  lastReviewRef: initialPr,
  // A restored active tab is PROVISIONAL until `GET /api/launch` says whether
  // `purr <pr>` named a different PR (see `usePrRoute`). Every PR-scoped query
  // waits for this, or the restored tab's session — and its cold clone, a
  // synchronous git call on the server — would start for a PR the CLI is about
  // to override.
  routeSettled: !restoredActiveTab && unresolvedLinkedPr === null,
  // A `#pr=` link is the reader's own destination.
  launchTarget:
    unresolvedLinkedPr !== null || (initialPr !== null && !restoredActiveTab) ? "done" : "wanted",
  // A boot link no restored tab is: read from the first render on, until the server answers.
  pendingLink: unresolvedLinkedPr === null ? null : location.hash,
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
  selectorInitialQuery: "",
  selectorCommandMode: false,
  helpInitialTab: null,
  revealRequest: null,
  restorePin: null,
  restoreIntent: null,
  modalOpener: null,
  modalOpenerFallback: null,
  conversationFocusNonce: 0,
  conversationReplyFocusRequest: false,
  artifactsOpenRequest: null,
  drawerTarget: null,
  notesPanelOpen: false,
  searches: {},
  asks: {},
  searchFocusNonce: 0,
  find: {},
  occurrence: null,
  sessionsMenuOpen: false,
  identityMenuOpenFor: null,
  sinceNotice: null,
  sameEdits: { newest: null, offer: null },
  pendingConfirmation: null,
  pendingIdentityQuestion: null,
  searchMode: initialSearchMode(),
  searchCtx: initialSearchCtx(),
  searchToggles: saved.searchToggles ?? NO_TOGGLES,
  toast: null,
  showCiAnnotations: readGlobal().showCiAnnotations ?? true,
  artifactPreviewByDefault: saved.artifactPreviewByDefault ?? false,
  showDependencyInsights: readGlobal().showDependencyInsights ?? true,
  markdownDiffMode: initialMarkdownDiffMode(),
  svgDiffMode: initialSvgDiffMode(),
  mermaidDiffMode: initialMermaidDiffMode(),
  imageDiffMode: initialImageDiffMode(),
  imageZoom: initialImageZoom(),
  showKeybar: saved.showKeybar ?? true,
  showWalkPicture: saved.showWalkPicture ?? true,
  guideBarHeight: 0,
  showDiscoveryHints: saved.showDiscoveryHints ?? true,
  dismissedHints: saved.dismissedHints ?? [],
  guideSeen: saved.guideSeen ?? false,
  seenReleaseIds: saved.seenReleaseIds ?? null,
  tourSteps: saved.tourSteps ?? {},
  tourOfferDismissed: saved.tourOfferDismissed ?? false,
  tourFollowed: [],
  hideWhitespace: readBootWhitespaceMode() === "hidden",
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
  tabActing: initialTabActing(),
  tabRouteVia: {},
  tabGroups: readSession().tabGroups ?? [],
  dismissedBranches: readSession().dismissedBranches ?? [],
  dismissedTitles: readSession().dismissedTitles ?? [],
  collapsedStackKeys: readSession().collapsedStackKeys ?? [],
  autoGroupByBranch: readGlobal().autoGroupByBranch ?? true,
  autoGroupByTitle: readGlobal().autoGroupByTitle ?? true,
  rabbitHole: null,
  moveComparisonOpen: null,
  rabbitHoleHistory: [],
  rabbitHolePlacement: saved.rabbitHolePlacement ?? "dock",
  rabbitHoleDockHeight: saved.rabbitHoleDockHeight ?? 280,
  searchDockHeight: saved.searchDockHeight ?? 360,
  rabbitHolePeekWidth: saved.rabbitHolePeekWidth ?? 820,
  rabbitHolePeekHeight: saved.rabbitHolePeekHeight ?? 440,
  rabbitHoleDirection: "down",
  rabbitHoleFilter: "all",
}));

/* ------------------------------------------------------------ PR tabs */

const sameKey = (a: PrLocated, b: PrLocated): boolean => a.locator === b.locator;

/**
 * The `identities` half of an `openTab`/`openTabBackground` patch: the same
 * newest-wins merge `upsertTabIdentity` does, applied INSIDE the one `setState`
 * that adds the tab — a separate call would either fire before the tab exists
 * (and be ignored by the `tabs` guard) or cost a second render.
 */
const identityPatch = (
  state: UiState,
  ref: PrTab,
  identity: PrIdentity | undefined,
): Partial<Pick<UiState, "identities">> => {
  if (!identity) return {};
  const key = ref.locator;
  const merged = mergeIdentity(state.identities[key], identity);
  if (merged === state.identities[key]) return {};
  return { identities: { ...state.identities, [key]: merged } };
};

const routeViaPatch = (
  state: UiState,
  ref: PrTab,
  via: readonly string[] | null | undefined,
): Partial<Pick<UiState, "tabRouteVia">> => {
  const key = ref.locator;
  if (!via || via.length === 0) {
    if (state.tabs.some((tab) => sameKey(tab, ref)) || !(key in state.tabRouteVia)) return {};
    const next = { ...state.tabRouteVia };
    delete next[key];
    return { tabRouteVia: next };
  }
  const kept = state.tabRouteVia[key];
  if (kept?.length === via.length && kept.every((identityKey, i) => identityKey === via[i]))
    return {};
  return { tabRouteVia: { ...state.tabRouteVia, [key]: via } };
};

/** Stashes the active tab's state (if a PR is open) so it can be restored. */
const stashActive = (state: UiState): Record<string, PrSnapshot> =>
  state.pr ? { ...state.stash, [state.pr.locator]: snapshotOf(state) } : { ...state.stash };

/**
 * The server each tab is on, for the rules that group tabs: with one, all are on it. A change that
 * needs no account is on none (""); any other tab that names none doesn't say.
 */
const serverOfTab = (): ServerOf =>
  severalHosts() ? (tab) => tab?.host ?? (tab?.needsAccount === false ? "" : null) : () => "";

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
const runAutoGroupRules = (state: {
  tabs: readonly PrTab[];
  identities: Readonly<Record<string, PrIdentity>>;
  tabGroups: readonly TabGroupRecord[];
  dismissedBranches: readonly string[];
  dismissedTitles: readonly string[];
  autoGroupByBranch: boolean;
  autoGroupByTitle: boolean;
}): { tabs: readonly PrTab[]; tabGroups: readonly TabGroupRecord[] } => {
  let { tabs, tabGroups } = state;
  const serverOf = serverOfTab();
  if (state.autoGroupByBranch) {
    const branchRes = applyBranchRules({
      tabs,
      identities: state.identities,
      tabGroups,
      dismissedBranches: state.dismissedBranches,
      autoGroupByBranch: true,
      serverOf,
    });
    tabs = branchRes.tabs;
    tabGroups = branchRes.tabGroups;
  }
  if (state.autoGroupByTitle) {
    const titleRes = applyTitleRules({
      tabs,
      identities: state.identities,
      tabGroups,
      dismissedTitles: state.dismissedTitles,
      autoGroupByTitle: true,
      serverOf,
    });
    tabs = titleRes.tabs;
    tabGroups = titleRes.tabGroups;
  }
  return { tabs, tabGroups };
};

export const upsertTabIdentity = (ref: PrLocated, next: PrIdentity): void => {
  useUi.setState((state) => {
    const key = ref.locator;
    if (!state.tabs.some((tab) => tab.locator === key)) return state;
    const merged = mergeIdentity(state.identities[key], next);
    if (merged === state.identities[key]) return state;
    const nextIdentities = { ...state.identities, [key]: merged };
    if (state.autoGroupByBranch || state.autoGroupByTitle) {
      const applied = runAutoGroupRules({
        tabs: state.tabs,
        identities: nextIdentities,
        tabGroups: state.tabGroups,
        dismissedBranches: state.dismissedBranches,
        dismissedTitles: state.dismissedTitles,
        autoGroupByBranch: state.autoGroupByBranch,
        autoGroupByTitle: state.autoGroupByTitle,
      });
      return {
        identities: nextIdentities,
        tabGroups: applied.tabGroups,
        tabs: applied.tabs,
      };
    }
    return { identities: nextIdentities };
  });
};

/**
 * Records the identity id a PR's tab is served as (null: none). Called only by
 * `adoptActing`, the single writer of the acting answer. The same value is a
 * no-op (same state, no render, no write).
 */
export const setTabActing = (pr: string, identityKey: string | null): void => {
  useUi.setState((state) => {
    if ((state.tabActing[pr] ?? null) === identityKey) return state;
    const tabActing = { ...state.tabActing };
    if (identityKey === null) delete tabActing[pr];
    else tabActing[pr] = identityKey;
    return { tabActing };
  });
};

/**
 * Clears the one-shot dashboard row identity for `pr` once an acting answer is
 * adopted (`adoptActing`). No-op when absent (same state, no render).
 */
export const clearTabRouteVia = (pr: string): void => {
  useUi.setState((state) => {
    if (!(pr in state.tabRouteVia)) return state;
    const tabRouteVia = { ...state.tabRouteVia };
    delete tabRouteVia[pr];
    return { tabRouteVia };
  });
};

type TabOpenListener = (pr: PrTab) => void;
const tabOpenListeners = new Set<TabOpenListener>();
export const onTabOpen = (listener: TabOpenListener): (() => void) => {
  tabOpenListeners.add(listener);
  return () => {
    tabOpenListeners.delete(listener);
  };
};

export const openTab = (
  ref: PrTab,
  identity?: PrIdentity,
  via?: readonly string[] | null,
): void => {
  flushActiveDrafts();
  for (const listener of tabOpenListeners) {
    listener(ref);
  }
  useUi.setState((state) => {
    if (state.pr && sameKey(state.pr, ref)) {
      const mergedPr = mergeRefFields(state.pr, ref);
      const tabs = state.tabs.some((tab) => sameKey(tab, ref) && needsRefUpdate(tab, ref))
        ? state.tabs.map((tab) => (sameKey(tab, ref) ? mergeRefFields(tab, ref) : tab))
        : state.tabs;
      return {
        pr: mergedPr,
        launchTarget: "done",
        tabs,
        activeCommit: null,
        commitBlobPanelId: null,
        commitActiveSurface: "diff",
        activeModal: null,
        selectorInitialQuery: "",
        selectorCommandMode: false,
        helpInitialTab: null,
        modalOpener: null,
        modalOpenerFallback: null,
        lastReviewRef: mergedPr,
        ...identityPatch(state, ref, identity),
        ...routeViaPatch(state, ref, via),
      };
    }
    const stash = stashActive(state);
    const key = ref.locator;
    const restored = stash[key];
    delete stash[key];
    const idPatch = identityPatch(state, ref, identity);
    const identities = { ...state.identities, ...idPatch.identities };
    const existingTab = state.tabs.find((tab) => sameKey(tab, ref));
    const nextRef = existingTab ? mergeRefFields(existingTab, ref) : ref;
    let tabs = existingTab
      ? needsRefUpdate(existingTab, ref)
        ? state.tabs.map((tab) => (sameKey(tab, ref) ? nextRef : tab))
        : state.tabs
      : [...state.tabs, ref];
    let tabGroups = state.tabGroups;
    if (state.autoGroupByBranch || state.autoGroupByTitle) {
      const applied = runAutoGroupRules({
        tabs,
        identities,
        tabGroups,
        dismissedBranches: state.dismissedBranches,
        dismissedTitles: state.dismissedTitles,
        autoGroupByBranch: state.autoGroupByBranch,
        autoGroupByTitle: state.autoGroupByTitle,
      });
      tabs = [...applied.tabs];
      tabGroups = [...applied.tabGroups];
    }
    return {
      pr: nextRef,
      launchTarget: "done",
      activeCommit: null,
      commitBlobPanelId: null,
      commitActiveSurface: "diff",
      tabs,
      tabGroups,
      stash,
      lastReviewRef: nextRef,
      identities,
      ...routeViaPatch(state, ref, via),
      // Opening a PR always closes whatever modal was open — the finder,
      // typically — WITHOUT trying to restore focus to its opener: the
      // whole surface is about to be replaced by the PR view, so there is
      // nothing meaningful left to restore focus TO (unlike Escape/backdrop/
      // toggle-off, `closeActiveModal`'s other callers, which close without
      // navigating anywhere).
      activeModal: null,
      selectorInitialQuery: "",
      selectorCommandMode: false,
      helpInitialTab: null,
      modalOpener: null,
      modalOpenerFallback: null,
      find: {},
      occurrence: null,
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
export const openTabBackground = (
  ref: PrTab,
  identity?: PrIdentity,
  via?: readonly string[] | null,
): void => {
  for (const listener of tabOpenListeners) {
    listener(ref);
  }
  useUi.setState((state) => {
    const patch = {
      ...identityPatch(state, ref, identity),
      ...routeViaPatch(state, ref, via),
    };
    const identities = { ...state.identities, ...patch.identities };
    let tabs = state.tabs.some((tab) => sameKey(tab, ref)) ? state.tabs : [...state.tabs, ref];
    let tabGroups = state.tabGroups;
    if (state.autoGroupByBranch || state.autoGroupByTitle) {
      const applied = runAutoGroupRules({
        tabs,
        identities,
        tabGroups,
        dismissedBranches: state.dismissedBranches,
        dismissedTitles: state.dismissedTitles,
        autoGroupByBranch: state.autoGroupByBranch,
        autoGroupByTitle: state.autoGroupByTitle,
      });
      tabs = [...applied.tabs];
      tabGroups = [...applied.tabGroups];
    }
    if (state.tabs.some((tab) => sameKey(tab, ref)) && tabGroups === state.tabGroups) {
      return Object.keys(patch).length > 0 ? patch : state;
    }
    return {
      tabs,
      tabGroups,
      identities,
      ...(patch.tabRouteVia ? { tabRouteVia: patch.tabRouteVia } : {}),
    };
  });
};

type TabCloseListener = (pr: PrTab) => void;
const tabCloseListeners = new Set<TabCloseListener>();
export const onTabClose = (listener: TabCloseListener): (() => void) => {
  tabCloseListeners.add(listener);
  return () => {
    tabCloseListeners.delete(listener);
  };
};

/** Helper for closing multiple tabs and pruning tabGroups cleanly */
const closeTabsInternal = (
  state: UiState,
  predicate: (tab: PrTab) => boolean,
): Partial<UiState> => {
  const tabsToClose = state.tabs.filter(predicate);
  if (tabsToClose.length === 0) return state;

  for (const tab of tabsToClose) {
    for (const listener of tabCloseListeners) {
      listener(tab);
    }
  }

  const closeKeys = new Set(tabsToClose.map((ref) => ref.locator));
  const remainingTabs = state.tabs.filter((t) => !closeKeys.has(t.locator));

  const stash = { ...state.stash };
  const identities = { ...state.identities };
  const tabActing = { ...state.tabActing };
  const asks = { ...state.asks };
  let nextRouteVia: Record<string, readonly string[]> | null = null;
  for (const key of closeKeys) {
    delete stash[key];
    delete identities[key];
    delete tabActing[key];
    delete asks[key];
    if (key in state.tabRouteVia) {
      nextRouteVia ??= { ...state.tabRouteVia };
      delete nextRouteVia[key];
    }
    cleanPanelMemory(key);
  }
  const tabRouteVia = nextRouteVia ?? state.tabRouteVia;
  const searches = dropSearches(state.searches, closeKeys);

  const nextTabGroups: TabGroupRecord[] = [];
  for (const g of state.tabGroups) {
    const remainingKeys = g.keys.filter((k) => !closeKeys.has(k));
    if (remainingKeys.length > 0) {
      nextTabGroups.push({ ...g, keys: remainingKeys });
    }
  }

  const isActiveClosed = state.pr !== null && closeKeys.has(state.pr.locator);
  const lastReviewRef =
    state.lastReviewRef && closeKeys.has(state.lastReviewRef.locator) ? null : state.lastReviewRef;

  if (!isActiveClosed) {
    return {
      tabs: remainingTabs,
      stash,
      identities,
      tabActing,
      tabRouteVia,
      searches,
      asks,
      tabGroups: nextTabGroups,
      lastReviewRef,
    };
  }

  const oldIndex = state.tabs.findIndex((t) => sameKey(t, state.pr!));
  const next = remainingTabs[Math.min(Math.max(oldIndex, 0), remainingTabs.length - 1)] ?? null;
  if (!next) {
    return {
      tabs: remainingTabs,
      stash,
      identities,
      tabActing,
      tabRouteVia,
      searches,
      asks,
      tabGroups: nextTabGroups,
      pr: null,
      launchTarget: "done",
      lastReviewRef: null,
      find: {},
      occurrence: null,
      sessionsMenuOpen: false,
      ...freshSnapshot(),
    };
  }

  const nextKey = next.locator;
  const restored = stash[nextKey];
  delete stash[nextKey];

  return {
    tabs: remainingTabs,
    stash,
    identities,
    tabActing,
    tabRouteVia,
    searches,
    asks,
    tabGroups: nextTabGroups,
    pr: next,
    launchTarget: "done",
    lastReviewRef: next,
    find: {},
    occurrence: null,
    ...(restored ?? snapshotForNewTab(nextKey)),
  };
};

/**
 * Closes a PR tab, dropping its UI state. Closing the active tab activates
 * its right neighbor (else the left one); closing the last tab shows the
 * landing.
 */
export const closeTab = (ref: PrTab): void => {
  useUi.setState((state) => closeTabsInternal(state, (tab) => sameKey(tab, ref)));
};

/**
 * Closes the tab of a PR that can't be opened, as `closeTab` does. The reader went nowhere, so what
 * purr was started on is still wanted.
 */
export const dropTab = (ref: PrTab): void => {
  useUi.setState((state) => ({
    ...closeTabsInternal(state, (tab) => sameKey(tab, ref)),
    launchTarget: state.launchTarget,
  }));
};

/**
 * Moves the tab at `from` to index `to`, splicing the strip (NOT swapping the
 * two entries): dragging tab 1 to the end has to slide 2..N left by one, which
 * a swap would instead scramble.
 *
 * Deliberately the ONLY thing this touches is `tabs`. Everything else in the
 * store that is per-tab is keyed by locator, never by position — `stash`,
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
 * §4.2): removes every tab whose locator is in `keys`, PRESERVING THEIR
 * RELATIVE ORDER (not the order `keys` lists them in), then splices that
 * block back in at `to`, computed against the REMAINING array and clamped
 * to its bounds. Same scoping rule as `moveTab`: only `tabs` changes, since
 * `identities`/`stash`/`pr` are all keyed by ref, not position.
 */
export const moveTabs = (keys: readonly string[], to: number): void => {
  useUi.setState((state) => {
    const { tabs } = state;
    const keySet = new Set(keys);
    const moving = tabs.filter((tab) => keySet.has(tab.locator));
    if (moving.length === 0) return state;
    const remaining = tabs.filter((tab) => !keySet.has(tab.locator));
    const clamped = Math.max(0, Math.min(to, remaining.length));
    return { tabs: [...remaining.slice(0, clamped), ...moving, ...remaining.slice(clamped)] };
  });
};

export interface DropTabsParams {
  keys: readonly string[];
  toIndex: number;
  joinGroupId?: string | null;
  leaveGroup?: boolean;
}

export const dropTabsAt = ({ keys, toIndex, joinGroupId, leaveGroup }: DropTabsParams): void => {
  useUi.setState((state) => {
    const keySet = new Set(keys);
    const moving = state.tabs.filter((t) => keySet.has(t.locator));
    if (moving.length === 0) return state;

    let nextTabGroups = state.tabGroups;

    if (leaveGroup) {
      const updated: TabGroupRecord[] = [];
      for (const g of nextTabGroups) {
        const remainingKeys = g.keys.filter((k) => !keySet.has(k));
        if (remainingKeys.length > 0) {
          const removed = g.keys.filter((k) => keySet.has(k));
          const excluded =
            g.branch || g.title
              ? Array.from(new Set([...(g.excluded ?? []), ...removed]))
              : g.excluded;
          updated.push({
            ...g,
            keys: remainingKeys,
            ...(excluded && excluded.length > 0 ? { excluded } : {}),
          });
        }
      }
      nextTabGroups = updated;
    }

    if (joinGroupId) {
      const updated: TabGroupRecord[] = [];
      for (const g of nextTabGroups) {
        if (g.id === joinGroupId) {
          const combinedKeys = Array.from(new Set([...g.keys, ...keys]));
          const excluded = g.excluded?.filter((k) => !keySet.has(k));
          updated.push({
            ...g,
            keys: combinedKeys,
            ...(excluded && excluded.length > 0 ? { excluded } : { excluded: undefined }),
          });
        } else {
          const remainingKeys = g.keys.filter((k) => !keySet.has(k));
          if (remainingKeys.length > 0) {
            updated.push({ ...g, keys: remainingKeys });
          }
        }
      }
      nextTabGroups = updated;
    }

    const remainingTabs = state.tabs.filter((t) => !keySet.has(t.locator));
    const clamped = Math.max(0, Math.min(toIndex, remainingTabs.length));
    let nextTabs = [...remainingTabs.slice(0, clamped), ...moving, ...remainingTabs.slice(clamped)];

    if (joinGroupId) {
      const targetGroup = nextTabGroups.find((g) => g.id === joinGroupId);
      if (targetGroup) {
        const anchor = Math.min(
          ...targetGroup.keys
            .map((k) => nextTabs.findIndex((t) => t.locator === k))
            .filter((idx) => idx !== -1),
        );
        if (anchor !== -1) {
          nextTabs = [...makeContiguous(nextTabs, targetGroup.keys, anchor)];
        }
      }
    }

    return {
      tabs: nextTabs,
      tabGroups: nextTabGroups,
    };
  });
};

export const setAutoGroupByBranch = (enabled: boolean): void => {
  persistGlobal({ autoGroupByBranch: enabled });
  useUi.setState((state) => {
    const nextState = { ...state, autoGroupByBranch: enabled };
    if (!enabled && !state.autoGroupByTitle) {
      return { autoGroupByBranch: false };
    }
    const applied = runAutoGroupRules(nextState);
    return {
      autoGroupByBranch: enabled,
      tabGroups: applied.tabGroups,
      tabs: applied.tabs,
    };
  });
};

export const setAutoGroupByTitle = (enabled: boolean): void => {
  persistGlobal({ autoGroupByTitle: enabled });
  useUi.setState((state) => {
    const nextState = { ...state, autoGroupByTitle: enabled };
    if (!enabled && !state.autoGroupByBranch) {
      return { autoGroupByTitle: false };
    }
    const applied = runAutoGroupRules(nextState);
    return {
      autoGroupByTitle: enabled,
      tabGroups: applied.tabGroups,
      tabs: applied.tabs,
    };
  });
};

export const autoGroupNow = (): void => {
  useUi.setState((state) => {
    const applied = runAutoGroupRules({
      ...state,
      autoGroupByBranch: true,
      autoGroupByTitle: true,
    });
    return {
      tabGroups: applied.tabGroups,
      tabs: applied.tabs,
    };
  });
};

export const createTabGroup = (
  keys: readonly string[],
  name: string,
  color?: TabGroupColor,
  branch?: string,
): string => {
  let createdId = "";
  useUi.setState((state) => {
    const validKeySet = new Set(state.tabs.map((ref) => ref.locator));
    const filteredKeys = Array.from(new Set(keys.filter((k) => validKeySet.has(k))));
    if (filteredKeys.length === 0) return state;

    createdId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `group-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const nextTabGroups: TabGroupRecord[] = [];
    for (const g of state.tabGroups) {
      const remaining = g.keys.filter((k) => !filteredKeys.includes(k));
      if (remaining.length > 0) {
        nextTabGroups.push({ ...g, keys: remaining });
      }
    }

    const newGroup: TabGroupRecord = {
      id: createdId,
      name: name.trim() || branch || "New group",
      ...(color ? { color } : {}),
      keys: filteredKeys,
      ...(branch ? { branch } : {}),
    };
    nextTabGroups.push(newGroup);

    const anchor = Math.min(
      ...filteredKeys
        .map((k) => state.tabs.findIndex((t) => t.locator === k))
        .filter((idx) => idx !== -1),
    );
    const nextTabs = anchor !== -1 ? makeContiguous(state.tabs, filteredKeys, anchor) : state.tabs;

    return {
      tabGroups: nextTabGroups,
      tabs: nextTabs,
    };
  });
  return createdId;
};

export const renameTabGroup = (id: string, name: string, color?: TabGroupColor): void => {
  useUi.setState((state) => {
    const group = state.tabGroups.find((g) => g.id === id);
    if (!group) return state;
    return {
      tabGroups: state.tabGroups.map((g) =>
        g.id === id
          ? {
              ...g,
              name: name.trim() || g.name,
              ...(color !== undefined ? { color } : {}),
            }
          : g,
      ),
    };
  });
};

export const addTabsToGroup = (id: string, keys: readonly string[]): void => {
  useUi.setState((state) => {
    const group = state.tabGroups.find((g) => g.id === id);
    if (!group) return state;

    const validKeySet = new Set(state.tabs.map((ref) => ref.locator));
    const toAdd = Array.from(new Set(keys.filter((k) => validKeySet.has(k))));
    if (toAdd.length === 0) return state;

    const nextTabGroups: TabGroupRecord[] = [];
    for (const g of state.tabGroups) {
      if (g.id === id) continue;
      const remaining = g.keys.filter((k) => !toAdd.includes(k));
      if (remaining.length > 0) {
        nextTabGroups.push({ ...g, keys: remaining });
      }
    }

    const combinedKeys = Array.from(new Set([...group.keys, ...toAdd]));
    const excluded = group.excluded?.filter((k) => !toAdd.includes(k));

    const updatedGroup: TabGroupRecord = {
      ...group,
      keys: combinedKeys,
      ...(excluded && excluded.length > 0 ? { excluded } : { excluded: undefined }),
    };
    nextTabGroups.push(updatedGroup);

    const anchor = Math.min(
      ...combinedKeys
        .map((k) => state.tabs.findIndex((t) => t.locator === k))
        .filter((idx) => idx !== -1),
    );
    const nextTabs = anchor !== -1 ? makeContiguous(state.tabs, combinedKeys, anchor) : state.tabs;

    return {
      tabGroups: nextTabGroups,
      tabs: nextTabs,
    };
  });
};

export const removeTabFromGroup = (key: string): void => {
  useUi.setState((state) => {
    const group = state.tabGroups.find((g) => g.keys.includes(key));
    if (!group) return state;

    const remainingKeys = group.keys.filter((k) => k !== key);
    const nextTabGroups: TabGroupRecord[] = [];

    for (const g of state.tabGroups) {
      if (g.id !== group.id) {
        nextTabGroups.push(g);
      } else if (remainingKeys.length > 0) {
        const excluded =
          group.branch || group.title
            ? Array.from(new Set([...(group.excluded ?? []), key]))
            : group.excluded;
        nextTabGroups.push({
          ...group,
          keys: remainingKeys,
          ...(excluded && excluded.length > 0 ? { excluded } : {}),
        });
      }
    }

    let nextTabs = state.tabs;
    if (remainingKeys.length > 0) {
      const currentTabIndex = state.tabs.findIndex((t) => t.locator === key);
      if (currentTabIndex !== -1) {
        const withoutTab = state.tabs.filter((t) => t.locator !== key);
        const lastIndexInRemaining = Math.max(
          ...remainingKeys.map((k) => withoutTab.findIndex((t) => t.locator === k)),
        );
        const insertAt = lastIndexInRemaining + 1;
        const tab = state.tabs[currentTabIndex]!;
        nextTabs = [...withoutTab.slice(0, insertAt), tab, ...withoutTab.slice(insertAt)];
      }
    }

    return {
      tabGroups: nextTabGroups,
      tabs: nextTabs,
    };
  });
};

export const deleteTabGroup = (id: string): void => {
  useUi.setState((state) => {
    const group = state.tabGroups.find((g) => g.id === id);
    if (!group) return state;

    const nextTabGroups = state.tabGroups.filter((g) => g.id !== id);
    let nextDismissedBranches = state.dismissedBranches;
    let nextDismissedTitles = state.dismissedTitles;
    if (group.branch && !state.dismissedBranches.includes(group.branch)) {
      nextDismissedBranches = [...state.dismissedBranches, group.branch];
    }
    if (group.title && !state.dismissedTitles.includes(group.title)) {
      nextDismissedTitles = [...state.dismissedTitles, group.title];
    }

    return {
      tabGroups: nextTabGroups,
      dismissedBranches: nextDismissedBranches,
      dismissedTitles: nextDismissedTitles,
    };
  });
};

export const setTabGroupCollapsed = (id: string, collapsed: boolean): void => {
  useUi.setState((state) => ({
    tabGroups: state.tabGroups.map((g) => (g.id === id ? { ...g, collapsed } : g)),
  }));
};

export const setStackGroupCollapsed = (stackKey: string, collapsed: boolean): void => {
  useUi.setState((state) => {
    const isCollapsed = state.collapsedStackKeys.includes(stackKey);
    if (collapsed === isCollapsed) return state;
    const next = collapsed
      ? [...state.collapsedStackKeys, stackKey]
      : state.collapsedStackKeys.filter((k) => k !== stackKey);
    return { collapsedStackKeys: next };
  });
};

export const stopFollowingBranch = (id: string): void => {
  useUi.setState((state) => ({
    tabGroups: state.tabGroups.map((g) => {
      if (g.id !== id) return g;
      const { branch: _b, excluded: _e, ...rest } = g;
      return rest;
    }),
  }));
};

export const stopFollowingTitle = (id: string): void => {
  useUi.setState((state) => ({
    tabGroups: state.tabGroups.map((g) => {
      if (g.id !== id) return g;
      const { title: _t, excluded: _e, ...rest } = g;
      return rest;
    }),
  }));
};

export const closeTabsInGroup = (id: string): void => {
  useUi.setState((state) => {
    let keySet: Set<string> | null = null;
    const customGroup = state.tabGroups.find((g) => g.id === id || g.keys.includes(id));
    if (customGroup) {
      keySet = new Set(customGroup.keys);
    } else {
      const groups = groupTabs(state.tabs, state.identities, state.tabGroups);
      const matched = groups.find((g) => g.key === id || g.id === id);
      if (matched) {
        keySet = new Set(matched.tabs.map((ref) => ref.locator));
      }
    }
    if (!keySet) return state;
    return closeTabsInternal(state, (tab) => keySet.has(tab.locator));
  });
};

export const closeTabsInStack = (groupKey: string): void => {
  closeTabsInGroup(groupKey);
};

export const closeMergedAndClosed = (groupId?: string): void => {
  useUi.setState((state) => {
    let candidateKeySet: Set<string> | null = null;
    if (groupId) {
      const group = state.tabGroups.find((g) => g.id === groupId);
      if (group) {
        candidateKeySet = new Set(group.keys);
      } else {
        const groups = groupTabs(state.tabs, state.identities, state.tabGroups);
        const matched = groups.find((g) => g.key === groupId || g.id === groupId);
        if (!matched) return state;
        candidateKeySet = new Set(matched.tabs.map((ref) => ref.locator));
      }
    }
    return closeTabsInternal(state, (tab) => {
      const key = tab.locator;
      if (candidateKeySet && !candidateKeySet.has(key)) return false;
      const identState = state.identities[key]?.state;
      return identState === "MERGED" || identState === "CLOSED";
    });
  });
};

export const moveGroup = (groupKey: string, direction: "up" | "down"): void => {
  useUi.setState((state) => {
    const groups = groupTabs(state.tabs, state.identities, state.tabGroups);
    const index = groups.findIndex(
      (g) => g.key === groupKey || (g.id !== undefined && g.id === groupKey),
    );
    if (index === -1) return state;
    if (direction === "up" && index === 0) return state;
    if (direction === "down" && index === groups.length - 1) return state;

    const targetGroup = groups[index]!;
    if (targetGroup.tabs.length === 0) return state;

    const neighbour = direction === "up" ? groups[index - 1]! : groups[index + 1]!;
    if (neighbour.tabs.length === 0) return state;

    const groupKeys = new Set(targetGroup.tabs.map((ref) => ref.locator));
    const remaining = state.tabs.filter((t) => !groupKeys.has(t.locator));

    let insertIdx: number;
    if (direction === "up") {
      const firstTab = neighbour.tabs[0];
      const foundIdx = firstTab ? remaining.findIndex((t) => t.locator === firstTab.locator) : -1;
      insertIdx = foundIdx === -1 ? 0 : foundIdx;
    } else {
      const lastTab = neighbour.tabs[neighbour.tabs.length - 1];
      const foundIdx = lastTab ? remaining.findIndex((t) => t.locator === lastTab.locator) : -1;
      insertIdx = foundIdx === -1 ? remaining.length : foundIdx + 1;
    }

    const nextTabs = [
      ...remaining.slice(0, insertIdx),
      ...targetGroup.tabs,
      ...remaining.slice(insertIdx),
    ];

    return { tabs: nextTabs };
  });
};

export const moveGroupTo = (
  sourceGroupKey: string,
  targetGroupKey: string,
  placement: "before" | "after",
): void => {
  useUi.setState((state) => {
    const groups = groupTabs(state.tabs, state.identities, state.tabGroups);
    const sourceGroup = groups.find(
      (g) => g.key === sourceGroupKey || (g.id !== undefined && g.id === sourceGroupKey),
    );
    const targetGroup = groups.find(
      (g) => g.key === targetGroupKey || (g.id !== undefined && g.id === targetGroupKey),
    );
    if (!sourceGroup || !targetGroup || sourceGroup === targetGroup) return state;
    if (sourceGroup.tabs.length === 0 || targetGroup.tabs.length === 0) return state;

    const sourceKeys = new Set(sourceGroup.tabs.map((ref) => ref.locator));
    const remaining = state.tabs.filter((t) => !sourceKeys.has(t.locator));

    let insertIdx: number;
    if (placement === "before") {
      const firstTab = targetGroup.tabs[0]!;
      const foundIdx = remaining.findIndex((t) => t.locator === firstTab.locator);
      insertIdx = foundIdx === -1 ? 0 : foundIdx;
    } else {
      const lastTab = targetGroup.tabs[targetGroup.tabs.length - 1]!;
      const foundIdx = remaining.findIndex((t) => t.locator === lastTab.locator);
      insertIdx = foundIdx === -1 ? remaining.length : foundIdx + 1;
    }

    const nextTabs = [
      ...remaining.slice(0, insertIdx),
      ...sourceGroup.tabs,
      ...remaining.slice(insertIdx),
    ];
    return { tabs: nextTabs };
  });
};

export const sortTabs = (criterion: "unread" | "repo" | "updated"): void => {
  useUi.setState((state) => {
    const groups = groupTabs(state.tabs, state.identities, state.tabGroups);

    const sortedGroups = groups.toSorted((a, b) => {
      if (criterion === "unread") {
        const unseenA = a.tabs.reduce((acc, t) => acc + (state.lastSeen[t.locator] ? 0 : 1), 0);
        const unseenB = b.tabs.reduce((acc, t) => acc + (state.lastSeen[t.locator] ? 0 : 1), 0);
        if (unseenA !== unseenB) return unseenB - unseenA;
        const timeA = Math.max(
          ...a.tabs.map(
            (t) =>
              Date.parse(
                state.identities[t.locator]?.updatedAt ?? state.identities[t.locator]?.asOf ?? "0",
              ) || 0,
          ),
        );
        const timeB = Math.max(
          ...b.tabs.map(
            (t) =>
              Date.parse(
                state.identities[t.locator]?.updatedAt ?? state.identities[t.locator]?.asOf ?? "0",
              ) || 0,
          ),
        );
        return timeB - timeA;
      }
      if (criterion === "repo") {
        const repoA = a.tabs[0]?.repoPath?.toLowerCase() ?? "";
        const repoB = b.tabs[0]?.repoPath?.toLowerCase() ?? "";
        const cmp = repoA.localeCompare(repoB);
        if (cmp !== 0) return cmp;
        const numA = a.tabs[0]?.number ?? 0;
        const numB = b.tabs[0]?.number ?? 0;
        return numA - numB;
      }
      if (criterion === "updated") {
        const timeA = Math.max(
          ...a.tabs.map(
            (t) =>
              Date.parse(
                state.identities[t.locator]?.updatedAt ?? state.identities[t.locator]?.asOf ?? "0",
              ) || 0,
          ),
        );
        const timeB = Math.max(
          ...b.tabs.map(
            (t) =>
              Date.parse(
                state.identities[t.locator]?.updatedAt ?? state.identities[t.locator]?.asOf ?? "0",
              ) || 0,
          ),
        );
        return timeB - timeA;
      }
      return 0;
    });

    const nextTabs = sortedGroups.flatMap((g) => g.tabs);
    return { tabs: nextTabs };
  });
};

export const nextInGroup = (): void => {
  const state = useUi.getState();
  if (!state.pr) return;
  const groups = groupTabs(state.tabs, state.identities, state.tabGroups);
  const activeKey = state.pr.locator;
  const group = groups.find((g) => g.tabs.some((t) => t.locator === activeKey));
  if (!group || group.tabs.length <= 1) return;
  const currentIdx = group.tabs.findIndex((t) => t.locator === activeKey);
  const nextIdx = (currentIdx + 1) % group.tabs.length;
  const nextTab = group.tabs[nextIdx]!;
  openTab(nextTab, state.identities[nextTab.locator]);
};

/**
 * The active PR once the server has described it (its repo and number), null while none is
 * active or its tab still opens by its locator alone: for whatever names the PR to a person.
 */
export const selectDescribedPr = (state: UiState): PrRefPayload | null =>
  state.pr !== null && hasDetails(state.pr) ? state.pr : null;

const needsRefUpdate = (tab: PrTab | null, ref: PrTab): boolean =>
  tab !== null &&
  tab.locator === ref.locator &&
  ((hasDetails(ref) &&
    (!hasDetails(tab) ||
      tab.repoPath !== ref.repoPath ||
      tab.repoName !== ref.repoName ||
      tab.repoOwner !== ref.repoOwner ||
      tab.number !== ref.number)) ||
    (ref.host !== undefined && tab.host !== ref.host) ||
    (ref.scopes !== undefined &&
      (tab.scopes?.repo.scope !== ref.scopes.repo.scope ||
        tab.scopes.repo.label !== ref.scopes.repo.label)) ||
    (ref.needsAccount !== undefined && tab.needsAccount !== ref.needsAccount) ||
    (ref.subjectsKey !== undefined && tab.subjectsKey !== ref.subjectsKey) ||
    (ref.webLinks !== undefined && tab.webLinks !== ref.webLinks) ||
    (ref.capabilities !== undefined &&
      (tab.capabilities === undefined ||
        PROVIDER_CAPABILITY_NAMES.some(
          (name) => tab.capabilities?.[name] !== ref.capabilities?.[name],
        ))) ||
    (ref.providerName !== undefined && tab.providerName !== ref.providerName));

const mergeRefFields = (tab: PrTab, ref: PrTab): PrTab => {
  if (!needsRefUpdate(tab, ref)) return tab;
  const details = hasDetails(ref) ? ref : hasDetails(tab) ? tab : null;
  const host = ref.host ?? tab.host;
  const scopes = ref.scopes ?? tab.scopes;
  const needsAccount = ref.needsAccount ?? tab.needsAccount;
  const subjectsKey = ref.subjectsKey ?? tab.subjectsKey;
  const webLinks = ref.webLinks ?? tab.webLinks;
  const capabilities = ref.capabilities ?? tab.capabilities;
  const providerName = ref.providerName ?? tab.providerName;
  return {
    ...(host === undefined ? {} : { host }),
    locator: ref.locator,
    ...(scopes === undefined ? {} : { scopes }),
    ...(details
      ? {
          repoPath: details.repoPath,
          repoName: details.repoName,
          repoOwner: details.repoOwner,
          number: details.number,
        }
      : {}),
    ...(needsAccount === undefined ? {} : { needsAccount }),
    ...(subjectsKey === undefined ? {} : { subjectsKey }),
    ...(webLinks === undefined ? {} : { webLinks }),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(providerName === undefined ? {} : { providerName }),
  };
};

/**
 * Gives a tab opened by its locator alone (or restored without provider metadata) the details and
 * ref metadata the server answered with. No-op when nothing changed.
 */
export const adoptPrDetails = (ref: PrRefPayload): void => {
  useUi.setState((state) => {
    const originNeedsUpdate = (commit: CommitTab | null): commit is CommitTab => {
      const origin = scopePr(commit?.scope);
      return origin !== undefined && needsRefUpdate(origin, ref);
    };
    const withOrigin = (commit: CommitTab): CommitTab => {
      const origin = scopePr(commit.scope);
      return origin ? { ...commit, scope: prReadScope(mergeRefFields(origin, ref)) } : commit;
    };
    const activeOriginNeedsUpdate = originNeedsUpdate(state.activeCommit);
    const commitTabsNeedUpdate = state.commitTabs.some(originNeedsUpdate);
    if (
      !state.tabs.some((tab) => needsRefUpdate(tab, ref)) &&
      !needsRefUpdate(state.pr, ref) &&
      !needsRefUpdate(state.lastReviewRef, ref) &&
      !activeOriginNeedsUpdate &&
      !commitTabsNeedUpdate
    ) {
      return state;
    }
    return {
      tabs: state.tabs.map((tab) => (needsRefUpdate(tab, ref) ? mergeRefFields(tab, ref) : tab)),
      pr:
        state.pr !== null && needsRefUpdate(state.pr, ref)
          ? mergeRefFields(state.pr, ref)
          : state.pr,
      lastReviewRef:
        state.lastReviewRef !== null && needsRefUpdate(state.lastReviewRef, ref)
          ? mergeRefFields(state.lastReviewRef, ref)
          : state.lastReviewRef,
      ...(activeOriginNeedsUpdate && state.activeCommit !== null
        ? { activeCommit: withOrigin(state.activeCommit) }
        : {}),
      ...(commitTabsNeedUpdate
        ? {
            commitTabs: state.commitTabs.map((c) => (originNeedsUpdate(c) ? withOrigin(c) : c)),
          }
        : {}),
    };
  });
};

/** Navigates to the landing (browser back / hash cleared), keeping tabs open. */
export const showLanding = (): void => {
  flushActiveDrafts();
  useUi.setState((state) =>
    state.pr === null && state.activeCommit === null
      ? state
      : {
          stash: stashActive(state),
          pr: null,
          launchTarget: "done",
          activeCommit: null,
          commitBlobPanelId: null,
          commitActiveSurface: "diff",
          find: {},
          sessionsMenuOpen: false,
          ...freshSnapshot(),
        },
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
 * active-tab-only. `key` is the tab's locator.
 */
export const markSeen = (key: string, mark: LastSeenMark): void => {
  useUi.setState((state) => ({ lastSeen: { ...state.lastSeen, [key]: mark } }));
  persistPr({ locator: key }, { lastSeen: mark });
};

/**
 * The context the diff should RENDER with: a jump's transient widening if one is
 * in force, else the user's own setting. Everything that renders or fetches a
 * diff reads this; only `context` is persisted (see `contextOverride`).
 */
export const effectiveContext = (state: UiState): number => state.contextOverride ?? state.context;

/* ------------------------------------------------------------ panels */

/**
 * The selected lines, for as long as the active panel shows the file they are of and the stop: the
 * same lines are others' in another stop, or a part of what they span is folded away there.
 */
const selectionIn = (state: UiState, panels: PanelLayout): LineSelection | null =>
  activePanelPath(panels) === state.path &&
  isSameStopRef(activePanelStopRef(panels), activePanelStopRef(state.panels))
    ? state.lineSelection
    : null;

/** Points the active panel at `path` in single-file view, resetting line focus and the composer. */
export const setActivePanelPath = (path: string | null): void => {
  useUi.setState((state) => {
    const isSamePath = state.path === path;
    const panels = setActivePath(state.panels, path);
    return {
      panels,
      path,
      dir: null,
      focusLine: isSamePath ? state.focusLine : null,
      composer: isSamePath ? state.composer : null,
      fileComposerPath: isSamePath ? state.fileComposerPath : null,
      lineSelection: selectionIn(state, panels),
      noteForm: state.noteForm?.path === path ? state.noteForm : null,
    };
  });
};

/** Every panel at a stop that `isOne` says shows its file alone after this. */
export const leavePanelStops = (isOne: (panel: PanelState) => boolean): void =>
  useUi.setState((state) => {
    const panels = leaveStops(state.panels, isOne);
    if (panels === state.panels) return state;
    return { panels, dir: activePanelDir(panels), lineSelection: selectionIn(state, panels) };
  });

/**
 * Points the active panel at a full location: `path` plus the folder-view
 * root (`dir` non-null keeps/enters folder view; null is single-file view),
 * or the stop of a walkthrough (`dir` is "" then).
 * Used by folder-view section switches, where `path` moves between sections
 * WITHOUT leaving the document.
 */
export const setActivePanelLocation = (
  path: string | null,
  dir: string | null,
  stop?: StopRef,
): void => {
  useUi.setState((state) => {
    const isSamePath = state.path === path;
    const panels = setActiveLocation(state.panels, path, dir, stop);
    return {
      panels,
      path,
      dir,
      focusLine: isSamePath ? state.focusLine : null,
      composer: isSamePath ? state.composer : null,
      fileComposerPath: isSamePath ? state.fileComposerPath : null,
      lineSelection: selectionIn(state, panels),
      noteForm: state.noteForm?.path === path ? state.noteForm : null,
    };
  });
};

/**
 * Makes `path` the current file of the document ONE panel (by id) shows. Only when that panel IS the active
 * one do the top-level mirrors (`path`/`dir`) and the per-line UI state
 * (focus, composer, selection, note form) follow — a section click in an
 * INACTIVE folder-view panel must not touch the active panel's state (Dockview
 * activates on focus, which fires after mousedown, so at mousedown time the
 * OLD panel is still active).
 */
export const setPanelSection = (id: string, path: string): void => {
  useUi.setState((state) => {
    const panels = setSection(state.panels, id, path);
    if (panels === state.panels) return state;
    if (state.panels.active !== id) return { panels };
    return {
      panels,
      path,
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
  // `focusLine` is a line of `path`, which a press in another file of a folder moves on its own.
  const { focusLine: currentFocusLine, path: shownPath, pr } = useUi.getState();
  const panels = openSplit(currentPanels, path);
  const newPanelId = panels.active;

  let inheritedFocus: string | null = null;
  if (sourcePanelId && newPanelId) {
    inheritedFocus = copyPanelScrollMemory(pr, sourcePanelId, newPanelId, path, sourcePath);
  }

  const focusLine =
    path !== null && path === shownPath && currentFocusLine !== null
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
  const state = useUi.getState();
  if (state.activeCommit !== null) {
    const blobPanel = nextCommitBlobPanel(state.activeCommit.blob, path, rev, line);
    const updatedCommit: CommitTab = {
      ...state.activeCommit,
      blob: blobPanel,
      activeSurface: "blob",
    };
    useUi.setState({
      commitBlobPanelId: blobPanel.id,
      commitActiveSurface: "blob",
      activeCommit: updatedCommit,
      commitTabs: state.commitTabs.map((t) => (t.tab === updatedCommit.tab ? updatedCommit : t)),
      hoveredBlameOid: null,
      focusLine: line != null ? `RIGHT:${line}` : null,
      composer: null,
      fileComposerPath: null,
      lineSelection: null,
      noteForm: null,
    });
    return blobPanel.id;
  }

  const currentPanels = state.panels;
  const sourcePanelId = currentPanels.active;
  const pr = state.pr;
  const panels = openBlobSplit(currentPanels, path, rev, line);
  const newPanelId = panels.active;

  if (sourcePanelId && newPanelId && sourcePanelId !== newPanelId) {
    copyPanelScrollMemory(pr, sourcePanelId, newPanelId, path, activePanelPath(currentPanels));
  }

  useUi.setState({
    panels,
    hoveredBlameOid: null,
    focusLine: line != null ? `RIGHT:${line}` : null,
    composer: null,
    fileComposerPath: null,
    lineSelection: null,
    noteForm: null,
  });
  return panels.active;
};

/** Pushes a new snapshot visit inside `panelId` (updating `path`/`rev`/`line` in place). */
export const pushBlobVisit = (panelId: string, visit: BlobVisit): void => {
  useUi.setState((state) => {
    if (state.activeCommit?.blob?.id === panelId) {
      const nextBlob = pushPanelBlobVisit(state.activeCommit.blob, visit);
      const updatedCommit: CommitTab = {
        ...state.activeCommit,
        blob: nextBlob,
        activeSurface: "blob",
      };
      return {
        activeCommit: updatedCommit,
        commitActiveSurface: "blob",
        commitTabs: state.commitTabs.map((t) => (t.tab === updatedCommit.tab ? updatedCommit : t)),
        hoveredBlameOid: null,
        focusLine: visit.line != null ? `RIGHT:${visit.line}` : null,
      };
    }
    if (!state.panels.panels.some((p) => p.id === panelId)) return state;
    return {
      panels: {
        ...state.panels,
        panels: state.panels.panels.map((p) =>
          p.id === panelId ? pushPanelBlobVisit(p, visit) : p,
        ),
      },
      hoveredBlameOid: null,
      focusLine: visit.line != null ? `RIGHT:${visit.line}` : null,
    };
  });
};

/** Steps `-1` (Back) or `+1` (Forward) through `panelId`'s snapshot visit stack. */
export const stepBlobVisit = (panelId: string, by: -1 | 1): void => {
  useUi.setState((state) => {
    if (state.activeCommit?.blob?.id === panelId) {
      const nextBlob = stepPanelBlobVisit(state.activeCommit.blob, by);
      if (nextBlob === state.activeCommit.blob) return state;
      const updatedCommit: CommitTab = { ...state.activeCommit, blob: nextBlob };
      return {
        activeCommit: updatedCommit,
        commitTabs: state.commitTabs.map((t) => (t.tab === updatedCommit.tab ? updatedCommit : t)),
        hoveredBlameOid: null,
        focusLine: nextBlob.line != null ? `RIGHT:${nextBlob.line}` : null,
      };
    }
    const existing = state.panels.panels.find((p) => p.id === panelId);
    if (!existing) return state;
    const updated = stepPanelBlobVisit(existing, by);
    if (updated === existing) return state;
    return {
      panels: {
        ...state.panels,
        panels: state.panels.panels.map((p) => (p.id === panelId ? updated : p)),
      },
      hoveredBlameOid: null,
      focusLine: updated.line != null ? `RIGHT:${updated.line}` : null,
    };
  });
};

/** Sets which surface ("diff" | "blob") is active inside CommitViewer. */
export const setCommitActiveSurface = (surface: "diff" | "blob"): void => {
  useUi.setState((state) => {
    if (state.commitActiveSurface === surface) return state;
    const active = state.activeCommit;
    if (!active?.blob) return { commitActiveSurface: surface };
    const updated: CommitTab = { ...active, activeSurface: surface };
    return {
      commitActiveSurface: surface,
      activeCommit: updated,
      commitTabs: state.commitTabs.map((t) => (t.tab === updated.tab ? updated : t)),
    };
  });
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
    if (
      state.activeCommit?.blob?.id === id ||
      (state.commitBlobPanelId === id && !state.panels.panels.some((p) => p.id === id))
    ) {
      let nextFind = state.find;
      if (id in state.find) {
        nextFind = { ...state.find };
        delete nextFind[id];
      }
      let nextActiveCommit = state.activeCommit;
      let nextCommitTabs = state.commitTabs;
      if (nextActiveCommit?.blob?.id === id) {
        const { blob: _b, activeSurface: _s, ...rest } = nextActiveCommit;
        nextActiveCommit = rest;
        nextCommitTabs = state.commitTabs.map((t) => (t.tab === rest.tab ? rest : t));
      }
      return {
        find: nextFind,
        commitBlobPanelId: null,
        commitActiveSurface: "diff",
        activeCommit: nextActiveCommit,
        commitTabs: nextCommitTabs,
      };
    }

    const panels = closePanel(state.panels, id);
    if (panels === state.panels) return state;

    const survivingId = panels.active;
    const isSameActive = state.panels.active === survivingId;
    const isSamePath = activePanelPath(panels) === state.path;
    const prKey = state.pr ? state.pr.locator : "none";
    const survivingAnchors =
      panelAnchors.get(`${prKey}|${survivingId}`) ?? panelAnchors.get(`${prKey}|main`);
    const nextFocusLine =
      (isSameActive || isSamePath ? state.focusLine : null) ?? survivingAnchors?.focusLine ?? null;

    let nextFind = state.find;
    if (id in state.find) {
      nextFind = { ...state.find };
      delete nextFind[id];
    }

    return {
      panels,
      find: nextFind,
      ...(state.commitBlobPanelId === id
        ? { commitBlobPanelId: null, commitActiveSurface: "diff" as const }
        : {}),
      // A closed panel's id can never come back (ids are minted, never reused),
      // so every scope's memory of it is dead weight — and would otherwise be
      // restored onto a panel that no longer exists.
      locations: prune(state.locations, null, new Set(panels.panels.map((panel) => panel.id))),
      path: activePanelPath(panels),
      dir: activePanelDir(panels),
      focusLine: nextFocusLine,
      composer: isSameActive || isSamePath ? state.composer : null,
      fileComposerPath: isSameActive || isSamePath ? state.fileComposerPath : null,
      lineSelection: isSameActive ? state.lineSelection : selectionIn(state, panels),
      noteForm: isSameActive || isSamePath ? state.noteForm : null,
    };
  });
};

/** Replaces the whole panel layout — used when a serialized layout is restored. */
export const adoptPanelLayout = (panels: PanelLayout): void => {
  useUi.setState({ panels, path: activePanelPath(panels), dir: activePanelDir(panels) });
};

/** Opens the whole-file comment composer for `path` (closing the line composer, if any). */
export {
  composerDraftKey,
  conversationDraftKey,
  editDraftKey,
  fileDraftKey,
  lineDraftKey,
  replyDraftKey,
};

/**
 * Records unsent composer text (blur, unmount) with exact whitespace; blank text drops the entry
 * and its metadata — the one way to clear a draft.
 */
export const saveDraft = (key: string, text: string, meta?: DraftMeta): void => {
  useUi.setState((state) => {
    const isEmpty = text.trim().length === 0;
    const prevText = state.drafts[key];
    const prevMeta = state.draftMeta[key];
    if (isEmpty) {
      if (prevText === undefined && prevMeta === undefined) return state;
      const drafts = { ...state.drafts };
      delete drafts[key];
      if (prevMeta === undefined) return { drafts };
      const draftMeta = { ...state.draftMeta };
      delete draftMeta[key];
      return { drafts, draftMeta };
    }
    const metaUnchanged = meta === undefined || JSON.stringify(prevMeta) === JSON.stringify(meta);
    if (prevText === text && metaUnchanged) return state;
    const drafts = prevText === text ? state.drafts : { ...state.drafts, [key]: text };
    const draftMeta = metaUnchanged ? state.draftMeta : { ...state.draftMeta, [key]: meta };
    return { drafts, draftMeta };
  });
};

/**
 * `saveDraft`, but into `pr`'s own tab: the active one, or its stashed
 * snapshot when another tab is active now — what a post that fails after the
 * user switched PRs restores into. A PR with no tab any more has nowhere to
 * keep it.
 */
/** The draft stored under `key` for `pr`: the open PR's, or a background tab's saved one. */
export const draftOf = (pr: PrLocated, key: string): string | undefined => {
  const state = useUi.getState();
  if (state.pr && sameKey(state.pr, pr)) return state.drafts[key];
  return state.stash[pr.locator]?.drafts[key];
};

export const saveDraftFor = (pr: PrLocated, key: string, text: string, meta?: DraftMeta): void => {
  const state = useUi.getState();
  if (state.pr && sameKey(state.pr, pr)) {
    saveDraft(key, text, meta);
    return;
  }
  let persistedPatch: Partial<PrUiState> | null = null;
  useUi.setState((current) => {
    const tab = pr.locator;
    const snapshot = current.stash[tab];
    if (!snapshot) return current;
    const isEmpty = text.trim().length === 0;
    const prevText = snapshot.drafts[key];
    const prevMeta = snapshot.draftMeta[key];
    if (isEmpty) {
      if (prevText === undefined && prevMeta === undefined) return current;
      const drafts = { ...snapshot.drafts };
      delete drafts[key];
      const draftMeta =
        prevMeta === undefined
          ? snapshot.draftMeta
          : (() => {
              const next = { ...snapshot.draftMeta };
              delete next[key];
              return next;
            })();
      persistedPatch = { drafts, draftMeta };
      return { stash: { ...current.stash, [tab]: { ...snapshot, drafts, draftMeta } } };
    }
    const metaUnchanged = meta === undefined || JSON.stringify(prevMeta) === JSON.stringify(meta);
    if (prevText === text && metaUnchanged) return current;
    const drafts = prevText === text ? snapshot.drafts : { ...snapshot.drafts, [key]: text };
    const draftMeta = metaUnchanged ? snapshot.draftMeta : { ...snapshot.draftMeta, [key]: meta };
    persistedPatch = { drafts, draftMeta };
    return { stash: { ...current.stash, [tab]: { ...snapshot, drafts, draftMeta } } };
  });
  if (persistedPatch !== null) persistPr(pr, persistedPatch);
};

/**
 * The key unfinished text is kept under. `on`: the row it was typed at. `postsTo`: for a
 * comment, the changed ancestor it will be posted on.
 */
export const unfinishedNoteKey = (
  target:
    | { kind: "note"; on: UnfinishedPlace }
    | { kind: "comment"; on: UnfinishedPlace; postsTo: UnfinishedPlace },
): string => {
  const place = (at: UnfinishedPlace): unknown[] => [at.path, at.side, at.line, at.content];
  return JSON.stringify(
    target.kind === "note"
      ? [target.kind, place(target.on)]
      : [target.kind, place(target.on), place(target.postsTo)],
  );
};

/** What `unfinishedNoteKey` put in `key`: what was being written, and the row it was typed at. */
export const parseUnfinishedNoteKey = (
  key: string,
): { kind: "note" | "comment"; on: UnfinishedPlace } => {
  const [kind, [path, side, line, content]]: ["note" | "comment", [string, Side, number, string]] =
    JSON.parse(key);
  return { kind, on: { path, side, line, content } };
};

/** Changes `pr`'s own unfinished notes, whether its tab is the active one or stashed. */
const patchUnfinishedNotes = (
  pr: PrLocated,
  change: (notes: PrSnapshot["unfinishedNotes"]) => PrSnapshot["unfinishedNotes"],
): void =>
  useUi.setState((state) => {
    if (state.pr && sameKey(state.pr, pr)) {
      const unfinishedNotes = change(state.unfinishedNotes);
      return unfinishedNotes === state.unfinishedNotes ? state : { unfinishedNotes };
    }
    const snapshot = state.stash[pr.locator];
    if (!snapshot) return state;
    const unfinishedNotes = change(snapshot.unfinishedNotes);
    return unfinishedNotes === snapshot.unfinishedNotes
      ? state
      : { stash: { ...state.stash, [pr.locator]: { ...snapshot, unfinishedNotes } } };
  });

const withoutNote = (
  notes: PrSnapshot["unfinishedNotes"],
  key: string,
): PrSnapshot["unfinishedNotes"] => {
  if (!(key in notes)) return notes;
  const next = { ...notes };
  delete next[key];
  return next;
};

/** Keeps `value` for `pr`; an empty one drops the entry. */
export const saveUnfinishedNote = (pr: PrLocated, key: string, value: UnfinishedNote): void =>
  patchUnfinishedNotes(pr, (notes) =>
    value.name === "" && value.body === "" ? withoutNote(notes, key) : { ...notes, [key]: value },
  );

/**
 * Drops it from `pr`'s own tab, active or not. With `sent`, only if the text is still what was
 * sent. Whether it dropped any.
 */
export const dropUnfinishedNote = (pr: PrLocated, key: string, sent?: UnfinishedNote): boolean => {
  let dropped = false;
  patchUnfinishedNotes(pr, (notes) => {
    const kept = notes[key];
    if (sent !== undefined && (kept?.name !== sent.name || kept.body !== sent.body)) return notes;
    dropped = kept !== undefined;
    return withoutNote(notes, key);
  });
  return dropped;
};

/** Drops multiple draft keys in one batch (e.g. orphan pruning after a comment/review delete). */
export const clearDrafts = (keys: readonly string[]): void => {
  if (keys.length === 0) return;
  useUi.setState((state) => {
    let changedDrafts = false;
    let changedMeta = false;
    const drafts = { ...state.drafts };
    const draftMeta = { ...state.draftMeta };
    for (const key of keys) {
      if (key in drafts) {
        delete drafts[key];
        changedDrafts = true;
      }
      if (key in draftMeta) {
        delete draftMeta[key];
        changedMeta = true;
      }
    }
    if (!changedDrafts && !changedMeta) return state;
    return {
      ...(changedDrafts ? { drafts } : {}),
      ...(changedMeta ? { draftMeta } : {}),
    };
  });
};

/**
 * Records `owner` (an identity's user id) on drafts that have none yet, keeping
 * the rest of their metadata — so their targets are later judged only as that
 * identity (`draftUpkeep`).
 */
export const recordDraftOwner = (keys: readonly string[], owner: string): void => {
  if (keys.length === 0) return;
  useUi.setState((state) => {
    let draftMeta: Record<string, DraftMeta> | null = null;
    for (const key of keys) {
      if (state.drafts[key] === undefined || state.draftMeta[key]?.owner !== undefined) continue;
      draftMeta ??= { ...state.draftMeta };
      draftMeta[key] = { ...state.draftMeta[key], owner };
    }
    return draftMeta === null ? state : { draftMeta };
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
        panels = setSection(panels, panelId, path);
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

export const closeFileComposer = (path?: string): void =>
  useUi.setState((state) =>
    path === undefined || state.fileComposerPath === path ? { fileComposerPath: null } : {},
  );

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
  /** The versions of the rows it is made on (`revsAt`). */
  revs: SideRevs | null = null,
): void => {
  useUi.setState((state) => {
    if (state.activeCommit !== null) {
      const anchor = extend
        ? (state.lineSelection ??
          (state.focusLine?.startsWith(`${side}:`)
            ? startSelection(path, side, Number(state.focusLine.slice(side.length + 1)), revs)
            : null))
        : null;
      return {
        commitActiveSurface: "diff" as const,
        lineSelection: extend
          ? extendSelection(anchor, path, side, line, revs)
          : startSelection(path, side, line, revs),
        ...(extend ? {} : { focusLine: `${side}:${line}` }),
      };
    }

    const isDockPanel = !panelId || state.panels.panels.some((p) => p.id === panelId);
    if (!isDockPanel) {
      if (!extend) {
        return { lineSelection: startSelection(path, side, line, revs) };
      }
      const anchor =
        state.lineSelection && state.lineSelection.path === path ? state.lineSelection : null;
      return {
        lineSelection: extendSelection(anchor, path, side, line, revs),
      };
    }

    let panels = state.panels;
    let currentPath = path;
    let dir = state.dir;

    const isPanelSwitch = Boolean(panelId && state.panels.active !== panelId);
    if (isPanelSwitch) {
      panels = activatePanel(panels, panelId!);
      const panel = panels.panels.find((p) => p.id === panelId);
      if (panel) {
        panels = setSection(panels, panelId!, path);
        currentPath = path;
        dir = panel.dir;
      }
    }

    if (!extend || isPanelSwitch) {
      return {
        panels,
        path: currentPath,
        dir,
        lineSelection: startSelection(path, side, line, revs),
        focusLine: `${side}:${line}`,
      };
    }
    const anchor =
      state.lineSelection ??
      (state.path === path && state.focusLine?.startsWith(`${side}:`)
        ? startSelection(path, side, Number(state.focusLine.slice(side.length + 1)), revs)
        : null);
    return {
      panels,
      path: currentPath,
      dir,
      lineSelection: extendSelection(anchor, path, side, line, revs),
    };
  });
};

/** Gutter drag: extends the in-progress selection to the hovered line. */
export const dragLineSelection = (
  path: string,
  side: Side,
  line: number,
  revs: SideRevs | null = null,
): void => {
  useUi.setState((state) =>
    state.lineSelection
      ? { lineSelection: extendSelection(state.lineSelection, path, side, line, revs) }
      : state,
  );
};

export const clearLineSelection = (): void => {
  useUi.setState((state) => (state.lineSelection ? { lineSelection: null } : state));
};

/** Sets the focused gutter line, shared by click-to-focus and Notes-panel jumps. */
export const focusOn = (side: Side, line: number, targetPath?: string, panelId?: string): void =>
  useUi.setState((state) => {
    if (state.activeCommit !== null) {
      return {
        commitActiveSurface: "diff" as const,
        focusLine: `${side}:${line}`,
      };
    }

    const isDockPanel = !panelId || state.panels.panels.some((p) => p.id === panelId);
    if (!isDockPanel) return state;

    let panels = state.panels;
    let path = targetPath ?? state.path;
    let dir = state.dir;

    if (panelId && state.panels.active !== panelId) {
      panels = activatePanel(panels, panelId);
      const panel = panels.panels.find((p) => p.id === panelId);
      if (panel) {
        if (targetPath) panels = setSection(panels, panelId, targetPath);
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

/** Opens the review drawer with the focus on one of its drafts. */
export const openReviewDrawer = (target: DrawerTarget): void => {
  useUi.setState({ drawerOpen: true, drawerTarget: target });
};

/**
 * Opens the Artifacts tab on the artifact `key` (the tab consumes the key once), on exactly the
 * version `fingerprint` names when given one. Returns the request, for `clearArtifactsOpenKey`.
 */
export const openArtifact = (key: string, fingerprint?: string): ArtifactsOpenRequest | null => {
  const pr = useUi.getState().pr;
  if (pr === null) return null;
  const request = {
    locator: pr.locator,
    key,
    ...(fingerprint === undefined ? {} : { fingerprint }),
  };
  useUi.setState({ artifactsOpenRequest: request });
  setInspectorTab("artifacts");
  return request;
};

/**
 * The Artifacts tab has consumed, can't find or no longer waits for what `openArtifact` asked.
 * Given a request, clears only that one, never a newer.
 */
export const clearArtifactsOpenKey = (request?: ArtifactsOpenRequest | null): void => {
  if (request !== undefined && useUi.getState().artifactsOpenRequest !== request) return;
  useUi.setState({ artifactsOpenRequest: null });
};

/**
 * Sets the active tab on the Inspector and ensures it is open. The Conversation takes the focus
 * unless `focus` is false.
 */
export const setInspectorTab = (
  tab: InspectorTab,
  { focus = true }: { focus?: boolean } = {},
): void => {
  setDockState((state) => {
    const nextInspector: InspectorState = { open: true, tab };
    const adoptActiveRabbitHole =
      tab === "rabbit" && state.rabbitHole !== null && state.rabbitHolePlacement !== "inspector";
    persistGlobal({
      inspectorDefault: nextInspector,
      conversationDefault: true,
      ...(adoptActiveRabbitHole ? { rabbitHolePlacement: "inspector" } : {}),
    });
    return {
      inspector: nextInspector,
      ...(adoptActiveRabbitHole ? { rabbitHolePlacement: "inspector" as const } : {}),
      conversationOpen: tab === "convo",
      inboxOpen: tab === "inbox",
      notesPanelOpen: tab === "notes",
      conversationFocusNonce:
        tab === "convo" && focus ? state.conversationFocusNonce + 1 : state.conversationFocusNonce,
    };
  });
};

/** What `account` asks AI in the tab `locator`. */
export const selectAsk = (state: UiState, locator: string, account: string): AskState =>
  state.asks[locator]?.[account] ?? EMPTY_ASK;

/** Changes that; nothing for a tab closed meanwhile. */
export const updateAsk = (
  locator: string,
  account: string,
  change: (state: AskState) => AskState,
): void => {
  useUi.setState((state) => {
    if (state.pr?.locator !== locator && !state.tabs.some((tab) => tab.locator === locator)) {
      return state;
    }
    const before = selectAsk(state, locator, account);
    const after = change(before);
    if (after === before) return state;
    return { asks: { ...state.asks, [locator]: { ...state.asks[locator], [account]: after } } };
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
 * Opens the Conversation pane and puts the keyboard in its reply composer.
 */
export const focusConversationReply = (): void => {
  useUi.setState(() => {
    const nextInspector: InspectorState = { open: true, tab: "convo" };
    persistGlobal({ inspectorDefault: nextInspector, conversationDefault: true });
    return {
      inspector: nextInspector,
      conversationOpen: true,
      inboxOpen: false,
      notesPanelOpen: false,
      conversationReplyFocusRequest: true,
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
export const openExclusiveModal = (
  which: ModalKind,
  options?: {
    readonly selectorInitialQuery?: string;
    readonly selectorCommandMode?: boolean;
    readonly helpInitialTab?: HelpTab | null;
  },
): void =>
  useUi.setState((state) => {
    const selectorInitialQuery = which === "selector" ? (options?.selectorInitialQuery ?? "") : "";
    const selectorCommandMode =
      which === "selector"
        ? (options?.selectorCommandMode ?? selectorInitialQuery.trimStart().startsWith(">"))
        : false;
    const modalPatch = {
      activeModal: which,
      selectorInitialQuery,
      selectorCommandMode,
      helpInitialTab: which === "help" ? (options?.helpInitialTab ?? null) : null,
    };
    if (state.activeModal !== null) return modalPatch;
    const opener = document.activeElement;
    return {
      ...modalPatch,
      modalOpener: opener,
      modalOpenerFallback:
        opener instanceof Element ? opener.closest(`[${TOOLTIP_TRIGGER_ATTR}]`) : null,
    };
  });

export const setSelectorCommandMode = (selectorCommandMode: boolean): void => {
  useUi.setState((state) =>
    state.selectorCommandMode === selectorCommandMode ? state : { selectorCommandMode },
  );
};

export const openCommandPalette = (): void => {
  openExclusiveModal("selector", { selectorInitialQuery: "> ", selectorCommandMode: true });
};

export const openHelpTab = (tab: HelpTab): void => {
  openExclusiveModal("help", { helpInitialTab: tab });
};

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

/** Opens the identity chip menu of the PR `prKey`, or closes it (null). */
export const setIdentityMenuOpenFor = (prKey: string | null): void =>
  useUi.setState((state) =>
    state.identityMenuOpenFor === prKey ? state : { identityMenuOpenFor: prKey },
  );

/** The stop of a walkthrough the changed-since-review panel was opened from, and the panel showing it. */
export interface SinceNoticeStop {
  readonly stop: StopRef;
  readonly panelId: string;
}

/** Where something was asked for: a panel, and the stop it was on, if any. */
export interface AskedAt {
  readonly panelId: string;
  readonly stop: StopRef | undefined;
}

/** What is asked for now is asked from here: the active panel, unless one is named. */
export const askedNow = (panelId?: string): AskedAt => {
  const { active, panels } = useUi.getState().panels;
  const id = panelId ?? active;
  return { panelId: id, stop: panels.find((panel) => panel.id === id)?.stop };
};

/** Whether the panel something was asked from is still there, on the stop, or off one, it was. */
export const isStillAt = ({ panels }: UiState, { stop, panelId }: AskedAt): boolean =>
  panels.panels.some((panel) => panel.id === panelId && isSameStopRef(panel.stop, stop));

/**
 * Opens the changed-since-review panel for the PR on screen: every entry, or `only` those head
 * paths'. Asked for from a stop, it marks nothing of other stops.
 */
export const openSinceNotice = (
  only: readonly string[] | null = null,
  { panelId, stop }: Partial<AskedAt> = {},
): void => {
  const { pr } = useUi.getState();
  if (!pr) return;
  const from = stop === undefined || panelId === undefined ? undefined : { stop, panelId };
  useUi.setState({
    sinceNotice: { prKey: pr.locator, only, ...(from === undefined ? {} : { from }) },
  });
};

/** Shows every entry in the open changed-since-review panel. */
export const showAllSince = (): void => {
  const notice = useUi.getState().sinceNotice;
  if (notice !== null && notice.only !== null) {
    useUi.setState({ sinceNotice: { ...notice, only: null } });
  }
};

/** Closes the changed-since-review panel. */
export const closeSinceNotice = (): void => {
  if (useUi.getState().sinceNotice !== null) useUi.setState({ sinceNotice: null });
};

/** Has the places with the same edit as `source` looked for, once it is marked. */
export const seekSameEdits = (source: EditSource): void =>
  useUi.setState(({ sameEdits }) => ({ sameEdits: { ...sameEdits, newest: source } }));

/** The server took the mark `source`: nothing, if it is not looked for anymore. */
export const noteSameEditsMarked = (source: EditSource): void => {
  const { sameEdits } = useUi.getState();
  if (sameEdits.newest !== source) return;
  useUi.setState({ sameEdits: { ...sameEdits, newest: { ...source, isMarked: true } } });
};

/** Shows `found`, what the places of `source` make; null leaves an older mark's offer there is. */
export const settleSameEdits = (source: EditSource, found: SameEditOffer | null): void => {
  const { newest, offer } = useUi.getState().sameEdits;
  if (source === newest) {
    useUi.setState({ sameEdits: { newest: null, offer: found ?? offer } });
  } else if (source === offer?.source) {
    useUi.setState({ sameEdits: { newest, offer: found } });
  }
};

export const dropSameEdits = (): void =>
  useUi.setState({ sameEdits: { newest: null, offer: null } });

/** The identity a source confirmation asks about: a PR tab's, by login; null for the active one. */
export interface ConfirmIdentity {
  readonly identityKey: string;
  readonly login: string;
}

/** The shared answer to "keep this credential source?": true for Keep, false otherwise. */
export interface PendingConfirmation {
  /** Whose source the question is about; null for the active identity of `host`. */
  readonly identity: ConfirmIdentity | null;
  /** The server the write was refused by; null while none is known. */
  readonly host: string | null;
  readonly promise: Promise<boolean>;
  readonly settle: (confirmed: boolean) => void;
}

/**
 * Opens the source confirmation dialog (spec §13) about `identity` (a PR
 * tab's identity, or null for the active one) of `host` and resolves with the user's
 * answer: true once Keep has confirmed the source on the server, false for
 * Choose another, a close, or an account change. Concurrent writes about the
 * same identity share the one pending promise, so one dialog answers them
 * all; a question about another identity waits for the open one to settle.
 *
 * The confirmation dialog registers this as `api()`'s unconfirmed-write
 * handler (`setUnconfirmedWriteHandler`) while it is mounted.
 *
 * A custom mechanism (AGENTS.md §7): the gate must sit at the single
 * request choke point (`api()`), because the server refuses EVERY write
 * until the source is confirmed. TanStack Query's `retry` cannot wait for
 * a user's answer, and gating each of the 20+ mutation call sites with
 * their own `onError` would duplicate the same dialog wiring in each.
 */
export const awaitIdentityConfirmation = async (
  identity: ConfirmIdentity | null,
  host: string | null,
): Promise<boolean> => {
  const pending = useUi.getState().pendingConfirmation;
  if (pending !== null) {
    if (pending.host === host && pending.identity?.identityKey === identity?.identityKey) {
      return pending.promise;
    }
    await pending.promise;
    return awaitIdentityConfirmation(identity, host);
  }
  let settle!: (confirmed: boolean) => void;
  const promise = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  useUi.setState({ pendingConfirmation: { identity, host, promise, settle } });
  return promise;
};

/**
 * Answers the pending source confirmation, if any, and closes its dialog.
 * When `expected` is passed, settles only if that entry is still current so
 * a late resolution from a cancelled sheet cannot settle a later queued one.
 */
export const settleIdentityConfirmation = (
  confirmed: boolean,
  expected?: PendingConfirmation,
): void => {
  const pending = useUi.getState().pendingConfirmation;
  if (pending === null || (expected !== undefined && pending !== expected)) return;
  useUi.setState({ pendingConfirmation: null });
  pending.settle(confirmed);
};

/** The shared answer to "who posts this PR's writes?": true for Post as, false otherwise. */
export interface PendingIdentityQuestion {
  readonly pr: PrLocated;
  readonly promise: Promise<boolean>;
  readonly settle: (post: boolean) => void;
}

/**
 * Opens the identity question (spec §8.2) for `pr` and resolves with the
 * user's answer: true once Post as has kept the tab's identity, false
 * for Switch or Cancel. Concurrent writes of the same PR share the one
 * pending promise; another PR's question waits for the open one to settle.
 * Registered by the question as `api()`'s unanswered-write handler.
 */
export const awaitIdentityAnswer = async (pr: PrLocated): Promise<boolean> => {
  const pending = useUi.getState().pendingIdentityQuestion;
  if (pending !== null) {
    if (sameKey(pending.pr, pr)) return pending.promise;
    await pending.promise;
    return awaitIdentityAnswer(pr);
  }
  let settle!: (post: boolean) => void;
  const promise = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  useUi.setState({ pendingIdentityQuestion: { pr, promise, settle } });
  return promise;
};

/**
 * Answers the pending identity question, if any, and closes it.
 * When `expected` is passed, settles only if that entry is still current so
 * a late resolution from a cancelled sheet cannot settle a later queued one.
 */
export const settleIdentityAnswer = (post: boolean, expected?: PendingIdentityQuestion): void => {
  const pending = useUi.getState().pendingIdentityQuestion;
  if (pending === null || (expected !== undefined && pending !== expected)) return;
  useUi.setState({ pendingIdentityQuestion: null });
  pending.settle(post);
};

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
  const trigger = document.querySelector<HTMLElement>('[data-focus-fallback="sessions-trigger"]');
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
    return {
      activeModal: null,
      selectorInitialQuery: "",
      selectorCommandMode: false,
      helpInitialTab: null,
      modalOpener: null,
      modalOpenerFallback: null,
    };
  });

/** Whether the reader has a dialog open, one of the three or another. */
export const dialogOpen = (state: UiState): boolean =>
  state.activeModal !== null ||
  state.drawerOpen ||
  state.lightboxImage !== null ||
  state.moveComparisonOpen !== null ||
  state.pendingConfirmation !== null ||
  state.pendingIdentityQuestion !== null;

/** Builds the single keyboard gate snapshot used across find, review nav, Command Palette, and workspace shortcuts. */
export const buildShortcutGateSnapshot = (
  ui: UiState,
  options: {
    readonly prReady: boolean;
    readonly signedOut: boolean;
    readonly activeModalOverride?: unknown;
  },
): ShortcutGateSnapshot => {
  const activePanel = ui.panels.panels.find((panel) => panel.id === ui.panels.active);
  return {
    signedOut: options.signedOut,
    activeModal:
      options.activeModalOverride !== undefined ? options.activeModalOverride : ui.activeModal,
    drawerOpen: ui.drawerOpen,
    lightboxOpen: ui.lightboxImage !== null,
    sessionsMenuOpen: ui.sessionsMenuOpen,
    prReady: options.prReady,
    hasPr: ui.pr !== null,
    inCommitTab: ui.activeCommit !== null,
    activePanelKind:
      ui.activeCommit !== null
        ? ui.commitBlobPanelId !== null && ui.commitActiveSurface === "blob"
          ? "blob"
          : "diff"
        : activePanel
          ? (activePanel.kind ?? "diff")
          : undefined,
  };
};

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

/**
 * Moves the inbox cursor to `id` (null collapses the expanded thread). Closes
 * any open reply composer: a reader stepping through the queue lands on the
 * thread's actions, never in a text box that would swallow the next key. The
 * composer's text survives as the thread's draft.
 */
export const setInboxCursor = (id: string | null): void =>
  useUi.setState({ inboxCursor: id, inboxReplyTo: null });

/**
 * Opens or closes `threadId`'s inbox reply composer. Closing only closes that
 * thread's: a reply that lands after the reader opened another composer
 * leaves that one alone.
 */
export const setInboxReplyOpen = (threadId: string, open: boolean): void =>
  useUi.setState((state) =>
    open
      ? { inboxReplyTo: threadId }
      : state.inboxReplyTo === threadId
        ? { inboxReplyTo: null }
        : {},
  );

export const setInboxFilter = (inboxFilter: InboxFilter): void => useUi.setState({ inboxFilter });

/** Collapses or expands one thread, overriding the tab's `commentsMode` for it. */
export const setThreadCollapsed = (id: string, collapsed: boolean): void =>
  useUi.setState((state) =>
    state.collapsedThreads[id] === collapsed
      ? state
      : { collapsedThreads: { ...state.collapsedThreads, [id]: collapsed } },
  );

/** Expands one thread whatever the mode: what a jump, a reply or a new post needs. */
export const expandThread = (id: string): void => setThreadCollapsed(id, false);

/**
 * Collapses or expands every thread. Clears the per-thread choices, so what
 * the reader sees afterwards is exactly the mode. Text being typed in a thread
 * is a draft (`replyDraftKey`, `editDraftKey`), so hiding it loses nothing.
 */
export const setCommentsMode = (commentsMode: CommentsMode): void =>
  useUi.setState({ commentsMode, collapsedThreads: {} });

/** "Collapse comments" / "Expand unresolved" (the toolbar toggle and `h`). */
export const toggleCommentsCollapsed = (): void =>
  setCommentsMode(useUi.getState().commentsMode === "collapsed" ? "open" : "collapsed");

/** Drops overrides for threads the review no longer has (see `pruneCollapseOverrides`). */
export const pruneThreadCollapse = (threadIds: Iterable<string>): void =>
  useUi.setState((state) => {
    const collapsedThreads = pruneCollapseOverrides(state.collapsedThreads, threadIds);
    return collapsedThreads === state.collapsedThreads ? state : { collapsedThreads };
  });

export const openLineComposer = (
  side: Side,
  line: number,
  targetPath?: string,
  panelId?: string,
  draftKey?: string,
): void =>
  useUi.setState((state) => {
    const path = targetPath ?? state.path;
    return {
      composer: {
        path,
        side,
        line,
        ...(panelId ? { panelId } : {}),
        ...(draftKey ? { draftKey } : {}),
      },
      noteForm: null,
    };
  });

/** Opens the inline "new note" form on one line, closing any other open form. */
export const openNoteForm = (
  side: Side,
  line: number,
  targetPath?: string,
  panelId?: string,
): void =>
  useUi.setState((state) => {
    const isDockPanel = !panelId || state.panels.panels.some((p) => p.id === panelId);
    if (!isDockPanel) {
      return {
        noteForm: { side, line, path: targetPath ?? state.path, panelId },
        composer: null,
      };
    }

    let panels = state.panels;
    let path = targetPath ?? state.path;
    let dir = state.dir;

    if (panelId && state.panels.active !== panelId) {
      panels = activatePanel(panels, panelId);
      const panel = panels.panels.find((p) => p.id === panelId);
      if (panel) {
        if (targetPath) panels = setSection(panels, panelId, targetPath);
        path = targetPath ?? panel.path;
        dir = panel.dir;
      }
    } else if (dir !== null && path !== null && activePanelPath(panels) !== path) {
      // A press on a line of another file of the folder moves `path` alone (`beginLineSelection`),
      // and a form shows only in the file its panel is on.
      panels = setSection(panels, panels.active, path);
    }

    return {
      panels,
      path,
      dir,
      focusLine: `${side}:${line}`,
      noteForm: { side, line, path },
      composer: null,
    };
  });

/** The note form as the rows show it: none while it awaits its own. */
export const selectNoteForm = ({ noteForm }: Pick<UiState, "noteForm">): NoteFormTarget | null =>
  noteForm?.awaitsRows ? null : noteForm;

export const closeNoteForm = (): void => useUi.setState({ noteForm: null });

/* ------------------------------------------------------------ globals */

let toastTimer: ReturnType<typeof setTimeout> | undefined;

/** How long a plain toast stays up, and one offering an action (time to reach it). */
export const TOAST_MS = 2600;
export const ACTION_TOAST_MS = 6000;

/**
 * Shows `message`, replacing any toast already up. An `action` renders as a
 * button that runs it and dismisses the toast; a later toast withdraws it.
 */
export const toast = (message: string, action?: ToastAction): void => {
  useUi.setState({ toast: action ? { message, action } : { message } });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(
    () => useUi.setState({ toast: null }),
    action ? ACTION_TOAST_MS : TOAST_MS,
  );
};

/** Dismisses the current toast (and its timer). */
export const dismissToast = (): void => {
  clearTimeout(toastTimer);
  useUi.setState({ toast: null });
};

/** Dismisses the current toast if its action key matches `key`. */
export const dismissToastFor = (key: string): void => {
  const current = useUi.getState().toast;
  if (current?.action?.key === key) {
    dismissToast();
  }
};

export const setView = (view: ViewMode): void => {
  useUi.setState({ view });
  persistGlobal({ view });
};

export { setHideWhitespace } from "./lib/whitespaceMode.ts";

export const setShowCiAnnotations = (showCiAnnotations: boolean): void => {
  useUi.setState({ showCiAnnotations });
  persistGlobal({ showCiAnnotations });
};

export const setShowDependencyInsights = (showDependencyInsights: boolean): void => {
  useUi.setState({ showDependencyInsights });
  persistGlobal({ showDependencyInsights });
};

export const setWrap = (wrap: boolean): void => {
  useUi.setState({ wrap });
  persistGlobal({ wrap });
};

export const setTreeView = (treeView: boolean): void => {
  useUi.setState({ treeView });
  persistGlobal({ treeView });
};

export const setFileFilterQuery = (query: string): void => {
  useUi.setState((state) => ({
    filter: fileFilter(query, state.filter),
  }));
};

export const toggleFileFilterRegex = (): void => {
  useUi.setState((state) => ({
    filter: fileFilter(state.filter.query, {
      regex: !state.filter.regex,
      caseSensitive: state.filter.caseSensitive,
    }),
  }));
};

export const toggleFileFilterCase = (): void => {
  useUi.setState((state) => ({
    filter: fileFilter(state.filter.query, {
      regex: state.filter.regex,
      caseSensitive: !state.filter.caseSensitive,
    }),
  }));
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

const blobBlameToggles = new Map<string, () => void>();

export const registerBlobBlame = (panelId: string, toggle: () => void): (() => void) => {
  blobBlameToggles.set(panelId, toggle);
  return () => {
    if (blobBlameToggles.get(panelId) === toggle) {
      blobBlameToggles.delete(panelId);
    }
  };
};

/**
 * A moved-code comparison dialog shows `shown`: `moveComparisonOpen` names it until the answer is
 * called (the dialog closes), unless another dialog opened meanwhile.
 */
export const showMoveComparison = (shown: MoveComparisonShown): (() => void) => {
  useUi.setState({ moveComparisonOpen: shown });
  return () => {
    if (useUi.getState().moveComparisonOpen === shown) useUi.setState({ moveComparisonOpen: null });
  };
};

export const toggleDiffBlameGutter = (): void => {
  useUi.setState((state) => ({ blameGutterOpen: !state.blameGutterOpen }));
};

export const toggleBlameGutter = (): void => {
  const state = useUi.getState();
  if (
    state.activeCommit !== null &&
    state.commitActiveSurface === "blob" &&
    state.activeCommit.blob
  ) {
    blobBlameToggles.get(state.activeCommit.blob.id)?.();
    return;
  }
  if (state.activeCommit === null) {
    const activePanel = state.panels.panels.find((p) => p.id === state.panels.active);
    if (activePanel?.kind === "blob") {
      blobBlameToggles.get(activePanel.id)?.();
      return;
    }
  }
  toggleDiffBlameGutter();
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

/** Whether an open trace belongs in the slot below the diff. */
export const traceDocked = (s: UiState): boolean =>
  s.rabbitHole !== null &&
  effectiveRabbitHolePlacement(s.rabbitHolePlacement, s.pr !== null, s.activeCommit !== null) ===
    "dock";

/** What the slot below the diff shows. The only place that decides. */
export const dockOccupant = (s: UiState): "search" | "rabbit" | null =>
  selectSearchOpen(s) ? "search" : traceDocked(s) ? "rabbit" : null;

/**
 * Makes a change that may open, close or swap what is docked below the diff. When it does, the
 * diff's height is about to change, so its panes are told to hold the reader's place first.
 */
const setDockState = (change: (state: UiState) => Partial<UiState>): void => {
  const state = useUi.getState();
  const patch = change(state);
  if (dockOccupant({ ...state, ...patch }) !== dockOccupant(state)) holdPanes();
  useUi.setState(patch);
};

/** `state`'s searches with the active tab's changed; the same ones when it has no search yet. */
const patchSearch = (state: UiState, patch: Partial<SearchTab>): SearchTabs => {
  const key = searchTabKey(state);
  const search = selectSearch(state);
  return key === null || search === null
    ? state.searches
    : { ...state.searches, [key]: { ...search, ...patch } };
};

/** The reader picks a mode: it is remembered, and replaces the one a prefill asked for. */
export const setSearchMode = (searchMode: PanelMode): void => {
  useUi.setState((state) => ({
    searchMode,
    searches: patchSearch(state, {
      modeOverride: null,
      // No result of code is one of the discussion.
      ...((selectSearchMode(state) === "discussion") === (searchMode === "discussion")
        ? {}
        : { selected: null }),
    }),
  }));
  persistGlobal({ searchMode });
};

/** The reader changes an option, from those shown: they are remembered, and end a prefill's. */
export const setSearchToggles = (change: Partial<SearchToggles>): void => {
  const searchToggles = { ...selectSearchToggles(useUi.getState()), ...change };
  useUi.setState((state) => ({
    searchToggles,
    searches: patchSearch(state, { toggleOverride: null }),
  }));
  persistGlobal({ searchToggles });
};

export const setSearchCtx = (searchCtx: number): void => {
  useUi.setState({ searchCtx });
  persistGlobal({ searchCtx });
};

/** Writes `panelId`'s find projection (the panel's find controller is its only caller). */
export const projectFind = (panelId: string, projection: FindPanelState): void => {
  useUi.setState((state) => ({ find: { ...state.find, [panelId]: projection } }));
};

export const sameCell = (a: CellIdentity | null, b: CellIdentity | null): boolean => {
  if (a === b) return true;
  if (a === null || b === null || a.kind !== b.kind) return false;
  if (a.line === null || a.line !== b.line || a.path !== b.path) return false;
  if (a.kind === "diff" && b.kind === "diff") return a.side === b.side && a.pane === b.pane;
  if (a.kind === "blob" && b.kind === "blob") return a.rev === b.rev && a.panelId === b.panelId;
  return false;
};

export const sameOccurrenceAt = (a: OccurrenceAt | null, b: OccurrenceAt | null): boolean =>
  sameCell(a, b) &&
  a !== null &&
  b !== null &&
  a.textLength === b.textLength &&
  a.anchorOffset === b.anchorOffset &&
  a.focusOffset === b.focusOffset;

/** Publishes settled selection occurrence state, skipping no-op writes. */
export const setOccurrence = (next: OccurrenceState | null): void => {
  const prev = useUi.getState().occurrence;
  if (
    prev === next ||
    (prev !== null &&
      next !== null &&
      prev.slotKey === next.slotKey &&
      sameOccurrenceAt(prev.at, next.at))
  ) {
    return;
  }
  useUi.setState({ occurrence: next });
};

/**
 * Opens the active tab's search, or refocuses it when open. A `prefill` replaces its query, files
 * and mode, turns its options off, and searches the revision the view shows; without one, a
 * reopened search is as it was.
 */
export const openSearch = (prefill?: {
  query: string;
  include: string;
  mode: SearchMode;
}): void => {
  setDockState((state) => {
    const key = searchTabKey(state);
    if (key === null) return state;
    const searchFocusNonce = state.searchFocusNonce + 1;
    const search = selectSearch(state);
    if (prefill === undefined && search?.open) return { searchFocusNonce };
    const next: SearchTab = {
      ...(search ?? searchFromView(state)),
      open: true,
      ...(prefill && {
        query: prefill.query,
        include: prefill.include,
        exclude: "",
        modeOverride: prefill.mode,
        toggleOverride: NO_TOGGLES,
        scope: state.scope,
        selected: null,
      }),
    };
    return { searchFocusNonce, searches: { ...state.searches, [key]: next } };
  });
};

export const closeSearch = (): void =>
  setDockState((state) =>
    selectSearchOpen(state) ? { searches: patchSearch(state, { open: false }) } : state,
  );

export const toggleSearch = (): void => {
  if (selectSearchOpen(useUi.getState())) closeSearch();
  else openSearch();
};

/** Changes the active tab's search; does nothing before its first open. */
export const updateSearch = (patch: Partial<Omit<SearchTab, "open">>): void =>
  useUi.setState((state) => ({ searches: patchSearch(state, patch) }));

export const openSearchSheet = ({ query, path }: { query: string; path: string | null }): void =>
  openSearch({ query, include: includeOf(path), mode: "context" });

/**
 * Opens the whole-tree search panel pre-filled with `/\bname\b/` (escaped)
 * across all files in the current scope ("Find uses", spec §4).
 */
export const openFindUses = (name: string): void =>
  openSearch({ query: findUsesQuery(name), include: "", mode: "repo" });

export const findCurrentStart = (
  state: UiState,
  panelId: string,
  section: string,
  side: Side,
  line: number,
): number => {
  const panel = state.find[panelId];
  if (!panel || !panel.open || !panel.current) return -1;
  const { current } = panel;
  if (current.section === section && current.side === side && current.line === line) {
    return current.start;
  }
  return -1;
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

/** Sets the global diff view mode ("rendered" | "raw") for Markdown files. */
export const setMarkdownMode = (markdownDiffMode: RenderedDiffViewMode): void => {
  if (useUi.getState().markdownDiffMode === markdownDiffMode) return;
  useUi.setState({ markdownDiffMode });
  persistGlobal({ markdownDiffMode });
};

/** Toggles the global diff view mode between "rendered" and "raw" for Markdown files. */
export const toggleMarkdownMode = (): void => {
  const next: RenderedDiffViewMode =
    useUi.getState().markdownDiffMode === "rendered" ? "raw" : "rendered";
  setMarkdownMode(next);
};

/** Sets the global diff view mode ("rendered" | "raw") for SVG files. */
export const setSvgMode = (svgDiffMode: RenderedDiffViewMode): void => {
  if (useUi.getState().svgDiffMode === svgDiffMode) return;
  useUi.setState({ svgDiffMode });
  persistGlobal({ svgDiffMode });
};

/** Toggles the global diff view mode between "rendered" and "raw" for SVG files. */
export const toggleSvgMode = (): void => {
  const next: RenderedDiffViewMode =
    useUi.getState().svgDiffMode === "rendered" ? "raw" : "rendered";
  setSvgMode(next);
};

/** Sets the global diff view mode ("rendered" | "raw") for standalone Mermaid files. */
export const setMermaidMode = (mermaidDiffMode: RenderedDiffViewMode): void => {
  if (useUi.getState().mermaidDiffMode === mermaidDiffMode) return;
  useUi.setState({ mermaidDiffMode });
  persistGlobal({ mermaidDiffMode });
};

/** Toggles the global diff view mode between "rendered" and "raw" for standalone Mermaid files. */
export const toggleMermaidMode = (): void => {
  const next: RenderedDiffViewMode =
    useUi.getState().mermaidDiffMode === "rendered" ? "raw" : "rendered";
  setMermaidMode(next);
};

/** Sets the global comparison mode ("2-up" | "swipe" | "onion-skin") for image diffs. */
export const setImageDiffMode = (imageDiffMode: ImageDiffMode): void => {
  if (useUi.getState().imageDiffMode === imageDiffMode) return;
  useUi.setState({ imageDiffMode });
  persistGlobal({ imageDiffMode });
};

/** Sets the global zoom mode ("fit" | "1x" | "2x" | "4x" | "8x") for image diffs. */
export const setImageZoom = (imageZoom: ImageZoomMode): void => {
  if (useUi.getState().imageZoom === imageZoom) return;
  useUi.setState({ imageZoom });
  persistGlobal({ imageZoom });
};

export const setShowKeybar = (showKeybar: boolean): void => {
  if (useUi.getState().showKeybar === showKeybar) return;
  useUi.setState({ showKeybar });
  persistGlobal({ showKeybar });
};

export const setShowWalkPicture = (showWalkPicture: boolean): void => {
  if (useUi.getState().showWalkPicture === showWalkPicture) return;
  useUi.setState({ showWalkPicture });
  persistGlobal({ showWalkPicture });
};

export const setArtifactPreviewByDefault = (artifactPreviewByDefault: boolean): void => {
  if (useUi.getState().artifactPreviewByDefault === artifactPreviewByDefault) return;
  useUi.setState({ artifactPreviewByDefault });
  persistGlobal({ artifactPreviewByDefault });
};

export const setShowDiscoveryHints = (showDiscoveryHints: boolean): void => {
  if (useUi.getState().showDiscoveryHints === showDiscoveryHints) return;
  useUi.setState({ showDiscoveryHints });
  persistGlobal({ showDiscoveryHints });
};

export const resetDiscoveryHints = (): void => {
  if (useUi.getState().dismissedHints.length > 0) {
    useUi.setState({ dismissedHints: [] });
  }
  persistGlobal({ dismissedHints: [] });
};

export const toggleHideReviewed = (): void => {
  useUi.setState((state) => ({ hideReviewed: !state.hideReviewed }));
};

export const dismissDiscoveryHint = (id: DiscoveryHintId): void => {
  const current = useUi.getState().dismissedHints;
  if (current.includes(id)) return;
  const dismissedHints = [...current, id];
  useUi.setState({ dismissedHints });
  persistGlobal({ dismissedHints });
};

/**
 * Records that the user did tour step `id` on change `change` of demo scenario `scenario`, once,
 * with what the review showed for it then (`evidence`). Progress kept for another change of the
 * scenario (one a reset replaced) is dropped.
 */
export const recordTourStep = (
  scenario: string,
  change: string,
  id: TourStepId,
  evidence: string,
): void => {
  const state = useUi.getState();
  const current = tourStepsOf(state, scenario, change);
  if (current.includes(id)) return;
  const tourSteps = {
    ...state.tourSteps,
    [scenario]: {
      change,
      steps: [...current, id],
      evidence: { ...tourRecordOf(state, scenario, change), [id]: evidence },
      reviewedBeforePush: tourBaselineOf(state, scenario, change),
    },
  };
  useUi.setState({ tourSteps });
  persistGlobal({ tourSteps });
};

/**
 * Records the head files the server confirmed reviewed on change `change` of demo scenario
 * `scenario` before its push (`reviewedBlobs`), which the push's evidence counts kept from.
 */
export const recordTourBaseline = (
  scenario: string,
  change: string,
  reviewed: Readonly<Record<string, string>>,
): void => {
  const state = useUi.getState();
  const before = tourBaselineOf(state, scenario, change);
  const same =
    before !== undefined &&
    Object.keys(before).length === Object.keys(reviewed).length &&
    Object.entries(reviewed).every(([path, blob]) => before[path] === blob);
  if (same) return;
  const tourSteps = {
    ...state.tourSteps,
    [scenario]: {
      change,
      steps: tourStepsOf(state, scenario, change),
      evidence: tourRecordOf(state, scenario, change),
      reviewedBeforePush: reviewed,
    },
  };
  useUi.setState({ tourSteps });
  persistGlobal({ tourSteps });
};

/** Forgets the tour steps the user did in demo scenario `scenario`, so its tour starts over. */
export const clearTourSteps = (scenario: string): void => {
  const progress = useUi.getState().tourSteps;
  if (!Object.hasOwn(progress, scenario)) return;
  const { [scenario]: _cleared, ...tourSteps } = progress;
  useUi.setState({ tourSteps });
  persistGlobal({ tourSteps });
};

/**
 * A followed tour change: its locator, and the demo scenario it belongs to as the server named it
 * (`DemoScenarioPayload.id`), or null for a tour change that names none.
 */
export interface TourFollow {
  locator: string;
  scenario: string | null;
}

/** Follows tour change `locator` of `scenario` until its session first answers (`tourFollowed`). */
export const followTourChange = (locator: string, scenario: string | null): void => {
  const current = useUi.getState().tourFollowed;
  if (!current.some((follow) => follow.locator === locator)) {
    useUi.setState({ tourFollowed: [...current, { locator, scenario }] });
  }
};

/** Stops following tour changes whose locator `ends` picks. */
export const endTourFollows = (ends: (locator: string) => boolean): void => {
  const current = useUi.getState().tourFollowed;
  const kept = current.filter((follow) => !ends(follow.locator));
  if (kept.length !== current.length) useUi.setState({ tourFollowed: kept });
};

/** Hides the landing's offer of the demo for good. */
export const dismissTourOffer = (): void => {
  useUi.setState({ tourOfferDismissed: true });
  persistGlobal({ tourOfferDismissed: true });
};

export const markGuideSeen = (): void => {
  const state = useUi.getState();
  if (state.guideSeen && state.seenReleaseIds !== null) return;
  const seenReleaseIds =
    state.seenReleaseIds === null ? RELEASES.map((release) => release.id) : state.seenReleaseIds;
  useUi.setState({
    guideSeen: true,
    ...(state.seenReleaseIds === null ? { seenReleaseIds } : {}),
  });
  persistGlobal({
    guideSeen: true,
    ...(state.seenReleaseIds === null ? { seenReleaseIds: [...seenReleaseIds] } : {}),
  });
};

export const markReleasesSeen = (ids?: readonly string[]): void => {
  const toMark = ids ?? RELEASES.map((release) => release.id);
  const current = useUi.getState().seenReleaseIds;
  const merged = mergeSeenReleaseIds(current, toMark);
  if (
    current !== null &&
    merged.length === current.length &&
    merged.every((id, idx) => id === current[idx])
  ) {
    return;
  }
  useUi.setState({ seenReleaseIds: merged });
  persistGlobal({ seenReleaseIds: merged });
};

export const bootstrapDiscoveryState = (): void => {
  if (useUi.getState().seenReleaseIds !== null) return;
  const seeded = resolveInitialSeenReleaseIds({
    seenReleaseIds: null,
    hasPriorGlobalState: hadPriorGlobalWithoutReleases(),
  });
  useUi.setState({ seenReleaseIds: seeded });
  persistGlobal({ seenReleaseIds: seeded });
};

const EMPTY_SYMBOL_FILE_VIEW: SymbolFileViewState = { expanded: [], unfolded: [] };

/**
 * Toggles expanding/collapsing `symbolId` (`${startLine}:${kind}:${name}`) for `path` (§3).
 */
export const toggleExpandedSymbol = (
  path: string,
  symbolId: string,
  outline?: BlobOutline | null,
  displayedSymbolIds?: ReadonlySet<string>,
): void => {
  if (!path || !symbolId) return;
  useUi.setState((state) => {
    const current = state.symbolView[path] ?? EMPTY_SYMBOL_FILE_VIEW;
    const next = nextSymbolViewState(current, symbolId, outline, displayedSymbolIds);
    return {
      symbolView: {
        ...state.symbolView,
        [path]: next,
      },
    };
  });
};

/**
 * Toggles unfolding a folded member `symbolId` inside an expanded container in `path` (§3).
 */
export const toggleSymbolFold = (
  path: string,
  symbolId: string,
  outline?: BlobOutline | null,
): void => {
  if (!path || !symbolId) return;
  useUi.setState((state) => {
    const current = state.symbolView[path] ?? EMPTY_SYMBOL_FILE_VIEW;
    const next = nextSymbolFoldState(current, symbolId, outline);
    return {
      symbolView: {
        ...state.symbolView,
        [path]: next,
      },
    };
  });
};

/** Shows the changed lines of other stops that `fold` stands for, in the file and stop `at` names. */
export const openFold = (at: string, fold: string): void => {
  useUi.setState(({ openedFolds }) => {
    const opened = openedFolds[at] ?? [];
    return opened.includes(fold)
      ? {}
      : { openedFolds: { ...openedFolds, [at]: [...opened, fold] } };
  });
};

/**
 * Changes where the reader is in the walkthrough `id` of `scope`. What is known of another one is
 * forgotten: its steps are not this one's.
 */
export const patchWalk = (
  scope: string,
  id: string,
  patch: Partial<Omit<WalkState, "id">>,
): void => {
  useUi.setState(({ walks }) => {
    const known = walks[scope];
    const before = known?.id === id ? known : freshWalk(id);
    return { walks: { ...walks, [scope]: { ...before, ...patch } } };
  });
};

export const patchWalkAsk = (scope: string, patch: Partial<WalkAsk>): void =>
  useUi.setState(({ walkAsks }) => ({
    walkAsks: { ...walkAsks, [scope]: { ...(walkAsks[scope] ?? NOT_ASKED), ...patch } },
  }));

/** Opens a trace. In the bottom dock it takes the slot from this tab's search, which keeps its query. */
export const openRabbitHole = (seed: RabbitHoleSeed): void => {
  setDockState((state) => {
    const placement = effectiveRabbitHolePlacement(
      state.rabbitHolePlacement,
      state.pr !== null,
      state.activeCommit !== null,
    );
    return {
      rabbitHole: seed,
      rabbitHoleHistory: [],
      ...(placement === "dock" ? { searches: patchSearch(state, { open: false }) } : {}),
      ...(placement === "inspector"
        ? {
            inspector: { open: true, tab: "rabbit" },
            conversationOpen: false,
            inboxOpen: false,
            notesPanelOpen: false,
          }
        : {}),
    };
  });
};

/** The shared line composer and note form, closed where they are open on the trace's own rows. */
const withoutTraceForms = (
  state: Pick<UiState, "composer" | "noteForm">,
): Partial<Pick<UiState, "composer" | "noteForm">> => ({
  ...(state.composer?.panelId === "rabbit-hole" ? { composer: null } : {}),
  ...(state.noteForm?.panelId === "rabbit-hole" ? { noteForm: null } : {}),
});

/** Says that the comment open on the trace's rows, about to close, stays a draft. */
export const sayTraceCommentKept = (): void => {
  const { composer, drafts } = useUi.getState();
  if (composer?.panelId !== "rabbit-hole" || drafts[composerDraftKey(composer)] === undefined) {
    return;
  }
  toast(`Unfinished comment on ${composer.path ?? ""}:${composer.line} kept in your unsent drafts`);
};

/** Closes the forms open on the trace's rows, their text kept: its rows are about to change. */
export const closeTraceForms = (): void => {
  flushActiveDrafts();
  sayTraceCommentKept();
  useUi.setState(withoutTraceForms);
};

export const closeRabbitHole = (): void => {
  setDockState((state) => {
    const clearSliceForms = withoutTraceForms(state);
    if (state.inspector.open && state.inspector.tab === "rabbit") {
      return {
        rabbitHole: null,
        rabbitHoleHistory: [],
        inspector: { open: true, tab: "convo" },
        conversationOpen: true,
        inboxOpen: false,
        notesPanelOpen: false,
        ...clearSliceForms,
      };
    }
    return {
      rabbitHole: null,
      rabbitHoleHistory: [],
      ...clearSliceForms,
    };
  });
};

export const reRootRabbitHole = (seed: RabbitHoleSeed): void => {
  useUi.setState((state) => ({
    rabbitHoleHistory: state.rabbitHole
      ? [...state.rabbitHoleHistory, state.rabbitHole]
      : state.rabbitHoleHistory,
    rabbitHole: seed,
  }));
};

export const popRabbitHoleHistory = (): void => {
  useUi.setState((state) => {
    if (state.rabbitHoleHistory.length === 0) return state;
    const nextHistory = state.rabbitHoleHistory.slice(0, -1);
    const prev = state.rabbitHoleHistory[state.rabbitHoleHistory.length - 1]!;
    return {
      rabbitHole: prev,
      rabbitHoleHistory: nextHistory,
    };
  });
};

export const effectiveRabbitHolePlacement = (
  placement: RabbitHolePlacement,
  hasPr: boolean,
  inCommitTab: boolean,
): RabbitHolePlacement => {
  if (placement === "inspector" && (!hasPr || inCommitTab)) {
    return "dock";
  }
  return placement;
};

export const setRabbitHolePlacement = (placement: RabbitHolePlacement): void => {
  persistGlobal({ rabbitHolePlacement: placement });
  setDockState((state) => {
    const docked =
      effectiveRabbitHolePlacement(placement, state.pr !== null, state.activeCommit !== null) ===
      "dock";
    // An open trace that docks takes the bottom slot from this tab's search.
    const searches =
      state.rabbitHole !== null && docked ? patchSearch(state, { open: false }) : state.searches;
    if (
      state.rabbitHole !== null &&
      placement === "inspector" &&
      state.pr !== null &&
      state.activeCommit === null
    ) {
      return {
        rabbitHolePlacement: placement,
        inspector: { open: true, tab: "rabbit" },
        conversationOpen: false,
        inboxOpen: false,
        notesPanelOpen: false,
      };
    }
    if (placement !== "inspector" && state.inspector.open && state.inspector.tab === "rabbit") {
      return {
        searches,
        rabbitHolePlacement: placement,
        inspector: { open: false, tab: "convo" },
        conversationOpen: false,
        inboxOpen: false,
        notesPanelOpen: false,
      };
    }
    return { searches, rabbitHolePlacement: placement };
  });
};

export const setRabbitHoleDockHeight = (height: number): void => {
  useUi.setState({ rabbitHoleDockHeight: height });
  persistGlobal({ rabbitHoleDockHeight: height });
};

export const setSearchDockHeight = (height: number): void => {
  useUi.setState({ searchDockHeight: height });
  persistGlobal({ searchDockHeight: height });
};

export const setRabbitHolePeekSize = (width: number, height: number): void => {
  useUi.setState({ rabbitHolePeekWidth: width, rabbitHolePeekHeight: height });
  persistGlobal({ rabbitHolePeekWidth: width, rabbitHolePeekHeight: height });
};

export const setRabbitHoleDirection = (rabbitHoleDirection: RabbitHoleDirection): void => {
  useUi.setState({ rabbitHoleDirection });
};

export const setRabbitHoleFilter = (rabbitHoleFilter: RabbitHoleFilterMode): void => {
  useUi.setState({ rabbitHoleFilter });
};

const rabbitHoleTriggers = new Set<() => boolean>();

export const registerRabbitHoleTrigger = (fn: (() => boolean) | null): (() => void) => {
  if (!fn) return () => {};
  rabbitHoleTriggers.add(fn);
  return () => {
    rabbitHoleTriggers.delete(fn);
  };
};

export const triggerRabbitHoleFromActiveCode = (): boolean => {
  for (const fn of rabbitHoleTriggers) {
    if (fn()) return true;
  }
  return false;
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
    const key = tab.locator;
    const identity = state.identities[key];
    if (identity) out[key] = identity;
  }
  return out;
};

/** `tabActing`, pruned to the tabs that are actually open — what gets persisted. */
const tabActingForTabs = (state: UiState): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const tab of state.tabs) {
    const key = tab.locator;
    const identityKey = state.tabActing[key];
    if (identityKey !== undefined) out[key] = identityKey;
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
    state.identities !== previous.identities ||
    state.tabActing !== previous.tabActing ||
    state.tabGroups !== previous.tabGroups ||
    state.dismissedBranches !== previous.dismissedBranches ||
    state.dismissedTitles !== previous.dismissedTitles ||
    state.collapsedStackKeys !== previous.collapsedStackKeys
  ) {
    persistSession({
      tabs: state.tabs,
      activeTab: state.pr ? state.pr.locator : null,
      // Coalesced with the `tabs` write it belongs to: one PUT for the whole
      // strip, however many snapshots changed (§4.1's own reason for living in
      // the session bucket). `persistSession`'s `changedOnly` then drops the
      // key entirely when the map is byte-identical to what is stored.
      tabIdentities: identitiesForTabs(state),
      tabActing: tabActingForTabs(state),
      tabGroups: state.tabGroups,
      dismissedBranches: state.dismissedBranches,
      dismissedTitles: state.dismissedTitles,
      collapsedStackKeys: state.collapsedStackKeys,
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
  if (state.commentsMode !== previous.commentsMode) patch.commentsMode = state.commentsMode;
  if (state.collapsedThreads !== previous.collapsedThreads) {
    patch.collapsedThreads = state.collapsedThreads;
  }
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
  if (state.walkKnown !== previous.walkKnown) patch.walkKnown = state.walkKnown;
  if (state.locations !== previous.locations) patch.locations = state.locations;
  if (state.drafts !== previous.drafts) patch.drafts = state.drafts;
  if (state.draftMeta !== previous.draftMeta) patch.draftMeta = state.draftMeta;
  if (Object.keys(patch).length > 0) persistPr(pr, patch);
});
