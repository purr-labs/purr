/*
 * ============================================================================
 * DURABLE UI STATE — the one place persisted view state is declared.
 * ============================================================================
 *
 * THE CONVENTION
 *
 *   Any UI state that should survive a relaunch is declared in this module's
 *   schema (`GlobalUiState` / `PrUiState`) and written through it with
 *   `persistGlobal` / `persistPr`. localStorage is only for the pre-paint theme
 *   mirror.
 *
 * WHY, because the obvious choice is wrong: `purr` binds a RANDOM port by
 * default (`bin/purr.ts`, `--port 0`), and localStorage is keyed by ORIGIN. A
 * relaunch therefore lands on `127.0.0.1:<new port>` and cannot see a single
 * thing the previous session stored — which is exactly the state "pick up where
 * I left off" is made of. So the store is SERVER-side, in the XDG state dir
 * next to the review state (see src/uiState.ts): `GET /api/ui-state` once at
 * boot, `PUT /api/ui-state/global` and `PUT /api/ui-state/pr/:owner/:repo/:n`
 * for debounced shallow patches.
 *
 * The one exception is the theme, which is ALSO mirrored to localStorage —
 * `index.html`'s inline snippet must paint `data-theme` before any module
 * loads, and it cannot await a fetch. The server value is the truth; boot
 * re-mirrors it (see theme.ts).
 *
 * HOW TO ADD A KEY: declare it in `GlobalUiState` or `PrUiState` below, read it
 * where the state is initialised, and call `persistGlobal`/`persistPr` where it
 * changes. The server passes unknown top-level keys through as opaque,
 * size-capped JSON, so NOTHING on the server side needs to change.
 *
 * WHAT DELIBERATELY DOES NOT PERSIST: transient, one-shot or cheaply-recomputed
 * state — the file-pane filter text, collapsed directories, expanded
 * large-diff paths, open overlays (help, drawer, inbox, blame, labels, search
 * panels), the inbox cursor, in-progress composers/selections, toasts. See the
 * per-field notes below and `store.ts`'s own header.
 */

import type { PrRefPayload, SearchMode, UiStatePayload } from "@purr/api-types";

import type { LastSeenMark } from "./activity.ts";
import { isFileSortMode, isSortDirection, type FileSortMode, type SortDirection } from "./files.ts";
import { isViewMode, type ViewMode } from "./hash.ts";
import { INBOX_FILTERS, type InboxFilter } from "./inbox.ts";
import { parseSavedLayout, type SavedLayout } from "./layoutStorage.ts";
import { parsePrRefKey, prRefKey } from "./prRef.ts";
import { parseLocations, type ScopeLocation } from "./scopeMemory.ts";
import { isThemePref, type ThemePref } from "./theme.ts";

/* ------------------------------------------------------------- the schema */

/** App-wide persisted state: display prefs, plus the open-tab session itself. */
export interface GlobalUiState {
  /** Also mirrored to localStorage for the pre-paint snippet; this is the truth. */
  theme: ThemePref;
  view: ViewMode;
  hideWhitespace: boolean;
  wrap: boolean;
  treeView: boolean;
  fileSort: FileSortMode;
  fileSortDirection: SortDirection;
  /** Pixels; clamped to the sidebar's own [min, max] on read (App.tsx). */
  sidebarWidth: number;
  /** Percent of the sidebar's height; clamped like `sidebarWidth`. */
  railHeight: number;
  searchMode: SearchMode;
  searchCtx: number;
  /** The Conversation pane's width in pixels; clamped like `sidebarWidth` (App.tsx). */
  conversationWidth: number;
  /**
   * Whether the Conversation pane opens for a PR seen for the FIRST time — the
   * last value any tab was toggled to, so a preference for reading with the
   * description up follows the reviewer to the next PR. Per-PR state (below)
   * wins for a PR that has its own.
   */
  conversationDefault: boolean;
  /** Every open PR tab, in strip order — restored at boot. */
  tabs: readonly PrRefPayload[];
  /** `prRefKey` of the tab that was active, or null (the landing). */
  activeTab: string | null;
  /**
   * The PR finder's remembered scope chip, per selector variant (`inline` is
   * the landing's search box, `dialog` the Cmd-K palette — they are used for
   * different things, so one shared memory would fight itself). Values are the
   * `scope=` wire form (`repo:owner/name` | `user:owner`); `lib/finderScope.ts`
   * re-parses them, so an unusable one simply does not apply. Only an EXPLICIT
   * choice is stored — the derived initial scope is not a choice.
   */
  finderScope: Partial<Record<"inline" | "dialog", string>>;
  /** Set once by the one-time localStorage import, so it never runs twice. */
  localStorageImported: boolean;
}

