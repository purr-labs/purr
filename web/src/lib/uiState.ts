/*
 * ============================================================================
 * DURABLE UI STATE — the one place persisted view state is declared.
 * ============================================================================
 *
 * THE CONVENTION
 *
 *   Any UI state that should survive a relaunch is declared in this module's
 *   schema (`GlobalUiState` / `SessionUiState` / `PrUiState`) and written
 *   through it with `persistGlobal` / `persistSession` / `persistPr`.
 *   localStorage is only for the pre-paint mirrors — the theme and the
 *   colour-vision palette, the two things `index.html`'s inline snippet has to
 *   paint before any module can load.
 *
 * WHY, because the obvious choice is wrong: `purr` binds a RANDOM port by
 * default (`bin/purr.ts`, `--port 0`), and localStorage is keyed by ORIGIN. A
 * relaunch therefore lands on `127.0.0.1:<new port>` and cannot see a single
 * thing the previous session stored — which is exactly the state "pick up where
 * I left off" is made of. So the store is SERVER-side, in the XDG state dir
 * next to the review state (see src/uiState.ts): `GET /api/ui-state` once at
 * boot, and `PUT /api/ui-state/global`, `PUT /api/ui-state/session` and
 * `PUT /api/ui-state/pr/:owner/:repo/:n` for debounced shallow patches.
 *
 * The exceptions are the theme, the light/dark theme FAMILY picks, and the
 * colour-vision pref, which are ALSO mirrored to localStorage —
 * `index.html`'s inline snippet must paint
 * `data-theme`/`data-theme-family`/`data-color-vision` before any module
 * loads, and it cannot await a fetch. The server value is the truth; boot
 * re-mirrors it (see theme.ts and colorVision.ts).
 *
 * HOW TO ADD A KEY: declare it in `GlobalUiState` or `PrUiState` below, read it
 * where the state is initialised, and call `persistGlobal`/`persistPr` where it
 * changes. The server passes unknown top-level keys through as opaque,
 * size-capped JSON, so NOTHING on the server side needs to change.
 *
 * WHAT DELIBERATELY DOES NOT PERSIST: transient, one-shot or cheaply-recomputed
 * state — the file-pane filter text, collapsed directories, expanded
 * large-diff paths, open overlays (help, drawer, inbox, blame, notes, search
 * panels), the inbox cursor, open composer focus/selections, toasts. Unsent
 * comment draft prose and its companion blob anchor metadata (`drafts`,
 * `draftMeta`) DO persist per PR so half-written comments map cleanly across
 * reloads and pushes. See the per-field notes below and `store.ts`'s own header.
 */

import type {
  PrIdentity,
  PrInvolvement,
  PrLocated,
  PrScopesPayload,
  ProviderCapabilities,
  RabbitHolePlacement,
  ScopePayload,
  SearchMode,
  UiStatePayload,
  WhitespaceMode,
} from "@purr/api-types";

import type { LastSeenMark } from "./activity.ts";
import { asDraftMetaMap, asDrafts, flushActiveDrafts, type DraftMeta } from "./drafts.ts";
import { isColorVisionPref, type ColorVisionPref } from "./colorVision.ts";
import { isDiscoveryHintId, type DiscoveryHintId } from "./discovery.ts";
import { isTourStepId, type TourProgress, type TourStepId } from "./demoTour.ts";
import { isIntralineStylePref, type IntralineStylePref } from "./intralineStyle.ts";
import { isFileSortMode, isSortDirection, type FileSortMode, type SortDirection } from "./files.ts";
import { isViewMode, type ViewMode } from "./hash.ts";
import { INBOX_FILTERS, type InboxFilter } from "./inbox.ts";
import { parseSavedLayout, type SavedLayout } from "./layoutStorage.ts";
import {
  isBrowseReview,
  isStaleDays,
  REFINEMENTS,
  type BrowseReview,
  type RefinementId,
  type StaleDays,
} from "./prFilters.ts";
import { isHeaderSafeId, isPrInvolvement, PROVIDER_CAPABILITY_NAMES } from "@purr/api-types";
import type { SearchQuerySpec } from "@purr/search-query";

import { clientFetch } from "./clientFetch.ts";
import { normalizeGitHubLogins } from "@purr/github-refs";

import { asPrIdentity } from "./tabIdentity.ts";
import { isSortField, type SortField } from "./prSort.ts";
import { parseLocations, type ScopeLocation } from "./scopeMemory.ts";
import { isCommentsMode, type CollapseOverrides, type CommentsMode } from "./threadCollapse.ts";
import { parseKnown, type KnownEnd } from "./walkKnown.ts";
import { isTabGroupColor, type TabGroupRecord } from "./tabGroups.ts";
import { isThemePref, type ThemePref } from "./theme.ts";
import {
  isDarkFamilyId,
  isLightFamilyId,
  type DarkFamilyId,
  type LightFamilyId,
} from "./themeFamilies.ts";

import type { PrTab } from "./prRef.ts";
/* ------------------------------------------------------------- the schema */

export type ProgressMode = "files" | "size" | "size-excl-generated";
export const isProgressMode = (val: unknown): val is ProgressMode =>
  val === "files" || val === "size" || val === "size-excl-generated";

export type RenderedDiffViewMode = "rendered" | "raw";
export const isRenderedDiffViewMode = (val: unknown): val is RenderedDiffViewMode =>
  val === "rendered" || val === "raw";

export type ImageDiffMode = "2-up" | "swipe" | "onion-skin";
export const isImageDiffMode = (val: unknown): val is ImageDiffMode =>
  val === "2-up" || val === "swipe" || val === "onion-skin";

export type ImageZoomMode = "fit" | "1x" | "2x" | "4x" | "8x";
export const isImageZoomMode = (val: unknown): val is ImageZoomMode =>
  val === "fit" || val === "1x" || val === "2x" || val === "4x" || val === "8x";

export type InspectorTab = "convo" | "inbox" | "notes" | "rabbit" | "artifacts" | "ask";
export const isInspectorTab = (value: unknown): value is InspectorTab =>
  value === "convo" ||
  value === "inbox" ||
  value === "notes" ||
  value === "rabbit" ||
  value === "artifacts" ||
  value === "ask";

export const isRabbitHolePlacement = (val: string): val is RabbitHolePlacement =>
  val === "dock" || val === "peek" || val === "inspector";

export interface InspectorState {
  open: boolean;
  tab: InspectorTab;
}

/** Search's options over its text: a `SearchQuerySpec` without it. */
export type SearchToggles = Readonly<Omit<SearchQuerySpec, "text">>;
export const NO_TOGGLES: SearchToggles = { matchCase: false, wholeWord: false, regex: false };

