import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CommitRefPayload, DiffFile, DiffLine } from "@purr/api-types";
import { ArrowUpDown, FileCode, GitCommit, Split } from "lucide-react";

import { viewFileAtCommit } from "../actions.ts";
import { highlight, languageFor } from "../highlight.ts";
import { relativeTimeLong } from "../lib/time.ts";
import { useSplitSelectionIsolation } from "../lib/useSplitSelectionIsolation.ts";
import { useCommitDetail, useCommitDiff } from "../queries.ts";
import { useUi } from "../store.ts";
import { KrakenLoadingLine } from "./KrakenLoader.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./CommitViewer.module.css";

export interface CommitViewerProps {
  commit: CommitRefPayload;
}

export const CommitViewer = ({ commit }: CommitViewerProps): ReactNode => {
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const view = useUi((state) => state.view);
  const detailQuery = useCommitDetail(commit.owner, commit.repo, commit.oid);
  const [selectedPath, setSelectedPath] = useState<string | null>(commit.path ?? null);
  const [filterQuery, setFilterQuery] = useState("");
  const [sortBy, setSortBy] = useState<"path" | "churn">("path");

  const prevCommitOidRef = useRef(commit.oid);
  const prevPropPathRef = useRef(commit.path);

  if (commit.oid !== prevCommitOidRef.current) {
    prevCommitOidRef.current = commit.oid;
    prevPropPathRef.current = commit.path;
    setSelectedPath(commit.path ?? null);
  } else if (commit.path !== prevPropPathRef.current) {
    prevPropPathRef.current = commit.path;
    setSelectedPath(commit.path ?? null);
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
  });

  const currentFile =
    diffQuery.data?.files.find((f: DiffFile) => f.path === selectedPath) ??
    diffQuery.data?.files[0];
  const language = selectedPath ? languageFor(selectedPath) : null;

  const splitTableRef = useRef<HTMLTableElement | null>(null);
  useSplitSelectionIsolation(splitTableRef, Boolean(currentFile && view === "split"));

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

  if (detailQuery.isError) {
    return (
      <div className={styles.emptyState}>
        Failed to load commit {commit.oid.slice(0, 7)}: {detailQuery.error.message}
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
            <ArrowUpDown size={12} style={{ display: "inline", verticalAlign: "middle" }} />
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
              <GitCommit
                size={12}
                style={{ display: "inline", verticalAlign: "middle", marginRight: 4 }}
              />
              {detail.short}
            </span>
            <span>{detail.author}</span>
            <span>{relativeTimeLong(detail.authorTime)}</span>
            {selectedPath && (
              <Tooltip content="Open this historical file in a split panel">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => viewFileAtCommit(selectedPath, detail.oid)}
                  style={{ marginLeft: "auto" }}
                >
                  <Split size={14} />
                  <span>View file at commit</span>
                </button>
              </Tooltip>
            )}
          </div>
        </div>

        <div className={styles.diffScroll}>
          {diffQuery.isPending && (
            <div className={styles.emptyState}>
              <KrakenLoadingLine text="Loading file diff…" />
            </div>
          )}
          {diffQuery.isError && (
            <div className={styles.emptyState}>Failed to load diff: {diffQuery.error.message}</div>
          )}
          {currentFile && view === "split" && (
            <table ref={splitTableRef} className={styles.diffTable}>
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
                      <tr key={`pair-${hIdx}-${pIdx}`}>
                        <td
                          className={`${styles.lineno}${leftDel ? ` ${styles.rowDel}` : ""}`}
                          data-side="LEFT"
                        >
                          {pair.left?.oldNumber ?? ""}
                        </td>
                        <td
                          className={`${styles.codeCell}${leftDel ? ` ${styles.rowDel}` : ""}`}
                          data-side="LEFT"
                          dangerouslySetInnerHTML={{
                            __html: pair.left ? highlight(pair.left.text, language) : "",
                          }}
                        />
                        <td
                          className={`${styles.lineno}${rightAdd ? ` ${styles.rowAdd}` : ""}`}
                          data-side="RIGHT"
                        >
                          {pair.right?.newNumber ?? ""}
                        </td>
                        <td
                          className={`${styles.codeCell}${rightAdd ? ` ${styles.rowAdd}` : ""}`}
                          data-side="RIGHT"
                          dangerouslySetInnerHTML={{
                            __html: pair.right ? highlight(pair.right.text, language) : "",
                          }}
                        />
                      </tr>
                    );
                  }),
                ])}
              </tbody>
            </table>
          )}
          {currentFile && view !== "split" && (
            <table className={styles.diffTable}>
              <tbody>
                {currentFile.hunks.map((hunk, hIdx) => (
                  <tr key={`hunk-${hIdx}`}>
                    <td colSpan={3} className={styles.hunkHeader}>
                      @@ -{hunk.oldStart} +{hunk.newStart} @@ {hunk.header}
                    </td>
                  </tr>
                ))}
                {currentFile.hunks.flatMap((hunk, hIdx) =>
                  hunk.lines.map((line, lIdx) => {
                    const isAdd = line.type === "add";
                    const isDel = line.type === "del";
                    const rowClass = isAdd ? styles.rowAdd : isDel ? styles.rowDel : "";
                    const oldNum = line.oldNumber ?? "";
                    const newNum = line.newNumber ?? "";
                    return (
                      <tr key={`line-${hIdx}-${lIdx}`} className={rowClass}>
                        <td className={styles.lineno}>{oldNum}</td>
                        <td className={styles.lineno}>{newNum}</td>
                        <td
                          className={styles.codeCell}
                          dangerouslySetInnerHTML={{
                            __html: highlight(line.text, language),
                          }}
                        />
                      </tr>
                    );
                  }),
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </main>
  );
};
