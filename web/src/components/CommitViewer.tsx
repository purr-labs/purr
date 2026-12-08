import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CommitRefPayload } from "@purr/api-types";
import {
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode,
  GitCommit,
  Split,
} from "lucide-react";
import { css, cva, sva } from "styled-system/css";
import {
  Badge,
  Button,
  EmptyState,
  HStack,
  Notice,
  Popover,
  Segmented,
  Text,
  TextInput,
  Tooltip,
  type SegmentedOption,
} from "@/ui";

import {
  closeBlame,
  selectCommitFile,
  selectCommitParent,
  stepToCommit,
  stepToEarlierCommit,
  stepToLaterCommit,
  syncCommitDesiredPath,
  toggleFileHistory,
  toggleWhitespace,
  toggleWrap,
  viewFileAtCommit,
} from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { blamePopoverClass, HistoryPopoverContent } from "./BlamePanel.tsx";
import { ChangedSymbolsMenu } from "./ChangedSymbolsMenu.tsx";
import { copyCommitHash } from "./CommitRail.tsx";
import { CommitDiffPane, useCommitDiffSource } from "./DiffPane.tsx";
import { HistoryIcon } from "./icons.tsx";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { endingText, entryLabel, isRetryable } from "../lib/lineHistory.ts";
import { exactTime, relativeTimeLong } from "../lib/time.ts";
import { FULL_CONTEXT } from "../lib/diff.ts";
import { DiffSurfaceContext, type DiffSurface } from "../lib/diffSurface.ts";
import { COMMIT_MAIN_PANEL_ID } from "../lib/findSources.ts";
import { withShortcut } from "../lib/shortcuts.ts";
import { BlobPane } from "./BlobPane.tsx";
import { FindBar } from "./FindBar.tsx";

const LazyRabbitHoleDock = lazy(() =>
  import("./RabbitHole.tsx").then((m) => ({ default: m.RabbitHoleDock })),
);
import { fetchNextCommit, useCommitDetail, useLineHistoryStep } from "../queries.ts";
import { isRepoMismatchError, REPO_MISMATCH_MESSAGE } from "../queries/repoRead.ts";
import type { ReadScope } from "../lib/prRef.ts";
import { commitTabScope, ReadScopeProvider } from "../lib/readScope.tsx";
import {
  effectiveContext,
  setCommitActiveSurface,
  toggleDiffBlameGutter,
  useUi,
} from "../store.ts";
import { KrakenLoadingLine } from "./KrakenLoader.tsx";
import { sbNameClass, sbRowBaseStyles } from "./sidebarListStyles.ts";

const CONTEXT_OPTIONS: ReadonlyArray<SegmentedOption> = [
  { value: "3", label: "3 lines" },
  { value: "12", label: "12" },
  { value: "full", label: "Full" },
];