/** App-wide persisted state: display prefs, plus the open-tab session itself. */
export interface GlobalUiState {
  /** Also mirrored to localStorage for the pre-paint snippet; this is the truth. */
  theme: ThemePref;
  /** Colour-blind diff palette. Mirrored to localStorage like `theme`, for the
   * same reason: the pre-paint snippet cannot await a fetch. */
  colorVision: ColorVisionPref;
  /** How changed words within a line are emphasised (background fill or inset
   * outline). Mirrored to localStorage like `colorVision` for the pre-paint
   * snippet. */
  intralineStyle: IntralineStylePref;
  /** The light-mode theme family pick (lib/themeFamilies.ts). Also mirrored
   * to localStorage, for the same pre-paint reason as `theme`. */
  lightTheme: LightFamilyId;
  /** The dark-mode theme family pick. Also mirrored to localStorage. */
  darkTheme: DarkFamilyId;
  view: ViewMode;
  sidebarOpen: boolean;
  progressMode: ProgressMode;
  wrap: boolean;
  treeView: boolean;
  groupByDirectory?: boolean;
  fileSort: FileSortMode;
  fileSortDirection: SortDirection;
  /** Pixels; clamped to the sidebar's own [min, max] on read (App.tsx). */
  sidebarWidth: number;
  /** Percent of the sidebar's height given to the commits region (15–70,
      default 40); clamped like `sidebarWidth`. */
  sidebarSplit: number;
  /** Percent of the sidebar's height; clamped like `sidebarWidth`. */
  railHeight: number;
  searchMode: PanelMode;
  searchCtx: number;
  /** Search's options, for every tab; all off at first. */
  searchToggles?: SearchToggles;
  /** The Inspector pane's width in pixels (280–720px, default 320); replaces conversationWidth. */
  inspectorWidth: number;
  /** Seeded open/tab for a PR seen for the first time. */
  inspectorDefault?: InspectorState;
  /** The Conversation pane's width in pixels; migrated to inspectorWidth. */
  conversationWidth?: number;
  /**
   * Whether the Conversation pane opens for a PR seen for the FIRST time — the
   * last value any tab was toggled to. Migrated to inspectorDefault.
   */
  conversationDefault?: boolean;
  /**
   * The PR dashboard's own filter/sort/refinement choices (design §3,
   * `PrBrowser.tsx`) — everything the design calls out as persisted EXCEPT
   * the scope chip (above, shared with the finder) and the search box's
   * typed text (deliberately transient, like every other filter text in
   * this schema).
   */
  browseFilter: PrInvolvement;
  browseAuthors: readonly string[];
  /**
   * The browse list's identity filter (multi-identity only): the selected identities' ids.
   * Absent or empty means every identity.
   */
  browseIdentities?: readonly string[];
  browseState: "open" | "closed";
  browseSortField: SortField;
  browseSortDirection: SortDirection;
  browseGroupByRepo: boolean;
  browseRefinements: readonly RefinementId[];
  browseReview: BrowseReview;
  browseStaleDays: StaleDays;
  autoGroupByBranch?: boolean;
  autoGroupByTitle?: boolean;
  showCiAnnotations?: boolean;
  /** Whether an HTML artifact opens in Preview (running its scripts) rather than Source. */
  artifactPreviewByDefault?: boolean;
  showDependencyInsights?: boolean;
  markdownDiffMode?: RenderedDiffViewMode;
  svgDiffMode?: RenderedDiffViewMode;
  mermaidDiffMode?: RenderedDiffViewMode;
  imageDiffMode?: ImageDiffMode;
  imageZoom?: ImageZoomMode;
  showKeybar?: boolean;
  /** Whether the pictures of a walkthrough stand above its code. */
  showWalkPicture?: boolean;
  showDiscoveryHints?: boolean;
  dismissedHints?: DiscoveryHintId[];
  guideSeen?: boolean;
  seenReleaseIds?: string[] | null;
  /** The demo tour's steps the user has done, per demo scenario, in the order they did them. */
  tourSteps?: TourProgress;
  /** Whether the landing's offer of the demo was dismissed. */
  tourOfferDismissed?: boolean;
  /** Preferred surface placement for Down the Rabbit Hole ("dock" | "peek" | "inspector"). */
  rabbitHolePlacement?: RabbitHolePlacement;
  /** Height in pixels of the docked bottom Rabbit Hole drawer (default 280). */
  rabbitHoleDockHeight?: number;
  /** Height in pixels of the docked search panel (default 360). */
  searchDockHeight?: number;
  /** Width in pixels of the floating Rabbit Hole peek overlay (default 820). */
  rabbitHolePeekWidth?: number;
  /** Height in pixels of the floating Rabbit Hole peek overlay (default 440). */
  rabbitHolePeekHeight?: number;
}

/**
 * THIS purr instance's session — the open-tab strip. Separate from `GlobalUiState`
 * because it must NOT be shared: running several instances at once (one per repo
 * or worktree) is what the random-port design is for, and they would otherwise
 * overwrite each other's strip on every tab change. The server scopes this bucket
 * by its own working directory, so the client never names the instance; see
 * `instanceKey` in src/uiState.ts for why per-instance strips rather than a merge.
 *
 * Everything else stays in `global` on purpose: the display prefs there — theme,
 * wrap, the Conversation pane's width/default, the dashboard's filter and sort —
 * genuinely are app-wide, and changing one in this window SHOULD reach the other
 * on its next launch. Only the WORKING SET is per-window.
 */
export interface SessionUiState {
  /** Every open PR tab, in strip order — restored at boot. */
  tabs: readonly PrTab[];
  /** The locator of the tab that was active, or null (the landing). */
  activeTab: string | null;
  /**
   * The PR finder's remembered scope chip, per selector variant (`inline` is the
   * landing's search box, `dialog` the Cmd-K palette — they are used for different
   * things, so one shared memory would fight itself). Values are the server's own
   * names (`ScopePayload.scope`), an older purr's among them: the server says what
   * each stands for now (`queries/scopes.ts`), and one it can't read simply does
   * not apply. Only an EXPLICIT choice is stored —
   * the derived initial scope is not a choice.
   *
   * The PR dashboard (`PrBrowser.tsx`) shares THIS SAME chip with the landing's
   * inline finder, live — see `lib/landingScope.ts` — rather than remembering its
   * own under a third variant: the design's model is one chip, and a change in
   * either surface must show in the other without a reload.
   *
   * IN THE SESSION BUCKET, NOT `global` — the one thing to know before moving it.
   * "Which repo am I browsing" is a working-set choice, exactly like the tab strip
   * beside it, and it OUTRANKS the started-in repo in `finderScope.ts`'s ranking. Shared,
   * that meant choosing a chip in the window open on repo A made the window open on
   * repo B start on A's repo — precisely the cross-instance hijack per-instance
   * sessions exist to prevent. The dashboard's own filter/sort DO stay in `global`:
   * those are preferences about how to read a list, not about which list.
   */
  finderScope: Partial<Record<"inline" | "dialog", string>>;
  /**
   * Every OPEN tab's identity snapshot (title, author, state, branches), keyed
   * by the locator — what lets a restored strip paint `purr#7  Add widgets to
   * the settings modal` on the FIRST paint, online or offline, with zero
   * requests. Written together with `tabs` by the store's persistence
   * subscription and pruned to `tabs` on every write, so it cannot outgrow the
   * strip. Per instance like `tabs`: a PR open in two windows is snapshotted
   * twice, trivially.
   *
   * In the SESSION bucket, beside `tabs`, and not in the per-PR bucket where
   * `lastSeen` lives — the one thing to know before moving it. A snapshot's
   * `asOf` bumps on every confirmation, so the batched boot answer would
   * produce N `PUT /api/ui-state/pr/…` requests (each a read-modify-write of
   * the whole file) on every launch of an N-tab strip; here they coalesce into
   * the ONE session PUT the `tabs` write already makes. The per-PR bucket's
   * only advantage — surviving a tab close, for a later reopen — is not needed:
   * reopening a PR builds its session, which is a better source anyway.
   */
  tabIdentities: Readonly<Record<string, PrIdentity>>;
  /**
   * The identity id each open tab is served as (from its acting answer), by
   * the locator. Sent back as `X-Purr-Identity` on a restored tab's first
   * acting request, so the tab names its identity before the server has
   * bound it (a relaunch, a server restart). Written only by `adoptActing`
   * (`queries/acting.ts`) through the store, and persisted beside `tabs` by
   * the store's session subscription, pruned to `tabs` on every write. A
   * file without it (before tabs had identities) restores every tab with no
   * remembered identity: each binds to the default identity, as before.
   * A tab whose identity has an unanswered notice (guess or re-route) has no
   * entry, so a relaunch routes it again and its first write still asks.
   * Unrelated to `tabIdentities`, which is the PR's display snapshot.
   */
  tabActing: Readonly<Record<string, string>>;
  /** Persisted custom PR tab groups. */
  tabGroups?: readonly TabGroupRecord[];
  /** Branch names dismissed from auto-grouping by headRefName. */
  dismissedBranches?: readonly string[];
  /** PR titles dismissed from auto-grouping by PR title. */
  dismissedTitles?: readonly string[];
  /** Stack group keys that are collapsed in the session strip. */
  collapsedStackKeys?: readonly string[];
}

/**
 * Per-PR persisted state, keyed by the locator. Extensible by design: a new key
 * is declared here and needs no server change (see the header). Work in flight
 * that will land here should add its own key rather than widening an
 * existing one (that is how `locations` and `lastSeen` arrived).
 */
