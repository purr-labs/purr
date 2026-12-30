// Pure logic for the PR-level split panels: which file panels exist, which is
// active, and how open/close/activate transform them. The Dockview component
// (PrDock) mirrors this state into real dockview panels; keeping the
// transitions here keeps them testable without Dockview's DOM machinery.

import { cssEscape } from "./cssEscape.ts";
import { PLACEHOLDER_ATTRIBUTE } from "./placeKeeper.ts";
import { HUNK_HEAD_HEIGHT, ROW_HEIGHT } from "./sectionVirtualizer.ts";

import type { PrTab } from "./prRef.ts";
export type PanelKind = "diff" | "blob";

/** A stop, and the walkthrough it is of: another one can have a stop of the same name. */
export interface StopRef {
  /** `Walkthrough.id`. */
  readonly walk: string;
  readonly id: string;
}

export const isSameStopRef = (one: StopRef | undefined, other: StopRef | undefined): boolean =>
  one?.id === other?.id && one?.walk === other?.walk;

/** A saved `StopRef`; undefined for anything else, such as a stop saved without its walkthrough. */
export const parseStopRef = (value: unknown): StopRef | undefined =>
  typeof value === "object" &&
  value !== null &&
  "walk" in value &&
  typeof value.walk === "string" &&
  "id" in value &&
  typeof value.id === "string"
    ? { walk: value.walk, id: value.id }
    : undefined;

/**
 * Where a saved panel is. A stop that does not say of which walkthrough it is names nothing: its
 * file is shown alone.
 */
export const parseShown = (
  dir: string | null,
  stop: unknown,
): { dir: string | null; stop?: StopRef } => {
  const ref = parseStopRef(stop);
  if (ref !== undefined) return { dir, stop: ref };
  return { dir: stop === undefined ? dir : null };
};

export interface BlobVisit {
  readonly path: string;
  readonly rev: string;
  readonly line: number | null;
  readonly notice?: string;
}

export interface BlobHistoryState {
  readonly stack: readonly BlobVisit[];
  readonly at: number;
}

export interface PanelState {
  readonly id: string;
  readonly kind?: PanelKind;
  /** The file this panel shows; null renders the "select a file" empty state.
   * In folder view (`dir` non-null) this is the ACTIVE section's file. */
  readonly path: string | null;
  /** Folder-view root ("" = whole scope) — the panel renders every file under
   * it as one document. Null is the ordinary single-file view. */
  readonly dir: string | null;
  /** The stop of a walkthrough this shows: a document of the stop's files, each cut to the lines
   * that are the stop's. `dir` is "" then. Absent for whole files. */
  readonly stop?: StopRef;
  /** Revision to inspect for blob panels. */
  readonly rev?: string | null;
  /** Optional line number to scroll to / highlight in blob panels. */
  readonly line?: number | null;
  /** Monotonic counter bumped on each openBlobSplit call so re-jumping to the same place resets blame visits and re-scrolls. */
  readonly jumpSeq?: number;
  /** Pinned panels are exempt from PR scopeMemory retargeting. */
  readonly pinned?: boolean;
  /** Back/Forward snapshot stack for `BlobPane`, persisted across tab switches. */
  readonly blobHistory?: BlobHistoryState;
}

export interface PanelLayout {
  readonly panels: readonly PanelState[];
  /** Id of the active panel — the one keyboard nav and the URL hash track. */
  readonly active: string;
}

// Panel ids are only unique within one browser session, but restored layouts
// carry ids minted by previous sessions; `claimPanelId` bumps the counter past
// them so fresh ids never collide with restored ones.
let counter = 0;

export const newPanelId = (): string => `panel-${++counter}`;

/** Registers an id restored from a serialized layout so new ids skip past it. */
export const claimPanelId = (id: string): void => {
  const match = /^panel-(\d+)$/.exec(id);
  if (match) counter = Math.max(counter, Number(match[1]));
};

export const initialLayout = (path: string | null = null): PanelLayout => {
  const id = newPanelId();
  return { panels: [{ id, path, dir: null }], active: id };
};

export const activePanelPath = (layout: PanelLayout): string | null =>
  layout.panels.find((panel) => panel.id === layout.active)?.path ?? null;

export const activePanelDir = (layout: PanelLayout): string | null =>
  layout.panels.find((panel) => panel.id === layout.active)?.dir ?? null;

export const activePanelStopRef = (layout: PanelLayout): StopRef | undefined =>
  layout.panels.find((panel) => panel.id === layout.active)?.stop;

/** The stop the active panel shows, if it shows one. */
export const activePanelStop = (layout: PanelLayout): string | null =>
  activePanelStopRef(layout)?.id ?? null;

/** Points ONE panel (by id) at a location: a file, and single-file vs folder
 * view, or a stop's. Unknown ids are a no-op — the layout is returned unchanged. */
export const setLocation = (
  layout: PanelLayout,
  id: string,
  path: string | null,
  dir: string | null,
  stop?: StopRef,
): PanelLayout =>
  layout.panels.some((panel) => panel.id === id)
    ? {
        ...layout,
        panels: layout.panels.map((panel) =>
          panel.id === id
            ? // The same object for the same stop, as what is drawn goes by it.
              { ...panel, path, dir, stop: isSameStopRef(panel.stop, stop) ? panel.stop : stop }
            : panel,
        ),
      }
    : layout;

/** Points the active panel at a location: a file, and single-file vs folder view, or a stop's. */
export const setActiveLocation = (
  layout: PanelLayout,
  path: string | null,
  dir: string | null,
  stop?: StopRef,
): PanelLayout => setLocation(layout, layout.active, path, dir, stop);

/** Whether any panel shows a stop. */
export const hasStop = ({ panels }: PanelLayout): boolean =>
  panels.some(({ stop }) => stop !== undefined);

