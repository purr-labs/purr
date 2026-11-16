import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CommitRefPayload } from "@purr/api-types";
import { ArrowUpDown, ChevronLeft, ChevronRight, FileCode, GitCommit, Split } from "lucide-react";

import {
  selectCommitFile,
  stepToCommit,
  stepToEarlierCommit,
  stepToLaterCommit,
  toggleWhitespace,
  toggleWrap,
  viewFileAtCommit,
} from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { ChangedSymbolsMenu } from "./ChangedSymbolsMenu.tsx";
import { CommitDiffPane, useCommitDiffSource } from "./DiffPane.tsx";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { endingText, entryLabel, isRetryable } from "../lib/lineHistory.ts";
import { relativeTimeLong } from "../lib/time.ts";
import { FULL_CONTEXT } from "../lib/diff.ts";
import { DiffSurfaceContext, type DiffSurface } from "../lib/diffSurface.ts";
import { COMMIT_MAIN_PANEL_ID } from "../lib/findSources.ts";
import { withShortcut } from "../lib/shortcuts.ts";
import { BlobPane } from "./BlobPane.tsx";
import { FindBar } from "./FindBar.tsx";
import { fetchNextCommit, useCommitDetail, useLineHistoryStep } from "../queries.ts";
import { effectiveContext, setCommitActiveSurface, toggleBlameGutter, useUi } from "../store.ts";
import { css, cva, sva } from "styled-system/css";
import {
  Badge,
  Button,
  EmptyState,
  HStack,
  Segmented,
  Spacer,
  Text,
  TextInput,
  type SegmentedOption,
} from "@/ui";
import { KrakenLoadingLine } from "./KrakenLoader.tsx";
import { Tooltip } from "./Tooltip.tsx";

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
    "filePath",
    "mainContent",
    "commitCard",
    "commitSubject",
    "commitBody",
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
    sidebar: {
      width: "[280px]",
      minWidth: "[220px]",
      maxWidth: "[400px]",
      borderRightWidth: "1px",
      borderRightStyle: "solid",
      borderRightColor: "border",
      background: "bg.sunken",
      display: "flex",
      flexDirection: "column",
      overflow: "hidden",
      flexShrink: "0",
    },
    sidebarHeader: {
      paddingBlock: "4.5",
      paddingInline: "5.5",
      fontSize: "small",
      fontWeight: "semibold",
      color: "text.muted",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "border.muted",
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
    },
    sidebarControls: {
      paddingBlock: "4",
      paddingInline: "4.5",
      display: "flex",
      alignItems: "center",
      gap: "3",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "border.muted",
      background: "bg.sunken",
    },
    fileList: {
      flex: "[1]",
      overflowY: "auto",
      listStyle: "none",
      paddingBlock: "2",
      paddingInline: "2",
    },
    filePath: {
      flex: "[1]",
      minWidth: "[0]",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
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
      paddingBlock: "5.5",
      paddingInline: "7",
      background: "bg",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "border",
      flexShrink: "0",
      display: "flex",
      flexDirection: "column",
      gap: "3",
    },
    commitSubject: {
      fontSize: "body",
      fontWeight: "semibold",
      color: "text",
    },
    commitBody: {
      fontSize: "small",
      color: "text.muted",
      whiteSpace: "pre-wrap",
      maxHeight: "[120px]",
      overflowY: "auto",
    },
    commitMeta: {
      display: "flex",
      alignItems: "center",
      gap: "5",
      fontSize: "small",
      color: "text.muted",
      flexWrap: "wrap",
    },
    fileBar: {
      display: "flex",
      alignItems: "center",
      gap: "2",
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
      flex: "[1]",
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
      borderLeftColor: "border",
      overflow: "hidden",
    },
  },
});

const commitClasses = commitViewerRecipe();

const fileItemRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "4",
    paddingBlock: "3",
    paddingInline: "5.5",
    fontSize: "small",
    cursor: "pointer",
    color: "text",
    borderRadius: "sm",
    userSelect: "none",
    "&:hover": {
      background: "control.hover",
    },
  },
  variants: {
    selected: {
      true: {
        background: "[color-mix(in srgb, {colors.accent} 15%, transparent)]",
        color: "accent",
        fontWeight: "semibold",
      },
      false: {},
    },
  },
  defaultVariants: {
    selected: false,
  },
});