export interface PrUiState {
  /** 'head', a commit oid, or a range (lib/scope.ts). */
  scope: string;
  /** The active panel's file. Re-validated against the PR's file list on boot. */
  path: string | null;
  /** The active panel's folder-view root ("" = whole scope; null = single file). */
  dir: string | null;
  hideReviewed: boolean;
  inboxFilter: InboxFilter;
  /** Diff context lines (`x` cycles them) — a display pref like `wrap`. */
  context: number;
  /** The Dockview split layout: panels, geometry, and the focused panel. */
  layout: SavedLayout;
  /** The Inspector pane state for THIS PR: open flag and active tab. */
  inspector: InspectorState;
  /** Whether the Conversation pane is open for THIS PR (`d`, or the header toggle). Deprecated; mirrors inspector.open. */
  conversationOpen: boolean;
  /**
   * Where each scope was left, keyed by scope string (see `lib/scopeMemory.ts`)
   * — what makes returning to a commit land on the file you were reading in it.
   * Panel ids must match `layout`'s; entries naming a panel the restored layout
   * no longer has are pruned on adopt (`store.ts`'s `snapshotForNewTab`).
   */
  locations: Readonly<Record<string, ScopeLocation>>;
  /** The tab indicator's watermark for this PR's tab (`store.ts`'s
   * `markSeen`/`lastSeen`) — when it was last looked at, and what the
   * activity feed showed at that moment. Per-PR because the tab strip needs
   * every OPEN tab's mark simultaneously (an inactive tab's dot depends on
   * it), not just the active one. */
  lastSeen?: LastSeenMark;
  /** Collapse-all state of this PR's review threads (`lib/threadCollapse.ts`). */
  commentsMode: CommentsMode;
  /** Per-thread collapse choices by thread id, pruned to the review's threads. */
  collapsedThreads: CollapseOverrides;
  /** How walkthroughs ended that the reader knows of, also while purr could not be told. */
  walkKnown: readonly KnownEnd[];
  /** Unsent composer text keyed by `lineDraftKey` / `fileDraftKey` / `replyDraftKey` / `editDraftKey` / `conversationDraftKey`. */
  drafts?: Readonly<Record<string, string>>;
  /** Companion blob/scope anchor metadata for entries in `drafts`. */
  draftMeta?: Readonly<Record<string, DraftMeta>>;
}

/** Sanity bound on the restored tab strip — a relaunch shouldn't open 500 PRs. */
export const MAX_RESTORED_TABS = 50;

/** What the search panel searches: the server's code modes, and the PR's discussion. */
export type PanelMode = SearchMode | "discussion";

/** The search panel's scope. Lives here (not in the store) because the store
 * reads its persisted value from this module, which would otherwise import it
 * back out of the store. */
export const isPanelMode = (value: string): value is PanelMode =>
  value === "diff" || value === "context" || value === "repo" || value === "discussion";

const isInboxFilter = (value: string): value is InboxFilter =>
  INBOX_FILTERS.some((filter) => filter === value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/* ----------------------------------------------------------- the cache */

const EMPTY: UiStatePayload = { global: {}, prs: {}, session: {} };

// The whole store, fetched ONCE at boot (see `loadUiState`) and thereafter
// updated optimistically by the persist calls below. Synchronous reads matter:
// the zustand store and Dockview both need their initial values during module
// evaluation / mount, with no chance to await.
let cache: UiStatePayload = EMPTY;

/* ------------------------------------------------------- validated reads
 *
 * Values are opaque JSON on the wire, and the state file is a plain
 * hand-editable JSON file, so every field is re-validated on the way in. An
 * invalid field is simply absent from the result — the caller's own default
 * then applies, exactly as it did before anything was ever persisted.
 */

const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const asNullableString = (value: unknown): string | null | undefined =>
  value === null ? null : asString(value);

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const asGuarded = <T extends string>(
  value: unknown,
  guard: (candidate: string) => candidate is T,
): T | undefined => {
  const text = asString(value);
  return text !== undefined && guard(text) ? text : undefined;
};

const asInspector = (value: unknown): InspectorState | undefined => {
  if (!isRecord(value)) return undefined;
  const open = asBoolean(value.open);
  const tab = isInspectorTab(value.tab) ? value.tab : undefined;
  if (open === undefined || tab === undefined) return undefined;
  return { open, tab };
};

/**
 * Whether a saved tab's capabilities name every capability, each true or false. A column saved
 * before a capability existed is dropped, and the tab asks as one that holds none.
 */
const isCapabilities = (value: unknown): value is ProviderCapabilities =>
  isRecord(value) && PROVIDER_CAPABILITY_NAMES.every((name) => typeof value[name] === "boolean");

/** A scope the server made, as a saved tab holds it. */
const asScope = (value: unknown): ScopePayload | undefined => {
  if (!isRecord(value)) return undefined;
  const { scope, kind, label, repoPath } = value;
  if (typeof scope !== "string" || typeof label !== "string") return undefined;
  if (kind !== "all" && kind !== "repo" && kind !== "owner") return undefined;
  const wider = asScope(value.wider);
  return {
    scope,
    kind,
    label,
    ...(wider === undefined ? {} : { wider }),
    ...(typeof repoPath === "string" ? { repoPath } : {}),
  };
};

const asScopes = (value: unknown): PrScopesPayload | undefined => {
  if (!isRecord(value)) return undefined;
  const repo = asScope(value.repo);
  const owner = asScope(value.owner);
  return repo === undefined || owner === undefined ? undefined : { repo, owner };
};

/**
 * A saved tab: the PR's locator (never parsed), with its repo path, name, owner and number
 * (display and the finder's search only) when the server had said them, its scopes, what its
 * provider offers on it, and the provider's name. A tab a link opened and closed before its session answered is
 * saved by its locator alone, and loads like any other.
 */
const asPrRef = (value: unknown): PrTab | undefined => {
  if (!isRecord(value)) return undefined;
  const {
    host,
    locator,
    repoPath,
    repoName,
    repoOwner,
    number,
    needsAccount,
    subjectsKey,
    webLinks,
    capabilities,
    providerName,
  } = value;
  if (typeof locator !== "string" || locator === "") return undefined;
  const described =
    typeof repoPath === "string" &&
    typeof repoName === "string" &&
    typeof repoOwner === "string" &&
    typeof number === "number" &&
    Number.isInteger(number) &&
    number > 0;
  const scopes = asScopes(value.scopes);
  return {
    ...(typeof host === "string" && host !== "" ? { host } : {}),
    locator,
    ...(described ? { repoPath, repoName, repoOwner, number } : {}),
    ...(scopes === undefined ? {} : { scopes }),
    ...(typeof needsAccount === "boolean" ? { needsAccount } : {}),
    ...(typeof subjectsKey === "string" && subjectsKey !== "" ? { subjectsKey } : {}),
    ...(typeof webLinks === "boolean" ? { webLinks } : {}),
    ...(isCapabilities(capabilities) ? { capabilities } : {}),
    ...(typeof providerName === "string" && providerName !== "" ? { providerName } : {}),
  };
};

const asTabs = (value: unknown): readonly PrTab[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const refs = value.map(asPrRef).filter((ref): ref is PrTab => ref !== undefined);
  // Deduplicated by key: two tabs for one PR would render two strip entries
  // fighting over the same stash slot.
  const seen = new Set<string>();
  return refs
    .filter((ref) => {
      const key = ref.locator;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_RESTORED_TABS);
};

/**
 * The open tabs' identity snapshots, entry by entry (`asPrIdentity` does the
 * per-field work). Two things drop an entry outright: a shape that isn't a
 * valid `PrIdentity`, and a key that isn't one of the VALIDATED `tabs` — a
 * hand-edited file could otherwise leave snapshots for PRs the strip doesn't
 * hold, and the store's own prune-on-write would then have to be trusted to
 * clean up someone else's mess.
 *
 * Absent (rather than `{}`) when there is nothing usable, so "an old file with
 * no `tabIdentities` at all" stays distinguishable from "a file with an empty
 * map" — the `set` helper below only writes keys it has.
 */
const asTabIdentities = (
  value: unknown,
  tabs: readonly PrTab[] | undefined,
): Readonly<Record<string, PrIdentity>> | undefined => {
  if (!isRecord(value)) return undefined;
  const open = new Set((tabs ?? []).map((ref) => ref.locator));
  const out: Record<string, PrIdentity> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!open.has(key)) continue;
    const identity = asPrIdentity(raw);
    if (identity) out[key] = identity;
  }
  return out;
};