const commitViewerRecipe = sva({
  slots: [
    "container",
    "sidebar",
    "sidebarHeader",
    "sidebarControls",
    "fileList",
    "mainContent",
    "commitCard",
    "commitTopRow",
    "commitSubject",
    "commitBody",
    "commitMetaRow",
    "commitMeta",
    "fileBar",
    "fileBarPath",
    "fileBarRule",
    "diffArea",
    "blobSplit",
  ],
  base: {
    container: {
      display: "flex",
      height: "full",
      width: "full",
      overflow: "hidden",
      background: "bg",
      boxSizing: "border-box",
    },
    /* Native macOS 260px sunken Navigator rail, matching DESIGN.md */
    sidebar: {
      width: "[260px]",
      minWidth: "[220px]",
      maxWidth: "[380px]",
      borderRightWidth: "1px",
      borderRightStyle: "solid",
      borderRightColor: "hairline",
      background: "bg.sunken",
      display: "flex",
      flexDirection: "column",
      overflow: "hidden",
      flexShrink: "0",
      "&:focus-within [data-selected='true']": {
        background: "accent",
        color: "accent.fg",
      },
      "&:focus-within [data-selected='true'] [data-file-icon], &:focus-within [data-selected='true'] [data-file-churn] *":
        {
          color: "accent.fg",
        },
    },
    sidebarHeader: {
      paddingTop: "4.5",
      paddingBottom: "3",
      paddingInline: "5",
      fontSize: "small",
      fontWeight: "semibold",
      color: "text.muted",
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      userSelect: "none",
    },
    sidebarControls: {
      paddingTop: "0",
      paddingBottom: "4",
      paddingInline: "4",
      display: "flex",
      alignItems: "center",
      gap: "2",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
      background: "bg.sunken",
    },
    fileList: {
      flex: "[1]",
      overflowY: "auto",
      scrollbarGutter: "stable",
      listStyle: "none",
      paddingTop: "3",
      paddingBottom: "4",
      paddingInline: "3",
    },
    mainContent: {
      position: "relative",
      flex: "[1]",
      display: "flex",
      flexDirection: "column",
      overflow: "hidden",
      minWidth: "[0]",
    },
    commitCard: {
      paddingTop: "5",
      paddingBottom: "4.5",
      paddingInline: "6",
      background: "chrome",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
      flexShrink: "0",
      display: "flex",
      flexDirection: "column",
      gap: "3",
    },
    commitTopRow: {
      display: "flex",
      alignItems: "flex-start",
      justifyContent: "space-between",
      gap: "5",
      minWidth: "[0]",
    },
    commitSubject: {
      fontSize: "body",
      fontWeight: "semibold",
      lineHeight: "[1.4]",
      color: "text",
      minWidth: "[0]",
      textWrap: "balance",
    },
    commitBody: {
      fontSize: "caption",
      lineHeight: "[1.45]",
      color: "text.muted",
      whiteSpace: "pre-wrap",
      maxWidth: "[68ch]",
      maxHeight: "[112px]",
      overflowY: "auto",
      paddingLeft: "4",
      borderLeftWidth: "1px",
      borderLeftStyle: "solid",
      borderLeftColor: "hairline",
    },
    commitMetaRow: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "4",
      flexWrap: "wrap",
    },
    commitMeta: {
      display: "flex",
      alignItems: "center",
      gap: "4",
      fontSize: "caption",
      color: "text.muted",
      flexWrap: "wrap",
    },
    fileBar: {
      display: "flex",
      alignItems: "center",
      gap: "4",
      paddingBlock: "0",
      paddingInline: "4.5",
      height: "controlMd",
      minHeight: "controlMd",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
      fontSize: "caption",
      background: "bg",
      position: "relative",
      minWidth: "[0]",
      boxSizing: "border-box",
      flex: "none",
    },
    fileBarPath: {
      display: "flex",
      alignItems: "center",
      gap: "2",
      minWidth: "[0]",
      flex: "[1 1 0]",
      overflow: "hidden",
    },
    fileBarRule: {
      width: "[1px]",
      height: "[16px]",
      background: "hairline",
      flex: "none",
    },
    diffArea: {
      position: "relative",
      flex: "[1]",
      minHeight: "[0]",
      display: "flex",
      flexDirection: "column",
      overflow: "hidden",
    },
    blobSplit: {
      position: "relative",
      flex: "[1]",
      minWidth: "[0]",
      height: "full",
      borderLeftWidth: "1px",
      borderLeftStyle: "solid",
      borderLeftColor: "hairline",
      overflow: "hidden",
    },
  },
});

const commitClasses = commitViewerRecipe();

/* Canonical 26px macOS source-list row shared with `FilePane` and `CommitRail` */
const fileItemRecipe = cva({
  base: {
    ...sbRowBaseStyles,
    fontSize: "caption",
  },
  variants: {
    selected: {
      true: {
        background: "selection.quiet",
        color: "text",
        fontWeight: "semibold",
      },
      false: {},
    },
  },
  defaultVariants: {
    selected: false,
  },
});

const fileBarToggleRecipe = cva({
  base: {
    height: "[20px]",
    fontSize: "small",
    paddingBlock: "0",
    paddingInline: "3.5",
    borderRadius: "sm",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "transparent",
    background: "transparent",
    color: "text.muted",
    cursor: "pointer",
    whiteSpace: "nowrap",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "2",
    "&:hover": {
      background: "control.bg",
      color: "text",
    },
    '&[aria-pressed="true"]': {
      background: "control.bg",
      color: "text",
      borderColor: "hairline",
      fontWeight: "medium",
    },
  },
  variants: {
    icon: {
      true: {
        flex: "none",
        minWidth: "iconXs",
        paddingInline: "2",
      },
      false: {},
    },
  },
  defaultVariants: {
    icon: false,
  },
});

