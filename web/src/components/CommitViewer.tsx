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
import { KrakenLoadingLine } from "./KrakenLoader.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./CommitViewer.module.css";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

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
    <div className={styles.lineSteps}>
      <Tooltip content={why ?? "The previous change to this line"}>
        <button
          type="button"
          className="btn btn-sm btn-ghost btn-labelled"
          disabled={!next}
          onClick={earlier}
        >
          <ChevronLeft size={14} />
          <span>Earlier change to this line</span>
        </button>
      </Tooltip>
      {retryable && (
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => void step.refetch()}>
          Retry
        </button>
      )}
      <button
        type="button"
        className="btn btn-sm btn-ghost btn-labelled"
        disabled={(commit.later?.length ?? 0) === 0}
        onClick={stepToLaterCommit}
      >
        <span>Later change to this line</span>
        <ChevronRight size={14} />
      </button>
      {nav.label && <span className={styles.lineStepLabel}>{nav.label}</span>}
    </div>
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
      <div className={styles.emptyState}>
        <KrakenLoadingLine text={`Loading commit ${commit.oid.slice(0, 7)}…`} />
      </div>
    );
  }

  if (detailQuery.isError && (!isSnapshotChangedError(detailQuery.error) || !detail)) {
    return (
      <div className={styles.emptyState}>
        {isSnapshotChangedError(detailQuery.error)
          ? SNAPSHOT_CHANGED_NOTICE
          : `Failed to load commit ${commit.oid.slice(0, 7)}: ${detailQuery.error.message}`}
      </div>
    );
  }

  if (!detail) return null;

  const isRemovedFile = currentDetailFile?.status === "removed";

  return (
    <main className={styles.container} role="main" aria-label={`Commit ${commit.oid.slice(0, 7)}`}>
      <aside className={styles.sidebar}>
        <div className={styles.sidebarHeader}>
          <span>Files Changed ({detail.files.length})</span>
          <span className={styles.fileChurn}>
            <span className={styles.churnAdd}>+{detail.churn.handwritten.additions}</span>
            <span className={styles.churnDel}>-{detail.churn.handwritten.deletions}</span>
          </span>
        </div>
        <div className={styles.sidebarControls}>
          <input
            {...NO_AUTOCORRECT}
            id="file-filter"
            type="search"
            className={styles.searchInput}
            placeholder="Filter files…"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            aria-label="Filter files"
          />
          <button
            type="button"
            className={styles.sortBtn}
            onClick={() => setSortBy((s) => (s === "path" ? "churn" : "path"))}
            title={`Sort by ${sortBy === "path" ? "churn size" : "file path"}`}
          >
            <ArrowUpDown size={12} />
            <span>{sortBy === "path" ? "A-Z" : "Size"}</span>
          </button>
        </div>
        <ul className={styles.fileList} role="list">
          {filteredFiles.map((file) => {
            const isSelected = selectedPath === file.path;
            return (
              <li
                key={file.path}
                className={`${styles.fileItem}${isSelected ? ` ${styles.selected}` : ""}`}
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
                <FileCode size={14} />
                <span className={styles.filePath} title={file.path}>
                  {file.path}
                </span>
                <span className={styles.fileChurn}>
                  {file.additions > 0 && <span className={styles.churnAdd}>+{file.additions}</span>}
                  {file.deletions > 0 && <span className={styles.churnDel}>-{file.deletions}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      </aside>

      <DiffSurfaceContext.Provider value={commitSurface}>
        <div
          className={styles.mainContent}
          data-panel-id={pane}
          onPointerDownCapture={() => setCommitActiveSurface("diff")}
        >
          <div className={styles.commitCard}>
            <h2 className={styles.commitSubject}>{detail.subject}</h2>
            {detail.body && <div className={styles.commitBody}>{detail.body}</div>}
            <div className={styles.commitMeta}>
              <span className={styles.shaBadge}>
                <GitCommit size={12} />
                {detail.short}
              </span>
              <span>{detail.author}</span>
              <span>{relativeTimeLong(detail.authorTime)}</span>
              {parentShort && <span>Compared with parent {parentShort}</span>}
              {selectedPath && !isRemovedFile && (
                <Tooltip
                  content={`All of ${selectedPath} just after ${detail.short}, in a panel beside this one`}
                >
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost btn-labelled"
                    onClick={() => viewFileAtCommit(selectedPath, detail.oid)}
                    style={{ marginLeft: "auto" }}
                  >
                    <Split size={14} />
                    <span>File after</span>
                  </button>
                </Tooltip>
              )}
            </div>
            <div className={styles.commitSteps}>
              <Tooltip
                content={
                  detail.parent
                    ? `The commit before this one (${detail.parent.slice(0, 7)})`
                    : "This is the first commit"
                }
              >
                <button
                  type="button"
                  className="btn btn-sm btn-ghost btn-labelled"
                  disabled={!detail.parent}
                  onClick={() =>
                    detail.parent && stepToCommit(detail.parent, selectedPath ?? undefined)
                  }
                >
                  <ChevronLeft size={14} />
                  <span>Previous commit</span>
                </button>
              </Tooltip>
              <Tooltip content={nextWhy ?? "The commit after this one"}>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost btn-labelled"
                  disabled={nextWhy !== null}
                  onClick={() => void goToNext()}
                >
                  <span>Next commit</span>
                  <ChevronRight size={14} />
                </button>
              </Tooltip>
            </div>
            <LineSteps commit={commit} />
          </div>

          {selectedPath && (
            <div className="jumpbar" data-commit-file-bar>
              <div className="jb-path" data-symbols-menu>
                {currentDetailFile?.oldPath && currentDetailFile.oldPath !== currentFilePath && (
                  <span className={styles.renamedNote}>
                    renamed from {currentDetailFile.oldPath}
                  </span>
                )}
                <ChangedSymbolsMenu path={currentFilePath} file={currentDetailFile} />
              </div>
              <div className="jb-actions">
                <Tooltip
                  content={withShortcut("Toggle commit heatmap gutter", "pr.toggleBlameGutter")}
                >
                  <button
                    type="button"
                    className={`btn btn-toggle${blameGutterOpen ? " on" : ""}`}
                    aria-pressed={blameGutterOpen}
                    onClick={toggleBlameGutter}
                  >
                    Blame
                  </button>
                </Tooltip>
                <span className="rule jb-rule" />
                <Tooltip content="Wrap long lines (off: each side scrolls horizontally)">
                  <button
                    type="button"
                    className={`btn btn-toggle${wrap ? " on" : ""}`}
                    aria-pressed={wrap}
                    onClick={toggleWrap}
                  >
                    Wrap
                  </button>
                </Tooltip>
                <Tooltip content="Hide whitespace-only changes">
                  <button
                    type="button"
                    className={`btn btn-toggle${hideWhitespace ? " on" : ""}`}
                    aria-pressed={hideWhitespace}
                    onClick={toggleWhitespace}
                  >
                    Whitespace
                  </button>
                </Tooltip>
                <Tooltip content={withShortcut("Cycle diff context", "pr.cycleContext")}>
                  <span className="seg mini jb-context-seg" role="group" aria-label="Diff context">
                    <button
                      type="button"
                      className={activeContext === 3 ? "on" : ""}
                      aria-pressed={activeContext === 3}
                      aria-label="3 lines"
                      onClick={() => setCommitDiffContext(3)}
                    >
                      3 lines
                    </button>
                    <button
                      type="button"
                      className={activeContext === 12 ? "on" : ""}
                      aria-pressed={activeContext === 12}
                      aria-label="12"
                      onClick={() => setCommitDiffContext(12)}
                    >
                      12
                    </button>
                    <button
                      type="button"
                      className={activeContext >= FULL_CONTEXT ? "on" : ""}
                      aria-pressed={activeContext >= FULL_CONTEXT}
                      aria-label="Full"
                      onClick={() => setCommitDiffContext(FULL_CONTEXT)}
                    >
                      Full
                    </button>
                  </span>
                </Tooltip>
              </div>
            </div>
          )}

          <div className={styles.diffArea}>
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
        <aside className={styles.blobSplit} data-panel-id={openBlobId}>
          <BlobPane panelId={openBlobId} />
          {blobFindOpen && <FindBar panelId={openBlobId} />}
        </aside>
      )}
    </main>
  );
};