/**
 * The open tabs' remembered identity ids: a header-safe string per VALIDATED
 * tab, anything else dropped (an invalid entry restores that tab with no
 * remembered identity). Absent when the value is not a map.
 */
const asTabActing = (
  value: unknown,
  tabs: readonly PrTab[] | undefined,
): Readonly<Record<string, string>> | undefined => {
  if (!isRecord(value)) return undefined;
  const open = new Set((tabs ?? []).map((ref) => ref.locator));
  const out: Record<string, string> = {};
  for (const [key, identityKey] of Object.entries(value)) {
    if (open.has(key) && isHeaderSafeId(identityKey)) {
      out[key] = identityKey;
    }
  }
  return out;
};

export const asTabGroups = (
  value: unknown,
  tabs: readonly PrTab[] | undefined,
): readonly TabGroupRecord[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const validKeys = new Set((tabs ?? []).map((ref) => ref.locator));
  const seenKeys = new Set<string>();
  const out: TabGroupRecord[] = [];

  for (const item of value) {
    if (!isRecord(item)) continue;
    const { id, name } = item;
    if (typeof id !== "string" || !id.trim()) continue;
    if (typeof name !== "string" || !name.trim()) continue;

    const color = isTabGroupColor(item.color) ? item.color : undefined;
    const branch = typeof item.branch === "string" && item.branch.trim() ? item.branch : undefined;
    const title = typeof item.title === "string" && item.title.trim() ? item.title : undefined;
    const collapsed = typeof item.collapsed === "boolean" ? item.collapsed : undefined;

    let excluded: string[] | undefined;
    if (Array.isArray(item.excluded)) {
      excluded = item.excluded.filter((k): k is string => typeof k === "string");
    }

    if (!Array.isArray(item.keys)) continue;
    const groupKeys: string[] = [];
    for (const k of item.keys) {
      if (typeof k !== "string") continue;
      if (!validKeys.has(k)) continue;
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      groupKeys.push(k);
    }

    if (groupKeys.length === 0) continue;

    out.push({
      id,
      name,
      ...(color ? { color } : {}),
      keys: groupKeys,
      ...(branch ? { branch } : {}),
      ...(title ? { title } : {}),
      ...(excluded && excluded.length > 0 ? { excluded } : {}),
      ...(collapsed !== undefined ? { collapsed } : {}),
    });
  }

  return out;
};

export const asDismissedBranches = (value: unknown): readonly string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      seen.add(item.trim());
    }
  }
  return Array.from(seen);
};

export const asCollapsedStackKeys = (value: unknown): readonly string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      seen.add(item.trim());
    }
  }
  return Array.from(seen);
};

/**
 * A per-variant map of scope strings. Only the SHAPE is checked here; each
 * value's meaning is the server's to read (`useRememberedScope`).
 */
const asFinderScopes = (
  value: unknown,
): Partial<Record<"inline" | "dialog", string>> | undefined => {
  if (!isRecord(value)) return undefined;
  const out: Partial<Record<"inline" | "dialog", string>> = {};
  if (typeof value.inline === "string") out.inline = value.inline;
  if (typeof value.dialog === "string") out.dialog = value.dialog;
  return out;
};

const isBrowseState = (value: string): value is "open" | "closed" =>
  value === "open" || value === "closed";

const asStaleDays = (value: unknown): StaleDays | undefined => {
  const num = asFiniteNumber(value);
  return num !== undefined && isStaleDays(num) ? num : undefined;
};

/** Only the design's own known ids survive — an old/renamed id from a
 * previous purr version is simply dropped, matching every other guarded
 * field's "invalid = absent" rule. */
const asRefinements = (value: unknown): readonly RefinementId[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const known: ReadonlySet<string> = new Set(REFINEMENTS.map((refinement) => refinement.id));
  return value.filter((id): id is RefinementId => typeof id === "string" && known.has(id));
};

const asBrowseAuthors = (value: unknown): readonly string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === "string");
  return normalizeGitHubLogins(strings);
};

const asBrowseIdentities = (value: unknown): readonly string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const ids = value.filter((item): item is string => typeof item === "string" && item !== "");
  return [...new Set(ids)];
};

const asDismissedHints = (value: unknown): DiscoveryHintId[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<DiscoveryHintId>();
  for (const item of value) {
    if (isDiscoveryHintId(item)) seen.add(item);
  }
  return Array.from(seen);
};

/**
 * Progress per demo scenario, each on the change it was made on. Anything else an older purr
 * kept (a single list, or lists not tied to a change) reads as absent, and the tour starts over.
 */
const asTourSteps = (value: unknown): TourProgress | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  // fromEntries defines own properties, so no scenario id reaches the record's prototype.
  return Object.fromEntries(
    Object.entries(value).flatMap(([scenario, progress]: [string, unknown]) => {
      if (typeof progress !== "object" || progress === null) return [];
      const change = "change" in progress ? progress.change : undefined;
      const steps = "steps" in progress ? progress.steps : undefined;
      if (typeof change !== "string" || !Array.isArray(steps)) return [];
      const said = "evidence" in progress ? progress.evidence : undefined;
      const evidence =
        typeof said === "object" && said !== null
          ? Object.fromEntries(
              Object.entries(said).filter(
                (entry): entry is [TourStepId, string] =>
                  isTourStepId(entry[0]) && typeof entry[1] === "string",
              ),
            )
          : {};
      const kept = "reviewedBeforePush" in progress ? progress.reviewedBeforePush : undefined;
      const blobs =
        typeof kept === "object" && kept !== null && !Array.isArray(kept)
          ? Object.fromEntries(
              Object.entries(kept).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            )
          : undefined;
      const read = { change, steps: Array.from(new Set(steps.filter(isTourStepId))), evidence };
      return [[scenario, blobs === undefined ? read : { ...read, reviewedBeforePush: blobs }]];
    }),
  );
};

const asSeenReleaseIds = (value: unknown): string[] | null | undefined => {
  if (value === null) return null;
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.trim()) seen.add(item);
  }
  return Array.from(seen);
};

const set = <T, K extends keyof T>(target: Partial<T>, key: K, value: T[K] | undefined): void => {
  if (value !== undefined) target[key] = value;
};

const asSearchToggles = (value: unknown): SearchToggles | undefined => {
  if (!isRecord(value)) return undefined;
  const { matchCase, wholeWord, regex } = value;
  return typeof matchCase === "boolean" &&
    typeof wholeWord === "boolean" &&
    typeof regex === "boolean"
    ? { matchCase, wholeWord, regex }
    : undefined;
};

const LEGACY_REVIEW_IDS = ["approved", "changesRequested", "reviewRequired", "noReview"] as const;

