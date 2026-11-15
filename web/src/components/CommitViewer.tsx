import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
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
import { effectiveView, FULL_CONTEXT } from "../lib/diff.ts";
import { cellMarksKey, renderMarkedCellHtml, hasOccurrenceMark } from "../lib/findMarks.ts";
import { COMMIT_MAIN_PANEL_ID, useRegisteredFindSurface } from "../lib/findSources.ts";
import { firstVisibleCellKey, noteSplitStrip, useSurfaceFindReveal } from "../lib/findGeometry.ts";
import { BlobPane } from "./BlobPane.tsx";
import { useDefinitionPeek } from "./DefinitionPeek.tsx";
import { FindBar } from "./FindBar.tsx";
import { RestoreSelection } from "../lib/selectionOccurrences.ts";
import { lineHtml, useFileHighlight } from "../lib/useBlobHighlight.ts";
import { useSplitSelectionIsolation } from "../lib/useSplitSelectionIsolation.ts";
import { fetchNextCommit, useCommitDetail, useCommitDiff, useLineHistoryStep } from "../queries.ts";
import { setCommitActiveSurface, setHideWhitespace, useUi } from "../store.ts";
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
  const marksKey = useUi((s) => {
    if (s.occurrence === null && !s.find[pane]?.open) return "";
    return cellMarksKey(
      s,
      { kind: "commit", pane, oid, path, side, line: lineNumber },
      pane,
      path,
      side,
      lineNumber,
      text,
    );
  });
  const html = renderMarkedCellHtml(baseHtml, text, marksKey);
  const innerHtml = useMemo(() => ({ __html: html }), [html]);
  return (
    <>
      <td data-code-cell className={className} data-side={side} data-line={lineNumber ?? undefined}>
        <div
          className={`code-body ${styles.codeBody}`}
          data-code-body
          dangerouslySetInnerHTML={innerHtml}
        />
      </td>
      {hasOccurrenceMark(marksKey) && lineNumber !== null && (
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
  const pane = panelId ?? COMMIT_MAIN_PANEL_ID;
  const findOpen = useUi((s) => !!s.find[pane]?.open);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const view = useUi((state) => state.view);
  const wrap = useUi((state) => state.wrap);
  const detailQuery = useCommitDetail(commit.owner, commit.repo, commit.oid, true, commit.parent);
  const [selectedPath, setSelectedPath] = useState<string | null>(
    commit.focus?.path ?? commit.path ?? null,
  );
  const [fullContextPath, setFullContextPath] = useState<string | null>(
    commit.focus?.fullContext ? commit.focus.path : null,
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
  }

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
    context:
      fullContextPath !== null && fullContextPath === selectedPath ? FULL_CONTEXT : undefined,
    ws: hideWhitespace,
    enabled: Boolean(selectedPath),
    ...(commit.parent ? { parent: commit.parent } : {}),
  });

  const currentFile =
    diffQuery.data?.files.find((f: DiffFile) => f.path === selectedPath) ??
    diffQuery.data?.files[0];
  const currentFilePath = currentFile
    ? (currentFile.path ?? currentFile.displayPath ?? currentFile.oldPath ?? "")
    : "";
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
  const tableWrapRef = useRef<HTMLDivElement | null>(null);
  const leftScrollbarRef = useRef<HTMLDivElement | null>(null);
  const rightScrollbarRef = useRef<HTMLDivElement | null>(null);
  const leftSpacerRef = useRef<HTMLDivElement | null>(null);
  const rightSpacerRef = useRef<HTMLDivElement | null>(null);
  const tableWidthRef = useRef(800);
  const contentWidthsRef = useRef({ left: 0, right: 0 });
  // A one-sided file (added or removed in this commit) reads as one column.
  const fileView = currentFile ? effectiveView(view, currentFile) : view;
  useSplitSelectionIsolation(splitTableRef, Boolean(currentFile && fileView === "split"));

  const commitGutterPx = 50;
  const paintSplitScrollbars = useCallback(() => {
    const halfWidth =
      commitGutterPx + Math.max(0, (tableWidthRef.current - 2 * commitGutterPx) / 2);
    if (leftScrollbarRef.current) leftScrollbarRef.current.style.width = `${halfWidth}px`;
    if (rightScrollbarRef.current) rightScrollbarRef.current.style.width = `${halfWidth}px`;
    if (leftSpacerRef.current) {
      leftSpacerRef.current.style.width = `${Math.max(
        halfWidth,
        commitGutterPx + contentWidthsRef.current.left + 24,
      )}px`;
    }
    if (rightSpacerRef.current) {
      rightSpacerRef.current.style.width = `${Math.max(
        halfWidth,
        commitGutterPx + contentWidthsRef.current.right + 24,
      )}px`;
    }
  }, []);

  const observeWrapRef = useCallback(
    (node: HTMLDivElement | null) => {
      tableWrapRef.current = node;
      if (!node) return;
      const width = node.clientWidth;
      if (width > 0) tableWidthRef.current = width;
      paintSplitScrollbars();
    },
    [paintSplitScrollbars],
  );

  useEffect(() => {
    const node = tableWrapRef.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    let frame: number | null = null;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w <= 0) return;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        if (Math.abs(tableWidthRef.current - w) < 0.5) return;
        tableWidthRef.current = w;
        paintSplitScrollbars();
      });
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [detail !== undefined, currentFile !== undefined, paintSplitScrollbars]);

  // Measure widest unwrapped lines per side (sampling top 24 by char count, same as DiffPane)
  useLayoutEffect(() => {
    const wrapEl = tableWrapRef.current;
    if (wrapEl) {
      wrapEl.style.removeProperty("--split-scroll-left");
      wrapEl.style.removeProperty("--split-scroll-right");
    }
    if (leftScrollbarRef.current) leftScrollbarRef.current.scrollLeft = 0;
    if (rightScrollbarRef.current) rightScrollbarRef.current.scrollLeft = 0;

    if (!currentFile || fileView !== "split" || wrap || !splitTableRef.current) {
      contentWidthsRef.current = { left: 0, right: 0 };
      return;
    }
    const table = splitTableRef.current;
    const widestOf = (side: Side): number => {
      const nodes = table.querySelectorAll<HTMLElement>(
        `td[data-code-cell][data-side="${side}"] > [data-code-body]`,
      );
      const sampleCap = 24;
      const longest: HTMLElement[] = [];
      let shortestKept = -1;
      for (const el of nodes) {
        const len = el.textContent?.length ?? 0;
        if (longest.length < sampleCap) {
          longest.push(el);
          if (longest.length === sampleCap) {
            longest.sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0));
            shortestKept = longest[sampleCap - 1]?.textContent?.length ?? -1;
          }
          continue;
        }
        if (len <= shortestKept) continue;
        longest[sampleCap - 1] = el;
        longest.sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0));
        shortestKept = longest[sampleCap - 1]?.textContent?.length ?? -1;
      }
      let widest = 0;
      for (const el of longest) {
        if (el.scrollWidth > widest) widest = el.scrollWidth;
      }
      return widest;
    };
    contentWidthsRef.current = { left: widestOf("LEFT"), right: widestOf("RIGHT") };
    paintSplitScrollbars();
  }, [commit.oid, selectedPath, currentFile, fileView, wrap, paintSplitScrollbars]);

  // The focused line: selected file, scrolled to and flashed once its diff is in.
  const focus =
    commit.focus &&
    (commit.focus.path === selectedPath ||
      (currentFile?.oldPath !== null &&
        currentFile?.oldPath !== undefined &&
        commit.focus.path === currentFile.oldPath))
      ? commit.focus
      : null;
  const focusSide: Side = focus?.side ?? "RIGHT";
  const mainContentRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const openBlobId = useUi((s) =>
    s.commitBlobPanelId !== null &&
    s.panels.panels.some((p) => p.id === s.commitBlobPanelId && p.kind === "blob")
      ? s.commitBlobPanelId
      : null,
  );
  const blobFindOpen = useUi((s) => !!(openBlobId && s.find[openBlobId]?.open));
  const diffActive = useUi((s) => s.commitActiveSurface !== "blob" || openBlobId === null);
  const definitionPeek = useDefinitionPeek(mainContentRef, diffActive);
  const findDoc = `commit:${commit.owner}/${commit.repo}@${commit.oid}^${commit.parent ?? ""}:${selectedPath ?? ""}`;
  const surface = useMemo(
    () => ({
      docId: () => findDoc,
      activePath: () => selectedPath,
      anchorKey: () => firstVisibleCellKey(scrollRef.current),
      canSearchWholeFile: () => true,
      readSources: () => ({
        view: fileView,
        files:
          !selectedPath ||
          (diffQuery.data !== undefined && (!currentFile || currentFile.binary)) ||
          (diffQuery.isError && !diffQuery.data)
            ? []
            : [
                {
                  path: selectedPath,
                  eligibility: currentFile ? ("loaded" as const) : ("missing" as const),
                  response: diffQuery.data ?? null,
                  file: currentFile ?? null,
                  hunks: currentFile?.hunks ?? null,
                  whitespace: currentFile?.whitespace,
                },
              ],
      }),
    }),
    [findDoc, selectedPath, fileView, currentFile, diffQuery.data, diffQuery.isError],
  );
  useRegisteredFindSurface(pane, surface);
  useSurfaceFindReveal(pane, scrollRef, findDoc, detail !== undefined);
  const [flashing, setFlashing] = useState<{ side: Side; line: number } | null>(null);
  const focusShown =
    focus !== null &&
    (currentFile?.hunks.some((hunk) =>
      hunk.lines.some((line) =>
        focusSide === "LEFT"
          ? line.type !== "add" && line.oldNumber === focus.line
          : line.type !== "del" && line.newNumber === focus.line,
      ),
    ) ??
      false);
  useEffect(() => {
    if (!focus || !focusShown) return () => {};
    const selector =
      focusSide === "LEFT" ? `[data-old-line="${focus.line}"]` : `[data-new-line="${focus.line}"]`;
    const row = scrollRef.current?.querySelector(selector);
    row?.scrollIntoView({ block: "center" });
    setFlashing({ side: focusSide, line: focus.line });
    const timer = setTimeout(() => setFlashing(null), 1600);
    return () => clearTimeout(timer);
    // The table mounts with the commit's details, which can land after the diff.
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once per focused line and diff
  }, [focus?.line, focus?.path, focus?.seq, focusSide, focusShown, view, detail !== undefined]);
  const flashClass = (left: DiffLine | null, right: DiffLine | null): string => {
    if (!flashing) return "";
    if (
      flashing.side === "LEFT" &&
      left &&
      left.type !== "add" &&
      left.oldNumber === flashing.line
    ) {
      return ` ${styles.flash}`;
    }
    if (
      flashing.side === "RIGHT" &&
      right &&
      right.type !== "del" &&
      right.newNumber === flashing.line
    ) {
      return ` ${styles.flash}`;
    }
    return "";
  };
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

      <div
        ref={mainContentRef}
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

        <div
          className={styles.diffScroll}
          ref={scrollRef}
          data-find-root
          data-panel-id={pane}
          data-find-open={findOpen || undefined}
        >
          <div data-find-document>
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
            {(!diffQuery.isError || isSnapshotChangedError(diffQuery.error)) && currentFile && (
              <div
                ref={observeWrapRef}
                className={styles.tableWrap}
                data-commit-table-wrap
                onWheel={(event) => {
                  if (fileView !== "split" || wrap || Math.abs(event.deltaX) === 0) return;
                  const target = event.target instanceof HTMLElement ? event.target : null;
                  const cell = target?.closest("td[data-side]");
                  const halfWidth =
                    commitGutterPx + Math.max(0, (tableWidthRef.current - 2 * commitGutterPx) / 2);
                  const side =
                    cell?.getAttribute("data-side") ??
                    (event.clientX <
                    (tableWrapRef.current?.getBoundingClientRect().left ?? 0) + halfWidth
                      ? "LEFT"
                      : "RIGHT");
                  if (side === "LEFT" && leftScrollbarRef.current) {
                    leftScrollbarRef.current.scrollLeft += event.deltaX;
                  } else if (side === "RIGHT" && rightScrollbarRef.current) {
                    rightScrollbarRef.current.scrollLeft += event.deltaX;
                  }
                }}
              >
                {fileView === "split" ? (
                  <table
                    ref={splitTableRef}
                    className={styles.diffTable}
                    data-wrap={wrap}
                    data-split="true"
                    data-panel-id={pane}
                    data-owner={commit.owner}
                    data-repo={commit.repo}
                    data-parent={detail.parent ?? ""}
                    data-old-path={currentFile.oldPath ?? undefined}
                    data-commit={commit.oid}
                    data-path={currentFilePath}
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
                              data-old-line={pair.left?.oldNumber ?? undefined}
                              data-new-line={pair.right?.newNumber ?? undefined}
                              className={flashClass(pair.left, pair.right).trim() || undefined}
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
                                  path={currentFilePath}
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
                                  path={currentFilePath}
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
                ) : (
                  <table
                    className={styles.diffTable}
                    data-wrap={wrap}
                    data-panel-id={pane}
                    data-owner={commit.owner}
                    data-repo={commit.repo}
                    data-parent={detail.parent ?? ""}
                    data-old-path={currentFile.oldPath ?? undefined}
                    data-commit={commit.oid}
                    data-path={currentFilePath}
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
                              className={
                                `${rowClass}${flashClass(isAdd ? null : line, isDel ? null : line)}`.trim() ||
                                undefined
                              }
                              data-old-line={isAdd ? undefined : (line.oldNumber ?? undefined)}
                              data-new-line={isDel ? undefined : (line.newNumber ?? undefined)}
                            >
                              <td className={styles.lineno}>{oldNum}</td>
                              <td className={styles.lineno}>{newNum}</td>
                              <CommitCodeCell
                                pane={pane}
                                oid={commit.oid}
                                path={currentFilePath}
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
                {fileView === "split" && !wrap && (
                  <div
                    data-split-strip
                    ref={noteSplitStrip}
                    className="split-scrollbars"
                    data-testid="split-scrollbars"
                  >
                    <div
                      className="split-scrollbar left"
                      data-testid="split-scrollbar-left"
                      data-split-scrollbar="left"
                      ref={leftScrollbarRef}
                      onScroll={(e) => {
                        tableWrapRef.current?.style.setProperty(
                          "--split-scroll-left",
                          `${e.currentTarget.scrollLeft}px`,
                        );
                      }}
                    >
                      <div ref={leftSpacerRef} style={{ height: 1 }} />
                    </div>
                    <div
                      className="split-scrollbar right"
                      data-testid="split-scrollbar-right"
                      data-split-scrollbar="right"
                      ref={rightScrollbarRef}
                      onScroll={(e) => {
                        tableWrapRef.current?.style.setProperty(
                          "--split-scroll-right",
                          `${e.currentTarget.scrollLeft}px`,
                        );
                      }}
                    >
                      <div ref={rightSpacerRef} style={{ height: 1 }} />
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        {findOpen && <FindBar panelId={pane} />}
        {definitionPeek}
      </div>
      {openBlobId && (
        <aside className={styles.blobSplit} data-panel-id={openBlobId}>
          <BlobPane panelId={openBlobId} />
          {blobFindOpen && <FindBar panelId={openBlobId} />}
        </aside>
      )}
    </main>
  );
};