/**
 * Per-PR persisted state, keyed by `prRefKey`. Extensible by design: a new key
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
  /** Whether the Conversation pane is open for THIS PR (`d`, or the header toggle). */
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
}

/** Sanity bound on the restored tab strip — a relaunch shouldn't open 500 PRs. */
export const MAX_RESTORED_TABS = 50;

/** The search panel's scope. Lives here (not in the store) because the store
 * reads its persisted value from this module, which would otherwise import it
 * back out of the store. */
export const isSearchMode = (value: string): value is SearchMode =>
  value === "diff" || value === "context" || value === "repo";

const isInboxFilter = (value: string): value is InboxFilter =>
  INBOX_FILTERS.some((filter) => filter === value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/* ----------------------------------------------------------- the cache */

const EMPTY: UiStatePayload = { global: {}, prs: {} };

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

const asPrRef = (value: unknown): PrRefPayload | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  if (!("owner" in value) || !("repo" in value) || !("number" in value)) return undefined;
  const { owner, repo, number } = value;
  if (typeof owner !== "string" || typeof repo !== "string") return undefined;
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) return undefined;
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase(), number };
};

const asTabs = (value: unknown): readonly PrRefPayload[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const refs = value.map(asPrRef).filter((ref): ref is PrRefPayload => ref !== undefined);
  // Deduplicated by key: two tabs for one PR would render two strip entries
  // fighting over the same stash slot.
  const seen = new Set<string>();
  return refs
    .filter((ref) => {
      const key = prRefKey(ref);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_RESTORED_TABS);
};

/**
 * A per-variant map of scope strings. Only the SHAPE is checked here; each
 * value's meaning is re-validated by `parseScopeParam` at the point of use.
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

const set = <T, K extends keyof T>(target: Partial<T>, key: K, value: T[K] | undefined): void => {
  if (value !== undefined) target[key] = value;
};

/** The validated global state. Absent/invalid keys are simply missing. */
export const readGlobal = (): Partial<GlobalUiState> => {
  const raw = cache.global;
  const out: Partial<GlobalUiState> = {};
  set(out, "theme", asGuarded(raw.theme, isThemePref));
  set(out, "view", asGuarded(raw.view, isViewMode));
  set(out, "hideWhitespace", asBoolean(raw.hideWhitespace));
  set(out, "wrap", asBoolean(raw.wrap));
  set(out, "treeView", asBoolean(raw.treeView));
  set(out, "fileSort", asGuarded(raw.fileSort, isFileSortMode));
  set(out, "fileSortDirection", asGuarded(raw.fileSortDirection, isSortDirection));
  set(out, "sidebarWidth", asFiniteNumber(raw.sidebarWidth));
  set(out, "railHeight", asFiniteNumber(raw.railHeight));
  set(out, "searchMode", asGuarded(raw.searchMode, isSearchMode));
  set(out, "searchCtx", asFiniteNumber(raw.searchCtx));
  set(out, "conversationWidth", asFiniteNumber(raw.conversationWidth));
  set(out, "conversationDefault", asBoolean(raw.conversationDefault));
  set(out, "tabs", asTabs(raw.tabs));
  set(out, "activeTab", asNullableString(raw.activeTab));
  set(out, "finderScope", asFinderScopes(raw.finderScope));
  set(out, "localStorageImported", asBoolean(raw.localStorageImported));
  return out;
};

/** The validated state for one PR, keyed by `prRefKey`. */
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
  set(out, "conversationOpen", asBoolean(raw.conversationOpen));
  set(out, "locations", parseLocations(raw.locations));
  set(out, "lastSeen", asLastSeenMark(raw.lastSeen));
  return out;
};