/** The validated global state. Absent/invalid keys are simply missing. */
export const readGlobal = (): Partial<GlobalUiState> => {
  const raw = cache.global;
  const out: Partial<GlobalUiState> = {};
  set(out, "theme", asGuarded(raw.theme, isThemePref));
  set(out, "colorVision", asGuarded(raw.colorVision, isColorVisionPref));
  set(out, "intralineStyle", asGuarded(raw.intralineStyle, isIntralineStylePref));
  set(out, "lightTheme", asGuarded(raw.lightTheme, isLightFamilyId));
  set(out, "darkTheme", asGuarded(raw.darkTheme, isDarkFamilyId));
  set(out, "view", asGuarded(raw.view, isViewMode));
  set(out, "sidebarOpen", asBoolean(raw.sidebarOpen));
  set(out, "progressMode", asGuarded(raw.progressMode, isProgressMode));
  set(out, "wrap", asBoolean(raw.wrap));
  set(out, "treeView", asBoolean(raw.treeView));
  set(out, "groupByDirectory", asBoolean(raw.groupByDirectory));
  set(out, "fileSort", asGuarded(raw.fileSort, isFileSortMode));
  set(out, "fileSortDirection", asGuarded(raw.fileSortDirection, isSortDirection));
  set(out, "sidebarWidth", asFiniteNumber(raw.sidebarWidth));
  set(out, "sidebarSplit", asFiniteNumber(raw.sidebarSplit));
  set(out, "railHeight", asFiniteNumber(raw.railHeight));
  set(out, "searchMode", asGuarded(raw.searchMode, isPanelMode));
  set(out, "searchCtx", asFiniteNumber(raw.searchCtx));
  set(out, "searchToggles", asSearchToggles(raw.searchToggles));
  const inspectorWidth =
    asFiniteNumber(raw.inspectorWidth) ?? asFiniteNumber(raw.conversationWidth);
  set(out, "inspectorWidth", inspectorWidth);
  set(out, "conversationWidth", inspectorWidth);
  const inspectorDefault = asInspector(raw.inspectorDefault);
  if (inspectorDefault) {
    set(out, "inspectorDefault", inspectorDefault);
    set(out, "conversationDefault", inspectorDefault.open);
  } else if (raw.conversationDefault !== undefined) {
    const convoDef = asBoolean(raw.conversationDefault);
    if (convoDef !== undefined) {
      set(out, "inspectorDefault", { open: convoDef, tab: "convo" });
      set(out, "conversationDefault", convoDef);
    }
  }
  set(out, "browseFilter", asGuarded(raw.browseFilter, isPrInvolvement));
  set(out, "browseAuthors", asBrowseAuthors(raw.browseAuthors));
  set(out, "browseIdentities", asBrowseIdentities(raw.browseIdentities));
  set(out, "browseState", asGuarded(raw.browseState, isBrowseState));
  set(out, "browseSortField", asGuarded(raw.browseSortField, isSortField));
  set(out, "browseSortDirection", asGuarded(raw.browseSortDirection, isSortDirection));
  set(out, "browseGroupByRepo", asBoolean(raw.browseGroupByRepo));
  set(out, "browseRefinements", asRefinements(raw.browseRefinements));
  set(out, "browseReview", asGuarded(raw.browseReview, isBrowseReview));
  set(out, "browseStaleDays", asStaleDays(raw.browseStaleDays));
  set(out, "autoGroupByBranch", asBoolean(raw.autoGroupByBranch));
  set(out, "autoGroupByTitle", asBoolean(raw.autoGroupByTitle));
  set(out, "showCiAnnotations", asBoolean(raw.showCiAnnotations));
  set(out, "artifactPreviewByDefault", asBoolean(raw.artifactPreviewByDefault));
  set(out, "showDependencyInsights", asBoolean(raw.showDependencyInsights));
  set(out, "markdownDiffMode", asGuarded(raw.markdownDiffMode, isRenderedDiffViewMode));
  set(out, "svgDiffMode", asGuarded(raw.svgDiffMode, isRenderedDiffViewMode));
  set(out, "mermaidDiffMode", asGuarded(raw.mermaidDiffMode, isRenderedDiffViewMode));
  set(out, "imageDiffMode", asGuarded(raw.imageDiffMode, isImageDiffMode));
  set(out, "imageZoom", asGuarded(raw.imageZoom, isImageZoomMode));
  set(out, "showKeybar", asBoolean(raw.showKeybar));
  set(out, "showWalkPicture", asBoolean(raw.showWalkPicture));
  set(out, "showDiscoveryHints", asBoolean(raw.showDiscoveryHints));
  set(out, "dismissedHints", asDismissedHints(raw.dismissedHints));
  set(out, "guideSeen", asBoolean(raw.guideSeen));
  set(out, "seenReleaseIds", asSeenReleaseIds(raw.seenReleaseIds));
  set(out, "tourSteps", asTourSteps(raw.tourSteps));
  set(out, "tourOfferDismissed", asBoolean(raw.tourOfferDismissed));
  set(out, "rabbitHolePlacement", asGuarded(raw.rabbitHolePlacement, isRabbitHolePlacement));
  set(out, "rabbitHoleDockHeight", asFiniteNumber(raw.rabbitHoleDockHeight));
  set(out, "searchDockHeight", asFiniteNumber(raw.searchDockHeight));
  set(out, "rabbitHolePeekWidth", asFiniteNumber(raw.rabbitHolePeekWidth));
  set(out, "rabbitHolePeekHeight", asFiniteNumber(raw.rabbitHolePeekHeight));
  return out;
};

/** The validated session state for THIS instance. */
export const readSession = (): Partial<SessionUiState> => {
  const raw = cache.session;
  const out: Partial<SessionUiState> = {};
  const tabs = asTabs(raw.tabs);
  set(out, "tabs", tabs);
  set(out, "activeTab", asNullableString(raw.activeTab));
  set(out, "finderScope", asFinderScopes(raw.finderScope));
  // Scoped to the validated `tabs`, so a snapshot can only ever exist for a tab
  // that actually restored — see `asTabIdentities`.
  set(out, "tabIdentities", asTabIdentities(raw.tabIdentities, tabs));
  set(out, "tabActing", asTabActing(raw.tabActing, tabs));
  set(out, "tabGroups", asTabGroups(raw.tabGroups, tabs));
  set(out, "dismissedBranches", asDismissedBranches(raw.dismissedBranches));
  set(out, "dismissedTitles", asDismissedBranches(raw.dismissedTitles));
  set(out, "collapsedStackKeys", asCollapsedStackKeys(raw.collapsedStackKeys));
  return out;
};

/** The validated state for one PR, keyed by the locator. */
/** All three fields are plain strings on a real `LastSeenMark`; an entry
 * missing (or mistyping) any of them is simply absent — the tab's dot then
 * reads as "never seen", not a thrown error. */
const asLastSeenMark = (value: unknown): LastSeenMark | undefined => {
  if (!isRecord(value)) return undefined;
  const { seenAt, updatedAt, headOid } = value;
  if (typeof seenAt !== "string" || typeof updatedAt !== "string" || typeof headOid !== "string") {
    return undefined;
  }
  return { seenAt, updatedAt, headOid };
};

/** Only boolean entries survive; anything that is not a map reads as absent. */
const asCollapseOverrides = (value: unknown): CollapseOverrides | undefined => {
  if (!isRecord(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
    ),
  );
};

export const readPr = (key: string): Partial<PrUiState> => {
  const raw = cache.prs[key] ?? {};
  const out: Partial<PrUiState> = {};
  set(out, "scope", asString(raw.scope));
  set(out, "path", asNullableString(raw.path));
  set(out, "dir", asNullableString(raw.dir));
  set(out, "hideReviewed", asBoolean(raw.hideReviewed));
  set(out, "inboxFilter", asGuarded(raw.inboxFilter, isInboxFilter));
  set(out, "context", asFiniteNumber(raw.context));
  set(out, "layout", parseSavedLayout(raw.layout) ?? undefined);
  const inspector = asInspector(raw.inspector);
  if (inspector) {
    set(out, "inspector", inspector);
    set(out, "conversationOpen", inspector.open);
  } else if (raw.conversationOpen !== undefined) {
    const open = asBoolean(raw.conversationOpen) ?? true;
    set(out, "inspector", { open, tab: "convo" });
    set(out, "conversationOpen", open);
  }
  set(out, "locations", parseLocations(raw.locations));
  set(out, "lastSeen", asLastSeenMark(raw.lastSeen));
  set(out, "commentsMode", isCommentsMode(raw.commentsMode) ? raw.commentsMode : undefined);
  set(out, "collapsedThreads", asCollapseOverrides(raw.collapsedThreads));
  set(out, "walkKnown", parseKnown(raw.walkKnown));
  const drafts = asDrafts(raw.drafts);
  set(out, "drafts", drafts);
  set(out, "draftMeta", asDraftMetaMap(raw.draftMeta, drafts));
  return out;
};

/* ------------------------------------------------------------- the writes */