/* Precision joined stepper capsule for Commit & Line-history stepping */
const stepGroupRecipe = sva({
  slots: ["root", "divider", "button"],
  base: {
    root: {
      display: "inline-flex",
      alignItems: "center",
      height: "controlSm",
      paddingBlock: "px",
      paddingInline: "px",
      borderRadius: "control",
      background: "control.bg",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "hairline.soft",
      boxSizing: "border-box",
    },
    divider: {
      width: "[1px]",
      height: "[14px]",
      background: "hairline",
      flexShrink: "0",
    },
    button: {
      display: "inline-flex",
      alignItems: "center",
      gap: "1",
      height: "[20px]",
      paddingBlock: "0",
      paddingInline: "3",
      border: "none",
      borderRadius: "sm",
      background: "transparent",
      color: "text",
      font: "[inherit]",
      fontSize: "small",
      fontWeight: "medium",
      cursor: "pointer",
      whiteSpace: "nowrap",
      "&:hover:not(:disabled)": {
        background: "control.hover",
      },
      "&:disabled": {
        color: "text.muted",
        opacity: "[0.45]",
        cursor: "default",
      },
    },
  },
});

const stepGroupClasses = stepGroupRecipe();

const shaBadgeClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  fontFamily: "mono",
  fontSize: "small",
  fontVariantNumeric: "tabular-nums",
  height: "iconXs",
  paddingBlock: "0",
  paddingInline: "3",
  borderRadius: "control",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  background: "control.bg",
  color: "text",
  cursor: "pointer",
  "&:hover": {
    background: "control.hover",
  },
  "& [data-copy-icon]": {
    color: "text.muted",
    opacity: "[0.7]",
  },
  "&:hover [data-copy-icon]": {
    opacity: "[1]",
    color: "text",
  },
});

const commitAuthorClass = css({
  fontWeight: "medium",
  color: "text",
});

const tabularNumsClass = css({
  fontVariantNumeric: "tabular-nums",
});

const fileIconClass = css({
  flex: "none",
  color: "text.muted",
});

const wrapRowClass = css({
  flexWrap: "wrap",
});

const flexOneMinZeroClass = css({
  flex: "[1]",
  minWidth: "[0]",
});

const flexNoneTabularClass = css({
  flex: "none",
  fontVariantNumeric: "tabular-nums",
});

const flexNoneClass = css({
  flex: "none",
});

const inlineFlexClass = css({
  display: "inline-flex",
});

const popoverLayerClass = css({
  zIndex: "popoverLayer",
});

export interface CommitViewerProps {
  commit: CommitRefPayload & { scope?: ReadScope };
  panelId?: string;
}

/**
 * `◀ Earlier change to this line` and `Later change to this line ▶`, for a commit opened
 * from a line's history: the next step is read ahead, so Earlier knows
 * whether there is one, and says why not when the history ended here.
 */
const LineSteps = ({ commit }: { commit: CommitRefPayload }): ReactNode => {
  const step = useLineHistoryStep(commit);
  if (!commit.nav) return null;
  const nav = commit.nav;
  const next = step.data?.page.entries[0];
  const end = step.data?.page.end ?? null;
  const retryable = step.isError || (end !== null && !next && isRetryable(end.reason));
  const why = step.isError
    ? `Couldn't load the earlier change — ${step.error.message}`
    : end && !next
      ? retryable
        ? `Couldn't load the earlier change yet${end.message ? ` — ${end.message}` : ""}`
        : (endingText(end.reason, commit.oid.slice(0, 7)) ??
          (end.message ? `Couldn't load the earlier change — ${end.message}` : null))
      : null;
  const earlier = (): void => {
    if (!next || !step.data) return;
    const focusLine = next.after.focusLine;
    stepToEarlierCommit({
      repoPath: commit.repoPath,
      oid: next.commit.oid,
      path: next.after.path,
      ...(next.parent ? { parent: next.parent } : {}),
      ...(focusLine === null ? {} : { focus: { path: next.after.path, line: focusLine } }),
      nav: {
        walk: { ...step.data.walk, id: step.data.page.walk?.id ?? step.data.walk.id },
        index: next.index,
        label: entryLabel(next),
      },
    });
  };
  return (
    <HStack gap="3" className={wrapRowClass}>
      <span className={stepGroupClasses.root} role="group" aria-label="Line history steps">
        <Tooltip content={why ?? "The previous change to this line"}>
          <button
            type="button"
            className={stepGroupClasses.button}
            disabled={!next}
            onClick={earlier}
          >
            <ChevronLeft size={13} />
            <span>Earlier change to this line</span>
          </button>
        </Tooltip>
        <span className={stepGroupClasses.divider} aria-hidden="true" />
        <button
          type="button"
          className={stepGroupClasses.button}
          disabled={(commit.later?.length ?? 0) === 0}
          onClick={stepToLaterCommit}
        >
          <span>Later change to this line</span>
          <ChevronRight size={13} />
        </button>
      </span>
      {retryable && (
        <Button variant="ghost" size="sm" onClick={() => void step.refetch()}>
          Retry
        </Button>
      )}
      {nav.label && (
        <Badge tone="neutral" size="sm">
          {nav.label}
        </Badge>
      )}
    </HStack>
  );
};