/** Every panel at a stop that `isOne` says shows its current file alone after this. */
export const leaveStops = (
  layout: PanelLayout,
  isOne: (panel: PanelState) => boolean = () => true,
): PanelLayout => {
  const isLeft = (panel: PanelState): boolean => panel.stop !== undefined && isOne(panel);
  return layout.panels.some(isLeft)
    ? {
        ...layout,
        panels: layout.panels.map((panel) =>
          isLeft(panel) ? { ...panel, dir: null, stop: undefined } : panel,
        ),
      }
    : layout;
};

/** Makes `path` the current file of the document panel `id` shows; a panel of one file stays. */
export const setSection = (layout: PanelLayout, id: string, path: string): PanelLayout => {
  const panel = layout.panels.find((entry) => entry.id === id);
  return panel === undefined || panel.dir === null || panel.path === path
    ? layout
    : setLocation(layout, id, path, panel.dir, panel.stop);
};

/** Points the active panel at `path` in SINGLE-FILE view — the plain file switch. */
export const setActivePath = (layout: PanelLayout, path: string | null): PanelLayout =>
  setActiveLocation(layout, path, null);

export const activatePanel = (layout: PanelLayout, id: string): PanelLayout =>
  layout.active === id || !layout.panels.some((panel) => panel.id === id)
    ? layout
    : { ...layout, active: id };

/** Adds a new panel showing `path` after the active one, and activates it. */
export const openSplit = (layout: PanelLayout, path: string | null): PanelLayout => {
  const id = newPanelId();
  const index = layout.panels.findIndex((panel) => panel.id === layout.active);
  const panels = [...layout.panels];
  panels.splice(index + 1, 0, { id, path, dir: null });
  return { panels, active: id };
};

const initialBlobHistory = (path: string, rev: string, line: number | null): BlobHistoryState => ({
  stack: [{ path, rev, line }],
  at: 0,
});

/** Pushes a new snapshot visit onto a blob panel's history stack and syncs `path`/`rev`/`line`. */
export const pushPanelBlobVisit = (panel: PanelState, next: BlobVisit): PanelState => {
  const activeVisit = panel.blobHistory?.stack[panel.blobHistory.at];
  const currentHistory =
    panel.blobHistory && activeVisit?.path === panel.path && activeVisit?.rev === panel.rev
      ? panel.blobHistory
      : panel.path && panel.rev
        ? initialBlobHistory(panel.path, panel.rev, panel.line ?? null)
        : { stack: [], at: -1 };
  const head = currentHistory.stack[currentHistory.at];
  if (head && head.path === next.path && head.rev === next.rev) {
    const resolvedLine = next.line ?? head.line;
    const updatedHead: BlobVisit = {
      path: next.path,
      rev: next.rev,
      line: resolvedLine,
      ...(next.notice !== undefined
        ? { notice: next.notice }
        : head.notice !== undefined
          ? { notice: head.notice }
          : {}),
    };
    const stack = currentHistory.stack.map((v, idx) =>
      idx === currentHistory.at ? updatedHead : v,
    );
    return {
      ...panel,
      path: next.path,
      rev: next.rev,
      line: resolvedLine,
      jumpSeq: (panel.jumpSeq ?? 0) + 1,
      blobHistory: { stack, at: currentHistory.at },
    };
  }
  const stack = [...currentHistory.stack.slice(0, currentHistory.at + 1), next];
  const at = stack.length - 1;
  return {
    ...panel,
    path: next.path,
    rev: next.rev,
    line: next.line,
    jumpSeq: (panel.jumpSeq ?? 0) + 1,
    blobHistory: { stack, at },
  };
};

/** Steps `-1` (Back) or `+1` (Forward) within a blob panel's history stack. */
export const stepPanelBlobVisit = (panel: PanelState, by: -1 | 1): PanelState => {
  const history = panel.blobHistory;
  if (!history || history.stack.length <= 1) return panel;
  const nextAt = Math.min(history.stack.length - 1, Math.max(0, history.at + by));
  if (nextAt === history.at) return panel;
  const target = history.stack[nextAt]!;
  return {
    ...panel,
    path: target.path,
    rev: target.rev,
    line: target.line,
    jumpSeq: (panel.jumpSeq ?? 0) + 1,
    blobHistory: { stack: history.stack, at: nextAt },
  };
};

/** Adds or focuses a pinned blob panel displaying a file at a commit rev. */
export const openBlobSplit = (
  layout: PanelLayout,
  path: string,
  rev: string,
  line?: number | null,
): PanelLayout => {
  const existing = layout.panels.find((p) => p.kind === "blob" && p.path === path && p.rev === rev);
  if (existing) {
    const resolvedLine = line === undefined ? (existing.line ?? null) : line;
    return {
      panels: layout.panels.map((p) =>
        p.id === existing.id
          ? {
              ...p,
              line: resolvedLine,
              jumpSeq: (p.jumpSeq ?? 0) + 1,
              blobHistory: initialBlobHistory(path, rev, resolvedLine),
            }
          : p,
      ),
      active: existing.id,
    };
  }
  const id = newPanelId();
  const index = layout.panels.findIndex((panel) => panel.id === layout.active);
  const panels = [...layout.panels];
  const insertIndex = index === -1 ? panels.length : index + 1;
  const resolvedLine = line ?? null;
  panels.splice(insertIndex, 0, {
    id,
    kind: "blob",
    path,
    dir: null,
    rev,
    line: resolvedLine,
    jumpSeq: 1,
    pinned: true,
    blobHistory: initialBlobHistory(path, rev, resolvedLine),
  });
  return { panels, active: id };
};

