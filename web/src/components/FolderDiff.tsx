// The folder ("document") view: every file under one folder — within the
// current scope, filter, and hide-reviewed — rendered as one continuous
// scrollable document, GitHub-style. Each file is a section with a sticky
// header (path, churn, reviewed, collapse) above its diff, and the diff body
// itself is DiffPane's own FileDiffBody, so threads, composers, labels, and
// line selection behave exactly as in the single-file view.
//
// Virtualized by SECTION: only sections near the viewport (an
// IntersectionObserver with a lookahead margin) mount a real diff body — and
// so fetch their diff; everything else is a placeholder sized by an estimate
// of its rendered rows, wrapping included (lib/sectionEstimate: the cached
// diff's rows, else the file's shape from GET …/shape, else its churn),
// replaced by the measured height once a section has rendered, keeping the
// scrollbar honest either way.

import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type { FileView } from "@purr/api-types";

import { activateSection, openInSplit, setReviewed } from "../actions.ts";
import { isMiddleClick, isSplitClick } from "../lib/clicks.ts";
import { statusLetter, filesInScope, flatFileOrder, visibleFiles } from "../lib/files.ts";
import { filesUnderDir, folderViewLabel } from "../lib/folderView.ts";
import { reviewedKey, useInflight } from "../lib/inflight.ts";
import { collapseReason } from "../lib/largeDiff.ts";
import { isFetchedScope, rangeViewOf } from "../lib/scope.ts";
import {
  MIN_SECTION_HEIGHT,
  nearIndices,
  OVERSCAN_PX,
  sectionHeightEstimate,
} from "../lib/sectionVirtualizer.ts";
import { diffBodyHeight, shapeBodyHeight } from "../lib/sectionEstimate.ts";
import { cachedMonoCharPx } from "../lib/wrapEstimate.ts";
import { PrefetchContext } from "../lib/prefetchContext.ts";
import { cachedDiffFile, useDiffShapes, useReview, useSession } from "../queries.ts";
import { effectiveContext, openFileComposer, useUi } from "../store.ts";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { FileDiffBody, PaneWidthContext, wrapCharsFor } from "./DiffPane.tsx";
import { KrakenLoadingLine } from "./KrakenLoader.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { MoveStatusBanner } from "./MoveMarkers.tsx";

/** Whether `file`'s diff is gated behind "Load diff" (large/generated, not
 * yet loaded this session) — such a section is only its gate bar tall. */
const gatedCollapsed = (file: FileView, loaded: ReadonlySet<string>): boolean =>
  collapseReason(file) !== null && !loaded.has(file.path);

/** Which sections to mount before any IntersectionObserver has fired: the
 * estimated first viewport-plus-overscan of the document. */
const seedNear = (files: FileView[], loaded: ReadonlySet<string>): ReadonlySet<string> => {
  const heights = files.map((file) => sectionHeightEstimate(file, gatedCollapsed(file, loaded)));
  const viewport = typeof window === "undefined" ? 800 : window.innerHeight;
  const indices = nearIndices(heights, 0, viewport, OVERSCAN_PX);
  return new Set(
    [...indices].flatMap((index) => {
      const path = files[index]?.path;
      return path === undefined ? [] : [path];
    }),
  );
};

/**
 * Memoized, and takes a PATH-taking `onToggle` rather than a pre-bound
 * closure: a folder document renders one header per file — including for every
 * placeholdered section — so both of those matter on a scroll-driven re-render.
 */