const DEBOUNCE_MS = 300;
/** Ceiling on how long a pending patch may be held by a re-armed debounce. */
const MAX_WAIT_MS = 2000;
/** How long the boot read may block the first paint before defaults win. */
const LOAD_TIMEOUT_MS = 2000;

let timer: ReturnType<typeof setTimeout> | undefined;
/** When the oldest currently-pending patch was queued (for `MAX_WAIT_MS`). */
let oldestPendingAt: number | null = null;
let pendingGlobal: Record<string, unknown> | null = null;
let pendingSession: Record<string, unknown> | null = null;
const pendingPrs = new Map<string, Record<string, unknown>>();
// PUTs are chained rather than fired in parallel: each is a read-modify-write
// of one file, so the LAST patch for a key must be the one that lands.
let chain: Promise<void> = Promise.resolve();

/**
 * How a patch reaches the server. A seam, not indirection for its own sake:
 * this module is a BACKGROUND WRITER on a timer, and every other test in the
 * suite installs its own `fetch` mock to count and inspect requests. A pending
 * debounce armed by one test's store mutation would otherwise fire mid-way
 * through an unrelated test and land in ITS mock — which is exactly the flake
 * that made `DiffPane`'s upload assertions read the wrong request body. The
 * vitest setup therefore DISABLES the transport for every test, and the handful
 * of tests that are about persistence turn it back on deliberately.
 *
 * Only the writes go through here. The boot GET does not: it is never
 * spontaneous — a test that wants it calls `loadUiState` itself — so it cannot
 * race anything.
 */
export type UiStateTransport = (
  path: string,
  body: string,
  keepalive: boolean,
) => Promise<Response>;

const fetchTransport: UiStateTransport = (path, body, keepalive) =>
  clientFetch(path, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body,
    keepalive,
  });

let transport: UiStateTransport | null = fetchTransport;

/**
 * Swaps the write transport. `null` disables persistence outright: patches still
 * land in the read cache (so `readGlobal`/`readPr` stay truthful), but no request
 * is made and NO TIMER IS ARMED — nothing can fire later, in another test.
 */
export const setUiStateTransport = (next: UiStateTransport | null): void => {
  transport = next;
};

/** Restores the real `fetch` transport — what production always uses. */
export const restoreUiStateTransport = (): void => {
  transport = fetchTransport;
};

/**
 * Chrome and Safari cap the TOTAL body size of all in-flight `keepalive`
 * requests at 64KiB, and reject anything over it outright. A single Dockview
 * geometry blob for a heavily split PR can exceed that on its own (the server
 * allows values up to 128KB), so the teardown path has to notice.
 */
const KEEPALIVE_MAX_BYTES = 64 * 1024;

/** Reports a persistence failure to the user; wired to `toast` in main.tsx. */
let reportError: ((message: string) => void) | null = null;
/** `bucket|reason` pairs already reported, so each distinct problem is told once. */
let reported = new Set<string>();

export const setUiStateErrorReporter = (report: ((message: string) => void) | null): void => {
  reportError = report;
};

/**
 * Reports each distinct problem once — keyed by (bucket, reason), not once per
 * session. A rejected key is re-sent on every subsequent change, so reporting
 * every attempt would toast on every keystroke; but collapsing to a single
 * lifetime report meant a LATER, unrelated failure (a different bucket, or a
 * different reason in the same one) was silent, and the user was told nothing
 * about the second thing that stopped being saved.
 */
const reportFailure = (bucket: string, reason: string, message: string): void => {
  const seen = `${bucket}|${reason}`;
  if (reported.has(seen)) return;
  reported.add(seen);
  reportError?.(message);
};

/** One coalesced patch, ready to send, and how to put it back if the send fails. */
interface QueuedPut {
  path: string;
  patch: Record<string, unknown>;
  /**
   * Returns the patch to the BOTTOM of its pending bucket, so a newer value
   * queued for the same key while this request was in flight still wins.
   */
  requeue: () => void;
}

/**
 * The keys a 200 response says it refused. The server applies a patch PER KEY, so
 * a success can still carry rejections — that is the whole point of the shape: an
 * oversized `layout` must not cost the `path` coalesced beside it.
 */
const rejectedKeys = async (response: Response): Promise<Record<string, string>> => {
  try {
    const payload: unknown = await response.json();
    if (typeof payload !== "object" || payload === null || !("rejected" in payload)) return {};
    const { rejected } = payload;
    if (typeof rejected !== "object" || rejected === null) return {};
    const out: Record<string, string> = {};
    for (const [key, reason] of Object.entries(rejected)) out[key] = String(reason);
    return out;
  } catch {
    // A response without a JSON body is a success with nothing to report.
    return {};
  }
};

const put = async (queued: QueuedPut, keepalive: boolean): Promise<void> => {
  if (!transport) return;
  const body = JSON.stringify(queued.patch);
  const oversized = new TextEncoder().encode(body).byteLength > KEEPALIVE_MAX_BYTES;
  // Over the keepalive cap, `keepalive: true` guarantees rejection; an ordinary
  // request at least starts, and may well complete before the document goes.
  try {
    const response = await transport(queued.path, body, keepalive && !oversized);
    if (response.ok) {
      // Partial success: everything not named here was stored. Nothing is
      // requeued — the server has judged these VALUES, and resending them
      // unchanged can only fail again — but the user is told, once per reason.
      for (const [key, reason] of Object.entries(await rejectedKeys(response))) {
        reportFailure(
          queued.path,
          reason,
          `purr could not save "${key}" (${reason}). That part of your view may ` +
            `not come back on the next launch.`,
        );
      }
      return;
    }
    // A 4xx is a verdict on the whole BODY — not an object, or past the
    // whole-patch caps — and retrying it unchanged can only fail again, so it is
    // dropped and reported. Anything else (5xx, and the network failure below) is
    // transient: keep it queued and let the next change carry it.
    if (response.status >= 400 && response.status < 500) {
      reportFailure(
        queued.path,
        `http-${response.status}`,
        `purr could not save your view state (the server rejected it: HTTP ${response.status}). ` +
          `Tabs and layout may not come back on the next launch.`,
      );
      return;
    }
    queued.requeue();
  } catch {
    // The server is restarting, or the browser is offline. Routine, and purr has
    // its own offline indicator — requeue silently and try again on the next
    // change rather than toasting about something that fixes itself.
    queued.requeue();
  }
};

/** Drains every pending bucket into send-ordered requests. */
const drainPending = (): QueuedPut[] => {
  const queued: QueuedPut[] = [];
  const global = pendingGlobal;
  pendingGlobal = null;
  if (global) {
    queued.push({
      path: "/api/ui-state/global",
      patch: global,
      requeue: () => {
        pendingGlobal = { ...global, ...pendingGlobal };
      },
    });
  }
  const session = pendingSession;
  pendingSession = null;
  if (session) {
    queued.push({
      path: "/api/ui-state/session",
      patch: session,
      requeue: () => {
        pendingSession = { ...session, ...pendingSession };
      },
    });
  }
  for (const [key, patch] of pendingPrs) {
    queued.push({
      path: `/api/ui-state/pr/${encodeURIComponent(key)}`,
      patch,
      requeue: () => {
        pendingPrs.set(key, { ...patch, ...pendingPrs.get(key) });
      },
    });
  }
  pendingPrs.clear();
  return queued;
};

/**
 * Sends every coalesced patch.
 *
 * `keepalive` is the page-teardown flush, and it takes a different path on
 * purpose. Requests are normally CHAINED — each is a read-modify-write of one
 * file, so the last patch for a key must be the one that lands — but chaining
 * starts request N+1 only once N has resolved, and `keepalive` protects only
 * requests the browser has already STARTED. On `pagehide` that meant every PUT
 * after the first never left at all: the per-PR layout was routinely lost while
 * the global patch ahead of it survived. So teardown fires everything at once,
 * before awaiting anything, and bypasses the chain. The trade-off is that a
 * teardown patch can overtake a chained request already in flight for the same
 * path; over that few-hundred-millisecond window, getting the writes out matters
 * more than their mutual order.
 */
