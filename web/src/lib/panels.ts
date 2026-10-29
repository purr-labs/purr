// Pure logic for the PR-level split panels: which file panels exist, which is
// active, and how open/close/activate transform them. The Dockview component
// (PrDock) mirrors this state into real dockview panels; keeping the
// transitions here keeps them testable without Dockview's DOM machinery.

import type { PrRefPayload } from "@purr/api-types";
import { cssEscape } from "./cssEscape.ts";
import { prRefKey } from "./prRef.ts";

export type PanelKind = "diff" | "blob";

export interface PanelState {
  readonly id: string;
  readonly kind?: PanelKind;
  /** The file this panel shows; null renders the "select a file" empty state.
   * In folder view (`dir` non-null) this is the ACTIVE section's file. */
  readonly path: string | null;
  /** Folder-view root ("" = whole scope) — the panel renders every file under
   * it as one document. Null is the ordinary single-file view. */
  readonly dir: string | null;
  /** Revision to inspect for blob panels. */
  readonly rev?: string | null;
  /** Optional line number to scroll to / highlight in blob panels. */
  readonly line?: number | null;
  /** Pinned panels are exempt from PR scopeMemory retargeting. */
  readonly pinned?: boolean;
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

/** Points ONE panel (by id) at a location: a file, and single-file vs folder
 * view. Unknown ids are a no-op — the layout is returned unchanged. */
export const setLocation = (
  layout: PanelLayout,
  id: string,
  path: string | null,
  dir: string | null,
): PanelLayout =>
  layout.panels.some((panel) => panel.id === id)
    ? {
        ...layout,
        panels: layout.panels.map((panel) => (panel.id === id ? { ...panel, path, dir } : panel)),
      }
    : layout;

/** Points the active panel at a location: a file, and single-file vs folder view. */
export const setActiveLocation = (
  layout: PanelLayout,
  path: string | null,
  dir: string | null,
): PanelLayout => setLocation(layout, layout.active, path, dir);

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

/** Adds or focuses a pinned blob panel displaying a file at a commit rev. */
export const openBlobSplit = (
  layout: PanelLayout,
  path: string,
  rev: string,
  line?: number | null,
): PanelLayout => {
  const existing = layout.panels.find((p) => p.kind === "blob" && p.path === path && p.rev === rev);
  if (existing) {
    return {
      panels: layout.panels.map((p) => (p.id === existing.id ? { ...p, line: line ?? p.line } : p)),
      active: existing.id,
    };
  }
  const id = newPanelId();
  const index = layout.panels.findIndex((panel) => panel.id === layout.active);
  const panels = [...layout.panels];
  const insertIndex = index === -1 ? panels.length : index + 1;
  panels.splice(insertIndex, 0, {
    id,
    kind: "blob",
    path,
    dir: null,
    rev,
    line: line ?? null,
    pinned: true,
  });
  return { panels, active: id };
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
  anchors: VisibleAnchor[];
}

/** A `[data-section-path="…"]` prefix, CSS-escaped. */
const sectionScope = (path: string): string => `[data-section-path="${cssEscape(path)}"]`;

/** Every attribute a `"SIDE:line"` key can live on, scoped to one section. A
 * unified context row has no gutter cell of its own, so the row-level
 * `data-left-key`/`data-right-key` fallbacks are part of the query. */
const scopedQuery = (scope: string, key: string): string =>
  `${scope} [data-line-key="${key}"], ${scope} [data-left-key="${key}"], ${scope} [data-right-key="${key}"]`;

export const scrollMemory = new Map<string, number>();
export const panelAnchors = new Map<string, CapturedContext>();

export const cleanPanelMemory = (prKeyStr: string): void => {
  for (const k of scrollMemory.keys()) {
    if (k.startsWith(`${prKeyStr}|`)) scrollMemory.delete(k);
  }
  for (const k of panelAnchors.keys()) {
    if (k.startsWith(`${prKeyStr}|`)) panelAnchors.delete(k);
  }
};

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
    const keyQuery = `[data-line-key="${currentFocusLine}"], [data-left-key="${currentFocusLine}"], [data-right-key="${currentFocusLine}"]`;
    // Scoped to the focus line's own file when one is known. Only a document
    // with no sections at all (the single-file pane) uses the bare query.
    const scope = focusSectionPath === null ? null : sectionScope(focusSectionPath);
    const focusedEl = containerEl.querySelector<HTMLElement>(
      scope === null ? keyQuery : scopedQuery(scope, currentFocusLine),
    );
    if (focusedEl) {
      focusedSectionPath =
        focusedEl.closest("[data-section-path]")?.getAttribute("data-section-path") ?? null;
      const rect = focusedEl.getBoundingClientRect();
      if (containerRect.height > 0) {
        focusedOffsetTop = rect.top - containerRect.top;
        focusedInView = rect.bottom > containerRect.top && rect.top < containerRect.bottom;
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

  let low = 0;
  let high = rowCount - 1;
  let firstVisible = rowCount;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const row = allRows[mid]!;
    // A STUCK hunk header reports a top pinned to the scrollport rather than
    // its own place in the flow (`position: sticky`, styles/diff.css), so it
    // is not monotonic with its neighbours and can send the search the wrong
    // way. Step off it to the nearest ordinary row instead of probing it.
    const probe = row.classList.contains("hunk-head")
      ? (allRows[mid + 1] ?? allRows[mid - 1] ?? row)
      : row;
    if (probe.getBoundingClientRect().bottom > containerRect.top) {
      firstVisible = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  /**
   * Rows whose top edge is at or below the viewport top come FIRST, ahead of
   * one merely straddling that edge.
   *
   * `alignTargetInView` takes the first anchor it can still resolve, so this
   * ordering decides what "keep my place" means. A straddling row is a poor
   * choice: it is half cut off, and in a folder document it usually belongs to
   * the PREVIOUS file. Holding it fixed is geometrically correct and visually
   * wrong — measured on a wrap toggle, the anchor row was held at -13px exactly
   * while the first readable line of the file the reader was actually on moved
   * 81px, because the content between the two re-wrapped. A partially visible
   * row is still kept as a fallback, for when nothing is fully visible.
   */
  const partial: VisibleAnchor[] = [];
  // The first thing the reader sees decides whether a thread card holds their
  // place: a comment row reaching into the viewport top, or one that is the
  // first thing fully in view. A fully visible code row above it decides "no".
  let thread: ThreadAnchor | undefined;
  let threadDecided = false;
  for (let i = firstVisible; i < rowCount; i++) {
    const row = allRows[i]!;
    const rect = row.getBoundingClientRect();
    if (rect.top >= containerRect.bottom) {
      break;
    }
    if (rect.bottom > containerRect.top) {
      const key = row.getAttribute("data-right-key") ?? row.getAttribute("data-left-key");
      if (!threadDecided) {
        if (row.classList.contains("comment-row")) {
          const card = firstCardInView(row, containerRect);
          if (card) {
            thread = {
              id: card.getAttribute("data-thread-id") ?? "",
              sectionPath:
                row.closest("[data-section-path]")?.getAttribute("data-section-path") ?? null,
              offsetTop: card.getBoundingClientRect().top - containerRect.top,
            };
            threadDecided = true;
          } else if (rect.top >= containerRect.top) {
            threadDecided = true;
          }
        } else if (key && rect.top >= containerRect.top) {
          threadDecided = true;
        }
      }
      if (!key) continue;
      const sectionPath =
        row.closest("[data-section-path]")?.getAttribute("data-section-path") ?? null;
      const anchor = { key, sectionPath, offsetTop: rect.top - containerRect.top };
      if (rect.top >= containerRect.top) anchors.push(anchor);
      else partial.push(anchor);
    }
  }
  anchors.push(...partial);

  return {
    ...(thread ? { thread } : {}),
    focusLine: currentFocusLine,
    focusedOffsetTop,
    focusedInView,
    focusedSectionPath,
    visibleSectionPath,
    sectionOffsetTop,
    anchors,
  };
};

/** The first thread card in a comment row that still reaches into the viewport. */
const firstCardInView = (row: Element, containerRect: DOMRect): Element | null => {
  for (const card of row.querySelectorAll("[data-thread-id]")) {
    const rect = card.getBoundingClientRect();
    if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) return card;
  }
  return null;
};

export const copyPanelScrollMemory = (
  prRef: PrRefPayload | null,
  sourcePanelId: string | null,
  targetPanelId: string,
  targetPath?: string | null,
): string | null => {
  const prKey = prRef ? prRefKey(prRef) : "none";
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

  const saved = panelAnchors.get(sourceMemoryKey);
  if (saved) {
    panelAnchors.set(targetMemoryKey, saved);
    if (saved.focusLine) {
      if (!targetPath || !saved.focusedSectionPath || targetPath === saved.focusedSectionPath) {
        return saved.focusLine;
      }
    }
    if (targetPath) {
      const match = saved.anchors.find((a) => a.sectionPath === targetPath);
      if (match) return match.key;
    }
    if (saved.anchors.length > 0) {
      return saved.anchors[0]!.key;
    }
  }
  return null;
};