/** Updates or creates the standalone blob panel for a CommitViewer tab without touching PR panels. */
export const nextCommitBlobPanel = (
  current: PanelState | null | undefined,
  path: string,
  rev: string,
  line?: number | null,
): PanelState => {
  if (current && current.kind === "blob") {
    const sameTarget = current.path === path && current.rev === rev;
    const resolvedLine = sameTarget && line === undefined ? (current.line ?? null) : (line ?? null);
    return {
      ...current,
      path,
      rev,
      line: resolvedLine,
      jumpSeq: (current.jumpSeq ?? 0) + 1,
      blobHistory: initialBlobHistory(path, rev, resolvedLine),
    };
  }
  const resolvedLine = line ?? null;
  return {
    id: newPanelId(),
    kind: "blob",
    path,
    dir: null,
    rev,
    line: resolvedLine,
    jumpSeq: 1,
    pinned: true,
    blobHistory: initialBlobHistory(path, rev, resolvedLine),
  };
};

/**
 * Removes a panel. Closing the active panel activates its right neighbor
 * (else the left one); closing the last panel leaves a fresh empty panel so
 * a PR view never has zero panels.
 */
export const closePanel = (layout: PanelLayout, id: string): PanelLayout => {
  const index = layout.panels.findIndex((panel) => panel.id === id);
  if (index === -1) return layout;
  const panels = layout.panels.filter((panel) => panel.id !== id);
  if (panels.length === 0) return initialLayout();
  const active =
    layout.active === id
      ? (panels[Math.min(index, panels.length - 1)]?.id ?? layout.active)
      : layout.active;
  return { panels, active };
};

export interface VisibleAnchor {
  key: string;
  sectionPath: string | null;
  offsetTop: number;
}

/**
 * A review thread card holding the reader's place: the viewport top is inside
 * it, or it is the first thing fully in view. Thread ids are unique across the
 * whole PR; `sectionPath` still scopes the lookup to the card's own file.
 */
export interface ThreadAnchor {
  id: string;
  sectionPath: string | null;
  offsetTop: number;
}

export interface CapturedContext {
  /** Set when a thread card, not a code row, is what the reader is looking at. */
  thread?: ThreadAnchor;
  focusLine: string | null;
  focusedOffsetTop: number | null;
  focusedInView: boolean;
  focusedSectionPath: string | null;
  visibleSectionPath?: string | null;
  sectionOffsetTop?: number | null;
  /**
   * The section after it, where its header is on screen and the visible one's has scrolled away: what
   * to hold when a change leaves none of the rows that were on screen.
   */
  nextSection?: { path: string; offsetTop: number };
  /**
   * How much of the pane's top the sticky headers covered when the place was captured, in px. An
   * offset from there down was a whole row's; one above it, a row reaching out from under them.
   */
  stickyPx?: number;
  /** The rows on screen, those seen whole first: the reader's place is the first of them. */
  anchors: VisibleAnchor[];
  /**
   * Set when no row is on screen: the last one, which the sticky headers cover whole. It says where
   * in the document the reader is (Back, `n` and `p`, find), not what they see, so alignment holds
   * `visibleSectionPath` before it.
   */
  covered?: VisibleAnchor;
}

/** The rows that say where the reader is, the nearest first: those on screen, else the covered one. */
export const placeRows = ({ anchors, covered }: CapturedContext): readonly VisibleAnchor[] =>
  anchors.length === 0 && covered ? [covered] : anchors;

/**
 * The first row of `path` that `place` names, by its key; null when it names none. The same number
 * is another line in another file, so a row counts only for the file it was read in: its section's,
 * or `shown`, the one file of a pane with no sections.
 */
export const placeRowIn = (
  place: CapturedContext,
  path: string,
  shown: string | null,
): string | null =>
  placeRows(place).find(({ sectionPath }) => (sectionPath ?? shown) === path)?.key ?? null;

/** A `[data-section-path="…"]` prefix, CSS-escaped. */
const sectionScope = (path: string): string => `[data-section-path="${cssEscape(path)}"]`;

/** The two numbers of an attribute like `12-15`; null without them. */
export const rangeOf = (el: Element, attr: string): [number, number] | null => {
  const raw = el.getAttribute(attr);
  if (!raw) return null;
  const dash = raw.indexOf("-");
  if (dash === -1) return null;
  const start = Number(raw.slice(0, dash));
  const end = Number(raw.slice(dash + 1));
  return Number.isFinite(start) && Number.isFinite(end) ? [start, end] : null;
};

const isPlaceholderTbody = (tbody: HTMLTableSectionElement): boolean => {
  if (tbody.classList.contains("row-chunk-placeholder")) return true;
  const rows = tbody.rows;
  return (
    rows.length === 0 || (rows.length === 1 && rows[0]!.hasAttribute("data-place-placeholder"))
  );
};

const isAuxiliaryRow = (row: HTMLTableRowElement): boolean =>
  row.hasAttribute("data-hunk-head") ||
  row.classList.contains("comment-row") ||
  row.hasAttribute("data-place-placeholder");

const tbodyRangeBounds = (
  tbody: HTMLTableSectionElement,
  attr: string,
): [number, number] | null => {
  const direct = rangeOf(tbody, attr);
  if (direct) return direct;
  if (isPlaceholderTbody(tbody)) return null;
  const rows = tbody.rows;
  const n = rows.length;
  if (n === 0) return null;
  let firstStart: number | null = null;
  for (let i = 0; i < n; i++) {
    const row = rows[i]!;
    if (isAuxiliaryRow(row)) continue;
    const r = rangeOf(row, attr);
    if (r) {
      firstStart = r[0];
      break;
    }
  }
  if (firstStart === null) return null;
  let lastEnd = firstStart;
  for (let i = n - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (isAuxiliaryRow(row)) continue;
    const r = rangeOf(row, attr);
    if (r) {
      lastEnd = r[1];
      break;
    }
  }
  return [firstStart, lastEnd];
};