export const flushUiState = async (keepalive = false): Promise<void> => {
  flushActiveDrafts();
  clearTimeout(timer);
  timer = undefined;
  oldestPendingAt = null;
  const queued = drainPending();
  if (queued.length === 0) return chain;
  if (keepalive) {
    // Every request is initiated before the first await — that is the point.
    await Promise.all(queued.map((entry) => put(entry, true)));
    return;
  }
  chain = chain.then(async () => {
    for (const entry of queued) await put(entry, false);
  });
  return chain;
};

const schedule = (): void => {
  // With no transport there is nothing to schedule — and, more to the point,
  // no timer left armed to fire inside somebody else's test.
  if (!transport) {
    pendingGlobal = null;
    pendingSession = null;
    pendingPrs.clear();
    oldestPendingAt = null;
    return;
  }
  oldestPendingAt ??= Date.now();
  clearTimeout(timer);
  // A plain debounce never fires while changes keep arriving, and they do arrive
  // continuously here — a held j/k, a divider drag, a scroll-driven section
  // switch. `MAX_WAIT_MS` bounds the total delay so a user who keeps moving still
  // gets their place saved, instead of only when they pause.
  const delay = Math.max(0, Math.min(DEBOUNCE_MS, MAX_WAIT_MS - (Date.now() - oldestPendingAt)));
  timer = setTimeout(() => void flushUiState(), delay);
};

/**
 * Records a global-state patch: applied to the read cache immediately (so a
 * read-after-write is consistent) and PUT after a ~300ms debounce, coalesced
 * per key with anything else pending.
 */
export const persistGlobal = (patch: Partial<GlobalUiState>): void => {
  const changed = changedOnly(cache.global, patch);
  if (Object.keys(changed).length === 0) return;
  cache = { ...cache, global: { ...cache.global, ...changed } };
  pendingGlobal = { ...pendingGlobal, ...changed };
  schedule();
};

/**
 * The keys of `patch` that would actually CHANGE `bucket`.
 *
 * Every boot re-derives some prefs and writes them back — the theme in
 * particular, because `initTheme` re-mirrors it and the legacy import then has a
 * value to carry — so a fresh launch produced a PUT that stored exactly what was
 * already there. Comparing first keeps the debounce, the request, and the atomic
 * file rewrite for changes that are real. Compared by JSON because the values are
 * JSON by construction, and the only large one (`layout`) is stringified for the
 * request anyway.
 */
const changedOnly = (
  bucket: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (JSON.stringify(bucket[key]) !== JSON.stringify(value)) out[key] = value;
  }
  return out;
};

/** `bucket` with its tabs as they are saved: the server adds each one's scopes to every read. */
const withSavedTabs = (bucket: Record<string, unknown>): Record<string, unknown> =>
  Array.isArray(bucket.tabs)
    ? {
        ...bucket,
        tabs: bucket.tabs.map((tab: unknown) => {
          if (!isRecord(tab)) return tab;
          const { scopes: _added, ...saved } = tab;
          return saved;
        }),
      }
    : bucket;

/** Records a patch for THIS instance's session (the open-tab strip). */
export const persistSession = (patch: Partial<SessionUiState>): void => {
  const changed = changedOnly(withSavedTabs(cache.session), withSavedTabs(patch));
  if (Object.keys(changed).length === 0) return;
  cache = { ...cache, session: { ...cache.session, ...changed } };
  pendingSession = { ...pendingSession, ...changed };
  schedule();
};

/** Records a patch for one PR's state. Debounced and coalesced like `persistGlobal`. */
export const persistPr = (ref: PrLocated, patch: Partial<PrUiState>): void => {
  const key = ref.locator;
  const changed = changedOnly(cache.prs[key] ?? {}, patch);
  if (Object.keys(changed).length === 0) return;
  cache = { ...cache, prs: { ...cache.prs, [key]: { ...cache.prs[key], ...changed } } };
  pendingPrs.set(key, { ...pendingPrs.get(key), ...changed });
  schedule();
};

/* --------------------------------------------------- the one-time import
 *
 * Everything below existed in localStorage before this store did. On the first
 * boot with an empty server store, whatever the browser still has is imported
 * once — a user upgrading purr keeps their prefs, provided they reopen on the
 * SAME port they last used (on a new port there is nothing to find, which is
 * the whole reason this store exists). The legacy keys are
 * left in place: harmless, and a downgrade keeps working. The per-PR layouts
 * (`purr.layout.*`) were imported the same way by every build from v0.3.0 on,
 * and are no longer read.
 */

const legacyItem = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

/**
 * A legacy numeric pref, or undefined when it was never set. `Number(null)` and
 * `Number("")` are both 0, and 0 is a LEGITIMATE value for `searchCtx` — so an
 * absent key has to be rejected before the conversion, not after it.
 */
const legacyNumber = (key: string): number | undefined => {
  const raw = legacyItem(key);
  if (raw === null || raw.trim() === "") return undefined;
  return asFiniteNumber(Number(raw));
};

/** The pre-store localStorage prefs, in this module's schema. */
const legacyGlobal = (): Partial<GlobalUiState> => {
  const out: Partial<GlobalUiState> = {};
  set(out, "theme", asGuarded(legacyItem("purr.theme"), isThemePref));
  set(out, "colorVision", asGuarded(legacyItem("purr.colorVision"), isColorVisionPref));
  set(out, "intralineStyle", asGuarded(legacyItem("purr.intralineStyle"), isIntralineStylePref));
  set(out, "view", asGuarded(legacyItem("purr.view"), isViewMode));
  const sidebar = legacyItem("purr.sidebarOpen");
  if (sidebar !== null) out.sidebarOpen = sidebar === "1" || sidebar === "true";
  // "1"/"0" flags, with the same defaults their old readers used: tree view
  // defaults OFF, wrap defaults ON.
  const wrap = legacyItem("purr.wrap");
  if (wrap !== null) out.wrap = wrap !== "0";
  const tree = legacyItem("purr.filetree");
  if (tree !== null) out.treeView = tree === "1";
  set(out, "fileSort", asGuarded(legacyItem("purr.filesort"), isFileSortMode));
  set(out, "fileSortDirection", asGuarded(legacyItem("purr.filesortdir"), isSortDirection));
  set(out, "sidebarWidth", legacyNumber("purr.sidebarWidth"));
  set(out, "sidebarSplit", legacyNumber("purr.sidebarSplit"));
  set(out, "railHeight", legacyNumber("purr.railHeight"));
  set(out, "searchMode", asGuarded(legacyItem("purr.searchMode"), isPanelMode));
  set(out, "searchCtx", legacyNumber("purr.searchCtx"));
  const inspectorWidth =
    legacyNumber("purr.inspectorWidth") ?? legacyNumber("purr.conversationWidth");
  set(out, "inspectorWidth", inspectorWidth);
  set(out, "conversationWidth", inspectorWidth);
  return out;
};

/**
 * Imports the legacy localStorage state when the server store is empty.
 *
 * There is no "already imported" marker: the guard is simply that the server
 * bucket is empty, and importing anything at all makes it non-empty, so a
 * successful import cannot repeat. With nothing to import this writes nothing
 * and runs again on the next boot — a scan of a dozen localStorage keys, which
 * costs nothing and needs no bookkeeping to suppress. (An earlier version wrote
 * a `localStorageImported` flag that nothing ever read, and documented an AND
 * condition it did not implement.)
 */
const importLegacyState = (): void => {
  try {
    const oldWidth = legacyItem("purr.conversationWidth");
    if (oldWidth !== null) {
      if (legacyItem("purr.inspectorWidth") === null) {
        localStorage.setItem("purr.inspectorWidth", oldWidth);
      }
      localStorage.removeItem("purr.conversationWidth");
    }
  } catch {
    // Ignore localStorage exceptions
  }
  const global = legacyGlobal();
  if (Object.keys(global).length > 0) persistGlobal(global);
};

/* -------------------------------------------------------------- the boot */