const SectionHeader = memo(function SectionHeader({
  file,
  collapsed,
  onToggle,
  panelId,
}: {
  file: FileView;
  collapsed: boolean;
  onToggle: (path: string) => void;
  panelId?: string;
}): ReactNode {
  const activeRef = useUi((state) => state.pr);
  // Same key as the file pane's row and the content head's checkbox for this
  // file: whichever one the user clicked, all three go inert until it lands.
  const marking = useInflight(activeRef ? reviewedKey(activeRef, file.path) : null);
  return (
    <header className="file-section-head">
      <button
        type="button"
        className="file-section-chevron"
        aria-expanded={!collapsed}
        aria-label={`${collapsed ? "Expand" : "Collapse"} ${file.path}`}
        onClick={() => onToggle(file.path)}
      >
        {collapsed ? "▸" : "▾"}
      </button>
      <span className={`status-dot status-${file.status}`}>{statusLetter[file.status] ?? "M"}</span>
      <Tooltip
        content={
          file.survivesToHead === false
            ? `${file.path} — Reverted or deleted in a later commit and will not be in the final PR`
            : file.status === "renamed" && Boolean(file.oldPath) && file.oldPath !== file.path
              ? `${file.oldPath} → ${file.path} (ctrl/⌘-click or middle-click to open as its own split panel)`
              : `${file.path} (ctrl/⌘-click or middle-click to open as its own split panel)`
        }
      >
        <span
          className={`file-section-path${file.survivesToHead === false ? " reverted" : ""}`}
          // A plain click just falls through to the section's own mousedown
          // (below) — that already activates this section in place. ctrl/⌘ or
          // middle-click instead opens the file as its own single-file split,
          // leaving this document (and its active section) untouched.
          onClick={(event) => {
            if (isSplitClick(event)) openInSplit(file.path);
          }}
          onAuxClick={(event) => {
            if (isMiddleClick(event)) openInSplit(file.path);
          }}
        >
          {file.status === "renamed" && Boolean(file.oldPath) && file.oldPath !== file.path ? (
            <span className="file-section-rename">
              <span className="file-section-old-path">{file.oldPath}</span>
              <span className="file-section-rename-arrow" aria-hidden="true">
                {" "}
                →{" "}
              </span>
              <span className="file-section-new-path">{file.path}</span>
            </span>
          ) : (
            file.path
          )}
          {file.survivesToHead === false && (
            <span
              className="reverted-badge"
              title="Reverted or deleted in a later commit and will not be in the final PR"
            >
              (reverted later)
            </span>
          )}
        </span>
      </Tooltip>
      <ChurnWidget
        additions={file.additions}
        deletions={file.deletions}
        generated={file.generated}
      />
      <Tooltip content="Add a comment on the whole file">
        {/* Opens the composer — no request of its own, so nothing to guard here;
            the composer's own submit carries the file comment's pending state. */}
        <button
          type="button"
          className="file-comment-button"
          aria-label={`Add a comment on ${file.path}`}
          onClick={() => openFileComposer(file.path, panelId)}
        >
          💬
        </button>
      </Tooltip>
      <label className="toggle-hide">
        <input
          type="checkbox"
          checked={file.reviewed}
          disabled={marking}
          onChange={(event) => void setReviewed(file.path, event.target.checked, { advance: true })}
        />
        Reviewed
      </label>
    </header>
  );
});

const SECTION_HEADER_HEIGHT = 37;

/** Width granularity for the measured-height cache key. Wrapped rows make
 * height depend on width, so a measurement is only valid near the width it was
 * taken at — but keying on exact px would throw the cache away on every frame
 * of a resize drag. */
const MEASURE_WIDTH_BUCKET_PX = 120;