/* ------------------------------------------------------------- the writes */

const DEBOUNCE_MS = 300;

let timer: ReturnType<typeof setTimeout> | undefined;
let pendingGlobal: Record<string, unknown> | null = null;
const pendingPrs = new Map<string, Record<string, unknown>>();
// PUTs are chained rather than fired in parallel: each is a read-modify-write
// of one file, so the LAST patch for a key must be the one that lands.
let chain: Promise<void> = Promise.resolve();

const put = async (path: string, patch: unknown, keepalive: boolean): Promise<void> => {
  try {
    await fetch(path, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
      keepalive,
    });
  } catch {
    // Losing a UI-state write must never surface: the app is fully functional
    // without persistence, and the next change re-sends the whole coalesced
    // patch anyway (the optimistic cache already holds it).
  }
};

/**
 * Sends every coalesced patch. `keepalive` is for the page-teardown flush,
 * where an ordinary fetch would be cancelled as the document goes away.
 */
export const flushUiState = async (keepalive = false): Promise<void> => {
  clearTimeout(timer);
  timer = undefined;
  const global = pendingGlobal;
  pendingGlobal = null;
  const prs = [...pendingPrs.entries()];
  pendingPrs.clear();
  if (!global && prs.length === 0) return chain;
  chain = chain.then(async () => {
    if (global) await put("/api/ui-state/global", global, keepalive);
    for (const [key, patch] of prs) {
      const ref = parsePrRefKey(key);
      if (!ref) continue;
      await put(`/api/ui-state/pr/${ref.owner}/${ref.repo}/${ref.number}`, patch, keepalive);
    }
  });
  return chain;
};

const schedule = (): void => {
  clearTimeout(timer);
  timer = setTimeout(() => void flushUiState(), DEBOUNCE_MS);
};

/**
 * Records a global-state patch: applied to the read cache immediately (so a
 * read-after-write is consistent) and PUT after a ~300ms debounce, coalesced
 * per key with anything else pending.
 */
export const persistGlobal = (patch: Partial<GlobalUiState>): void => {
  cache = { ...cache, global: { ...cache.global, ...patch } };
  pendingGlobal = { ...pendingGlobal, ...patch };
  schedule();
};

/** Records a patch for one PR's state. Debounced and coalesced like `persistGlobal`. */
export const persistPr = (ref: PrRefPayload, patch: Partial<PrUiState>): void => {
  const key = prRefKey(ref);
  cache = { ...cache, prs: { ...cache.prs, [key]: { ...cache.prs[key], ...patch } } };
  pendingPrs.set(key, { ...pendingPrs.get(key), ...patch });
  schedule();
};

/* --------------------------------------------------- the one-time import
 *
 * Everything below existed in localStorage before this store did. On the first
 * boot with an empty server store, whatever the browser still has is imported
 * once — a user upgrading purr keeps their prefs and their layouts, provided
 * they reopen on the SAME port they last used (on a new port there is nothing
 * to find, which is the whole reason this store exists). The legacy keys are
 * left in place: harmless, and a downgrade keeps working.
 */

const LEGACY_LAYOUT_PREFIX = "purr.layout.";

