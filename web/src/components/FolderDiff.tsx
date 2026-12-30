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
  type ComponentProps,
  type ContextType,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { ArrowRight, ChevronDown, ChevronRight, MessageSquare } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import type { DiffResponse, FileView, WalkFile, WalkPlace } from "@purr/api-types";

import { css, cva } from "styled-system/css";
import { Button, EmptyState, IconButton } from "@/ui";

import {
  activateSection,
  isLinelessIn,
  openFolderView,
  openInSplit,
  setReviewed,
} from "../actions.ts";
import { isMiddleClick, isSplitClick } from "../lib/clicks.ts";
import { pinnedDraftPathsInScope } from "../lib/drafts.ts";
import { statusLetter } from "../lib/files.ts";
import { folderViewLabel } from "../lib/folderView.ts";
import { sectionOrder } from "../lib/sectionOrder.ts";
import { isGated } from "../lib/largeDiff.ts";
import { countsForReview } from "../lib/reviewProgress.ts";
import { isFetchedScope, rangeViewOf } from "../lib/scope.ts";
import {
  MIN_SECTION_HEIGHT,
  nearIndices,
  OVERSCAN_PX,
  sectionHeightEstimate,
} from "../lib/sectionVirtualizer.ts";
import { diffBodyHeight, shapeBodyHeight } from "../lib/sectionEstimate.ts";
import { isOneSided } from "../lib/diff.ts";
import { cachedMonoCharPx } from "../lib/wrapEstimate.ts";
import { queryLineElement, SECTION_HEAD_ATTRIBUTE, type StopRef } from "../lib/panels.ts";
import { PrefetchContext } from "../lib/prefetchContext.ts";
import { usePress } from "../lib/usePress.ts";
import { usePaneReveal } from "../lib/usePaneReveal.ts";
import { prefsKey, sectionId, withWidth } from "../lib/blockHeights.ts";
import { baseName } from "../lib/fileName.ts";
import { foldsKey, partIn, shapeIn, stopFile } from "../lib/walkPart.ts";
import { isStillOpenIn } from "../lib/stillOpen.ts";
import { stopsOf } from "../lib/walkPath.ts";
import { publishCollapsedSections } from "../lib/collapsedSections.ts";
import { PLACEHOLDER_ATTRIBUTE, PlaceKeeperContext, usePlaceBlock } from "../lib/placeKeeper.ts";
import {
  diffKey,
  useDiffArrivals,
  useDiffShapes,
  useMoves,
  useMovedSinceReview,
  useReview,
  useConsumerSession,
  prKey,
  SessionContext,
  ReviewContext,
} from "../queries.ts";
import { useAiProvider } from "../queries/ai.ts";
import { useCommitsLoading, useRoutedPr } from "../queries/session.ts";
import {
  isStopOpened,
  pathsOnPage,
  useDocumentStop,
  useIsShowingRowsOf,
  type DocumentStop,
} from "../shownStop.ts";
import {
  isSaid,
  openSteps,
  saidOfFile,
  tickFile,
  useDeed,
  useWalkView,
  whyOff,
  type WalkView,
} from "../walk.ts";
import { retryOf } from "../walkWriting.ts";
import { effectiveContext, openFileComposer, useUi } from "../store.ts";
import { ChurnWidget } from "./ChurnWidget.tsx";
import { gatedSectionEstimate, type FileAnnotationCounts } from "../lib/fileAnnotations.ts";
import {
  BlockHeightsContext,
  FileDiffBody,
  FolderMovesContext,
  PaneWidthContext,
  PlaceBlock,
  ReaderPlaceContext,
  useBlockScope,
  wrapCharsFor,
} from "./DiffPane.tsx";
import { FileAnnotationsProvider, useFileAnnotationCounts } from "./FileAnnotations.tsx";
import { KrakenLoadingLine } from "./KrakenLoader.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { MoveStatusBanner } from "./MoveMarkers.tsx";
import { NothingToReview } from "./NothingToReview.tsx";
import { SinceMarker } from "./SinceMarker.tsx";
import { useLook, WalkLookContext, WalkStopContext } from "./WalkStop.tsx";
import {
  AlsoOpen,
  FileTop,
  MainLines,
  useMainLines,
  NoFilesOnPage,
  StillOpen,
  StopHead,
  StopPage,
  StopTail,
} from "./walk/WalkPane.tsx";
import { InPicture, useIsPictured, useIsSpokenOf } from "./walk/StopPicture.tsx";
import { useLinesSeen } from "./walk/useLinesSeen.ts";
import { GoneStop } from "./walk/GoneStop.tsx";
import { usePathFollower } from "./walk/usePathFollower.ts";
import { CopyFileMenu } from "./CopyFileMenu.tsx";

/** Which sections to mount before any IntersectionObserver has fired: the
 * estimated first viewport-plus-overscan of the document. */
const seedNear = (files: FileView[], loaded: ReadonlySet<string>): ReadonlySet<string> => {
  const heights = files.map((file) => sectionHeightEstimate(file, isGated(file, loaded)));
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
const inlineIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});

const statusDotRecipe = cva({
  base: {
    width: "[14px]",
    textAlign: "center",
    fontFamily: "mono",
    fontSize: "small",
    fontWeight: "semibold",
    display: "inline-block",
    flex: "none",
  },
  variants: {
    status: {
      added: { color: "green" },
      removed: { color: "red" },
      renamed: { color: "yellow" },
      modified: { color: "accent" },
      copied: { color: "accent" },
    },
  },
  defaultVariants: {
    status: "modified",
  },
});

const revertedBadgeClass = css({
  fontSize: "small",
  color: "text.muted",
  fontStyle: "italic",
  paddingInlineStart: "2",
  textDecoration: "none",
  display: "inline-block",
});

const reviewedToggleClass = css({
  display: "flex",
  gap: "3",
  alignItems: "center",
  fontSize: "caption",
});

