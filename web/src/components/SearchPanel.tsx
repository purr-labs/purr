import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { X } from "lucide-react";
import type { FileView, SearchMode, SearchResponse, SearchResult } from "@purr/api-types";
import { escapeHtml, escapeHtmlWithSwatches, languageFor } from "@purr/highlight";
import { queryProblem, type QueryProblem } from "@purr/search-query";

import { jumpToSearchResult } from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { fileInScope, filesInScope } from "../lib/files.ts";
import { markRanges } from "../lib/markRanges.ts";
import { sanitizeHtml } from "../lib/sanitizeHtml.ts";
import { scopeCrumbLabel } from "../lib/scope.ts";
import {
  axesLabel,
  LINE_LABELS,
  MODES,
  pathMenuEntries,
  queryProblemText,
  revisionMenuEntries,
  searchStatus,
  noMatchesText,
  summaryText,
  viewSearchPath,
  type SearchStatus,
} from "../lib/searchSheet.ts";
import { buildTree } from "../lib/tree.ts";
import { COMMIT_MAIN_PANEL_ID, getFindSurface } from "../lib/findSources.ts";
import { useBlobHighlight, type HighlightRepoRef } from "../lib/useBlobHighlight.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { useCommitDetail, useSearch, useSession } from "../queries.ts";
import { prTabKey, SEARCH_MAX_CTX, setSearchCtx, setSearchMode, useUi } from "../store.ts";
import { css, sva } from "styled-system/css";
import { Button, Kbd, Segmented, Sheet, SheetKeys, Text } from "@/ui";
import { formatChord, matchesShortcut, shortcutText } from "../lib/shortcuts.ts";
import { CommitIcon, FileIcon, FolderIcon } from "./icons.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { SearchCrumbMenu } from "./SearchCrumbMenu.tsx";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

const searchPanelClass = css({
  display: "flex",
  flexDirection: "column",
  paddingBlock: "5",
  paddingInline: "5.5",
  minHeight: "[0]",
  overflowX: "hidden",
  overflowY: "hidden",
});

const searchHeaderClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  paddingBlockEnd: "4",
});

const searchInputRowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  paddingBlockEnd: "4",
});

const searchInputClass = css({
  flex: "[1]",
  width: "full",
  font: "[inherit]",
  background: "bg",
  color: "text",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "control",
  paddingBlock: "3",
  paddingInline: "4",
});

const searchLinesClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  paddingBlockEnd: "3",
});

const searchCtxClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  fontSize: "caption",
  color: "text.muted",
});

const searchCtxInputClass = css({
  width: "[56px]",
  font: "[inherit]",
  background: "bg",
  color: "text",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "control",
  paddingBlock: "1",
  paddingInline: "3",
});

const searchCrumbsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
  paddingBlockEnd: "4",
  fontSize: "caption",
});

const crumbSepClass = css({
  color: "text.muted",
  userSelect: "none",
  fontSize: "caption",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
});

const clearPathBtnClass = css({
  position: "relative",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "2",
  paddingBlock: "0",
  paddingInline: "2",
  borderRadius: "sm",
  height: "[20px]",
  whiteSpace: "nowrap",
  maxWidth: "[280px]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  border: "none",
  background: "transparent",
  color: "text.muted",
  font: "[inherit]",
  fontSize: "caption",
  cursor: "pointer",
  "&:hover": {
    background: "control.bg",
    color: "text",
  },
});

const clearPathIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
  // oxlint-disable-next-line @pandacss/prefer-token -- 0.3em icon gap preserves .mark-icon geometry
  paddingInlineEnd: "[0.3em]",
});

const searchEmptyClass = css({
  display: "grid",
  placeItems: "center",
  height: "full",
  color: "text.muted",
});

const searchWidenClass = css({
  display: "flex",
  justifyContent: "center",
  gap: "3",
  paddingBlockStart: "4",
});