/**
 * Cancels every queued write and the timer holding them, WITHOUT touching the
 * cache. That distinction matters: `resetUi` (test/fixtures.tsx) has to undo the
 * write its own `setState` provoked — the store's persistence subscription queues
 * a patch because `resetUi` always hands it a fresh `tabs` array — but it must
 * NOT discard what `resetUiState`'s seed put there, which is how the vitest setup
 * states a starting pref (the Conversation pane closed, say). Clearing both used
 * to be the same call, and wiping the cache silently defeated that seed.
 */
export const clearPendingUiWrites = (): void => {
  clearTimeout(timer);
  timer = undefined;
  oldestPendingAt = null;
  pendingGlobal = null;
  pendingSession = null;
  pendingPrs.clear();
};

let bootWhitespaceMode: WhitespaceMode = "shown";
let priorGlobalWithoutReleases = false;

export const readBootWhitespaceMode = (): WhitespaceMode => bootWhitespaceMode;

/** True when boot loaded an existing non-empty `global` store with no `seenReleaseIds` key yet. */
export const hadPriorGlobalWithoutReleases = (): boolean => priorGlobalWithoutReleases;

/**
 * Drops the cache and every pending write, sending nothing. `loadUiState` starts
 * from here, and the vitest setup calls it between cases so one test's writes
 * can't be read — or flushed, on a debounce timer — inside the next one.
 *
 * `seed` replaces the cache, WITHOUT scheduling a write: a test (or the vitest
 * setup) can state a starting pref without a debounced `fetch` firing in the
 * middle of an unrelated case. It is a PARTIAL payload — unnamed buckets start
 * empty — and values are still validated on read, exactly like a fetched one.
 *
 * Deliberately does NOT touch the transport: the setup owns that, and re-disabling
 * it on every `beforeEach` is what makes a test's opt-in automatically expire.
 */
export const resetUiState = (seed?: Partial<UiStatePayload>): void => {
  clearPendingUiWrites();
  bootWhitespaceMode = "shown";
  priorGlobalWithoutReleases = false;
  chain = Promise.resolve();
  // A PARTIAL seed: callers name only the buckets they care about, and the rest
  // start empty. (`session` in particular was added after the first callers were
  // written, and none of them have a reason to seed a tab strip.)
  cache = seed ? { ...EMPTY, ...seed } : EMPTY;
  if (
    seed?.global &&
    Object.keys(seed.global).length > 0 &&
    seed.global.seenReleaseIds === undefined
  ) {
    priorGlobalWithoutReleases = true;
  }
  reported = new Set();
};

/**
 * Fetches the whole store. MUST be awaited before the zustand store module is
 * imported (see main.tsx): the store's initial values come from here, and
 * painting defaults first would snap the whole UI a frame later. A failed fetch
 * degrades to defaults rather than blocking the app.
 *
 * Idempotent: calling it again re-fetches and replaces the cache, dropping any
 * pending patches.
 */
export const loadUiState = async (): Promise<void> => {
  resetUiState();
  let wsMode: WhitespaceMode = "shown";
  try {
    // Time-boxed: this call gates the FIRST PAINT, so a server that accepts the
    // connection and then stalls would otherwise leave a blank page up
    // indefinitely with no way out. Past the deadline we paint defaults, which is
    // what a store with nothing saved does anyway.
    const [uiResponse, wsResponse] = await Promise.all([
      clientFetch("/api/ui-state", {
        signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
      }).catch(() => null),
      clientFetch("/api/whitespace-mode", {
        signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
      }).catch(() => null),
    ]);
    if (uiResponse?.ok) {
      const payload: unknown = await uiResponse.json();
      // Only the two buckets are checked here; every FIELD inside them is
      // re-validated by `readGlobal`/`readPr` at the point of use.
      if (isRecord(payload)) {
        const global = isRecord(payload.global) ? payload.global : {};
        const session = isRecord(payload.session) ? payload.session : {};
        const prs: Record<string, Record<string, unknown>> = {};
        if (isRecord(payload.prs)) {
          for (const [key, bucket] of Object.entries(payload.prs)) {
            if (isRecord(bucket)) prs[key] = bucket;
          }
        }
        cache = { global, prs, session };
        priorGlobalWithoutReleases =
          Object.keys(global).length > 0 && global.seenReleaseIds === undefined;

        // Migrate once on load:
        // 1. purr.conversationWidth -> purr.inspectorWidth
        if (
          cache.global.inspectorWidth === undefined &&
          cache.global.conversationWidth !== undefined
        ) {
          const w = asFiniteNumber(cache.global.conversationWidth);
          if (w !== undefined) {
            cache.global.inspectorWidth = w;
            persistGlobal({ inspectorWidth: w });
          }
        }
        // 2. PrSnapshot.conversationOpen -> inspector.open with tab "convo"
        for (const [key, bucket] of Object.entries(cache.prs)) {
          if (bucket.inspector === undefined && bucket.conversationOpen !== undefined) {
            const open = Boolean(bucket.conversationOpen);
            const inspector: InspectorState = { open, tab: "convo" };
            bucket.inspector = inspector;
            persistPr({ locator: key }, { inspector });
          }
        }
        // 3. browseRefinements review ids -> browseReview
        if (Array.isArray(cache.global.browseRefinements)) {
          const rawList: readonly unknown[] = cache.global.browseRefinements;
          const storedReview = asGuarded(cache.global.browseReview, isBrowseReview);
          const legacyReview = LEGACY_REVIEW_IDS.find((id) => rawList.includes(id));
          const needsClean = rawList.some((id) =>
            (LEGACY_REVIEW_IDS as readonly unknown[]).includes(id),
          );
          if (needsClean) {
            const nextRefinements =
              asRefinements(
                rawList.filter((id) => !(LEGACY_REVIEW_IDS as readonly unknown[]).includes(id)),
              ) ?? [];
            const nextReview = storedReview ?? legacyReview;
            if (nextReview !== undefined && storedReview === undefined) {
              persistGlobal({
                browseReview: nextReview,
                browseRefinements: nextRefinements,
              });
            } else {
              persistGlobal({ browseRefinements: nextRefinements });
            }
          }
        }
      }
    }
    if (wsResponse?.ok) {
      const wsPayload: unknown = await wsResponse.json();
      if (isRecord(wsPayload) && (wsPayload.mode === "shown" || wsPayload.mode === "hidden")) {
        wsMode = wsPayload.mode;
      }
    }
  } catch {
    // No server-side state (or no server yet): defaults, and the import below
    // still gets its chance.
  }

  if (typeof window !== "undefined" && window.location?.search) {
    const params = new URLSearchParams(window.location.search);
    if (params.get("whitespace") === "1") {
      try {
        const putRes = await clientFetch("/api/whitespace-mode", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "hidden" }),
          signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
        });
        if (putRes.ok) {
          const putPayload: unknown = await putRes.json();
          if (
            isRecord(putPayload) &&
            (putPayload.mode === "shown" || putPayload.mode === "hidden")
          ) {
            wsMode = putPayload.mode;
          }
        }
      } catch {
        // on failure keep the mode GET returned
      }
    }
  }

  bootWhitespaceMode = wsMode;

  if (Object.keys(cache.global).length === 0) importLegacyState();
  // Fired, not awaited: the import must not hold up the first paint, and the
  // request is already on its way by the time this returns. Awaiting it put a
  // whole network round-trip in front of the app for no benefit.
  if (pendingGlobal) void flushUiState();
};

let flushInstalled = false;

/**
 * Flushes on page teardown. `pagehide` is the reliable one (it fires for
 * bfcache and for real unloads); `visibilitychange` to hidden covers the mobile
 * /background-tab path where `pagehide` may never come. Both are cheap no-ops
 * when nothing is pending.
 *
 * Idempotent, and deliberately NOT undone by `resetUiState`: a second set of
 * listeners would flush everything twice on the way out.
 */
export const installUiStateFlush = (): void => {
  if (flushInstalled) return;
  flushInstalled = true;
  window.addEventListener("pagehide", () => void flushUiState(true));
  // On `document`, not `window`: `visibilitychange` is a DOCUMENT event. Real
  // browsers dispatch it so it bubbles to the window, so listening there happened
  // to work — but it is the wrong target, and anything dispatching a plain
  // (non-bubbling) event at the document would never reach it.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flushUiState(true);
  });
};