export const FolderDiff = ({
  dir,
  active,
  panelId,
}: {
  dir: string;
  active: boolean;
  /** The hosting Dockview panel — section clicks write to THIS panel (which
   * may not be the active one yet: activation follows focus, after mousedown). */
  panelId?: string;
}): ReactNode => {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const filter = useUi((state) => state.filter);
  const hideReviewed = useUi((state) => state.hideReviewed);
  const fileSort = useUi((state) => state.fileSort);
  const fileSortDirection = useUi((state) => state.fileSortDirection);
  const groupByDirectory = useUi((state) => state.groupByDirectory);
  // This PANEL's own active section — an inactive panel must not highlight
  // (or pin) the active panel's file.
  const activePath = useUi((state) =>
    panelId
      ? (state.panels.panels.find((panel) => panel.id === panelId)?.path ?? null)
      : state.path,
  );
  const replyTo = useUi((state) => (active ? state.replyTo : null));
  const review = useReview().data;

  // `flatFileOrder` groups by directory the same way the sidebar's flat view and j/k
  // (`orderedVisible` in actions.ts) do, so a folder-view document's section order agrees
  // with both — otherwise size-sort's interleaving (reachable trivially via "View all")
  // would show sections in an order j/k doesn't scroll monotonically through. (Tree mode
  // already diverges from this pre-existing — out of scope here.)
  const files = useMemo(
    () =>
      session
        ? filesUnderDir(
            flatFileOrder(
              visibleFiles(
                filesInScope(session, scope),
                filter,
                hideReviewed,
                fileSort,
                fileSortDirection,
              ),
              groupByDirectory,
            ),
            dir,
          )
        : [],
    [session, scope, filter, hideReviewed, fileSort, fileSortDirection, groupByDirectory, dir],
  );

  // For the cached-row-count lookup that widens placeholder estimates.
  const pr = useUi((state) => state.pr);
  const wrap = useRef<HTMLDivElement>(null);
  const anyFiles = files.length > 0;
  const sections = useRef(new Map<string, Element>());
  const observer = useRef<IntersectionObserver | null>(null);
  /**
   * Real body heights, recorded once a section has actually rendered its diff,
   * so its placeholder is exact from then on instead of estimated.
   *
   * Keyed `<measureKey>|<path>` — the display prefs that change a rendered
   * height are part of the key (see `measureKey`). Before, one flat map was
   * kept across context changes on purpose, to avoid a jump from collapsing
   * off-screen sections back to crude estimates. That traded a visible jump for
   * a much worse invariant: after switching to full context every off-screen
   * placeholder kept its 3-line-context height, so the document's whole scroll
   * geometry was a lie and the scrollbar shrank to a fraction of the real
   * content. Keying by prefs keeps the old measurements available if the user
   * switches back, while a context the section has never rendered at falls
   * through to the (now row-count-aware) estimate instead of a stale number.
   */
  const measured = useRef(new Map<string, number>());
  // Which large/generated diffs were loaded this session — a gated section's
  // body is just its "Load diff" bar, so its height estimate must be, too.
  const loadedLargeDiffs = useUi((state) => state.loadedLargeDiffs);
  const [near, setNear] = useState<ReadonlySet<string>>(() => seedNear(files, loadedLargeDiffs));
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  const prefetchFiles = useContext(PrefetchContext);
  useEffect(() => {
    prefetchFiles(files.filter((file) => near.has(file.path)));
  }, [near, files, prefetchFiles]);

  // A different folder is a different document: reseed the near set from the
  // new files' estimates (the observer refines it as soon as it fires).
  const [seededFor, setSeededFor] = useState(dir);
  if (seededFor !== dir) {
    setSeededFor(dir);
    setNear(seedNear(files, loadedLargeDiffs));
    measured.current.clear();
  }

  // Every display pref that changes a section's rendered height. `wrap` is in
  // here because it is on by default and makes height a function of WIDTH, so a
  // measurement only describes the width it was taken at — hence the width
  // bucket below. (This key used to exist, paired with a `measuredFor` state
  // that was set and never read: it forced one extra render of the whole
  // document per pref change and gated nothing at all.)
  const view = useUi((state) => state.view);
  const context = useUi(effectiveContext);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const wrapEnabled = useUi((state) => state.wrap);
  const [widthBucket, setWidthBucket] = useState(0);
  const measureKey = `${view} ${context} ${hideWhitespace} ${wrapEnabled} ${widthBucket}`;
  const measureKeyRef = useRef(measureKey);
  measureKeyRef.current = measureKey;

  // A never-rendered section's estimate (lib/sectionEstimate.ts): from its
  // cached diff's rows, else its shape, else its churn; wrapped at the
  // pane's width once the diff font's width is known.
  const shapes = useDiffShapes(true);
  const paneWidth = useContext(PaneWidthContext);
  const blameOpen = useUi((state) => state.blameGutterOpen);
  const charPx = cachedMonoCharPx();
  const chars =
    wrapEnabled && charPx !== null && paneWidth.current !== null
      ? wrapCharsFor({ tableWidthPx: paneWidth.current, blameOpen, splitRatio: 50, charPx })
      : null;
  const estimateBody = (file: FileView, gated: boolean): number => {
    if (gated) return sectionHeightEstimate(file, true);
    const cached = pr ? cachedDiffFile(pr, scope, file.path, context, hideWhitespace) : undefined;
    if (cached) return Math.max(MIN_SECTION_HEIGHT, diffBodyHeight(cached, view, chars));
    const shape = shapes?.get(file.path);
    if (shape) return Math.max(MIN_SECTION_HEIGHT, shapeBodyHeight(shape, context, view, chars));
    return sectionHeightEstimate(file, false);
  };

  // With `wrap` on, a narrower pane re-wraps (and re-heights) every line, so a
  // height measured at one width says nothing about another. Bucketing rather
  // than tracking exact px keeps a drag from invalidating the whole cache on
  // every frame while still noticing a real change of layout.
  useEffect(() => {
    // The document wrapper itself, not the `.diff` scrollport: its width tracks
    // the pane's, and observing it needs no class-string lookup.
    const node = wrap.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const widthObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width === undefined) return;
      const bucket = Math.round(width / MEASURE_WIDTH_BUCKET_PX);
      setWidthBucket((previous) => (previous === bucket ? previous : bucket));
    });
    widthObserver.observe(node);
    return () => widthObserver.disconnect();
  }, [anyFiles]);

  // Sections that must NEVER unmount, even far outside the viewport: the
  // panel's active section (the composer targets the active file, and its
  // draft lives in an uncontrolled textarea — unmounting would discard it),
  // the section hosting an open reply box's thread, and every section with an
  // open inline comment EDITOR (`editingPaths` — edit drafts are just as
  // component-local as the composer's, and the editor's section keeps no
  // active pin once a click moves the active file elsewhere).
  const editingPaths = useUi((state) => state.editingPaths);
  const pinned = useMemo(() => {
    const set = new Set<string>(editingPaths.keys());
    if (activePath !== null) set.add(activePath);
    if (replyTo !== null) {
      const threadPath = review?.threads.find((thread) => thread.id === replyTo)?.path;
      if (threadPath !== undefined) set.add(threadPath);
    }
    return set;
  }, [activePath, replyTo, review, editingPaths]);

  // The observer must be (re)created once real sections exist: a first render
  // with ZERO files (a stash-restored scope whose session hasn't loaded)
  // renders no wrapper, so `wrap.current` is null and the observer would bind
  // root:null (the browser viewport) forever — hence the empty↔non-empty
  // transition in the deps re-runs this against the actual scroll container.
  const hasFiles = files.length > 0;
  useEffect(() => {
    // jsdom has no IntersectionObserver; the estimate-based seed stands alone.
    if (typeof IntersectionObserver === "undefined") return undefined;
    if (!hasFiles) return undefined;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          // A section leaving the near set is measured on its way out — the
          // whole section minus its (always-rendered) sticky header is the
          // body the placeholder stands in for.
          if (entry.isIntersecting) continue;
          const path = entry.target.getAttribute("data-section-path");
          if (!path) continue;
          // Only a section that actually rendered its diff is worth recording.
          // A still-loading skeleton and a "Load diff" gate bar both have a
          // height, and both used to be cached as if they were the real thing:
          // scroll past a section mid-fetch and its placeholder was pinned to
          // the skeleton's height forever, and a gated file's ~48px bar became
          // the remembered height of what might be a 20k-line diff the moment
          // the user loaded it.
          if (entry.target.querySelector("[data-measurable-body]") === null) continue;
          const first = entry.target.firstElementChild;
          const header = first instanceof HTMLElement ? first.offsetHeight : SECTION_HEADER_HEIGHT;
          // The section's own (bottom) border stays when the body is swapped
          // out, so it is no part of what the placeholder stands in for.
          const section = entry.target;
          const border =
            section instanceof HTMLElement ? section.offsetHeight - section.clientHeight : 0;
          const body = entry.boundingClientRect.height - header - border;
          if (body > 0) measured.current.set(`${measureKeyRef.current}|${path}`, body);
        }
        setNear((previous) => {
          let changed = false;
          const next = new Set(previous);
          for (const entry of entries) {
            const path = entry.target.getAttribute("data-section-path");
            if (!path) continue;
            if (entry.isIntersecting && !previous.has(path)) {
              next.add(path);
              changed = true;
            } else if (!entry.isIntersecting && previous.has(path)) {
              next.delete(path);
              changed = true;
            }
          }
          return changed ? next : previous;
        });
      },
      // The scrollable pane is DiffPane's .diff container; the margin is the
      // lookahead that makes scrolling hit already-mounted (and already
      // fetching) sections.
      { root: wrap.current?.closest(".diff") ?? null, rootMargin: `${OVERSCAN_PX}px 0px` },
    );
    observer.current = io;
    sections.current.forEach((element) => io.observe(element));
    return () => {
      io.disconnect();
      observer.current = null;
    };
  }, [dir, hasFiles]);

  // A single stable ref callback (the section's path rides on its
  // data-section-path attribute): React 19 runs the returned cleanup on
  // unmount, and stability means sections are not re-observed every render.
  const register = useCallback((element: HTMLElement | null) => {
    if (!element) return undefined;
    const path = element.getAttribute("data-section-path");
    if (!path) return undefined;
    sections.current.set(path, element);
    observer.current?.observe(element);
    return () => {
      observer.current?.unobserve(element);
      if (sections.current.get(path) === element) sections.current.delete(path);
    };
  }, []);

  // Keyboard j/k (and reviewed auto-advance) move the active file between
  // sections: scroll the newly active section's header into view. A click
  // INSIDE a section also moves the active file, but the user is already
  // there — `suppressScroll` keeps their place. Only a real PATH change
  // scrolls: a mere `active` flip (a Dockview panel-tab switch) must keep the
  // document's scroll position, matching single-file panels' scroll memory.
  const suppressScroll = useRef(false);
  // Starts undefined (a value `activePath` can never hold) so a fresh mount
  // still positions a deep link's section; afterwards only path CHANGES scroll.
  const scrolledTo = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (scrolledTo.current === activePath) return;
    scrolledTo.current = activePath;
    if (!active || activePath === null) return;
    if (suppressScroll.current) {
      suppressScroll.current = false;
      return;
    }
    const section = sections.current.get(activePath);
    const currentFocus = useUi.getState().focusLine;
    let target: HTMLElement | null = null;
    if (currentFocus && section) {
      target = section.querySelector<HTMLElement>(
        `[data-line-key="${currentFocus}"], [data-left-key="${currentFocus}"], [data-right-key="${currentFocus}"]`,
      );
    }
    if (target) {
      target.scrollIntoView({ block: "center" });
    } else {
      section?.scrollIntoView({ block: "start" });
    }
  }, [active, activePath]);

  // Stable, path-taking handlers: the section component is memoized, so a
  // fresh closure per file per render would defeat it entirely.
  const toggleCollapsed = useCallback((path: string): void => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const activate = useCallback(
    (path: string): void => {
      suppressScroll.current = true;
      activateSection(path, panelId);
    },
    [panelId],
  );

  if (files.length === 0) {
    // Same "in flight, not actually empty" check `FilePane` makes: a fetched
    // scope (a commit range, or "since my last review") shows no files until
    // its `/range` view lands — this told a user mid-fetch that a folder had
    // nothing in it, when the scope simply hadn't loaded yet.
    if (session && isFetchedScope(scope) && rangeViewOf(session, scope) === undefined) {
      return <KrakenLoadingLine text="Loading…" className="empty" />;
    }
    return <div className="empty">No files under {folderViewLabel(dir)}</div>;
  }

  return (
    <div className="folder-diff" ref={wrap}>
      <MoveStatusBanner />
      {files.map((file) => {
        const gated = gatedCollapsed(file, loadedLargeDiffs);
        // A real measurement for THESE display prefs first; failing that, the
        // estimate — widened by the file's actual row count when its diff is
        // already cached, so a context change re-reserves honestly instead of
        // keeping a narrow-context height (see `sectionHeightEstimate`).
        const height =
          (gated ? undefined : measured.current.get(`${measureKey}|${file.path}`)) ??
          estimateBody(file, gated);
        return (
          <FileSection
            key={file.path}
            file={file}
            collapsed={collapsed.has(file.path)}
            mounted={near.has(file.path) || pinned.has(file.path)}
            isActive={activePath === file.path}
            active={active && activePath === file.path}
            placeholderHeight={height}
            register={register}
            onToggle={toggleCollapsed}
            onActivate={activate}
            panelId={panelId}
          />
        );
      })}
    </div>
  );
};