const searchSummaryClass = css({
  fontSize: "caption",
  color: "text.muted",
  paddingBlockEnd: "3",
});

const searchResultsClass = css({
  flex: "[1]",
  overflowY: "auto",
  display: "flex",
  flexDirection: "column",
  gap: "4.5",
});

const searchSectionLabelClass = css({
  fontSize: "small",
  fontWeight: "semibold",
  color: "text.muted",
  paddingBlockStart: "2",
});

const searchGroupClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
});

const searchGroupPathClass = css({
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  paddingBlockEnd: "1",
  wordBreak: "break-all",
});

const footerKeyClass = css({
  paddingInlineStart: "2",
});

export const searchResultRecipe = sva({
  slots: ["row", "line", "sign", "text"],
  base: {
    row: {
      display: "flex",
      alignItems: "stretch",
      gap: "0",
      width: "full",
      textAlign: "left",
      background: "transparent",
      border: "none",
      borderRadius: "control",
      padding: "0",
      color: "text",
      cursor: "pointer",
      fontFamily: "mono",
      fontSize: "caption",
      lineHeight: "[18px]",
      overflow: "hidden",
      transition: "[none]",
      "&:hover": {
        background: "bg.sunken",
      },
    },
    line: {
      color: "text.muted",
      flexShrink: "[0]",
      minWidth: "[3em]",
      paddingBlock: "1",
      paddingInlineStart: "3",
      paddingInlineEnd: "2",
      textAlign: "right",
      fontVariantNumeric: "tabular-nums",
      userSelect: "none",
    },
    sign: {
      color: "text.muted",
      flexShrink: "[0]",
      width: "[1.25em]",
      paddingBlock: "1",
      paddingInlineStart: "0",
      paddingInlineEnd: "1",
      textAlign: "center",
      userSelect: "none",
    },
    text: {
      flex: "[1]",
      minWidth: "[0]",
      paddingBlock: "1",
      paddingInline: "3",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      "& mark": {
        background: "[color-mix(in srgb, {colors.yellow} 45%, transparent)]",
        color: "inherit",
        borderRadius: "2xs",
      },
      "& .hl-section, & .hl-strong, & .hl-emphasis": {
        fontWeight: "normal",
        fontStyle: "normal",
      },
    },
  },
  variants: {
    kind: {
      add: {
        row: {
          background: "add.bg",
          "&:hover": {
            background: "[color-mix(in srgb, {colors.add.bg} 88%, {colors.text})]",
          },
        },
        line: {
          background: "add.gutter",
        },
        sign: {
          background: "add.gutter",
        },
      },
      del: {
        row: {
          background: "del.bg",
          "&:hover": {
            background: "[color-mix(in srgb, {colors.del.bg} 88%, {colors.text})]",
          },
        },
        line: {
          background: "del.gutter",
        },
        sign: {
          background: "del.gutter",
        },
      },
      context: {
        row: {
          background: "transparent",
        },
      },
      repo: {
        row: {
          background: "transparent",
        },
      },
    },
    active: {
      true: {
        row: {
          background: "bg.sunken",
          boxShadow: "[inset 0 0 0 1px {colors.accent}]",
        },
      },
      false: {},
    },
  },
  compoundVariants: [
    {
      kind: "add",
      active: true,
      css: {
        row: {
          background: "[color-mix(in srgb, {colors.add.bg} 88%, {colors.text})]",
        },
      },
    },
    {
      kind: "del",
      active: true,
      css: {
        row: {
          background: "[color-mix(in srgb, {colors.del.bg} 88%, {colors.text})]",
        },
      },
    },
  ],
  defaultVariants: {
    kind: "repo",
    active: false,
  },
});

/** How long after the last keystroke a search actually fires. */
const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_GROUP_OVERSCAN = "200px 0px";
const BACKGROUND_HIGHLIGHT = { priority: "background" } as const;

const isLeftResult = (result: SearchResult): boolean =>
  result.kind === "del" || result.side === "LEFT";

