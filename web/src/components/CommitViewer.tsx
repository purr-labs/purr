import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CommitRefPayload, DiffFile, DiffLine, Side } from "@purr/api-types";
import { ArrowUpDown, ChevronLeft, ChevronRight, FileCode, GitCommit, Split } from "lucide-react";

import {
  stepToCommit,
  stepToEarlierCommit,
  stepToLaterCommit,
  viewFileAtCommit,
} from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { endingText, entryLabel, isRetryable } from "../lib/lineHistory.ts";
import { relativeTimeLong } from "../lib/time.ts";
import { effectiveView } from "../lib/diff.ts";
import { occurrenceMarkedHtml } from "../lib/findMarks.ts";
import {
  occurrenceKeyForCell,
  occurrenceKeyForText,
  occurrenceSegmentsForKey,
  RestoreSelection,
} from "../lib/selectionOccurrences.ts";
import { lineHtml, useFileHighlight } from "../lib/useBlobHighlight.ts";
import { useSplitSelectionIsolation } from "../lib/useSplitSelectionIsolation.ts";
import { fetchNextCommit, useCommitDetail, useCommitDiff, useLineHistoryStep } from "../queries.ts";
import { setHideWhitespace, useUi } from "../store.ts";
import { KrakenLoadingLine } from "./KrakenLoader.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./CommitViewer.module.css";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

export interface CommitViewerProps {
  commit: CommitRefPayload;
  panelId?: string;
}