const fileBarToggleClass = css({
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
});

const fileIconClass = css({
  flex: "none",
});

const wrapRowClass = css({
  flexWrap: "wrap",
});

const flexOneMinZeroClass = css({
  flex: "[1]",
  minWidth: "[0]",
});

const flexNoneClass = css({
  flex: "none",
});

const inlineFlexClass = css({
  display: "inline-flex",
});

export interface CommitViewerProps {
  commit: CommitRefPayload;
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
      owner: commit.owner,
      repo: commit.repo,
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
      <Tooltip content={why ?? "The previous change to this line"}>
        <Button variant="ghost" size="sm" disabled={!next} onClick={earlier}>
          <ChevronLeft size={14} />
          <span>Earlier change to this line</span>
        </Button>
      </Tooltip>
      {retryable && (
        <Button variant="ghost" size="sm" onClick={() => void step.refetch()}>
          Retry
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        disabled={(commit.later?.length ?? 0) === 0}
        onClick={stepToLaterCommit}
      >
        <span>Later change to this line</span>
        <ChevronRight size={14} />
      </Button>
      {nav.label && (
        <Text size="small" tone="muted">
          {nav.label}
        </Text>
      )}
    </HStack>
  );
};

export const CommitViewer = ({ commit, panelId }: CommitViewerProps): ReactNode => {
  const pane = panelId ?? COMMIT_MAIN_PANEL_ID;
  const findOpen = useUi((s) => !!s.find[pane]?.open);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const wrap = useUi((state) => state.wrap);
  const blameGutterOpen = useUi((state) => state.blameGutterOpen);
  const baseContext = useUi(effectiveContext);
  const detailQuery = useCommitDetail(commit.owner, commit.repo, commit.oid, true, commit.parent);
  const [selectedPath, setSelectedPath] = useState<string | null>(
    commit.focus?.path ?? commit.path ?? null,
  );
  const [fullContextPath, setFullContextPath] = useState<string | null>(
    commit.focus?.fullContext ? commit.focus.path : null,
  );
  const [filterQuery, setFilterQuery] = useState("");
  const [nextAsked, setNextAsked] = useState<{ oid: string; why: string | null } | null>(null);
  const nextWhy = nextAsked?.oid === commit.oid ? nextAsked.why : null;
  const goToNext = async (): Promise<void> => {
    const from = commit.oid;
    try {
      const next = await fetchNextCommit(commit.owner, commit.repo, from);
      if (next) stepToCommit(next, selectedPath ?? undefined);
      else setNextAsked({ oid: from, why: "This is the latest commit on this line" });
    } catch (error) {
      setNextAsked({
        oid: from,
        why: `Couldn't find the next commit — ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };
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
      const resolvedCurrent = resolveInCommit(selectedPath);
      const resolvedProp = resolveInCommit(commit.focus?.path ?? commit.path);
      const next = resolvedCurrent ?? resolvedProp ?? detail.files[0]!.path;
      if (next !== selectedPath) {
        setSelectedPath(next);
        if (fullContextPath !== null && next !== fullContextPath) {
          setFullContextPath(next);
        }
      }
    }
  }, [detail, commit.path, commit.focus?.path, selectedPath, fullContextPath]);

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
      owner: commit.owner,
      repo: commit.repo,
      oid: commit.oid,
      ...(commit.parent ? { parent: commit.parent } : {}),
      generated: currentFileGenerated,
    }),
    [commit.owner, commit.repo, commit.oid, commit.parent, currentFileGenerated],
  );

  const openBlobId = useUi((s) =>
    s.commitBlobPanelId !== null &&
    s.panels.panels.some((p) => p.id === s.commitBlobPanelId && p.kind === "blob")
      ? s.commitBlobPanelId
      : null,
  );
  const blobFindOpen = useUi((s) => !!(openBlobId && s.find[openBlobId]?.open));
  const diffActive = useUi((s) => s.commitActiveSurface !== "blob" || openBlobId === null);

  const parentShort =
    detail?.parent && detail.parents[0] && detail.parent !== detail.parents[0]
      ? detail.parent.slice(0, 7)
      : null;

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
          : `Failed to load commit ${commit.oid.slice(0, 7)}: ${detailQuery.error.message}`}
      </EmptyState>
    );
  }

  if (!detail) return null;

  const isRemovedFile = currentDetailFile?.status === "removed";

  return (
    <main
      className={commitClasses.container}
      role="main"
      aria-label={`Commit ${commit.oid.slice(0, 7)}`}
    >
      <aside className={commitClasses.sidebar}>
        <div className={commitClasses.sidebarHeader}>
          <span>Files Changed ({detail.files.length})</span>
          <HStack gap="2">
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
            <ArrowUpDown size={12} />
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
                <FileCode size={14} className={fileIconClass} />
                <span className={commitClasses.filePath} title={file.path}>
                  {file.path}
                </span>
                <HStack gap="2" className={flexNoneClass}>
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
            <h2 className={commitClasses.commitSubject}>{detail.subject}</h2>
            {detail.body && <div className={commitClasses.commitBody}>{detail.body}</div>}
            <div className={commitClasses.commitMeta}>
              <Badge tone="neutral" mono size="sm">
                <GitCommit size={12} />
                {detail.short}
              </Badge>
              <span>{detail.author}</span>
              <span>{relativeTimeLong(detail.authorTime)}</span>
              {parentShort && <span>Compared with parent {parentShort}</span>}
              <Spacer />
              {selectedPath && !isRemovedFile && (
                <Tooltip
                  content={`All of ${selectedPath} just after ${detail.short}, in a panel beside this one`}
                >
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => viewFileAtCommit(selectedPath, detail.oid)}
                  >
                    <Split size={14} />
                    <span>File after</span>
                  </Button>
                </Tooltip>
              )}
            </div>
            <HStack gap="3" className={wrapRowClass}>
              <Tooltip
                content={
                  detail.parent
                    ? `The commit before this one (${detail.parent.slice(0, 7)})`
                    : "This is the first commit"
                }
              >
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!detail.parent}
                  onClick={() =>
                    detail.parent && stepToCommit(detail.parent, selectedPath ?? undefined)
                  }
                >
                  <ChevronLeft size={14} />
                  <span>Previous commit</span>
                </Button>
              </Tooltip>
              <Tooltip content={nextWhy ?? "The commit after this one"}>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={nextWhy !== null}
                  onClick={() => void goToNext()}
                >
                  <span>Next commit</span>
                  <ChevronRight size={14} />
                </Button>
              </Tooltip>
            </HStack>
            <LineSteps commit={commit} />
          </div>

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
              <HStack gap="3" className={flexNoneClass} data-commit-file-actions>
                <Tooltip
                  content={withShortcut("Toggle commit heatmap gutter", "pr.toggleBlameGutter")}
                >
                  <button
                    type="button"
                    className={fileBarToggleClass}
                    aria-pressed={blameGutterOpen}
                    onClick={toggleBlameGutter}
                  >
                    Blame
                  </button>
                </Tooltip>
                <span className={commitClasses.fileBarRule} aria-hidden="true" />
                <Tooltip content="Wrap long lines (off: each side scrolls horizontally)">
                  <button
                    type="button"
                    className={fileBarToggleClass}
                    aria-pressed={wrap}
                    onClick={toggleWrap}
                  >
                    Wrap
                  </button>
                </Tooltip>
                <Tooltip content="Hide whitespace-only changes">
                  <button
                    type="button"
                    className={fileBarToggleClass}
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
        </div>
      </DiffSurfaceContext.Provider>

      {openBlobId && (
        <aside className={commitClasses.blobSplit} data-panel-id={openBlobId}>
          <BlobPane panelId={openBlobId} />
          {blobFindOpen && <FindBar panelId={openBlobId} />}
        </aside>
      )}
    </main>
  );
};