/** How a result row reads: a whole-tree match on a line the diff adds reads as added. */
const rowKind = (result: SearchResult): SearchResult["kind"] =>
  result.kind === "repo" && result.added ? "add" : result.kind;

const resultSign = (kind: SearchResult["kind"]): string =>
  kind === "add" ? "+" : kind === "del" ? "−" : "";

/**
 * One search result line's sanitized HTML: server syntax highlighting when
 * loaded (else escaped plain text), with `[matchStart, matchEnd)` wrapped in
 * `<mark>` via `markRanges`.
 */
export const resultLineHtml = (
  lines: readonly string[] | null,
  result: Pick<SearchResult, "line" | "text" | "matchStart" | "matchEnd">,
  path?: string | null,
): string => {
  const serverLine = result.line >= 1 ? lines?.[result.line - 1] : undefined;
  const baseHtml =
    serverLine !== undefined
      ? sanitizeHtml(serverLine)
      : path && languageFor(path) !== null
        ? escapeHtml(result.text)
        : escapeHtmlWithSwatches(result.text);
  const markedHtml =
    result.matchStart !== undefined &&
    result.matchEnd !== undefined &&
    result.matchStart >= 0 &&
    result.matchStart < result.matchEnd
      ? markRanges(baseHtml, [{ start: result.matchStart, end: result.matchEnd }], "")
      : baseHtml;
  return sanitizeHtml(markedHtml);
};

interface Group {
  path: string;
  results: SearchResult[];
}

/** Groups results by file, preserving each file's first-seen order (the server's own order). */
const groupByPath = (results: readonly SearchResult[]): Group[] => {
  const order: string[] = [];
  const byPath = new Map<string, SearchResult[]>();
  for (const result of results) {
    let bucket = byPath.get(result.path);
    if (!bucket) {
      bucket = [];
      byPath.set(result.path, bucket);
      order.push(result.path);
    }
    bucket.push(result);
  }
  return order.map((path) => ({ path, results: byPath.get(path) ?? [] }));
};

const ctxOnChange = (event: ChangeEvent<HTMLInputElement>): void => {
  const next = Number(event.target.value);
  if (Number.isInteger(next) && next >= 0 && next <= SEARCH_MAX_CTX) setSearchCtx(next);
};

interface SearchStatusLineProps {
  status: SearchStatus;
  problem?: QueryProblem | null;
  error?: unknown;
  hasResults?: boolean;
  axes: string;
  summary: string;
  /** The search ran out of time: what it shows is only what it found before. */
  timedOut?: boolean;
  canWidenScope: boolean;
  canWidenPath: boolean;
  onWidenScope: () => void;
  onWidenPath: () => void;
}

// oxlint-disable-next-line typescript/consistent-return
export const SearchStatusLine = ({
  status,
  problem = null,
  error,
  hasResults = false,
  axes,
  summary,
  timedOut = false,
  canWidenScope,
  canWidenPath,
  onWidenScope,
  onWidenPath,
}: SearchStatusLineProps): ReactNode => {
  switch (status) {
    case "idle":
      return <div className={searchEmptyClass}>Type to search.</div>;
    case "unsearchable": {
      if (problem === null) return null;
      const text = queryProblemText(problem, "Search");
      return (
        <div className={searchEmptyClass}>
          {text.sentence}
          {text.hint && <div>{text.hint}</div>}
        </div>
      );
    }
    case "searching":
      return <LoadingLine text="Searching…" className={searchEmptyClass} />;
    case "failed":
      if (isSnapshotChangedError(error) && hasResults) {
        return <div className={searchSummaryClass}>{summary}</div>;
      }
      return (
        <div className={searchEmptyClass}>
          {isSnapshotChangedError(error) ? SNAPSHOT_CHANGED_NOTICE : "Search failed"}
        </div>
      );
    case "empty":
      return (
        <>
          <div className={searchEmptyClass}>{noMatchesText(axes, timedOut)}</div>
          {(canWidenScope || canWidenPath) && (
            <div className={searchWidenClass}>
              {canWidenScope && (
                <Button variant="ghost" onClick={onWidenScope}>
                  Search all changes
                </Button>
              )}
              {canWidenPath && (
                <Button variant="ghost" onClick={onWidenPath}>
                  Search all files
                </Button>
              )}
            </div>
          )}
        </>
      );
    case "results":
      return <div className={searchSummaryClass}>{summary}</div>;
  }
};