// Built once: every file section's header renders these.
const EXPAND_ICON = <ChevronRight size={14} className={inlineIconClass} aria-hidden="true" />;
const COLLAPSE_ICON = <ChevronDown size={14} className={inlineIconClass} aria-hidden="true" />;
const RENAME_ARROW = <ArrowRight size={12} className={inlineIconClass} aria-hidden="true" />;
const FILE_COMMENT_ICON = <MessageSquare size={14} aria-hidden="true" />;

/**
 * What comes before the name of the file gives way to it, that the bar of the walkthrough names it
 * by. It asks for no width, so that nothing beside the name is cut for a folder.
 */
const stopPathClass = css({
  display: "flex",
  "& > :first-child": {
    flex: "[1 1 0]",
    width: "[0]",
    maxWidth: "[max-content]",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  "& > :last-child": { minWidth: "[0]", overflow: "hidden", textOverflow: "ellipsis" },
});

const linesIn = (ranges: WalkFile["lines"]["after"]): number =>
  ranges.reduce((sum, { start, end }) => sum + end - start + 1, 0);

// Where the pane is narrow, however wide the window is, what a stop says beside the name of a file
// has a line of its own under it, and so has the tick that says more. What sticks below the head
// goes by the same height, and `leastOfCode` (lib/panels.ts) by the greatest of these.
const filesClass = css({ containerType: "inline-size", containerName: "[stop-files]" });
const linesRecipe = cva({
  base: {
    "--file-section-toolbar-top":
      "calc(var(--file-section-head-h) + var(--rendered-raw-toolbar-h))",
  },
  variants: {
    lines: {
      1: {},
      2: { "@container stop-files (max-width: 940px)": { "--file-section-head-h": "[62px]" } },
      3: { "@container stop-files (max-width: 940px)": { "--file-section-head-h": "[87px]" } },
    },
  },
});
const headRecipe = cva({
  base: {
    "& > [data-said]": { display: "contents" },
  },
  variants: {
    // What the picture says is cut first, then the name of the file. The way to its main lines is
    // whole wherever it is there.
    isInStop: {
      true: {
        "& > [data-section-path-title]": { flex: "[1 1 auto]" },
        "& > [data-said] > button": { flex: "none" },
      },
      false: {},
    },
    isWithSaid: {
      true: {
        "@container stop-files (max-width: 940px)": {
          "& > [data-section-path-title]": { flex: "1" },
          flexWrap: "wrap",
          alignContent: "space-between",
          "& > [data-said]": {
            order: "1",
            flexBasis: "full",
            minWidth: "[0]",
            display: "flex",
            gap: "4",
            paddingInlineStart: "8",
          },
          "& > [data-said] > [data-in-picture]": { flex: "1", maxWidth: "[none]" },
        },
      },
      false: {},
    },
    isWithOpen: {
      true: {
        "@container stop-files (max-width: 940px)": {
          flexWrap: "wrap",
          alignContent: "space-between",
          "& > [data-section-path-title]": { flex: "1" },
          // After all of the others, in a row by itself.
          "& > label": { order: "2", flexBasis: "full", paddingInlineStart: "8" },
        },
      },
      false: {},
    },
  },
});

interface StopReviewedProps {
  at: DocumentStop;
  part: WalkFile;
  isWithOpen: boolean;
  panelId?: string;
}

/** The tick of a file's section in a stop: it is of the stop's lines of the file only. */
const StopReviewed = (props: StopReviewedProps): ReactNode => {
  const view = useWalkView()?.view ?? null;
  return view === null ? null : <StopReviewedIn view={view} {...props} />;
};

const StopReviewedIn = ({
  view,
  at,
  part,
  isWithOpen,
  panelId,
}: StopReviewedProps & { view: WalkView }): ReactNode => {
  const { path } = part;
  const { isDone, isSome } = view.progressOf([part]);
  const isShowingRows = useIsShowingRowsOf(at, path, panelId);
  const deed = useDeed(view, at.stop, [path]);
  const said = saidOfFile(view, at.stop, path);
  const { props, isAsSaid } = usePress(said, isSaid);
  const canPress = deed.does === "mark" || deed.does === "unmark";
  return (
    <label className={reviewedToggleClass} title={whyOff(deed)} {...props}>
      <input
        type="checkbox"
        checked={isDone}
        disabled={!at.isCurrent || !isShowingRows || !canPress}
        ref={(input) => {
          if (input) input.indeterminate = isSome;
        }}
        onChange={() => {
          if (isAsSaid()) tickFile(at, path, !isDone, { said, panelId });
        }}
      />
      {isWithOpen ? "Reviewed, with what is still open" : "Reviewed"}
    </label>
  );
};

/**
 * What changed in `file` since it was reviewed. On a stop, the stop that goes through it shows
 * that, where the walkthrough has one: a file can also change after the walkthrough was made.
 */
const SectionSinceMarker = ({
  file,
  at,
  panelId,
}: {
  file: FileView;
  at: DocumentStop | null;
  panelId?: string;
}): ReactNode => {
  const outstanding = file.coverage?.outstanding ?? 0;
  const open = at?.walk.last.find(
    ({ kind, files }) => kind === "outstanding" && files.some(({ path }) => path === file.path),
  );
  // On that stop itself, everything it would show is on the page.
  if (open !== undefined && open.id === at?.stop.id) return null;
  if (open === undefined) {
    return <SinceMarker path={file.path} outstanding={outstanding} panelId={panelId} />;
  }
  return (
    <SinceMarker
      path={file.path}
      outstanding={outstanding}
      onOpen={() => openSteps(({ stop, path }) => stop.id === open.id && path === file.path)}
    />
  );
};

const SectionHeader = memo(function SectionHeader({
  file,
  collapsed,
  isWithOpen,
  isWithSaid,
  mainLines,
  onToggle,
  panelId,
}: {
  file: FileView;
  collapsed: boolean;
  /** Its tick closes what is still open in it as well. */
  isWithOpen: boolean;
  /** The picture over the page says something of it, or there is a way to its main lines. */
  isWithSaid: boolean;
  mainLines: WalkPlace | null;
  onToggle: (path: string) => void;
  panelId?: string;
}): ReactNode {
  const at = useContext(WalkStopContext);
  const part = at === null ? null : stopFile(at, file.path);
  const isRenamed =
    file.status === "renamed" && Boolean(file.oldPath) && file.oldPath !== file.path;
  const before = isRenamed && (
    <>
      <span className="file-section-old-path">{file.oldPath}</span>
      <span className="file-section-rename-arrow" aria-hidden="true">
        {" "}
        {RENAME_ARROW}{" "}
      </span>
    </>
  );
  return (
    <header
      className={`file-section-head ${headRecipe({ isInStop: at !== null, isWithOpen, isWithSaid })}`}
      {...{ [SECTION_HEAD_ATTRIBUTE]: "" }}
    >
      <button
        type="button"
        className="file-section-chevron"
        aria-expanded={!collapsed}
        aria-label={`${collapsed ? "Expand" : "Collapse"} ${file.path}`}
        onClick={() => onToggle(file.path)}
      >
        {collapsed ? EXPAND_ICON : COLLAPSE_ICON}
      </button>
      <span className={statusDotRecipe({ status: file.status })}>
        {statusLetter[file.status] ?? "M"}
      </span>
      <Tooltip
        content={
          file.survivesToHead === false
            ? `${file.path} — Reverted or deleted in a later commit and will not be in the final PR`
            : isRenamed
              ? `${file.oldPath} → ${file.path} (ctrl/⌘-click or middle-click to open as its own split panel)`
              : `${file.path} (ctrl/⌘-click or middle-click to open as its own split panel)`
        }
      >
        <span
          data-section-path-title=""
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
          {at === null ? (
            <>
              {before}
              {isRenamed ? <span className="file-section-new-path">{file.path}</span> : file.path}
            </>
          ) : (
            <span className={stopPathClass}>
              <span>
                {before}
                {file.path.slice(0, -baseName(file.path).length)}
              </span>
              <span>{baseName(file.path)}</span>
            </span>
          )}
          {file.survivesToHead === false && (
            <span
              className={revertedBadgeClass}
              title="Reverted or deleted in a later commit and will not be in the final PR"
            >
              (reverted later)
            </span>
          )}
        </span>
      </Tooltip>
      {at !== null && (
        <span data-said="">
          <InPicture at={at} path={file.path} panelId={panelId ?? "main"} />
          {mainLines !== null && <MainLines at={at} look={mainLines} />}
        </span>
      )}
      <ChurnWidget
        additions={part === null ? file.additions : linesIn(part.lines.after)}
        deletions={part === null ? file.deletions : linesIn(part.lines.before)}
        generated={file.generated}
      />
      <Tooltip content="Add a comment on the whole file">
        {/* Opens the composer — no request of its own, so nothing to guard here;
            the composer's own submit carries the file comment's pending state. */}
        <IconButton
          variant="ghost"
          size="xs"
          icon={FILE_COMMENT_ICON}
          aria-label={`Add a comment on ${file.path}`}
          data-file-comment-button=""
          onClick={() => openFileComposer(file.path, panelId)}
        />
      </Tooltip>
      <CopyFileMenu file={file} path={file.path} variant="section" />
      <SectionSinceMarker file={file} at={at} panelId={panelId} />
      {!countsForReview(file) ? (
        <NothingToReview />
      ) : at !== null && part !== null ? (
        <StopReviewed at={at} part={part} isWithOpen={isWithOpen} panelId={panelId} />
      ) : (
        <label className={reviewedToggleClass}>
          <input
            type="checkbox"
            checked={file.reviewed}
            onChange={(event) =>
              void setReviewed(file.path, event.target.checked, { advance: true })
            }
          />
          Reviewed
        </label>
      )}
    </header>
  );
});

/**
 * Width granularity for RE-RENDERING, not for heights: a height is always
 * recorded and looked up at the pane's exact width (`PaneWidthContext`, the
 * same quantity row chunks use). Wrapped rows make height depend on width, so
 * this component still needs a fresh render (and thus fresh placeholder
 * lookups and estimates) once the width has genuinely moved — but
 * re-rendering on every frame of a resize drag would be its own performance
 * problem, so it re-renders only when the observed width crosses a bucket.
 */
const WIDTH_RERENDER_BUCKET_PX = 120;
const PLACEHOLDER_PROP = { [PLACEHOLDER_ATTRIBUTE]: "" } as const;

const FolderDiffInner = ({
  dir,
  active,
  panelId,
}: {
  dir: string;
  active: boolean;
  panelId?: string;
}): ReactNode => {
  const at = useContext(WalkStopContext);
  const pr = useUi((state) => state.pr);
  const session = useConsumerSession(pr);
  const scope = useUi((state) => state.scope);
  const filter = useUi((state) => state.filter);
  const isOpened = useUi((state) => at !== null && isStopOpened(state, at));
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
  const isHeadScope = !scope || scope === "head";
  const movesQuery = useMoves();
  const movedSinceReviewQuery = useMovedSinceReview(pr, { enabled: isHeadScope });
  const movesContextValue = useMemo(
    () => ({
      // oxlint-disable-next-line purr/query-definitions -- query result projection for FolderMovesContext, not a query definition
      movesQuery: {
        data: movesQuery.data,
        error: movesQuery.error,
        isError: movesQuery.isError,
        isPending: movesQuery.isPending,
        isLoading: movesQuery.isLoading,
        isSuccess: movesQuery.isSuccess,
        status: movesQuery.status,
        fetchStatus: movesQuery.fetchStatus,
        refetch: movesQuery.refetch,
      },
      // oxlint-disable-next-line purr/query-definitions -- query result projection for FolderMovesContext, not a query definition
      movedSinceReviewQuery: {
        data: movedSinceReviewQuery.data,
        error: movedSinceReviewQuery.error,
        isError: movedSinceReviewQuery.isError,
        isPending: movedSinceReviewQuery.isPending,
        isLoading: movedSinceReviewQuery.isLoading,
        isSuccess: movedSinceReviewQuery.isSuccess,
        status: movedSinceReviewQuery.status,
        fetchStatus: movedSinceReviewQuery.fetchStatus,
        refetch: movedSinceReviewQuery.refetch,
      },
    }),
    [
      movesQuery.data,
      movesQuery.error,
      movesQuery.isError,
      movesQuery.isPending,
      movesQuery.isLoading,
      movesQuery.isSuccess,
      movesQuery.status,
      movesQuery.fetchStatus,
      movesQuery.refetch,
      movedSinceReviewQuery.data,
      movedSinceReviewQuery.error,
      movedSinceReviewQuery.isError,
      movedSinceReviewQuery.isPending,
      movedSinceReviewQuery.isLoading,
      movedSinceReviewQuery.isSuccess,
      movedSinceReviewQuery.status,
      movedSinceReviewQuery.fetchStatus,
      movedSinceReviewQuery.refetch,
    ],
  );

  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const pinnedDraftPaths = useMemo(
    () =>
      pinnedDraftPathsInScope(drafts, draftMeta, review ?? undefined, session ?? undefined, scope),
    [drafts, draftMeta, review, session, scope],
  );

  // Section order is owned by `sectionOrder` (lib/sectionOrder.ts) so folder view and find agree.
  const files = useMemo(
    () =>
      session
        ? sectionOrder(session, {
            scope,
            filter,
            hideReviewed,
            fileSort,
            fileSortDirection,
            groupByDirectory,
            dir,
            pinnedPaths: pinnedDraftPaths,
            stopPaths: at === null ? undefined : pathsOnPage(at.stop, filter, isOpened),
          })
        : [],
    [
      session,
      scope,
      filter,
      hideReviewed,
      fileSort,
      fileSortDirection,
      groupByDirectory,
      dir,
      pinnedDraftPaths,
      at,
      isOpened,
    ],
  );

  // For the cached-row-count lookup that widens placeholder estimates.
  const wrap = useRef<HTMLDivElement>(null);
  // The document is a block of the pane's place keeper: a section arriving or
  // leaving (a filter, hide-reviewed, a push) is its change, and the keeper
  // places it among the sections around it.
  usePlaceBlock(wrap, { kind: "block" });
  const keeper = useContext(PlaceKeeperContext);
  const anyFiles = files.length > 0;
  const sections = useRef(new Map<string, HTMLElement>());
  const observer = useRef<IntersectionObserver | null>(null);
  // The pane's height registry (`lib/blockHeights.ts`), shared with the
  // recycler: a section's real body height, once actually rendered, is
  // recorded there (`sectionId`, at the document's prefs and the pane's width) by
  // the place keeper, which watches every section body (see `FileSection`),
  // so its placeholder is exact from then on instead of estimated. Before,
  // this component kept its own flat map. One flat map was kept across
  // context changes on purpose, to avoid a jump from collapsing off-screen
  // sections back to crude estimates. That traded a visible jump for a much
  // worse invariant: after switching to full context every off-screen
  // placeholder kept its 3-line-context height, so the document's whole
  // scroll geometry was a lie and the scrollbar shrank to a fraction of the
  // real content. Keying by prefs (now the registry's layout key) keeps old
  // measurements available if the user switches back, while a context the
  // section has never rendered at falls through to the (row-count-aware)
  // estimate instead of a stale number.
  const blockHeights = useContext(BlockHeightsContext);
  // Which large/generated diffs were loaded this session — a gated section's
  // body is just its "Load diff" bar, so its height estimate must be, too.
  const loadedLargeDiffs = useUi((state) => state.loadedLargeDiffs);

  // Every display pref that changes a section's rendered height, folded into
  // one prefs key (`lib/blockHeights.ts`) shared with the recycler; heights
  // are recorded and read at the pane's exact width on top of it (`wrap` makes
  // height a function of WIDTH). This component doesn't track its own split
  // ratio — its sections are FileDiffBody instances that each keep their own —
  // so it always passes 50, matching the estimate's own assumption below.
  const view = useUi((state) => state.view);
  const context = useUi(effectiveContext);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const wrapEnabled = useUi((state) => state.wrap);
  const commentsMode = useUi((state) => state.commentsMode);
  const showCiAnnotations = useUi((state) => state.showCiAnnotations);
  const showDependencyInsights = useUi((state) => state.showDependencyInsights);
  const markdownDiffMode = useUi((state) => state.markdownDiffMode);
  const svgDiffMode = useUi((state) => state.svgDiffMode);
  const mermaidDiffMode = useUi((state) => state.mermaidDiffMode);
  const imageZoom = useUi((state) => state.imageZoom);
  const blameGutterOpen = useUi((state) => state.blameGutterOpen);

  const countsByPath = useFileAnnotationCounts();
  const [renderedWidth, setRenderedWidth] = useState(0);
  const layout = prefsKey({
    view,
    context,
    hideWhitespace,
    wrap: wrapEnabled,
    commentsMode,
    showCiAnnotations,
    showDependencyInsights,
    markdownDiffMode,
    svgDiffMode,
    mermaidDiffMode,
    imageZoom,
    blameGutterOpen,
    splitRatio: 50,
  });
  const oneColumnLayout = prefsKey({
    view: "one-column",
    context,
    hideWhitespace,
    wrap: wrapEnabled,
    commentsMode,
    showCiAnnotations,
    showDependencyInsights,
    markdownDiffMode,
    svgDiffMode,
    mermaidDiffMode,
    imageZoom,
    blameGutterOpen,
    splitRatio: 0,
  });
  // The scope and head the document's heights belong to.
  const heightScope = useBlockScope();

  // A never-rendered section's estimate (lib/sectionEstimate.ts): from its
  // cached diff's rows, else its shape, else its churn; wrapped at the
  // pane's width once the diff font's width is known.
  const shapesOptions = useMemo(() => ({ session: session ?? undefined }), [session]);
  const shapes = useDiffShapes(true, shapesOptions);
  const paneWidth = useContext(PaneWidthContext);
  const charPx = cachedMonoCharPx();
  // Characters a wrapped line holds, by the section's shape (one-sided: split view's one column,
  // and no move lane), all from the one table width.
  const wrapChars = useMemo(() => {
    if (!wrapEnabled || charPx === null || (renderedWidth <= 0 && paneWidth.current === null)) {
      return null;
    }
    const charsFor = (oneSided: boolean) =>
      wrapCharsFor({
        tableWidthPx: renderedWidth > 0 ? renderedWidth : (paneWidth.current ?? 0),
        blameOpen: blameGutterOpen,
        splitRatio: 50,
        charPx,
        view,
        oneSided,
      });
    return { twoSided: charsFor(false), oneSided: charsFor(true) };
  }, [wrapEnabled, charPx, renderedWidth, blameGutterOpen, paneWidth, view]);
  const snapshotId = session?.snapshotId ?? "unbound";
  const queryClient = useQueryClient();
  const isOneSidedFile = useCallback(
    (filePath: string): boolean => {
      const cached = pr
        ? queryClient
            .getQueryData<DiffResponse>(
              diffKey(pr, snapshotId, scope, filePath, context, hideWhitespace),
            )
            ?.files.find((entry) => (entry.displayPath ?? entry.path) === filePath)
        : undefined;
      if (cached) return Boolean(isOneSided(cached));
      const shape = shapes?.get(filePath);
      if (shape) return Boolean(isOneSided(shape));
      return false;
    },
    [pr, queryClient, snapshotId, scope, context, hideWhitespace, shapes],
  );
  const diffArrivals = useDiffArrivals(pr, snapshotId);
  const openedFolds = useUi((state) => (at === null ? null : state.openedFolds));
  const prevEstimatesRef = useRef<ReadonlyMap<string, number>>(new Map());
  const estimates = useMemo(() => {
    const map = new Map<string, number>();
    for (const file of files) {
      const gated = isGated(file, loadedLargeDiffs);
      if (gated) {
        map.set(file.path, gatedSectionEstimate());
        continue;
      }
      const sectionChars = wrapChars?.[isOneSidedFile(file.path) ? "oneSided" : "twoSided"] ?? null;
      const cached = pr
        ? queryClient
            .getQueryData<DiffResponse>(
              diffKey(pr, snapshotId, scope, file.path, context, hideWhitespace),
            )
            ?.files.find((entry) => (entry.displayPath ?? entry.path) === file.path)
        : undefined;
      if (cached) {
        const hunks =
          at === null
            ? cached.hunks
            : partIn(at, file.path, cached.hunks, {
                opened: openedFolds?.[foldsKey(at, file.path)] ?? [],
                context,
              });
        const shown = hunks === cached.hunks ? cached : { ...cached, hunks: [...hunks] };
        map.set(file.path, Math.max(MIN_SECTION_HEIGHT, diffBodyHeight(shown, view, sectionChars)));
        continue;
      }
      const shape = shapes?.get(file.path);
      if (shape) {
        map.set(
          file.path,
          Math.max(
            MIN_SECTION_HEIGHT,
            shapeBodyHeight(
              at === null ? shape : shapeIn(at, file.path, shape),
              context,
              view,
              sectionChars,
            ),
          ),
        );
        continue;
      }
      map.set(file.path, sectionHeightEstimate(file, false));
    }
    const prev = prevEstimatesRef.current;
    if (map.size === prev.size) {
      let same = true;
      for (const [k, v] of map) {
        if (prev.get(k) !== v) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    prevEstimatesRef.current = map;
    return map;
  }, [
    files,
    loadedLargeDiffs,
    pr,
    snapshotId,
    scope,
    context,
    hideWhitespace,
    view,
    wrapChars,
    shapes,
    queryClient,
    diffArrivals,
    isOneSidedFile,
    at,
    openedFolds,
  ]);

  const sectionIds = useMemo(() => {
    const map = new Map<string, string>();
    for (const file of files) {
      map.set(file.path, sectionId(heightScope, file.path));
    }
    return map;
  }, [files, heightScope]);

  // With `wrap` on, a narrower pane re-wraps (and re-heights) every line, so a
  // height measured at one width says nothing about another — placeholders
  // must be looked up afresh once the pane has genuinely resized. Gating the
  // re-render on a bucket crossing (rather than on every ResizeObserver tick)
  // keeps a drag from re-rendering the whole document every frame.
  useEffect(() => {
    // The document wrapper itself, not the `.diff` scrollport: its width tracks
    // the pane's, and observing it needs no class-string lookup.
    const node = wrap.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const widthObserver = new ResizeObserver((entries) => {
      const observed = entries[0]?.contentRect.width;
      if (observed === undefined) return;
      setRenderedWidth((previous) => {
        const previousBucket = Math.round(previous / WIDTH_RERENDER_BUCKET_PX);
        const bucket = Math.round(observed / WIDTH_RERENDER_BUCKET_PX);
        return previousBucket === bucket ? previous : observed;
      });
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
  const paneId = panelId ?? "main";
  const findSection = useUi((s) => {
    const f = s.find[paneId];
    return f?.open && f.current ? f.current.section : null;
  });
  const navSection = useUi((s) => {
    if (s.restorePin?.panelId === paneId) return s.restorePin.path;
    if (s.revealRequest?.panelId === paneId) return s.revealRequest.path;
    return null;
  });
  const pinned = useMemo(() => {
    const set = new Set<string>(editingPaths.keys());
    if (activePath !== null) set.add(activePath);
    if (replyTo !== null) {
      const threadPath = review?.threads.find((thread) => thread.id === replyTo)?.path;
      if (threadPath !== undefined) set.add(threadPath);
    }
    if (findSection !== null) set.add(findSection);
    if (navSection !== null) set.add(navSection);
    return set;
  }, [activePath, replyTo, review, editingPaths, findSection, navSection]);

  const contextValue = useContext(SessionContext);
  const sessionContextValue = useMemo(() => {
    const targetKey = pr ? prKey(pr) : null;
    if (
      contextValue &&
      "prKey" in contextValue &&
      contextValue.prKey === targetKey &&
      contextValue.session === session
    ) {
      return contextValue;
    }
    return session && pr ? { prKey: prKey(pr), session } : undefined;
  }, [contextValue, session, pr?.locator]);

  if (files.length === 0) {
    // Same "in flight, not actually empty" check `FilePane` makes: a fetched
    // scope (a commit range, or "since my last review") shows no files until
    // its `/range` view lands — this told a user mid-fetch that a folder had
    // nothing in it, when the scope simply hadn't loaded yet.
    if (session && isFetchedScope(scope) && rangeViewOf(session, scope) === undefined) {
      return (
        <EmptyState>
          <KrakenLoadingLine text="Loading…" />
        </EmptyState>
      );
    }
    return at === null ? (
      <EmptyState>{`No files under ${folderViewLabel(dir)}`}</EmptyState>
    ) : (
      <NoFilesOnPage at={at} panelId={panelId} active={active} />
    );
  }

  return (
    <SessionContext.Provider value={sessionContextValue}>
      <ReviewContext.Provider value={review}>
        <FolderMovesContext.Provider value={movesContextValue}>
          <FolderDiffSections
            document={at === null ? dir : `stop:${at.stop.id}`}
            active={active}
            panelId={panelId}
            files={files}
            loadedLargeDiffs={loadedLargeDiffs}
            activePath={activePath}
            pinned={pinned}
            sectionIds={sectionIds}
            heightScope={heightScope}
            view={view}
            layout={layout}
            oneColumnLayout={oneColumnLayout}
            isOneSidedFile={isOneSidedFile}
            estimates={estimates}
            countsByPath={countsByPath}
            wrap={wrap}
            sections={sections}
            observer={observer}
            keeper={keeper}
            blockHeights={blockHeights}
          />
        </FolderMovesContext.Provider>
      </ReviewContext.Provider>
    </SessionContext.Provider>
  );
};

const FolderDiffSections = memo(function FolderDiffSections({
  document,
  active,
  panelId,
  files,
  loadedLargeDiffs,
  activePath,
  pinned,
  sectionIds,
  heightScope,
  view,
  layout,
  oneColumnLayout,
  isOneSidedFile,
  estimates,
  countsByPath,
  wrap,
  sections,
  observer,
  keeper,
  blockHeights,
}: {
  /** Which document this is: a folder's, or a stop's. */
  document: string;
  active: boolean;
  panelId?: string;
  files: FileView[];
  loadedLargeDiffs: ReadonlySet<string>;
  activePath: string | null;
  pinned: ReadonlySet<string>;
  sectionIds: ReadonlyMap<string, string>;
  heightScope: string;
  view: "unified" | "split";
  layout: string;
  oneColumnLayout: string;
  isOneSidedFile: (filePath: string) => boolean;
  estimates: ReadonlyMap<string, number>;
  countsByPath: ReadonlyMap<string, FileAnnotationCounts>;
  wrap: React.RefObject<HTMLDivElement | null>;
  sections: React.RefObject<Map<string, HTMLElement>>;
  observer: React.RefObject<IntersectionObserver | null>;
  keeper: ContextType<typeof PlaceKeeperContext>;
  blockHeights: ContextType<typeof BlockHeightsContext>;
}): ReactNode {
  const paneWidth = useContext(PaneWidthContext);
  const [near, setNear] = useState<ReadonlySet<string>>(() => seedNear(files, loadedLargeDiffs));
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => publishCollapsedSections(panelId ?? "main", collapsed), [panelId, collapsed]);

  const prefetchFiles = useContext(PrefetchContext);
  useEffect(() => {
    prefetchFiles(files.filter((file) => near.has(file.path)));
  }, [near, files, prefetchFiles]);

  // A different folder or stop is a different document: reseed the near set from the
  // new files' estimates (the observer refines it as soon as it fires). The
  // registry itself is NOT cleared — it is keyed by path, which is already
  // folder-independent (a file's path is globally unique in the PR), so old
  // measurements stay reusable if the same file reappears under another dir.
  const [seededFor, setSeededFor] = useState(document);
  if (seededFor !== document) {
    setSeededFor(document);
    setNear(seedNear(files, loadedLargeDiffs));
  }

  // Which files are collapsed is about the stop they were collapsed in: the next one can have other
  // lines of the same file.
  const at = useContext(WalkStopContext);
  const scope = useUi((state) => state.scope);
  const stop = at?.stop.id;
  const [collapsedIn, setCollapsedIn] = useState(stop);
  if (collapsedIn !== stop) {
    setCollapsedIn(stop);
    setCollapsed(new Set());
  }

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
    // Only the near set: a section body's height reaches the registry from
    // the place keeper, which observes the body itself.
    const io = new IntersectionObserver(
      (entries) => {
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
      // The scrollable pane is DiffPane's [data-diff-root] container; the margin is the
      // lookahead that makes scrolling hit already-mounted (and already
      // fetching) sections.
      {
        root: wrap.current?.closest("[data-diff-root]") ?? null,
        rootMargin: `${OVERSCAN_PX}px 0px`,
      },
    );
    observer.current = io;
    sections.current.forEach((element) => io.observe(element));
    return () => {
      io.disconnect();
      observer.current = null;
    };
  }, [document, hasFiles]);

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
  const readerPlace = useContext(ReaderPlaceContext);
  const session = useConsumerSession();
  const snapshotId = session?.snapshotId ?? "unbound";

  // The title of a stop is over its first file: that one starts where the page does.
  const isFirstOfStop = (path: string): boolean => stop !== undefined && files[0]?.path === path;
  const isFirstRef = useRef(isFirstOfStop);
  isFirstRef.current = isFirstOfStop;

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
    const ui = useUi.getState();
    // A form was opened on its line just pressed: the reader is there.
    if (ui.lineSelection?.path === activePath) return;
    const pane = panelId ?? "main";
    // A Back/Forward restore or navigation reveal positions this panel itself.
    if (
      ui.restoreIntent?.panelId === pane ||
      (ui.revealRequest?.panelId === pane && ui.revealRequest.scroll !== "expand")
    ) {
      return;
    }
    const section = sections.current.get(activePath);
    const currentFocus = ui.focusLine;
    const target = currentFocus && section ? queryLineElement(section, currentFocus) : null;
    // The jump positions the reader itself, through the keeper: the section
    // it lands in may have turned from placeholder into rows in this very
    // commit, and the keeper must not correct for that too.
    if (target) {
      keeper.revealInPane(target, { block: "center" });
    } else if (section && isFirstRef.current(activePath)) {
      keeper.scrollPaneTo(0);
    } else if (section) {
      keeper.revealInPane(section, { block: "start" });
    }
  }, [active, activePath, keeper, panelId]);

  const expandSection = useCallback((targetPath: string): void => {
    setCollapsed((current) => {
      if (!current.has(targetPath)) return current;
      const next = new Set(current);
      next.delete(targetPath);
      return next;
    });
  }, []);

  usePaneReveal({
    panelId: panelId ?? "main",
    active,
    mode: "folder",
    path: activePath,
    snapshotId,
    keeper,
    readerRelease: readerPlace?.release,
    getTargetRoot: (targetPath) => sections.current.get(targetPath) ?? null,
    isTop: isFirstOfStop,
    onExpandSection: expandSection,
  });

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
  const shown = [document, ...files.map((file) => file.path)].join("\0");
  usePathFollower({
    panelId: panelId ?? "main",
    enabled: stop !== undefined,
    shown,
    sections,
    activate,
  });
  const isPictured = useIsPictured(at);
  useLinesSeen({
    panelId: panelId ?? "main",
    enabled: isPictured,
    // The same rows have other numbers in other versions.
    shown: [shown, at?.walk.revs.left, at?.walk.revs.right].join("\0"),
    sections,
  });

  return (
    <div className={at === null ? "folder-diff" : `folder-diff ${filesClass}`} ref={wrap}>
      {/* Over a stop its header says it: here it would take a row of the code. */}
      {at === null && (
        <PlaceBlock>
          <MoveStatusBanner />
        </PlaceBlock>
      )}
      {files.map((file) => {
        const gated = isGated(file, loadedLargeDiffs);
        // A real measurement for THESE display prefs first; failing that, the
        // estimate — widened by the file's actual row count when its diff is
        // already cached, so a context change re-reserves honestly instead of
        // keeping a narrow-context height (see `sectionHeightEstimate`).
        const sid = sectionIds.get(file.path) ?? sectionId(heightScope, file.path);
        const isOneSidedSection = view === "split" && isOneSidedFile(file.path);
        const fileLayout = isOneSidedSection ? oneColumnLayout : layout;
        const widthLayout = withWidth(fileLayout, paneWidth.current ?? 0);
        const height =
          (gated ? undefined : blockHeights.get(sid, widthLayout)) ??
          estimates.get(file.path) ??
          MIN_SECTION_HEIGHT;
        return (
          <FileSection
            // A file's part in another stop is another section.
            key={`${document}\0${file.path}`}
            file={file}
            collapsed={collapsed.has(file.path)}
            isWithOpen={
              at !== null &&
              isLinelessIn(at.stop, file.path) &&
              isStillOpenIn(session, file.path, scope)
            }
            mounted={near.has(file.path) || pinned.has(file.path)}
            isActive={activePath === file.path}
            placeholderHeight={height}
            id={sid}
            layout={fileLayout}
            gated={gated}
            summaryCounts={gated ? countsByPath.get(file.path) : undefined}
            register={register}
            onToggle={toggleCollapsed}
            onActivate={activate}
            panelId={panelId}
          />
        );
      })}
    </div>
  );
});

export const FolderDiff = memo(function FolderDiff({
  stop,
  ...props
}: {
  dir: string;
  /** The stop of a walkthrough to show in place of a folder. */
  stop?: StopRef;
  active: boolean;
  panelId?: string;
}): ReactNode {
  return stop === undefined ? (
    <FolderDocument {...props} />
  ) : (
    <StopDocument stop={stop} {...props} />
  );
});

const FolderDocument = (props: ComponentProps<typeof FolderDiffInner>): ReactNode => {
  const scope = useUi((state) => state.scope);
  return (
    <FileAnnotationsProvider scope={scope}>
      <FolderDiffInner {...props} />
    </FileAnnotationsProvider>
  );
};

/** The files of one stop as a document, each cut to the lines that are the stop's. */
const StopDocument = ({
  stop: wanted,
  ...props
}: ComponentProps<typeof FolderDiffInner> & { stop: StopRef }): ReactNode => {
  const { at, walk, read } = useDocumentStop(wanted);
  const view = useWalkView()?.view ?? null;
  const { isPending, isFetching, isError, error, refetch } = read;
  const provider = useAiProvider();
  const isWaiting = useCommitsLoading(useRoutedPr());
  if (at === null && isPending && (isFetching || isWaiting || provider.isPending)) {
    return (
      <EmptyState>
        <KrakenLoadingLine text={isWaiting ? "The change is still loading…" : "Loading…"} />
      </EmptyState>
    );
  }
  if (at === null && isError) {
    const { label, onClick } = retryOf(error, () => void refetch());
    return (
      <EmptyState>
        Couldn't load the walkthrough: {error.message}
        <Button size="sm" onClick={onClick}>
          {label}
        </Button>
      </EmptyState>
    );
  }
  if (at === null) {
    return view !== null && walk !== null && stopsOf(walk).length > 0 ? (
      <StopPage panelId={props.panelId}>
        <GoneStop view={view} stop={wanted.id} panelId={props.panelId} />
      </StopPage>
    ) : (
      <EmptyState>
        There is no walkthrough here any more
        <Button size="sm" onClick={() => openFolderView("")}>
          Show all files
        </Button>
      </EmptyState>
    );
  }
  return (
    <WalkStopContext.Provider value={at}>
      <StopPage panelId={props.panelId}>
        <StopHead at={at} panelId={props.panelId} />
        {at.stop.kind === "outstanding" ? (
          <StillOpen at={at} active={props.active} panelId={props.panelId} />
        ) : (
          <FolderDocument {...props} />
        )}
        <StopTail panelId={props.panelId} />
      </StopPage>
    </WalkStopContext.Provider>
  );
};

const BLOCK_OPTIONS = { kind: "block" } as const;

interface FileSectionProps {
  file: FileView;
  collapsed: boolean;
  /** In a stop: only a check marks it, which closes what is still open in it as well. */
  isWithOpen: boolean;
  /** In the near set, or pinned — i.e. renders a real `FileDiffBody`. */
  mounted: boolean;
  /** This document's active section (drives the header's accent). */
  isActive: boolean;
  placeholderHeight: number;
  /** The body's identity in the height registry (`lib/blockHeights.ts`'s `sectionId`). */
  id: string;
  /** The document's prefs key (`lib/blockHeights.ts`); the keeper adds the pane's width. */
  layout: string;
  /** Behind "Load diff": the body is only its gate bar, whose height is not the diff's. */
  gated: boolean;
  summaryCounts?: FileAnnotationCounts;
  register: (element: HTMLElement | null) => (() => void) | undefined;
  onToggle: (path: string) => void;
  onActivate: (path: string) => void;
  panelId?: string;
}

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
const FileSection = memo(function FileSection(props: FileSectionProps): ReactNode {
  const at = useContext(WalkStopContext);
  return at === null ? (
    <Section {...props} at={null} mainLines={null} />
  ) : (
    <StopSection {...props} at={at} />
  );
});

const StopSection = (props: FileSectionProps & { at: DocumentStop }): ReactNode => {
  const { at, file, mounted, gated, collapsed } = props;
  const mainLines = useMainLines(at, file.path, mounted && !gated && !collapsed);
  return <Section {...props} mainLines={mainLines} />;
};

const Section = ({
  at,
  mainLines,
  file,
  collapsed,
  isWithOpen,
  mounted,
  isActive,
  placeholderHeight,
  id,
  layout,
  gated,
  summaryCounts,
  register,
  onToggle,
  onActivate,
  panelId,
}: FileSectionProps & {
  /** The stop that is shown; null in a folder. */
  at: DocumentStop | null;
  mainLines: WalkPlace | null;
}): ReactNode => {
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
    const onTitle =
      event.target instanceof Element && event.target.closest("[data-section-path-title]");
    if (onTitle && (isSplitClick(event) || isMiddleClick(event))) return;
    if (!isActive) onActivate(path);
  };
  // The section and its body are blocks of the pane's place keeper
  // (lib/placeKeeper.ts). The body is one element across its placeholder,
  // loading and diff states, so the keeper sees a placeholder turn into
  // content, and it records the body's height — only as a real body: a
  // placeholder never, and a gated body's "Load diff" bar is not the height
  // of the diff behind it, so it has no identity while gated.
  const sectionRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  usePlaceBlock(sectionRef, BLOCK_OPTIONS);
  const bodyOptions = useMemo(
    () => ({
      kind: "placeholder-capable" as const,
      id: gated ? undefined : id,
      layout: gated ? undefined : layout,
    }),
    [gated, id, layout],
  );
  usePlaceBlock(bodyRef, bodyOptions);
  const setSectionRef = useCallback(
    (element: HTMLElement | null) => {
      sectionRef.current = element;
      return register(element);
    },
    [register],
  );
  const isSpokenOf = useIsSpokenOf(at, panelId ?? "main");
  const isWithSaid = isSpokenOf || mainLines !== null;
  const lines = isWithOpen && isWithSaid ? 3 : isWithOpen || isWithSaid ? 2 : 1;
  const look = useLook(at, path);
  const height = gated ? gatedSectionEstimate(summaryCounts) : placeholderHeight;
  const style = useMemo(() => ({ height }), [height]);
  return (
    <section
      className={`file-section ${isActive ? "active" : ""} ${linesRecipe({ lines })}`}
      data-section-path={path}
      ref={setSectionRef}
      onMouseDownCapture={onMouseDownCapture}
    >
      <FileTop part={at === null ? null : stopFile(at, path)} panelId={panelId}>
        <SectionHeader
          file={file}
          collapsed={collapsed}
          isWithOpen={isWithOpen}
          isWithSaid={isWithSaid}
          mainLines={mainLines}
          onToggle={onToggle}
          panelId={panelId}
        />
      </FileTop>
      {/* Folded too: the tick is still there, and closes it. */}
      {isWithOpen && <AlsoOpen path={path} />}
      {collapsed ? null : (
        <div className="file-section-body" ref={bodyRef}>
          {mounted ? (
            <WalkLookContext.Provider value={look}>
              <FileDiffBody
                path={path}
                suppressMoveStatusBanner={true}
                // The active section is a jump's target: its rows must be in the
                // same commit, for the jump to find its line.
                deferRows={!isActive}
                loading={
                  <div className="file-section-loading" {...PLACEHOLDER_PROP} style={style} />
                }
              />
            </WalkLookContext.Provider>
          ) : (
            <div className="file-section-placeholder" {...PLACEHOLDER_PROP} style={style} />
          )}
        </div>
      )}
    </section>
  );
};