export const CommitViewer = ({ commit, panelId }: CommitViewerProps): ReactNode => {
  const commitScope = commitTabScope(commit);
  return (
    <ReadScopeProvider scope={commitScope}>
      <CommitViewerInner commit={commit} panelId={panelId} commitScope={commitScope} />
    </ReadScopeProvider>
  );
};

const CommitViewerInner = ({
  commit,
  panelId,
  commitScope,
}: CommitViewerProps & { commitScope: ReadScope }): ReactNode => {
  const pane = panelId ?? COMMIT_MAIN_PANEL_ID;
  const findOpen = useUi((s) => !!s.find[pane]?.open);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const wrap = useUi((state) => state.wrap);
  const blameGutterOpen = useUi((state) => state.blameGutterOpen);
  const blamePanelOpen = useUi((state) => state.blamePanelOpen);
  const blameTarget = useUi((state) => state.blameTarget);
  const hasRabbitHole = useUi((state) => state.rabbitHole !== null);
  const baseContext = useUi(effectiveContext);
  const historyButtonRef = useRef<HTMLButtonElement | null>(null);
  const detailQuery = useCommitDetail(
    commit.repoPath,
    commit.oid,
    true,
    commit.parent,
    commitScope,
  );
  const [selectedPath, setSelectedPath] = useState<string | null>(
    commit.focus?.path ?? commit.path ?? null,
  );
  const [fullContextPath, setFullContextPath] = useState<string | null>(
    commit.focus?.fullContext ? commit.focus.path : null,
  );
  const [filterQuery, setFilterQuery] = useState("");
  const [nextAsked, setNextAsked] = useState<{ oid: string; why: string | null } | null>(null);
  const nextWhy = nextAsked?.oid === commit.oid ? nextAsked.why : null;
  const [sortBy, setSortBy] = useState<"path" | "churn">("path");

  const prevCommitOidRef = useRef(commit.oid);
  const prevPropPathRef = useRef(commit.path);
  const prevBaseContextRef = useRef(baseContext);
  const focusKey = commit.focus
    ? `${commit.focus.path}\u0000${commit.focus.side ?? "RIGHT"}\u0000${commit.focus.line}\u0000${commit.focus.fullContext ? "1" : "0"}\u0000${commit.focus.seq ?? 0}`
    : null;
  const prevFocusRef = useRef(focusKey);

  if (commit.oid !== prevCommitOidRef.current) {
    prevCommitOidRef.current = commit.oid;
    prevPropPathRef.current = commit.path;
    prevFocusRef.current = focusKey;
    setSelectedPath(commit.focus?.path ?? commit.path ?? null);
    setFullContextPath(commit.focus?.fullContext ? commit.focus.path : null);
  } else if (commit.path !== prevPropPathRef.current || focusKey !== prevFocusRef.current) {
    prevPropPathRef.current = commit.path;
    prevFocusRef.current = focusKey;
    setSelectedPath(commit.focus?.path ?? commit.path ?? null);
    setFullContextPath(commit.focus?.fullContext ? commit.focus.path : null);
  } else if (baseContext !== prevBaseContextRef.current) {
    prevBaseContextRef.current = baseContext;
    if (fullContextPath !== null) {
      setFullContextPath(null);
    }
  }
  prevBaseContextRef.current = baseContext;

  const detail = detailQuery.data;

  useEffect(() => {
    if (detail && detail.files.length > 0) {
      const resolveInCommit = (candidate: string | null | undefined): string | null => {
        if (!candidate) return null;
        const hit = detail.files.find((f) => f.path === candidate || f.oldPath === candidate);
        return hit ? hit.path : null;
      };
      const resolvedDesired = resolveInCommit(commit.desiredPath);
      const resolvedCurrent = resolveInCommit(selectedPath);
      const resolvedProp = resolveInCommit(commit.focus?.path ?? commit.path);
      const next = resolvedDesired ?? resolvedCurrent ?? resolvedProp ?? detail.files[0]!.path;
      if (next !== selectedPath) {
        setSelectedPath(next);
        if (fullContextPath !== null && next !== fullContextPath) {
          setFullContextPath(next);
        }
      }
      if (
        resolvedDesired &&
        commit.desiredPath &&
        resolvedDesired !== commit.desiredPath &&
        useUi.getState().activeCommit?.oid === commit.oid
      ) {
        syncCommitDesiredPath(resolvedDesired);
      }
    } else if (detail && detail.files.length === 0 && selectedPath !== null) {
      setSelectedPath(null);
      if (fullContextPath !== null) setFullContextPath(null);
    }
  }, [
    detail,
    commit.oid,
    commit.path,
    commit.desiredPath,
    commit.focus?.path,
    selectedPath,
    fullContextPath,
  ]);

  const handleSelectPath = (path: string): void => {
    setSelectedPath(path);
    setFullContextPath(null);
    if (useUi.getState().activeCommit?.oid === commit.oid) {
      selectCommitFile(path);
    } else {
      useUi.setState({ focusLine: null, flashLine: null, lineSelection: null });
    }
  };

  const setCommitDiffContext = (lines: number): void => {
    setFullContextPath(null);
    useUi.setState({ context: lines, contextOverride: null });
  };

  const filteredFiles = useMemo(() => {
    if (!detail) return [];
    let list = detail.files;
    if (filterQuery.trim()) {
      const q = filterQuery.toLowerCase();
      list = list.filter((f) => f.path.toLowerCase().includes(q));
    }
    if (sortBy === "churn") {
      return list.toSorted((a, b) => b.additions + b.deletions - (a.additions + a.deletions));
    }
    return list.toSorted((a, b) => a.path.localeCompare(b.path));
  }, [detail, filterQuery, sortBy]);

  const currentDetailFile = useMemo(
    () => detail?.files.find((f) => f.path === selectedPath || f.oldPath === selectedPath) ?? null,
    [detail?.files, selectedPath],
  );
  const currentFilePath = currentDetailFile?.path ?? selectedPath ?? "";
  const currentFileGenerated = currentDetailFile?.generated ?? false;
  const isFullContext = fullContextPath !== null && fullContextPath === selectedPath;
  const activeContext = isFullContext ? FULL_CONTEXT : baseContext;
  const diffSource = useCommitDiffSource({
    commit,
    path: selectedPath,
    detailFiles: detail?.files,
    fullContext: isFullContext,
    panelId: pane,
  });

  const commitSurface = useMemo(
    (): DiffSurface => ({
      kind: "commit",
      repoPath: commit.repoPath,
      oid: commit.oid,
      scope: commitScope,
      ...(commit.parent ? { parent: commit.parent } : {}),
      generated: currentFileGenerated,
    }),
    [commit.repoPath, commit.oid, commitScope, commit.parent, currentFileGenerated],
  );

  const openBlobId = useUi((s) =>
    s.activeCommit !== null
      ? (s.activeCommit.blob?.id ?? null)
      : s.commitBlobPanelId !== null &&
          s.panels.panels.some((p) => p.id === s.commitBlobPanelId && p.kind === "blob")
        ? s.commitBlobPanelId
        : null,
  );
  const blobFindOpen = useUi((s) => !!(openBlobId && s.find[openBlobId]?.open));
  const diffActive = useUi((s) => s.commitActiveSurface !== "blob" || openBlobId === null);

  const hasMultipleParents = (detail?.parents.length ?? 0) > 1;
  const nonFirstParentShort =
    detail?.parent && detail.parents[0] && detail.parent !== detail.parents[0]
      ? detail.parent.slice(0, 7)
      : null;

  const parentOptions = useMemo<ReadonlyArray<SegmentedOption>>(
    () =>
      (detail?.parents ?? []).map((p, idx) => {
        const short = p.slice(0, 7);
        return {
          value: p,
          label: short,
          tooltip: `Compare against parent ${idx + 1} (${short})`,
        };
      }),
    [detail?.parents],
  );

  const untouchedDesiredPath =
    detail &&
    commit.desiredPath &&
    !detail.files.some((f) => f.path === commit.desiredPath || f.oldPath === commit.desiredPath)
      ? commit.desiredPath
      : null;

  const handleStepPrevious = (): void => {
    if (!detail?.parent) return;
    if (untouchedDesiredPath) {
      stepToCommit(detail.parent, untouchedDesiredPath, { mode: "preserve" });
      return;
    }
    if (currentDetailFile) {
      if (currentDetailFile.status === "added") {
        stepToCommit(detail.parent, undefined, { mode: "clear" });
        return;
      }
      const prevPath =
        currentDetailFile.status === "renamed" ? currentDetailFile.oldPath : currentDetailFile.path;
      stepToCommit(detail.parent, prevPath, { mode: "replace" });
      return;
    }
    stepToCommit(detail.parent, selectedPath ?? undefined, { mode: "preserve" });
  };

  const goToNext = async (): Promise<void> => {
    const from = commit.oid;
    try {
      const next = await fetchNextCommit(commitScope, commit.repoPath, from);
      if (!next) {
        setNextAsked({ oid: from, why: "This is the latest commit in this branch" });
        return;
      }
      if (untouchedDesiredPath) {
        stepToCommit(next, untouchedDesiredPath, { mode: "preserve" });
      } else if (currentDetailFile) {
        if (currentDetailFile.status === "removed") {
          stepToCommit(next, undefined, { mode: "clear" });
        } else {
          stepToCommit(next, currentDetailFile.path, { mode: "replace" });
        }
      } else {
        stepToCommit(next, selectedPath ?? undefined, { mode: "preserve" });
      }
    } catch (error) {
      setNextAsked({
        oid: from,
        why: `Couldn't find the next commit — ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };

  if (detailQuery.isPending) {
    return (
      <EmptyState>
        <KrakenLoadingLine text={`Loading commit ${commit.oid.slice(0, 7)}…`} />
      </EmptyState>
    );
  }

  if (detailQuery.isError && (!isSnapshotChangedError(detailQuery.error) || !detail)) {
    return (
      <EmptyState>
        {isSnapshotChangedError(detailQuery.error)
          ? SNAPSHOT_CHANGED_NOTICE
          : isRepoMismatchError(detailQuery.error)
            ? REPO_MISMATCH_MESSAGE
            : `Failed to load commit ${commit.oid.slice(0, 7)}: ${detailQuery.error.message}`}
      </EmptyState>
    );
  }

  if (!detail) return null;

  const isRemovedFile = currentDetailFile?.status === "removed";
  const canViewFileBefore = Boolean(
    selectedPath && detail.parent && currentDetailFile?.status !== "added",
  );
  const fileBeforePath = currentDetailFile?.oldPath || selectedPath || "";
  const historyOpen =
    blamePanelOpen && blameTarget?.line === null && blameTarget?.path === currentFilePath;

  return (
    <main
      className={commitClasses.container}
      role="main"
      aria-label={`Commit ${commit.oid.slice(0, 7)}`}
    >
      <aside className={commitClasses.sidebar}>
        <div className={commitClasses.sidebarHeader}>
          <span>Files Changed ({detail.files.length})</span>
          <HStack gap="2" className={flexNoneTabularClass}>
            <Text mono size="small" tone="success">
              +{detail.churn.handwritten.additions}
            </Text>
            <Text mono size="small" tone="danger">
              -{detail.churn.handwritten.deletions}
            </Text>
          </HStack>
        </div>
        <div className={commitClasses.sidebarControls}>
          <div className={flexOneMinZeroClass}>
            <TextInput
              noAutocorrect
              id="file-filter"
              type="search"
              size="sm"
              fullWidth
              placeholder="Filter files…"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              aria-label="Filter files"
            />
          </div>
          <Button
            size="sm"
            onClick={() => setSortBy((s) => (s === "path" ? "churn" : "path"))}
            title={`Sort by ${sortBy === "path" ? "churn size" : "file path"}`}
          >
            <ArrowUpDown size={11} />
            <span>{sortBy === "path" ? "A-Z" : "Size"}</span>
          </Button>
        </div>
        <ul className={commitClasses.fileList} role="list">
          {filteredFiles.map((file) => {
            const isSelected = selectedPath === file.path;
            return (
              <li
                key={file.path}
                className={fileItemRecipe({ selected: isSelected })}
                aria-pressed={isSelected}
                data-selected={isSelected ? "true" : undefined}
                onClick={() => handleSelectPath(file.path)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleSelectPath(file.path);
                  }
                }}
              >
                <FileCode size={13} data-file-icon="" className={fileIconClass} />
                <span className={sbNameClass} title={file.path}>
                  {file.path}
                </span>
                <HStack gap="2" data-file-churn="" className={flexNoneTabularClass}>
                  {file.additions > 0 && (
                    <Text mono size="small" tone="success">
                      +{file.additions}
                    </Text>
                  )}
                  {file.deletions > 0 && (
                    <Text mono size="small" tone="danger">
                      -{file.deletions}
                    </Text>
                  )}
                </HStack>
              </li>
            );
          })}
        </ul>
      </aside>

      <DiffSurfaceContext.Provider value={commitSurface}>
        <div
          className={commitClasses.mainContent}
          data-panel-id={pane}
          onPointerDownCapture={() => setCommitActiveSurface("diff")}
        >
          <div className={commitClasses.commitCard}>
            <div className={commitClasses.commitTopRow}>
              <h2 className={commitClasses.commitSubject}>{detail.subject}</h2>
              {(canViewFileBefore || (selectedPath && !isRemovedFile)) && (
                <HStack gap="2" className={flexNoneClass}>
                  {canViewFileBefore && detail.parent && (
                    <Tooltip
                      content={`All of ${fileBeforePath} right before ${detail.short}, in a panel beside this one`}
                    >
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => viewFileAtCommit(fileBeforePath, detail.parent!)}
                      >
                        <Split size={13} />
                        <span>File before</span>
                      </Button>
                    </Tooltip>
                  )}
                  {selectedPath && !isRemovedFile && (
                    <Tooltip
                      content={`All of ${selectedPath} just after ${detail.short}, in a panel beside this one`}
                    >
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => viewFileAtCommit(selectedPath, detail.oid)}
                      >
                        <Split size={13} />
                        <span>File after</span>
                      </Button>
                    </Tooltip>
                  )}
                </HStack>
              )}
            </div>
            {detail.body && <div className={commitClasses.commitBody}>{detail.body}</div>}
            <div className={commitClasses.commitMetaRow}>
              <div className={commitClasses.commitMeta}>
                <Tooltip content="Copy full commit SHA">
                  <button
                    type="button"
                    className={shaBadgeClass}
                    onClick={(event) => void copyCommitHash(detail.oid, event)}
                  >
                    <GitCommit size={12} />
                    <span>{detail.short}</span>
                    <Copy size={10} data-copy-icon="" />
                  </button>
                </Tooltip>
                <span className={commitAuthorClass}>{detail.author}</span>
                <Tooltip content={exactTime(detail.authorTime)}>
                  <span className={tabularNumsClass}>{relativeTimeLong(detail.authorTime)}</span>
                </Tooltip>
                {hasMultipleParents && detail.parent ? (
                  <HStack gap="2" className={tabularNumsClass}>
                    <span>Compared with parent {detail.parent.slice(0, 7)}</span>
                    <Segmented
                      size="mini"
                      itemRole="button"
                      aria-label="Compare parent"
                      value={detail.parent}
                      onValueChange={selectCommitParent}
                      options={parentOptions}
                    />
                  </HStack>
                ) : (
                  nonFirstParentShort && <span>Compared with parent {nonFirstParentShort}</span>
                )}
              </div>

              <span className={stepGroupClasses.root} role="group" aria-label="Commit navigation">
                <Tooltip
                  content={
                    detail.parent
                      ? `The commit before this one (${detail.parent.slice(0, 7)})`
                      : "This is the first commit"
                  }
                >
                  <button
                    type="button"
                    className={stepGroupClasses.button}
                    disabled={!detail.parent}
                    onClick={handleStepPrevious}
                  >
                    <ChevronLeft size={13} />
                    <span>Previous commit</span>
                  </button>
                </Tooltip>
                <span className={stepGroupClasses.divider} aria-hidden="true" />
                <Tooltip content={nextWhy ?? "The commit after this one"}>
                  <button
                    type="button"
                    className={stepGroupClasses.button}
                    disabled={nextWhy !== null}
                    onClick={() => void goToNext()}
                  >
                    <span>Next commit</span>
                    <ChevronRight size={13} />
                  </button>
                </Tooltip>
              </span>
            </div>
            <LineSteps commit={commit} />
          </div>

          {untouchedDesiredPath && (
            <Notice>
              <span>
                <code>{untouchedDesiredPath}</code> was not modified in {detail.short}.
              </span>{" "}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => viewFileAtCommit(untouchedDesiredPath, detail.oid)}
              >
                View file at {detail.short}
              </Button>
            </Notice>
          )}

          {selectedPath && (
            <div className={commitClasses.fileBar} data-commit-file-bar>
              <div className={commitClasses.fileBarPath} data-symbols-menu>
                {currentDetailFile?.oldPath && currentDetailFile.oldPath !== currentFilePath && (
                  <Text mono size="small" tone="muted" truncate>
                    renamed from {currentDetailFile.oldPath}
                  </Text>
                )}
                <ChangedSymbolsMenu path={currentFilePath} file={currentDetailFile} />
              </div>
              <HStack gap="2" className={flexNoneClass} data-commit-file-actions>
                <Tooltip content="Commits that touched this file up to this commit">
                  <button
                    ref={historyButtonRef}
                    type="button"
                    className={fileBarToggleRecipe({ icon: true })}
                    aria-pressed={historyOpen}
                    aria-label="History"
                    onClick={() => toggleFileHistory(currentFilePath)}
                  >
                    <HistoryIcon />
                  </button>
                </Tooltip>
                {historyOpen && (
                  <Popover.Root
                    open={historyOpen}
                    onOpenChange={(next) => {
                      if (!next) closeBlame();
                    }}
                  >
                    <Popover.Portal>
                      <Popover.Positioner
                        anchor={historyButtonRef}
                        side="bottom"
                        align="end"
                        sideOffset={6}
                        className={popoverLayerClass}
                      >
                        <Popover.Popup
                          className={blamePopoverClass}
                          data-blame-popover=""
                          role="dialog"
                          aria-label="History"
                          initialFocus={false}
                        >
                          <HistoryPopoverContent path={currentFilePath} onClose={closeBlame} />
                        </Popover.Popup>
                      </Popover.Positioner>
                    </Popover.Portal>
                  </Popover.Root>
                )}
                <Tooltip
                  content={withShortcut("Toggle commit heatmap gutter", "pr.toggleBlameGutter")}
                >
                  <button
                    type="button"
                    className={fileBarToggleRecipe()}
                    aria-pressed={blameGutterOpen}
                    onClick={toggleDiffBlameGutter}
                  >
                    Blame
                  </button>
                </Tooltip>
                <span className={commitClasses.fileBarRule} aria-hidden="true" />
                <Tooltip content="Wrap long lines (off: each side scrolls horizontally)">
                  <button
                    type="button"
                    className={fileBarToggleRecipe()}
                    aria-pressed={wrap}
                    onClick={toggleWrap}
                  >
                    Wrap
                  </button>
                </Tooltip>
                <Tooltip content="Hide whitespace-only changes">
                  <button
                    type="button"
                    className={fileBarToggleRecipe()}
                    aria-pressed={hideWhitespace}
                    onClick={toggleWhitespace}
                  >
                    Whitespace
                  </button>
                </Tooltip>
                <Tooltip content={withShortcut("Cycle diff context", "pr.cycleContext")}>
                  <span className={inlineFlexClass}>
                    <Segmented
                      size="mini"
                      itemRole="button"
                      aria-label="Diff context"
                      value={activeContext >= FULL_CONTEXT ? "full" : String(activeContext)}
                      onValueChange={(v) =>
                        setCommitDiffContext(v === "full" ? FULL_CONTEXT : Number(v))
                      }
                      options={CONTEXT_OPTIONS}
                    />
                  </span>
                </Tooltip>
              </HStack>
            </div>
          )}

          <div className={commitClasses.diffArea}>
            <CommitDiffPane
              commit={commit}
              parent={detail.parent}
              path={selectedPath}
              source={diffSource}
              active={diffActive}
            />
            {findOpen && <FindBar panelId={pane} />}
          </div>
          {hasRabbitHole && (
            <Suspense fallback={null}>
              <LazyRabbitHoleDock />
            </Suspense>
          )}
        </div>

        {openBlobId && (
          <aside className={commitClasses.blobSplit} data-panel-id={openBlobId}>
            <BlobPane key={openBlobId} panelId={openBlobId} />
            {blobFindOpen && <FindBar panelId={openBlobId} />}
          </aside>
        )}
      </DiffSurfaceContext.Provider>
    </main>
  );
};