const binarySearchTbodyRows = (
  tbody: HTMLTableSectionElement,
  attr: string,
  lineNum: number,
): HTMLElement | null => {
  const rows = tbody.rows;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    let probe = -1;
    let parsed: [number, number] | null = null;
    for (let d = 0; mid - d >= lo || mid + d <= hi; d++) {
      if (mid - d >= lo) {
        const candidate = rows[mid - d]!;
        if (!isAuxiliaryRow(candidate)) {
          parsed = rangeOf(candidate, attr);
          if (parsed) {
            probe = mid - d;
            break;
          }
        }
      }
      if (d > 0 && mid + d <= hi) {
        const candidate = rows[mid + d]!;
        if (!isAuxiliaryRow(candidate)) {
          parsed = rangeOf(candidate, attr);
          if (parsed) {
            probe = mid + d;
            break;
          }
        }
      }
    }
    if (probe === -1 || !parsed) return null;
    if (lineNum < parsed[0]) {
      hi = probe - 1;
    } else if (lineNum > parsed[1]) {
      lo = probe + 1;
    } else {
      return rows[probe]!;
    }
  }
  return null;
};

const tbodyCumulativeMax = (
  tbody: HTMLTableSectionElement,
  maxAttr: string,
  rangeAttr: string,
): number => {
  const rawMax = tbody.getAttribute(maxAttr);
  if (rawMax !== null) {
    const m = Number(rawMax);
    if (Number.isFinite(m)) return m;
  }
  const direct = rangeOf(tbody, rangeAttr);
  if (direct) return direct[1];
  if (isPlaceholderTbody(tbody)) return 0;
  const rows = tbody.rows;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (isAuxiliaryRow(row)) continue;
    const r = rangeOf(row, rangeAttr);
    if (r) return r[1];
  }
  return 0;
};