const legacyItem = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const legacyKeys = (): string[] => {
  try {
    return Object.keys(localStorage);
  } catch {
    return [];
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
  set(out, "view", asGuarded(legacyItem("purr.view"), isViewMode));
  // "1"/"0" flags, with the same defaults their old readers used: whitespace
  // and tree view default OFF, wrap defaults ON.
  const whitespace = legacyItem("purr.whitespace");
  if (whitespace !== null) out.hideWhitespace = whitespace === "1";
  const wrap = legacyItem("purr.wrap");
  if (wrap !== null) out.wrap = wrap !== "0";
  const tree = legacyItem("purr.filetree");
  if (tree !== null) out.treeView = tree === "1";
  set(out, "fileSort", asGuarded(legacyItem("purr.filesort"), isFileSortMode));
  set(out, "fileSortDirection", asGuarded(legacyItem("purr.filesortdir"), isSortDirection));
  set(out, "sidebarWidth", legacyNumber("purr.sidebarWidth"));
  set(out, "railHeight", legacyNumber("purr.railHeight"));
  set(out, "searchMode", asGuarded(legacyItem("purr.searchMode"), isSearchMode));
  set(out, "searchCtx", legacyNumber("purr.searchCtx"));
  return out;
};

/** The pre-store per-PR Dockview layouts, keyed by `prRefKey`. */
const legacyLayouts = (): Map<string, SavedLayout> => {
  const found = new Map<string, SavedLayout>();
  for (const key of legacyKeys()) {
    if (!key.startsWith(LEGACY_LAYOUT_PREFIX)) continue;
    const prKey = key.slice(LEGACY_LAYOUT_PREFIX.length);
    if (!parsePrRefKey(prKey)) continue;
    const raw = legacyItem(key);
    if (raw === null) continue;
    try {
      const layout = parseSavedLayout(JSON.parse(raw));
      if (layout) found.set(prKey, layout);
    } catch {
      // An unparseable legacy layout is simply not imported.
    }
  }
  return found;
};

/**
 * Imports the legacy localStorage state, once. Runs only when the server store
 * has nothing at all AND the import has not been recorded — `localStorageImported`
 * is written even when there was nothing to find, so this never re-runs.
 */
const importLegacyState = (): void => {
  const global = legacyGlobal();
  const layouts = legacyLayouts();
  persistGlobal({ ...global, localStorageImported: true });
  for (const [key, layout] of layouts) {
    const ref = parsePrRefKey(key);
    if (ref) persistPr(ref, { layout });
  }
};

/* -------------------------------------------------------------- the boot */

/**
 * Drops the cache and every pending write, sending nothing. `loadUiState` starts
 * from here, and the vitest setup calls it between cases so one test's writes
 * can't be read — or flushed, on a debounce timer — inside the next one.
 *
 * `seed` replaces the cache outright, WITHOUT scheduling a write: a test (or the
 * vitest setup) can state a starting pref without a debounced `fetch` firing in
 * the middle of an unrelated case. Values are still validated on read, exactly
 * like a fetched payload.
 */
export const resetUiState = (seed?: UiStatePayload): void => {
  clearTimeout(timer);
  timer = undefined;
  pendingGlobal = null;
  pendingPrs.clear();
  chain = Promise.resolve();
  cache = seed ?? EMPTY;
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
  try {
    const response = await fetch("/api/ui-state");
    if (response.ok) {
      const payload: unknown = await response.json();
      // Only the two buckets are checked here; every FIELD inside them is
      // re-validated by `readGlobal`/`readPr` at the point of use.
      if (isRecord(payload)) {
        const global = isRecord(payload.global) ? payload.global : {};
        const prs: Record<string, Record<string, unknown>> = {};
        if (isRecord(payload.prs)) {
          for (const [key, bucket] of Object.entries(payload.prs)) {
            if (isRecord(bucket)) prs[key] = bucket;
          }
        }
        cache = { global, prs };
      }
    }
  } catch {
    // No server-side state (or no server yet): defaults, and the import below
    // still gets its chance.
  }
  if (Object.keys(cache.global).length === 0) importLegacyState();
  // Flush the import synchronously-ish rather than on the debounce, so a user
  // who closes the tab immediately still keeps their migrated prefs.
  if (pendingGlobal) await flushUiState();
};

/**
 * Flushes on page teardown. `pagehide` is the reliable one (it fires for
 * bfcache and for real unloads); `visibilitychange` to hidden covers the mobile
 * /background-tab path where `pagehide` may never come. Both are cheap no-ops
 * when nothing is pending.
 */
export const installUiStateFlush = (): void => {
  addEventListener("pagehide", () => void flushUiState(true));
  addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flushUiState(true);
  });
};