const CommitCodeCell = memo(function CommitCodeCell({
  pane,
  oid,
  path,
  side,
  lineNumber,
  text,
  baseHtml,
  className,
}: {
  pane: string;
  oid: string;
  path: string;
  side: Side;
  lineNumber: number | null;
  text: string;
  baseHtml: string;
  className?: string;
}): ReactNode {
  const occKey = useUi((s) =>
    s.occurrence === null
      ? ""
      : s.occurrence.slotKey !== ""
        ? occurrenceKeyForText(s.occurrence, text)
        : occurrenceKeyForCell(s.occurrence, text, {
            kind: "commit",
            pane,
            oid,
            path,
            side,
            line: lineNumber,
          }),
  );
  const html = occurrenceMarkedHtml(baseHtml, occurrenceSegmentsForKey(text, occKey));
  const innerHtml = useMemo(() => ({ __html: html }), [html]);
  return (
    <>
      <td
        data-code-cell
        className={className}
        data-side={side}
        data-line={lineNumber ?? undefined}
        dangerouslySetInnerHTML={innerHtml}
      />
      {occKey !== "" && lineNumber !== null && (
        <RestoreSelection
          cell={{ kind: "commit", pane, oid, path, side, line: lineNumber }}
          html={html}
        />
      )}
    </>
  );
});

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
  const pane = panelId ?? "main";
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const view = useUi((state) => state.view);
  const wrap = useUi((state) => state.wrap);
  const detailQuery = useCommitDetail(commit.owner, commit.repo, commit.oid, true, commit.parent);
  const [selectedPath, setSelectedPath] = useState<string | null>(
    commit.focus?.path ?? commit.path ?? null,
  );
  const [filterQuery, setFilterQuery] = useState("");
  // Next commit is found when asked: what the last ask said, for this commit.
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
  // A newly focused line selects its file again, whatever was picked since.
  const focusKey = commit.focus ? `${commit.focus.path}\u0000${commit.focus.line}` : null;
  const prevFocusRef = useRef(focusKey);

  if (commit.oid !== prevCommitOidRef.current) {
    prevCommitOidRef.current = commit.oid;
    prevPropPathRef.current = commit.path;
    prevFocusRef.current = focusKey;
    setSelectedPath(commit.focus?.path ?? commit.path ?? null);
  } else if (commit.path !== prevPropPathRef.current || focusKey !== prevFocusRef.current) {
    prevPropPathRef.current = commit.path;
    prevFocusRef.current = focusKey;
    setSelectedPath(commit.focus?.path ?? commit.path ?? null);
  }

  const detail = detailQuery.data;

  useEffect(() => {
    if (detail && detail.files.length > 0) {
      setSelectedPath((current) => {
        if (current !== null && detail.files.some((f) => f.path === current)) {
          return current;
        }
        if (commit.path && detail.files.some((f) => f.path === commit.path)) {
          return commit.path;
        }
        return detail.files[0]!.path;
      });
    }
  }, [detail, commit.path]);

  const handleSelectPath = (path: string): void => {
    setSelectedPath(path);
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

  const diffQuery = useCommitDiff(commit.owner, commit.repo, commit.oid, {
    path: selectedPath ?? undefined,
    ws: hideWhitespace,
    enabled: Boolean(selectedPath),
    ...(commit.parent ? { parent: commit.parent } : {}),
  });

  const currentFile =
    diffQuery.data?.files.find((f: DiffFile) => f.path === selectedPath) ??
    diffQuery.data?.files[0];
  const currentFileGenerated = useMemo(
    () =>
      detail?.files.find((f) => f.path === currentFile?.path || f.path === selectedPath)
        ?.generated ?? false,
    [detail?.files, currentFile?.path, selectedPath],
  );
  const highlightRepo = useMemo(
    () => ({
      owner: commit.owner,
      repo: commit.repo,
      generated: currentFileGenerated,
    }),
    [commit.owner, commit.repo, currentFileGenerated],
  );
  const highlighted = useFileHighlight(
    currentFile ?? null,
    diffQuery.data?.revs ?? null,
    false,
    undefined,
    highlightRepo,
  );

  const splitTableRef = useRef<HTMLTableElement | null>(null);
  // A one-sided file (added or removed in this commit) reads as one column.
  const fileView = currentFile ? effectiveView(view, currentFile) : view;
  useSplitSelectionIsolation(splitTableRef, Boolean(currentFile && fileView === "split"));

  // The focused line: selected file, scrolled to and flashed once its diff is in.
  const focus = commit.focus && commit.focus.path === selectedPath ? commit.focus : null;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [flashing, setFlashing] = useState<number | null>(null);
  const focusShown =
    focus !== null &&
    (currentFile?.hunks.some((hunk) =>
      hunk.lines.some((line) => line.type !== "del" && line.newNumber === focus.line),
    ) ??
      false);
  useEffect(() => {
    if (!focus || !focusShown) return () => {};
    const row = scrollRef.current?.querySelector(`[data-new-line="${focus.line}"]`);
    row?.scrollIntoView({ block: "center" });
    setFlashing(focus.line);
    const timer = setTimeout(() => setFlashing(null), 1600);
    return () => clearTimeout(timer);
    // The table mounts with the commit's details, which can land after the diff.
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once per focused line and diff
  }, [focus?.line, focus?.path, focusShown, view, detail !== undefined]);
  const flashClass = (line: DiffLine | null): string =>
    line && line.type !== "del" && line.newNumber === flashing ? ` ${styles.flash}` : "";
  const parentShort =
    detail?.parent && detail.parents[0] && detail.parent !== detail.parents[0]
      ? detail.parent.slice(0, 7)
      : null;

  const splitHunks = useMemo(() => {
    if (!currentFile) return [];
    return currentFile.hunks.map((hunk) => {
      const pairs: { left: DiffLine | null; right: DiffLine | null }[] = [];
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      const flush = (): void => {
        const count = Math.max(dels.length, adds.length);
        for (let i = 0; i < count; i++) {
          pairs.push({ left: dels[i] ?? null, right: adds[i] ?? null });
        }
        dels.length = 0;
        adds.length = 0;
      };
      for (const line of hunk.lines) {
        if (line.type === "context") {
          flush();
          pairs.push({ left: line, right: line });
        } else if (line.type === "del") {
          dels.push(line);
        } else if (line.type === "add") {
          adds.push(line);
        }
      }
      flush();
      return { hunk, pairs };
    });
  }, [currentFile]);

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

      <div className={styles.mainContent}>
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
            {selectedPath && (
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

        <div className={styles.diffScroll} ref={scrollRef}>
          {focus &&
            hideWhitespace &&
            diffQuery.data !== undefined &&
            (currentFile !== undefined || diffQuery.data.whitespaceOnly) &&
            !focusShown && (
              <div className={styles.notice}>
                Hiding whitespace hides this line's change.{" "}
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={() => {
                    void setHideWhitespace(false);
                  }}
                >
                  Show whitespace
                </button>
              </div>
            )}
          {diffQuery.isPending && (
            <div className={styles.emptyState}>
              <KrakenLoadingLine text="Loading file diff…" />
            </div>
          )}
          {diffQuery.isError && (!isSnapshotChangedError(diffQuery.error) || !diffQuery.data) && (
            <div className={styles.emptyState}>
              {isSnapshotChangedError(diffQuery.error)
                ? SNAPSHOT_CHANGED_NOTICE
                : `Failed to load diff: ${diffQuery.error.message}`}
            </div>
          )}
          {(!diffQuery.isError || isSnapshotChangedError(diffQuery.error)) &&
            currentFile &&
            fileView === "split" && (
              <table
                ref={splitTableRef}
                className={styles.diffTable}
                data-wrap={wrap}
                data-panel-id={pane}
                data-commit={commit.oid}
                data-path={currentFile.path ?? currentFile.displayPath ?? ""}
              >
                {/* Each side gets half: a long line wraps (or scrolls) in its own column. */}
                <colgroup>
                  <col className={styles.linenoCol} />
                  <col />
                  <col className={styles.linenoCol} />
                  <col />
                </colgroup>
                <tbody>
                  {splitHunks.flatMap(({ hunk, pairs }, hIdx) => [
                    <tr key={`hunk-${hIdx}`}>
                      <td colSpan={4} className={styles.hunkHeader}>
                        @@ -{hunk.oldStart} +{hunk.newStart} @@ {hunk.header}
                      </td>
                    </tr>,
                    ...pairs.map((pair, pIdx) => {
                      const leftDel = pair.left?.type === "del";
                      const rightAdd = pair.right?.type === "add";
                      return (
                        <tr
                          key={`pair-${hIdx}-${pIdx}`}
                          data-new-line={pair.right?.newNumber ?? undefined}
                          className={flashClass(pair.right).trim() || undefined}
                        >
                          <td
                            className={`${styles.lineno}${leftDel ? ` ${styles.rowDel}` : ""}`}
                            data-side="LEFT"
                          >
                            {pair.left?.oldNumber ?? ""}
                          </td>
                          {pair.left ? (
                            <CommitCodeCell
                              pane={pane}
                              oid={commit.oid}
                              path={currentFile.path ?? currentFile.displayPath ?? ""}
                              side="LEFT"
                              lineNumber={pair.left.oldNumber}
                              text={pair.left.text}
                              baseHtml={lineHtml(
                                highlighted.left,
                                pair.left.oldNumber,
                                pair.left.text,
                              )}
                              className={`${styles.codeCell}${leftDel ? ` ${styles.rowDel}` : ""}`}
                            />
                          ) : (
                            <td className={styles.codeCell} data-side="LEFT" />
                          )}
                          <td
                            className={`${styles.lineno}${rightAdd ? ` ${styles.rowAdd}` : ""}`}
                            data-side="RIGHT"
                          >
                            {pair.right?.newNumber ?? ""}
                          </td>
                          {pair.right ? (
                            <CommitCodeCell
                              pane={pane}
                              oid={commit.oid}
                              path={currentFile.path ?? currentFile.displayPath ?? ""}
                              side="RIGHT"
                              lineNumber={pair.right.newNumber}
                              text={pair.right.text}
                              baseHtml={lineHtml(
                                highlighted.right,
                                pair.right.newNumber,
                                pair.right.text,
                              )}
                              className={`${styles.codeCell}${rightAdd ? ` ${styles.rowAdd}` : ""}`}
                            />
                          ) : (
                            <td className={styles.codeCell} data-side="RIGHT" />
                          )}
                        </tr>
                      );
                    }),
                  ])}
                </tbody>
              </table>
            )}
          {(!diffQuery.isError || isSnapshotChangedError(diffQuery.error)) &&
            currentFile &&
            fileView !== "split" && (
              <table
                className={styles.diffTable}
                data-wrap={wrap}
                data-panel-id={pane}
                data-commit={commit.oid}
                data-path={currentFile.path ?? currentFile.displayPath ?? ""}
              >
                <colgroup>
                  <col className={styles.linenoCol} />
                  <col className={styles.linenoCol} />
                  <col />
                </colgroup>
                <tbody>
                  {currentFile.hunks.flatMap((hunk, hIdx) => [
                    <tr key={`hunk-${hIdx}`}>
                      <td colSpan={3} className={styles.hunkHeader}>
                        @@ -{hunk.oldStart} +{hunk.newStart} @@ {hunk.header}
                      </td>
                    </tr>,
                    ...hunk.lines.map((line, lIdx) => {
                      const isAdd = line.type === "add";
                      const isDel = line.type === "del";
                      const rowClass = isAdd ? styles.rowAdd : isDel ? styles.rowDel : "";
                      const oldNum = line.oldNumber ?? "";
                      const newNum = line.newNumber ?? "";
                      return (
                        <tr
                          key={`line-${hIdx}-${lIdx}`}
                          className={`${rowClass}${flashClass(line)}`.trim() || undefined}
                          data-new-line={isDel ? undefined : (line.newNumber ?? undefined)}
                        >
                          <td className={styles.lineno}>{oldNum}</td>
                          <td className={styles.lineno}>{newNum}</td>
                          <CommitCodeCell
                            pane={pane}
                            oid={commit.oid}
                            path={currentFile.path ?? currentFile.displayPath ?? ""}
                            side={isDel ? "LEFT" : "RIGHT"}
                            lineNumber={isDel ? line.oldNumber : line.newNumber}
                            text={line.text}
                            baseHtml={
                              isDel
                                ? lineHtml(highlighted.left, line.oldNumber, line.text)
                                : lineHtml(highlighted.right, line.newNumber, line.text)
                            }
                            className={styles.codeCell}
                          />
                        </tr>
                      );
                    }),
                  ])}
                </tbody>
              </table>
            )}
        </div>
      </div>
    </main>
  );
};
