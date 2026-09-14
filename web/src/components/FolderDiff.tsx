// The folder ("document") view: every file under one folder — within the
// current scope, filter, and hide-reviewed — rendered as one continuous
// scrollable document, GitHub-style. Each file is a section with a sticky
// header (path, churn, reviewed, collapse) above its diff, and the diff body
// itself is DiffPane's own FileDiffBody, so threads, composers, labels, and
// line selection behave exactly as in the single-file view.
//
// Virtualized by SECTION: only sections near the viewport (an
// IntersectionObserver with a lookahead margin) mount a real diff body — and
// so fetch their diff; everything else is a placeholder sized by the file's
// churn (lib/sectionVirtualizer), replaced by the measured height once a
// section has rendered, keeping the scrollbar honest either way.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FileView } from "@purr/api-types";

import { activateSection, openInSplit, setReviewed } from "../actions.ts";
import { isMiddleClick, isSplitClick } from "../lib/clicks.ts";
import { statusLetter, filesInScope, flatFileOrder, visibleFiles } from "../lib/files.ts";
import { filesUnderDir, folderViewLabel } from "../lib/folderView.ts";
import { reviewedKey, useInflight } from "../lib/inflight.ts";
import { collapseReason } from "../lib/largeDiff.ts";
import { isFetchedScope, rangeViewOf } from "../lib/scope.ts";
import { nearIndices, OVERSCAN_PX, sectionHeightEstimate } from "../lib/sectionVirtualizer.ts";
import { useReview, useSession } from "../queries.ts";
import { effectiveContext, openFileComposer, useUi } from "../store.ts";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { FileDiffBody } from "./DiffPane.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";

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

const SectionHeader = ({
  file,
  collapsed,
  onToggle,
}: {
  file: FileView;
  collapsed: boolean;
  onToggle: () => void;
}): ReactNode => {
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
        onClick={onToggle}
      >
        {collapsed ? "▸" : "▾"}
      </button>
      <span className={`status-dot status-${file.status}`}>{statusLetter[file.status] ?? "M"}</span>
      <Tooltip
        content={
          file.survivesToHead === false
            ? `${file.path} — Reverted or deleted in a later commit and will not be in the final PR`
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
          {file.path}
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
          onClick={() => openFileComposer(file.path)}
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
};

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

  const wrap = useRef<HTMLDivElement>(null);
  const sections = useRef(new Map<string, Element>());
  const observer = useRef<IntersectionObserver | null>(null);
  /** Real body heights recorded when a section leaves the near set, so its
   * placeholder is exact from then on instead of estimated. */
  const measured = useRef(new Map<string, number>());
  // Which large/generated diffs were loaded this session — a gated section's
  // body is just its "Load diff" bar, so its height estimate must be, too.
  const loadedLargeDiffs = useUi((state) => state.loadedLargeDiffs);
  const [near, setNear] = useState<ReadonlySet<string>>(() => seedNear(files, loadedLargeDiffs));
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  // A different folder is a different document: reseed the near set from the
  // new files' estimates (the observer refines it as soon as it fires).
  const [seededFor, setSeededFor] = useState(dir);
  if (seededFor !== dir) {
    setSeededFor(dir);
    setNear(seedNear(files, loadedLargeDiffs));
    measured.current.clear();
  }

  // Measured heights are updated when sections leave the near set. Keep existing
  // measurements across display preference changes (context, view mode) to avoid
  // jarring scroll jumps caused by collapsing off-screen sections to crude estimates.
  const view = useUi((state) => state.view);
  const context = useUi(effectiveContext);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const wrapEnabled = useUi((state) => state.wrap);
  const measureKey = `${view} ${context} ${hideWhitespace} ${wrapEnabled}`;
  const [measuredFor, setMeasuredFor] = useState(measureKey);
  if (measuredFor !== measureKey) {
    setMeasuredFor(measureKey);
  }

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
          const header = entry.target.firstElementChild?.getBoundingClientRect().height ?? 0;
          const body = entry.boundingClientRect.height - header;
          if (body > 0) measured.current.set(path, body);
        }
        setNear((previous) => {
          const next = new Set(previous);
          for (const entry of entries) {
            const path = entry.target.getAttribute("data-section-path");
            if (!path) continue;
            if (entry.isIntersecting) next.add(path);
            else next.delete(path);
          }
          return next;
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

  const toggleCollapsed = (path: string): void => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  if (files.length === 0) {
    // Same "in flight, not actually empty" check `FilePane` makes: a fetched
    // scope (a commit range, or "since my last review") shows no files until
    // its `/range` view lands — this told a user mid-fetch that a folder had
    // nothing in it, when the scope simply hadn't loaded yet.
    if (session && isFetchedScope(scope) && rangeViewOf(session, scope) === undefined) {
      return <LoadingLine text="Loading…" className="empty" />;
    }
    return <div className="empty">No files under {folderViewLabel(dir)}</div>;
  }

  return (
    <div className="folder-diff" ref={wrap}>
      {files.map((file) => {
        const isCollapsed = collapsed.has(file.path);
        const gated = gatedCollapsed(file, loadedLargeDiffs);
        const height =
          (gated ? null : measured.current.get(file.path)) ?? sectionHeightEstimate(file, gated);
        const body = (): ReactNode => {
          if (isCollapsed) return null;
          if (!near.has(file.path) && !pinned.has(file.path)) {
            return <div className="file-section-placeholder" style={{ height }} />;
          }
          return (
            <FileDiffBody
              path={file.path}
              active={active && activePath === file.path}
              loading={<div className="file-section-loading" style={{ height }} />}
            />
          );
        };
        return (
          <section
            key={file.path}
            className={`file-section ${activePath === file.path ? "active" : ""}`}
            data-section-path={file.path}
            ref={register}
            onMouseDownCapture={(event) => {
              // A split click (ctrl/⌘/middle) on the path TITLE opens a NEW
              // panel instead (see SectionHeader) — this document's own
              // active section must stay put, not follow that mousedown too.
              // Scoped to the title itself: a modifier held while clicking
              // anywhere else in the section (body text selection, a gutter
              // click, …) must still behave like a normal activating click —
              // bailing section-wide would silently skip activation there,
              // leaving stray focus/selection state pointed at a file that
              // was never made active.
              const onTitle =
                event.target instanceof Element && event.target.closest(".file-section-path");
              if (onTitle && (isSplitClick(event) || isMiddleClick(event))) return;
              if (activePath !== file.path) {
                suppressScroll.current = true;
                activateSection(file.path, panelId);
              }
            }}
          >
            <SectionHeader
              file={file}
              collapsed={isCollapsed}
              onToggle={() => toggleCollapsed(file.path)}
            />
            {body()}
          </section>
        );
      })}
    </div>
  );
};