const binarySearchMdTable = (
  mdTable: HTMLTableElement,
  side: "LEFT" | "RIGHT",
  lineNum: number,
): HTMLElement | null => {
  const maxAttr = side === "LEFT" ? "data-left-max" : "data-right-max";
  const rangeAttr = side === "LEFT" ? "data-left-range" : "data-right-range";
  const tBodies = mdTable.tBodies;
  let lo = 0;
  let hi = tBodies.length - 1;
  let firstCandidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const maxVal = tbodyCumulativeMax(tBodies[mid]!, maxAttr, rangeAttr);
    if (maxVal >= lineNum) {
      firstCandidate = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (firstCandidate === -1) return null;
  let targetTbody = tBodies[firstCandidate]!;
  if (isPlaceholderTbody(targetTbody)) return null;
  let bounds = tbodyRangeBounds(targetTbody, rangeAttr);
  if (!bounds && firstCandidate + 1 < tBodies.length) {
    targetTbody = tBodies[firstCandidate + 1]!;
    if (isPlaceholderTbody(targetTbody)) return null;
    bounds = tbodyRangeBounds(targetTbody, rangeAttr);
  }
  if (!bounds || lineNum < bounds[0] || lineNum > bounds[1]) return null;
  return binarySearchTbodyRows(targetTbody, rangeAttr, lineNum);
};

/**
 * Resolves a `"SIDE:line"` key to its DOM element within `root` (strictly scoped to
 * `[data-section-path="..."]` when `sectionPath` is non-null). Checks exact
 * `data-line-key`/`data-left-key`/`data-right-key` first, then binary-searches
 * rendered markdown rows (`table[data-md-rendered]`) whose `data-left-range` or
 * `data-right-range` covers `line` on `side`.
 */
export const queryLineElement = (
  root: ParentNode,
  key: string,
  sectionPath?: string | null,
): HTMLElement | null => {
  let searchRoot: ParentNode = root;
  if (sectionPath !== null && sectionPath !== undefined) {
    const sec = root.querySelector<HTMLElement>(sectionScope(sectionPath));
    if (!sec) return null;
    searchRoot = sec;
  }
  const exact = searchRoot.querySelector<HTMLElement>(
    `[data-line-key="${key}"], [data-left-key="${key}"], [data-right-key="${key}"]`,
  );
  if (exact) return exact;

  const colon = key.indexOf(":");
  if (colon === -1) return null;
  const side = key.slice(0, colon);
  const lineNum = Number(key.slice(colon + 1));
  if ((side !== "LEFT" && side !== "RIGHT") || !Number.isFinite(lineNum)) return null;

  const mdTable =
    searchRoot instanceof HTMLTableElement && searchRoot.hasAttribute("data-md-rendered")
      ? searchRoot
      : searchRoot.querySelector<HTMLTableElement>("table[data-md-rendered]");
  if (!mdTable) return null;
  return binarySearchMdTable(mdTable, side, lineNum);
};

export const scrollMemory = new Map<string, number>();
export const panelAnchors = new Map<string, CapturedContext>();
/**
 * Documents a pane showed but hasn't opened on their first change yet (`openAtChange.ts`), as
 * `<PR>|<panel>|<document>`. The scroll position they have meanwhile is the loading state's, not
 * a place the reader left.
 */
export const unopened = new Set<string>();

export const cleanPanelMemory = (prKeyStr: string): void => {
  for (const k of scrollMemory.keys()) {
    if (k.startsWith(`${prKeyStr}|`)) scrollMemory.delete(k);
  }
  for (const k of panelAnchors.keys()) {
    if (k.startsWith(`${prKeyStr}|`)) panelAnchors.delete(k);
  }
  for (const k of unopened) {
    if (k.startsWith(`${prKeyStr}|`)) unopened.delete(k);
  }
};

/** Marks the head of a file's section that sticks to the pane's top (a folder's). */
export const SECTION_HEAD_ATTRIBUTE = "data-section-head";

const heightOf = (el: Element | null | undefined): number =>
  el?.getBoundingClientRect().height ?? 0;

/** The section's own head and the Rendered/Raw toolbar over the rows of `scopeEl`, in px. */
const fileHeadsHeight = (scopeEl: ParentNode, containerRect: DOMRect): number => {
  const first = scopeEl.firstElementChild;
  const head = first?.hasAttribute(SECTION_HEAD_ATTRIBUTE) ? heightOf(first) : 0;
  const toolbar = scopeEl.querySelector<HTMLElement>("[data-rendered-raw-toolbar]");
  if (!toolbar) return head;
  const rect = toolbar.getBoundingClientRect();
  // A toolbar scrolled away with what it belongs to (a diagram over its source), or not reached.
  const stuck =
    rect.height > 0 && rect.bottom > containerRect.top && rect.top <= containerRect.top + head + 48;
  return stuck ? head + rect.height : head;
};

const isHunkHead = (row: Element): boolean => row.hasAttribute("data-hunk-head");

/** The hunk header over what `el` is or is in: the last one before its row. No geometry is read, and
 * the rows passed are few: those of a chunk far above the reader are not in the document. */
const hunkHeadOver = (el: Element): Element | null => {
  for (let at: Element | null = el.closest("tr"); at;) {
    if (isHunkHead(at)) return at;
    const before: Element | null = at.previousElementSibling;
    at = before ?? at.parentElement?.previousElementSibling?.lastElementChild ?? null;
  }
  return null;
};

/** The heads that stick over the rows of `section` once it is scrolled, and `rows` rows, in px. */
export const heightWithRows = (section: HTMLElement | null, pane: DOMRect, rows: number): number =>
  (section ? fileHeadsHeight(section, pane) : 0) +
  (heightOf(section?.querySelector("tr[data-hunk-head]")) || HUNK_HEAD_HEIGHT) +
  rows * ROW_HEIGHT;

/** The most that the name of a file takes in a stop, by the lines it has where the page is narrow. */
const NAME_HEIGHTS = { wide: 37, narrow: 62, narrowWithOpen: 87 };
/** From here on the page of a stop is wide (`stop-files`, components/FolderDiff.tsx). */
const WIDE_ABOVE = 940;
/** What is said under that name keeps this much (components/walk/ScrolledWords.tsx). */
const WORDS_HEIGHT = 36;

/**
 * The least height of the page of a stop with three whole rows on it wherever it is scrolled to in
 * a file, whichever that is, where lines do not wrap. `isWithOpen`: a file there can have a tick
 * that closes what is still open as well, on a line by itself.
 *
 * Over the rows is the greatest head that a file can have: its name and what is said of it, which
 * lies over the head of the hunk that sticks there. Between them can be what is folded away and the
 * head of the next hunk, and two rows can be cut, which together are less than two.
 *
 * A file with the choice of Rendered or Raw has it, 36 px, and the head of the hunk under all of
 * that until it is scrolled, but no row is cut there: that is less. Then what is said is gone, and
 * nothing of such a file is folded away, as it is in no other stop.
 */
export const leastOfCode = (page: HTMLElement, isWithOpen: boolean): number => {
  const isWide = page.clientWidth > WIDE_ABOVE;
  const name = NAME_HEIGHTS[isWide ? "wide" : isWithOpen ? "narrowWithOpen" : "narrow"];
  return name + WORDS_HEIGHT + 2 * HUNK_HEAD_HEIGHT + 4 * ROW_HEIGHT;
};

/**
 * The index of the first of `rows` for which `isPast` says yes, where it does for all that come
 * after one; all of them when it does for none.
 */
const firstRowThat = (
  rows: HTMLCollectionOf<HTMLTableRowElement>,
  isPast: (rect: DOMRect) => boolean,
): number => {
  let low = 0;
  let high = rows.length - 1;
  let first = rows.length;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const row = rows[mid]!;
    // A STUCK hunk header reports a top pinned to the scrollport rather than
    // its own place in the flow (`position: sticky`, styles/diff-canvas.css), so it
    // is not monotonic with its neighbours and can send the search the wrong
    // way. Step off it to the nearest ordinary row instead of probing it.
    const probe = isHunkHead(row) ? (rows[mid + 1] ?? rows[mid - 1] ?? row) : row;
    if (isPast(probe.getBoundingClientRect())) {
      first = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return first;
};

/** The index of the first of `rows` that ends below `edge`; all of them when none does. */
const firstRowBelow = (rows: HTMLCollectionOf<HTMLTableRowElement>, edge: number): number =>
  firstRowThat(rows, ({ bottom }) => bottom > edge);

/** The rows of a section that can be seen in a pane, and which is in the middle of it. */
export interface RowsInSight {
  /** False while rows that belong on screen are not there yet, only the room for them. */
  isWhole: boolean;
  rows: HTMLTableRowElement[];
  /** The index of the last one that starts above the middle of what the heads leave of the pane. */
  middle: number;
}

/** Whether what can be seen of a section is the room for a table that is not there yet. */
const isRoomInSight = (section: HTMLElement, pane: DOMRect): boolean => {
  const room = section.querySelector(`[${PLACEHOLDER_ATTRIBUTE}]`)?.getBoundingClientRect();
  return room !== undefined && room.bottom > pane.top && room.top < pane.bottom;
};

/**
 * The rows below the sticky heads of `section`; without a layout, the first ones. Only its borders
 * are searched for: no row between them is measured.
 */
export const rowsInSight = (section: HTMLElement, pane: DOMRect): RowsInSight => {
  const all = section.getElementsByTagName("tr");
  if (pane.height <= 0) return { rows: [...all].slice(0, 50), middle: 0, isWhole: true };
  const headsBottom = pane.top + fileHeadsHeight(section, pane);
  const half = (headsBottom + pane.bottom) / 2;
  const under = all[firstRowBelow(all, headsBottom)];
  const top = headsBottom + (under ? heightOf(hunkHeadOver(under)) : 0);
  const start = firstRowBelow(all, top + STICKY_TOLERANCE_PX);
  const end = firstRowThat(all, (rect) => rect.top >= pane.bottom - STICKY_TOLERANCE_PX);
  const past = firstRowThat(all, (rect) => rect.top > half);
  const rows: HTMLTableRowElement[] = [];
  let middle = 0;
  let isWhole = all.length > 0 || !isRoomInSight(section, pane);
  for (let index = start; index < end; index++) {
    const row = all[index]!;
    if (isHunkHead(row)) continue;
    if (row.hasAttribute(PLACEHOLDER_ATTRIBUTE)) isWhole = false;
    if (index < past) middle = rows.length;
    rows.push(row);
  }
  return { rows, middle, isWhole };
};

/**
 * Where the first row a reader can see whole starts: below the sticky headers over it (the file
 * section's, the Rendered/Raw toolbar's and its hunk's). Each comes before the row in the
 * document, so wherever the row is put, each is either stuck over that place or laid out above it:
 * their heights add up whether or not they are stuck now. For `candidateRow`'s hunk, or the first
 * hunk's header with none.
 */
export const stickyTopEdge = (
  scopeEl: ParentNode,
  containerRect: DOMRect,
  candidateRow?: Element | null,
): number => {
  if (containerRect.height <= 0) return containerRect.top;
  const hunkHead = candidateRow
    ? hunkHeadOver(candidateRow)
    : scopeEl instanceof Element
      ? scopeEl.querySelector("tr[data-hunk-head]")
      : null;
  return containerRect.top + fileHeadsHeight(scopeEl, containerRect) + heightOf(hunkHead);
};

/** How far a row may reach under a header and still count as whole: scrolling rounds to pixels. */
export const STICKY_TOLERANCE_PX = 1;

export const captureContextAnchors = (
  containerEl: HTMLElement,
  currentFocusLine: string | null,
  /**
   * The file the focused line belongs to — the pane's active path. Required to
   * resolve `currentFocusLine` correctly in a folder document.
   *
   * A line key is only `"SIDE:number"`, and it is NOT unique across a folder
   * view: essentially every file has a line 5. Looking the focus line up across
   * the whole container therefore found whichever mounted section happened to
   * come first, which was usually the wrong file and usually scrolled far out
   * of view. Two things then went wrong: `focusedInView` came back false, so
   * the "keep the focused line exactly where it is" rule was skipped entirely
   * and alignment fell back to merely preserving the topmost visible row — and
   * `focusedSectionPath` was recorded as the wrong file, which the fallback
   * branch would happily `scrollIntoView`. Clicking a line and widening the
   * context threw the reader thousands of pixels away from the line they had
   * just clicked.
   */
  focusSectionPath: string | null = null,
): CapturedContext => {
  const containerRect = containerEl.getBoundingClientRect();
  let focusedOffsetTop: number | null = null;
  let focusedInView = false;
  let focusedSectionPath: string | null = null;

  if (currentFocusLine) {
    // Scoped to the focus line's own file when one is known. Only a document
    // with no sections at all (the single-file pane) uses the bare query.
    const focusedEl = queryLineElement(containerEl, currentFocusLine, focusSectionPath);
    if (focusedEl) {
      const focusScope = focusedEl.closest("[data-section-path]") ?? containerEl;
      focusedSectionPath = focusScope.getAttribute("data-section-path") ?? null;
      const rect = focusedEl.getBoundingClientRect();
      if (containerRect.height > 0) {
        const focusVisibleTop = stickyTopEdge(focusScope, containerRect, focusedEl);
        focusedOffsetTop = rect.top - containerRect.top;
        focusedInView = rect.bottom > focusVisibleTop && rect.top < containerRect.bottom;
      } else {
        focusedInView = true;
        focusedOffsetTop = 0;
      }
    }
  }

  let visibleSectionPath: string | null = null;
  let sectionOffsetTop: number | null = null;
  let visibleSection: HTMLElement | null = null;

  const sections = containerEl.querySelectorAll<HTMLElement>("[data-section-path]");
  if (containerRect.height > 0 && sections.length > 0) {
    // Binary search for the first section whose bottom is past the viewport
    // top. Sections tile the document in order and are not themselves sticky
    // (their HEADERS are, inside them), so their edges are monotonic. The old
    // linear walk stopped at the first VISIBLE section, which meant a rect read
    // for every section above the viewport — i.e. almost all of them once you
    // are deep in a folder document, on every scroll event.
    let low = 0;
    let high = sections.length - 1;
    let firstVisible = sections.length;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const candidate = sections[mid];
      if (!candidate) break;
      if (candidate.getBoundingClientRect().bottom > containerRect.top) {
        firstVisible = mid;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    const section = sections[firstVisible];
    if (section) {
      const sRect = section.getBoundingClientRect();
      if (sRect.top < containerRect.bottom) {
        visibleSection = section;
        visibleSectionPath = section.getAttribute("data-section-path");
        sectionOffsetTop = sRect.top - containerRect.top;
      }
    }
  } else if (sections.length > 0) {
    const section = sections[0];
    if (section) {
      visibleSection = section;
      visibleSectionPath = section.getAttribute("data-section-path");
      sectionOffsetTop = 0;
    }
  }

  // Scope the row scan to a visible SECTION when there is one.
  // `getElementsByTagName` returns a live collection, and merely reading its
  // `length` forces the whole thing to be built — every row of every mounted
  // section in a folder document, per scroll event. The anchors only ever need
  // to describe the top of the viewport.
  //
  // The topmost visible section frequently has no rows of its own: it may be a
  // placeholder, an image or binary diff, a collapsed section, or one still
  // fetching. So walk forward through the sections that intersect the viewport
  // and scope to the first one that actually has rows. Bounded by how many
  // sections a viewport can span, and it keeps the anchor list non-empty —
  // scoping blindly to the first visible section yielded zero anchors whenever
  // that section was rowless, which left the scroll reconciler with nothing to
  // aim at and no correction at all.
  let rowScope: HTMLElement = containerEl;
  if (visibleSection) {
    let candidate: Element | null = visibleSection;
    while (candidate) {
      if (candidate instanceof HTMLElement && candidate.getElementsByTagName("tr").length > 0) {
        rowScope = candidate;
        break;
      }
      const next: Element | null = candidate.nextElementSibling;
      if (
        !next ||
        !next.hasAttribute("data-section-path") ||
        (containerRect.height > 0 && next.getBoundingClientRect().top >= containerRect.bottom)
      ) {
        break;
      }
      candidate = next;
    }
  }
  // The SECTION anchor should name the section whose rows are on screen, not
  // merely the first one whose box intersects the viewport.
  //
  // Those differ in the common case, and the difference was a silent failure:
  // scrolled to the top of a text file, the "first visible" section is often
  // the previous one with its bottom edge a pixel past the top of the
  // scrollport — and in this PR that neighbour is frequently a fixed-size image
  // diff. As a fallback anchor it is useless: it cannot grow, so a correction
  // pass measures no movement and concludes the geometry has settled, while the
  // text section below it expands and carries the reader's line 1,000px down.
  if (rowScope !== containerEl && rowScope.hasAttribute("data-section-path")) {
    visibleSectionPath = rowScope.getAttribute("data-section-path");
    sectionOffsetTop =
      containerRect.height > 0 ? rowScope.getBoundingClientRect().top - containerRect.top : 0;
  }

  const allRows = rowScope.getElementsByTagName("tr");
  const rowCount = allRows.length;
  const anchors: VisibleAnchor[] = [];

  if (rowCount === 0) {
    return {
      focusLine: currentFocusLine,
      focusedOffsetTop,
      focusedInView,
      focusedSectionPath,
      visibleSectionPath,
      sectionOffsetTop,
      anchors,
    };
  }

  const hasRowGeometry =
    containerRect.height > 0 &&
    (allRows[0]!.getBoundingClientRect().height > 0 ||
      allRows[rowCount - 1]!.getBoundingClientRect().height > 0);

  if (!hasRowGeometry) {
    for (let i = 0; i < rowCount && anchors.length < 50; i++) {
      const row = allRows[i]!;
      const key = row.getAttribute("data-right-key") ?? row.getAttribute("data-left-key");
      if (!key) continue;
      const sectionPath =
        row.closest("[data-section-path]")?.getAttribute("data-section-path") ?? null;
      anchors.push({
        key,
        sectionPath,
        offsetTop: 0,
      });
    }
    return {
      focusLine: currentFocusLine,
      focusedOffsetTop,
      focusedInView,
      focusedSectionPath,
      visibleSectionPath,
      sectionOffsetTop,
      anchors,
    };
  }

  /**
   * Rows whose top edge clears the sticky headers come FIRST, ahead of one merely straddling that
   * edge.
   *
   * `alignTargetInView` takes the first anchor it can still resolve, so this
   * ordering decides what "keep my place" means. A straddling row is a poor
   * choice: it is half cut off, and in a folder document it usually belongs to
   * the PREVIOUS file. Holding it fixed is geometrically correct and visually
   * wrong — measured on a wrap toggle, the anchor row was held at -13px exactly
   * while the first readable line of the file the reader was actually on moved
   * 81px, because the content between the two re-wrapped. A partially visible
   * row is still kept as a fallback, for when nothing is fully visible. A row
   * the headers cover whole is not one the reader can see at all.
   */
  const whole: VisibleAnchor[] = [];
  const partial: VisibleAnchor[] = [];
  let stickyPx: number | undefined;
  // The first thing the reader sees decides whether a thread card holds their
  // place: a comment row reaching into the viewport top, or one that is the
  // first thing fully in view. A fully visible code row above it decides "no".
  let thread: ThreadAnchor | undefined;
  let threadDecided = false;
  let covered: VisibleAnchor | undefined;

  /** The last row of `rows` before `end`, if it still reaches below the pane's top. */
  const lastCovered = (rows: HTMLCollectionOf<HTMLTableRowElement>, end: number): void => {
    for (let i = end - 1; i >= 0; i--) {
      const row = rows[i]!;
      const key = row.getAttribute("data-right-key") ?? row.getAttribute("data-left-key");
      if (!key) continue;
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= containerRect.top) return;
      covered = {
        key,
        sectionPath: row.closest("[data-section-path]")?.getAttribute("data-section-path") ?? null,
        offsetTop: rect.top - containerRect.top,
      };
      return;
    }
  };

  const scan = (scope: HTMLElement): void => {
    const rows = scope.getElementsByTagName("tr");
    const headsBottom = containerRect.top + fileHeadsHeight(scope, containerRect);
    const firstVisible = firstRowBelow(rows, headsBottom);
    const first = rows[firstVisible];
    if (!first) {
      lastCovered(rows, rows.length);
      return;
    }
    // The hunk header over the rows scanned so far: each one replaces the last at the same place.
    let visibleTop = headsBottom + heightOf(hunkHeadOver(first));
    let i = firstVisible;
    for (; i < rows.length; i++) {
      const row = rows[i]!;
      const rect = row.getBoundingClientRect();
      if (rect.top >= containerRect.bottom) break;
      if (isHunkHead(row)) {
        visibleTop = headsBottom + rect.height;
        continue;
      }
      if (rect.bottom <= visibleTop) continue;
      const isWhole = rect.top >= visibleTop - STICKY_TOLERANCE_PX;
      const key = row.getAttribute("data-right-key") ?? row.getAttribute("data-left-key");
      if (!threadDecided) {
        if (row.classList.contains("comment-row")) {
          const card = firstCardInView(row, visibleTop, containerRect.bottom);
          if (card) {
            thread = {
              id: card.getAttribute("data-thread-id") ?? "",
              sectionPath:
                row.closest("[data-section-path]")?.getAttribute("data-section-path") ?? null,
              offsetTop: card.getBoundingClientRect().top - containerRect.top,
            };
            stickyPx ??= visibleTop - containerRect.top;
            threadDecided = true;
          } else if (isWhole) {
            threadDecided = true;
          }
        } else if (key && isWhole) {
          threadDecided = true;
        }
      }
      if (!key) continue;
      const sectionPath =
        row.closest("[data-section-path]")?.getAttribute("data-section-path") ?? null;
      stickyPx ??= visibleTop - containerRect.top;
      (isWhole ? whole : partial).push({
        key,
        sectionPath,
        offsetTop: rect.top - containerRect.top,
      });
    }
    if (whole.length === 0 && partial.length === 0) lastCovered(rows, i);
  };

  scan(rowScope);
  // A file whose last rows are under the headers, or half out from under them, is not the one
  // being read: the first row seen whole is in the next.
  const following = rowScope === containerEl ? null : rowScope.nextElementSibling;
  let next = following;
  while (whole.length === 0 && next instanceof HTMLElement) {
    if (!next.hasAttribute("data-section-path")) break;
    const top = next.getBoundingClientRect().top;
    if (top >= containerRect.bottom) break;
    scan(next);
    if (whole.length > 0) {
      visibleSectionPath = next.getAttribute("data-section-path");
      sectionOffsetTop = top - containerRect.top;
    }
    next = next.nextElementSibling;
  }
  // The next file's header is what the reader sees of the sections here: this one's own top may be
  // any distance above the pane. With no row on screen either (an image, a file still loading,
  // collapsed ones), that next file is the visible one.
  let nextSection: CapturedContext["nextSection"];
  const nextPath =
    following instanceof HTMLElement ? following.getAttribute("data-section-path") : null;
  if (
    following &&
    nextPath !== null &&
    sectionOffsetTop !== null &&
    sectionOffsetTop < 0 &&
    visibleSectionPath === rowScope.getAttribute("data-section-path")
  ) {
    const top = following.getBoundingClientRect().top;
    if (top < containerRect.bottom) {
      const offsetTop = top - containerRect.top;
      if (thread || whole.length > 0 || partial.length > 0) {
        nextSection = { path: nextPath, offsetTop };
      } else {
        visibleSectionPath = nextPath;
        sectionOffsetTop = offsetTop;
      }
    }
  }

  return {
    ...(thread ? { thread } : {}),
    focusLine: currentFocusLine,
    focusedOffsetTop,
    focusedInView,
    focusedSectionPath,
    visibleSectionPath,
    sectionOffsetTop,
    ...(nextSection ? { nextSection } : {}),
    ...(stickyPx === undefined ? {} : { stickyPx }),
    anchors: [...whole, ...partial],
    ...(covered && whole.length === 0 && partial.length === 0 ? { covered } : {}),
  };
};

/** The first thread card in a comment row that still reaches between `top` and `bottom`. */
const firstCardInView = (row: Element, top: number, bottom: number): Element | null => {
  for (const card of row.querySelectorAll("[data-thread-id]")) {
    const rect = card.getBoundingClientRect();
    if (rect.bottom > top && rect.top < bottom) return card;
  }
  return null;
};

export const copyPanelScrollMemory = (
  prRef: PrTab | null,
  sourcePanelId: string | null,
  targetPanelId: string,
  targetPath: string | null,
  /** The file the source panel shows (in a folder, its active one). */
  sourcePath: string | null,
): string | null => {
  const prKey = prRef ? prRef.locator : "none";
  const sourceMemoryKey = `${prKey}|${sourcePanelId ?? "main"}`;
  const targetMemoryKey = `${prKey}|${targetPanelId}`;
  const sourcePrefix = `${sourceMemoryKey}|`;
  const targetPrefix = `${targetMemoryKey}|`;

  let copied = false;
  for (const [key, val] of scrollMemory.entries()) {
    if (key.startsWith(sourcePrefix)) {
      const suffix = key.slice(sourcePrefix.length);
      scrollMemory.set(`${targetPrefix}${suffix}`, val);
      copied = true;
    }
  }

  if (!copied) {
    for (const [key, val] of scrollMemory.entries()) {
      if (key.startsWith(`${prKey}|`)) {
        const parts = key.split("|");
        if (parts.length >= 3) {
          const contentKey = parts.slice(2).join("|");
          scrollMemory.set(`${targetPrefix}${contentKey}`, val);
        }
      }
    }
  }

  for (const key of unopened) {
    if (key.startsWith(sourcePrefix)) {
      unopened.add(`${targetPrefix}${key.slice(sourcePrefix.length)}`);
    }
  }

  const saved = panelAnchors.get(sourceMemoryKey);
  if (saved) {
    panelAnchors.set(targetMemoryKey, saved);
    if (targetPath === null) return null;
    if (saved.focusLine && (saved.focusedSectionPath ?? sourcePath) === targetPath) {
      return saved.focusLine;
    }
    return placeRowIn(saved, targetPath, sourcePath);
  }
  return null;
};