interface SearchGroupProps {
  group: Group;
  revs: SearchResponse["revs"] | null;
  /** The searched view's file at a path: the PR scope's, or the commit's. */
  fileOf: (path: string) => FileView | null;
  /** The repository to highlight in when it is not the PR's (a commit tab). */
  repoRef: HighlightRepoRef | undefined;
  resultsRef: RefObject<HTMLDivElement | null>;
  placeholder: boolean;
  actionable: boolean;
  activeIndex: number;
  indexOfResult: ReadonlyMap<SearchResult, number>;
  onActivate: (index: number) => void;
  onOpen: (result: SearchResult, options?: { split?: boolean }) => void;
}

const SearchGroup = ({
  group,
  revs,
  fileOf,
  repoRef,
  resultsRef,
  placeholder,
  actionable,
  activeIndex,
  indexOfResult,
  onActivate,
  onOpen,
}: SearchGroupProps): ReactNode => {
  const groupRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState<boolean>(
    () => typeof IntersectionObserver === "undefined",
  );

  useEffect(() => {
    const element = groupRef.current;
    if (!element || typeof IntersectionObserver === "undefined") return undefined;
    let active = true;
    const io = new IntersectionObserver(
      (entries) => {
        if (!active) return;
        for (const entry of entries) {
          if (entry.target === element) {
            setVisible(entry.isIntersecting);
          }
        }
      },
      { root: resultsRef.current, rootMargin: SEARCH_GROUP_OVERSCAN },
    );
    io.observe(element);
    return () => {
      active = false;
      io.disconnect();
    };
  }, [resultsRef]);

  const delResult = useMemo(() => group.results.find(isLeftResult), [group.results]);
  const rightResult = useMemo(
    () => group.results.find((result) => !isLeftResult(result)),
    [group.results],
  );
  const scopeFile = useMemo(() => fileOf(group.path), [fileOf, group.path]);
  const generated = Boolean(scopeFile?.generated);
  const leftPath = delResult ? (delResult.oldPath ?? (scopeFile?.oldPath || group.path)) : null;
  const leftBlob = delResult?.blob ?? "";
  const rightBlob = rightResult?.blob ?? "";

  const leftSide = useMemo(
    () =>
      visible &&
      !placeholder &&
      delResult !== undefined &&
      leftBlob !== "" &&
      leftPath !== null &&
      revs !== null &&
      revs.left !== "" &&
      !generated &&
      languageFor(leftPath) !== null
        ? { blob: leftBlob, rev: revs.left, path: leftPath }
        : null,
    [visible, placeholder, delResult, leftBlob, leftPath, revs, generated],
  );
  const rightSide = useMemo(
    () =>
      visible &&
      !placeholder &&
      rightResult !== undefined &&
      rightBlob !== "" &&
      revs !== null &&
      revs.right !== "" &&
      !generated &&
      languageFor(group.path) !== null
        ? { blob: rightBlob, rev: revs.right, path: group.path }
        : null,
    [visible, placeholder, rightResult, rightBlob, revs, group.path, generated],
  );

  const leftLines = useBlobHighlight(leftSide, repoRef, BACKGROUND_HIGHLIGHT);
  const rightLines = useBlobHighlight(rightSide, repoRef, BACKGROUND_HIGHLIGHT);

  const rowHtmls = useMemo(
    () =>
      group.results.map((result) => ({
        __html: resultLineHtml(
          isLeftResult(result) ? leftLines : rightLines,
          result,
          isLeftResult(result) ? leftPath : group.path,
        ),
      })),
    [group.results, leftLines, rightLines, leftPath, group.path],
  );

  return (
    <div ref={groupRef} data-group-path={group.path} className={searchGroupClass}>
      <div className={searchGroupPathClass}>{group.path}</div>
      {group.results.map((result, rowIdx) => {
        const index = indexOfResult.get(result) ?? 0;
        const kind = rowKind(result);
        const sign = resultSign(kind);
        const rowClasses = searchResultRecipe({ kind, active: index === activeIndex });
        return (
          <Tooltip key={index} layer="popover" content="Jump to this line">
            <button
              type="button"
              disabled={!actionable}
              data-kind={kind}
              data-active={index === activeIndex ? "" : undefined}
              className={rowClasses.row}
              onFocus={() => onActivate(index)}
              onClick={(event) => onOpen(result, { split: event.metaKey || event.ctrlKey })}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  onOpen(result, { split: event.metaKey || event.ctrlKey });
                }
              }}
            >
              <span className={rowClasses.line}>{result.line}</span>
              <span className={rowClasses.sign} aria-hidden="true">
                {sign}
              </span>
              <span
                data-search-result-text=""
                className={rowClasses.text}
                dangerouslySetInnerHTML={rowHtmls[rowIdx]}
              />
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
};

/**
 * The diff-search sheet (s): searches the scope and path the view shows,
 * which can be widened or narrowed from the crumbs. Opening a result switches
 * the view to the searched scope. A failed refresh disables the earlier
 * results. Drops from the toolbar as a Base UI Dialog sheet.
 *
 * In a commit tab it searches that commit (its diff, and the tree at it):
 * the revision is the commit, the folders are the ones it changes, and a
 * result opens in the commit's diff or as the file at the commit.
 */
export const SearchPanel = (): ReactNode => {
  const open = useUi((state) => state.searchPanelOpen);
  const mode = useUi((state) => state.searchMode);
  const ctx = useUi((state) => state.searchCtx);
  const prefill = useUi((state) => state.searchPrefill);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const debouncedQuery = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);
  const session = useSession().data;
  const viewScope = useUi((state) => state.scope);
  const viewPath = useUi((state) => state.path);
  const viewDir = useUi((state) => state.dir);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  // What the picks below belong to: the commit tab's view, else the PR.
  const targetKey = activeCommit
    ? `commit:${activeCommit.owner}/${activeCommit.repo}@${activeCommit.oid}^${activeCommit.parent ?? ""}`
    : pr
      ? prTabKey(pr)
      : null;
  const commitDetail = useCommitDetail(
    activeCommit?.owner ?? "",
    activeCommit?.repo ?? "",
    activeCommit?.oid ?? null,
    open,
    activeCommit?.parent ?? "first",
  ).data;
  const [prevPrefill, setPrevPrefill] = useState<typeof prefill>(null);
  // The revision and path being searched, and the PR or commit tab they were
  // picked on. They outlive a close: reopening searches what was picked last,
  // wherever the view has gone since. They are taken from the view on the
  // first open in a PR or commit (null here, or another target's picks) and
  // on a prefill, which comes from the view's own find bar. Settled during
  // render, not in an effect: an effect would first fire one search with the
  // stale picks (useSearch runs below, before the closed gate).
  const [savedPicks, setPicks] = useState<{
    target: string | null;
    scope: string;
    path: string | null;
  } | null>(null);
  const viewDefaultPath = activeCommit
    ? (getFindSurface(COMMIT_MAIN_PANEL_ID)?.activePath() ?? activeCommit.path ?? null)
    : viewSearchPath(viewPath, viewDir);
  let picks = savedPicks?.target === targetKey ? savedPicks : null;
  if (prefill === null && prevPrefill !== null) setPrevPrefill(null);
  if (open && prefill !== null && prefill !== prevPrefill) {
    setPrevPrefill(prefill);
    setQuery(prefill.query);
    picks = { target: targetKey, scope: viewScope, path: prefill.path };
    setPicks(picks);
  } else if (open && picks === null) {
    picks = { target: targetKey, scope: viewScope, path: viewDefaultPath };
    setPicks(picks);
  }
  const currentScope = picks?.scope ?? viewScope;
  const currentPath = picks ? picks.path : viewDefaultPath;
  const setSearchScope = (scope: string): void =>
    setPicks({ target: targetKey, scope, path: currentPath });
  const setSearchPath = (path: string | null): void =>
    setPicks({ target: targetKey, scope: currentScope, path });

  useEffect(() => {
    if (open && prefill) useUi.setState({ searchPrefill: null });
  }, [open, prefill]);

  // A query that can't run is never sent; the status line says why.
  const problem = debouncedQuery ? queryProblem(debouncedQuery) : null;
  const search = useSearch(
    { q: debouncedQuery, mode, ctx, scope: currentScope, path: currentPath, hideWhitespace },
    open && problem === null,
  );
  const results = problem ? [] : (search.data?.results ?? []);
  const revs = search.data?.revs ?? null;
  const isRepoGrouped = useMemo(
    () => mode === "repo" && results.some((r) => r.inDiff !== undefined),
    [mode, results],
  );
  const changedGroups = useMemo(
    () => (isRepoGrouped ? groupByPath(results.filter((r) => r.inDiff === true)) : []),
    [isRepoGrouped, results],
  );
  const unchangedGroups = useMemo(
    () => (isRepoGrouped ? groupByPath(results.filter((r) => r.inDiff !== true)) : []),
    [isRepoGrouped, results],
  );
  const groups = useMemo(
    () => (isRepoGrouped ? [...changedGroups, ...unchangedGroups] : groupByPath(results)),
    [isRepoGrouped, changedGroups, unchangedGroups, results],
  );
  const sections = useMemo(
    () =>
      isRepoGrouped
        ? [
            ...(changedGroups.length > 0
              ? [
                  {
                    key: "changed",
                    label: `Changed in this scope · ${changedGroups.length} ${changedGroups.length === 1 ? "file" : "files"}`,
                    groups: changedGroups,
                  },
                ]
              : []),
            ...(unchangedGroups.length > 0
              ? [
                  {
                    key: "unchanged",
                    label: `Not in this scope · ${unchangedGroups.length} ${unchangedGroups.length === 1 ? "file" : "files"}`,
                    groups: unchangedGroups,
                  },
                ]
              : []),
          ]
        : [{ key: "all", label: null, groups }],
    [isRepoGrouped, changedGroups, unchangedGroups, groups],
  );
  const orderedResults = useMemo(
    () => (isRepoGrouped ? groups.flatMap((g) => g.results) : results),
    [isRepoGrouped, groups, results],
  );
  const indexOfResult = useMemo(
    () => new Map(orderedResults.map((r, i) => [r, i])),
    [orderedResults],
  );
  const resultsRef = useRef<HTMLDivElement | null>(null);
  // Groups remount (invisible, observing afresh) when the response changes.
  // The key is the response's content, so a refetch that returns the same
  // results keeps the groups, their focus and their highlighting.
  const resultSetKey = useMemo(() => JSON.stringify(search.data ?? null), [search.data]);

  const commitFiles = activeCommit ? (commitDetail?.files ?? null) : null;
  const tree = useMemo(
    () =>
      activeCommit
        ? buildTree(commitFiles ?? [])
        : session
          ? buildTree(filesInScope(session, viewScope))
          : [],
    [activeCommit, commitFiles, session, viewScope],
  );
  const fileOf = useCallback(
    (path: string): FileView | null =>
      activeCommit
        ? (commitFiles?.find((file) => file.path === path) ?? null)
        : session
          ? fileInScope(session, currentScope, path)
          : null,
    [activeCommit, commitFiles, session, currentScope],
  );
  const commitOwner = activeCommit?.owner;
  const commitRepo = activeCommit?.repo;
  const repoRef = useMemo(
    () =>
      commitOwner !== undefined && commitRepo !== undefined
        ? { owner: commitOwner, repo: commitRepo }
        : undefined,
    [commitOwner, commitRepo],
  );

  const revisionLabel = activeCommit
    ? `@${activeCommit.oid.slice(0, 7)}`
    : session
      ? scopeCrumbLabel(session, currentScope)
      : currentScope;
  const revisionItems = activeCommit
    ? [{ key: activeCommit.oid, label: revisionLabel, checked: true }]
    : revisionMenuEntries(session, viewScope).map((scope) => ({
        key: scope,
        label: session ? scopeCrumbLabel(session, scope) : scope,
        checked: scope === currentScope,
      }));
  const axes = axesLabel(mode, ctx, revisionLabel, currentPath);
  const canWidenScope = activeCommit === null && currentScope !== "head";
  const canWidenPath = currentPath !== null;
  const timedOut = search.data?.timedOut === true;
  const summary = summaryText(results.length, search.data?.total ?? results.length, axes, timedOut);

  const status = searchStatus({
    query: debouncedQuery,
    unsearchable: problem !== null,
    isError: search.isError,
    isPending: search.isPending,
    stale: search.isPlaceholderData,
    resultCount: results.length,
  });
  const actionable = status === "results";

  // A fresh result set (new query, mode, or ctx) always starts the keyboard
  // cursor back at the top.
  useEffect(() => setActiveIndex(0), [search.data]);

  const openResult = (result: SearchResult, options?: { split?: boolean }): void => {
    if (!actionable) return;
    jumpToSearchResult(result, {
      scope: currentScope,
      revs: search.data!.revs,
      split: options?.split,
    });
  };

  const onQueryKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => Math.min(index + 1, Math.max(orderedResults.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
    } else if (matchesShortcut(event, "search.openResultSplit")) {
      event.preventDefault();
      event.stopPropagation();
      const result = orderedResults[activeIndex];
      if (result) openResult(result, { split: true });
    } else if (matchesShortcut(event, "search.openResult")) {
      event.preventDefault();
      event.stopPropagation();
      const result = orderedResults[activeIndex];
      if (result) openResult(result, { split: false });
    }
  };

  const onPanelKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (matchesShortcut(event, "search.openResultSplit")) {
      event.preventDefault();
      event.stopPropagation();
      const result = orderedResults[activeIndex];
      if (result) openResult(result, { split: true });
    }
  };

  if (!open) return null;

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) useUi.setState({ searchPanelOpen: false });
      }}
      variant="drop"
      trap="manual"
      restoreFocus={false}
      aria-label="Search"
      className={searchPanelClass}
      onKeyDown={onPanelKeyDown}
    >
      <header className={searchHeaderClass}>
        <Text as="div" role="heading" aria-level={3} size="body" weight="semibold">
          Search
        </Text>
        <Button
          variant="ghost"
          aria-label="Close search"
          onClick={() => useUi.setState({ searchPanelOpen: false })}
        >
          <X size={16} aria-hidden="true" />
        </Button>
      </header>
      <div className={searchInputRowClass}>
        <input
          {...NO_AUTOCORRECT}
          className={searchInputClass}
          type="search"
          placeholder="Search…"
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onQueryKeyDown}
        />
        {/* NOT the input itself: `autoFocus` + focus-opens-instantly would
            pop this up the moment the panel opens and never let go — its own
            capture-phase Escape (dismissing the tooltip) would eat the FIRST
            Escape that was supposed to close the whole panel, so closing it
            took two presses. A separate "?" affordance keeps the hint one
            hover/focus away without hijacking the input's own focus state. */}
        <Tooltip
          layer="popover"
          content="Case-insensitive substring by default. Wrap in /regex/ for a case-sensitive JavaScript regex, /regex/i for case-insensitive — the same in every mode."
        >
          <Button
            variant="ghost"
            size="xs"
            shape="pill"
            tabIndex={0}
            aria-label="Search syntax help"
          >
            ?
          </Button>
        </Tooltip>
      </div>
      <div className={searchLinesClass}>
        <Segmented<SearchMode>
          size="mini"
          aria-label="Search lines"
          value={mode}
          onValueChange={setSearchMode}
          options={MODES.map((value) => ({ value, label: LINE_LABELS[value] }))}
        />
        {mode === "context" && (
          <label className={searchCtxClass}>
            ±
            <input
              type="number"
              min={0}
              max={SEARCH_MAX_CTX}
              value={ctx}
              onChange={ctxOnChange}
              className={searchCtxInputClass}
            />
            lines
          </label>
        )}
      </div>
      <div className={searchCrumbsClass}>
        <SearchCrumbMenu
          ariaLabel={`Search revision: ${revisionLabel}`}
          icon={<CommitIcon />}
          text={revisionLabel}
          wide
          heading="Search in"
          hint="Opening a result switches the view to it."
          items={revisionItems}
          onChoose={(key) => {
            if (activeCommit === null) setSearchScope(key);
          }}
        />
        <span className={crumbSepClass}>/</span>
        <SearchCrumbMenu
          ariaLabel={`Search path: ${currentPath ?? "All files"}`}
          icon={currentPath !== null && !currentPath.endsWith("/") ? <FileIcon /> : <FolderIcon />}
          text={currentPath ?? "All files"}
          items={pathMenuEntries(tree, currentPath).map((entry) => ({
            key: entry ?? "",
            label: entry ?? "All files",
            icon: <FolderIcon />,
          }))}
          onChoose={(key) => setSearchPath(key === "" ? null : key)}
        />
        {currentPath !== null && (
          <button
            type="button"
            className={clearPathBtnClass}
            aria-label="Clear the folder: search all files"
            onClick={() => setSearchPath(null)}
          >
            <X size={12} className={clearPathIconClass} aria-hidden="true" />
            all files
          </button>
        )}
      </div>
      <SearchStatusLine
        status={status}
        problem={problem}
        error={search.error}
        hasResults={results.length > 0}
        axes={axes}
        summary={summary}
        timedOut={timedOut}
        canWidenScope={canWidenScope}
        canWidenPath={canWidenPath}
        onWidenScope={() => setSearchScope("head")}
        onWidenPath={() => setSearchPath(null)}
      />
      {results.length > 0 && (
        <div ref={resultsRef} className={searchResultsClass}>
          <Fragment key={resultSetKey}>
            {sections.map((section) => (
              <Fragment key={section.key}>
                {section.label !== null && (
                  <div className={searchSectionLabelClass} data-search-section={section.key}>
                    {section.label}
                  </div>
                )}
                {section.groups.map((group) => (
                  <SearchGroup
                    key={`${section.key}:${group.path}`}
                    group={group}
                    revs={revs}
                    fileOf={fileOf}
                    repoRef={repoRef}
                    resultsRef={resultsRef}
                    placeholder={search.isPlaceholderData}
                    actionable={actionable}
                    activeIndex={activeIndex}
                    indexOfResult={indexOfResult}
                    onActivate={setActiveIndex}
                    onOpen={openResult}
                  />
                ))}
              </Fragment>
            ))}
          </Fragment>
        </div>
      )}
      <SheetKeys>
        <span className={footerKeyClass}>
          <Kbd>{`${formatChord({ key: "ArrowUp" })}${formatChord({ key: "ArrowDown" })}`}</Kbd> move
        </span>
        <span className={footerKeyClass}>
          <Kbd>{shortcutText("search.openResult")}</Kbd> open in diff
        </span>
        <span className={footerKeyClass}>
          <Kbd>{shortcutText("search.openResultSplit")}</Kbd> open in split
        </span>
        <span className={footerKeyClass}>
          <Kbd>{formatChord({ key: "Escape" })}</Kbd> close
        </span>
      </SheetKeys>
    </Sheet>
  );
};