/**
 * One file's `<section>` in a folder document — header, plus either the real
 * diff body or a fixed-height placeholder.
 *
 * Memoized on primitives, which is the point. `setNear` fires on every scroll
 * batch, and this used to be an inline `files.map` body with per-file closures
 * and a freshly-built `loading` element, so one scroll re-rendered and
 * reconciled EVERY mounted section in the document. Now a scroll re-renders
 * only the sections whose own membership actually flipped.
 *
 * `placeholderHeight` is passed as a number rather than a ready-made node for
 * the same reason: a JSX element prop is a new object every render.
 */
const FileSection = memo(function FileSection({
  file,
  collapsed,
  mounted,
  isActive,
  active,
  placeholderHeight,
  register,
  onToggle,
  onActivate,
  panelId,
}: {
  file: FileView;
  collapsed: boolean;
  /** In the near set, or pinned — i.e. renders a real `FileDiffBody`. */
  mounted: boolean;
  /** This document's active section (drives the header's accent). */
  isActive: boolean;
  /** …and this pane is the active one, so the body mirrors focus/composer. */
  active: boolean;
  placeholderHeight: number;
  register: (element: HTMLElement | null) => (() => void) | undefined;
  onToggle: (path: string) => void;
  onActivate: (path: string) => void;
  panelId?: string;
}): ReactNode {
  const path = file.path;
  const onMouseDownCapture = (event: ReactMouseEvent<HTMLElement>): void => {
    // A split click (ctrl/⌘/middle) on the path TITLE opens a NEW
    // panel instead (see SectionHeader) — this document's own
    // active section must stay put, not follow that mousedown too.
    // Scoped to the title itself: a modifier held while clicking
    // anywhere else in the section (body text selection, a gutter
    // click, …) must still behave like a normal activating click —
    // bailing section-wide would silently skip activation there,
    // leaving stray focus/selection state pointed at a file that
    // was never made active.
    const onTitle = event.target instanceof Element && event.target.closest(".file-section-path");
    if (onTitle && (isSplitClick(event) || isMiddleClick(event))) return;
    if (!isActive) onActivate(path);
  };
  return (
    <section
      className={`file-section ${isActive ? "active" : ""}`}
      data-section-path={path}
      ref={register}
      onMouseDownCapture={onMouseDownCapture}
    >
      <SectionHeader file={file} collapsed={collapsed} onToggle={onToggle} panelId={panelId} />
      {collapsed ? null : mounted ? (
        <FileDiffBody
          path={path}
          active={active}
          suppressMoveStatusBanner={true}
          // The active section is a jump's target: its rows must be in the
          // same commit, for the jump to find its line.
          deferRows={!isActive}
          loading={<div className="file-section-loading" style={{ height: placeholderHeight }} />}
        />
      ) : (
        <div className="file-section-placeholder" style={{ height: placeholderHeight }} />
      )}
    </section>
  );
});
