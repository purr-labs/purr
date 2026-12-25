import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { X } from "lucide-react";
import type { FileView, SearchResponse, SearchResult } from "@purr/api-types";
import { languageFor } from "@purr/highlight";
import { pathPatternProblem, queryProblem } from "@purr/search-query";

import { jumpToSearchResult, openDiscussionResult } from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { fileInScope } from "../lib/files.ts";
import { scopeCrumbLabel } from "../lib/scope.ts";
import {
  axesLabel,
  LINE_LABELS,
  MODES,
  PR_MODES,
  pathProblemRefusal,
  queryProblemText,
  revisionMenuEntries,
  searchStatus,
  serverRefusal,
  noMatchesText,
  summaryText,
  type SearchRefusal,
  type SearchStatus,
} from "../lib/searchSheet.ts";
import {
  codeResultId,
  isLeftResult,
  resultLineHtml,
  resultRowKind,
  resultSource,
} from "../lib/searchResults.ts";
import {
  searchTabKey,
  selectSearch,
  selectSearchMode,
  selectSearchToggles,
  type SearchTab,
} from "../lib/searchTabs.ts";
import type { PanelMode } from "../lib/uiState.ts";
import { useBlobHighlight, type HighlightRepoRef } from "../lib/useBlobHighlight.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { useSelectedInView } from "../lib/useSelectedInView.ts";
import { useCommitDetail, useSearch, useSession } from "../queries.ts";
import {
  closeSearch,
  SEARCH_MAX_CTX,
  setSearchCtx,
  setSearchDockHeight,
  setSearchMode,
  updateSearch,
  useUi,
} from "../store.ts";
import { css, sva } from "styled-system/css";
import { Button, IconButton, Kbd, Segmented } from "@/ui";
import { formatChord, matchesShortcut, shortcutText } from "../lib/shortcuts.ts";
import { CommitIcon } from "./icons.tsx";
import { DiscussionMode, type ActiveOption, type ResultKeys } from "./DiscussionMode.tsx";
import { DockPane } from "./DockPane.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { SearchFileFilters, SearchOptionToggles } from "./SearchControls.tsx";
import { SearchCodePreview } from "./SearchCodePreview.tsx";
import { SearchCrumbMenu } from "./SearchCrumbMenu.tsx";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

/** The controls wrap in a narrow column; the close button keeps the corner. */
const searchHeaderClass = css({
  display: "flex",
  alignItems: "flex-start",
  gap: "3",
  flexShrink: "0",
  paddingBlockEnd: "3",
  paddingInline: "4",
});

const searchControlsClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  columnGap: "4",
  rowGap: "2",
  flex: "[1]",
  minWidth: "[0]",
});

const searchInputRowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flex: "[1 1 220px]",
  minWidth: "[0]",
});

const searchInputFieldClass = css({
  position: "relative",
  display: "flex",
  flex: "[1]",
  minWidth: "[0]",
});

const searchInputClass = css({
  flex: "[1]",
  minWidth: "[0]",
  font: "[inherit]",
  background: "bg",
  color: "text",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "control",
  paddingBlock: "2",
  paddingInlineStart: "4",
  // oxlint-disable-next-line @pandacss/prefer-token -- the room the three toggles take over it
  paddingInlineEnd: "[78px]",
});

const searchBodyClass = css({
  display: "flex",
  flexDirection: "column",
  flex: "[1]",
  minHeight: "[0]",
  containerType: "inline-size",
  containerName: "search-panel",
});

/** The results, and beside them the preview while the panel is wide enough for both. */
const searchColumnsClass = css({
  display: "flex",
  flex: "[1]",
  minHeight: "[0]",
});

const searchKeysClass = css({
  display: "flex",
  flexWrap: "wrap",
  columnGap: "5.5",
  rowGap: "1",
  flexShrink: "0",
  paddingBlock: "2",
  paddingInline: "4",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
  fontSize: "small",
  color: "text.muted",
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
  fontSize: "caption",
});

const searchEmptyClass = css({
  paddingInline: "4",
  display: "grid",
  placeItems: "center",
  flex: "[1]",
  color: "text.muted",
});

const searchWidenClass = css({
  display: "flex",
  justifyContent: "center",
  gap: "3",
  paddingBlock: "4",
});

const searchSummaryClass = css({
  fontSize: "caption",
  color: "text.muted",
  paddingBlockEnd: "3",
  paddingInline: "4",
});

const searchResultsClass = css({
  flex: "[1 1 0]",
  minWidth: "[0]",
  paddingBlockEnd: "4",
  paddingInline: "4",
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
const SEARCH_DEFAULT_HEIGHT = 360;
const SEARCH_MIN_HEIGHT = 220;
const SEARCH_GROUP_OVERSCAN = "200px 0px";
const BACKGROUND_HIGHLIGHT = { priority: "background" } as const;

const resultSign = (kind: SearchResult["kind"]): string =>
  kind === "add" ? "+" : kind === "del" ? "−" : "";

const responseKeys = new WeakMap<SearchResponse, number>();
let lastResponseKey = 0;

/**
 * A React key for one answer. TanStack keeps the answer itself through a refetch that returns the
 * same, so that keeps its key too.
 */
const responseKey = (response: SearchResponse | undefined): number => {
  if (response === undefined) return 0;
  const key = responseKeys.get(response) ?? ++lastResponseKey;
  responseKeys.set(response, key);
  return key;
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
    case "unsearchable":
      // `SearchRefusalLine` says why.
      return null;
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

/**
 * Why a search can't run, or was refused. Always there, empty when it can: a screen reader hears
 * what appears in a live region, not one that appears with its text.
 */
const SearchRefusalLine = ({
  id,
  refusal,
}: {
  id: string;
  refusal: SearchRefusal | null;
}): ReactNode => (
  <div id={id} role="status" aria-live="polite" className={refusal ? searchEmptyClass : undefined}>
    {refusal?.sentence}
    {refusal?.hint && <div>{refusal.hint}</div>}
  </div>
);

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
  selectedIndex: number;
  indexOfResult: ReadonlyMap<SearchResult, number>;
  /** The id of the option at an index, which the input names as its active one. */
  optionId: (index: number) => string;
  onSelect: (index: number) => void;
  onOpen: (index: number, options: { split: boolean }) => void;
}

const SearchGroup = ({
  group,
  revs,
  fileOf,
  repoRef,
  resultsRef,
  placeholder,
  actionable,
  selectedIndex,
  indexOfResult,
  optionId,
  onSelect,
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
  const leftPath = delResult && revs ? resultSource(delResult, revs).path : null;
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

  const lineHtmlOf = useCallback(
    (result: SearchResult, current: boolean) => {
      const left = isLeftResult(result);
      return {
        __html: resultLineHtml(
          left ? leftLines : rightLines,
          result,
          left ? leftPath : group.path,
          current,
        ),
      };
    },
    [leftLines, rightLines, leftPath, group.path],
  );
  const rowHtmls = useMemo(
    () => group.results.map((result) => lineHtmlOf(result, false)),
    [group.results, lineHtmlOf],
  );

  return (
    <div
      ref={groupRef}
      role="group"
      aria-label={group.path}
      data-group-path={group.path}
      className={searchGroupClass}
    >
      <div className={searchGroupPathClass}>{group.path}</div>
      {group.results.map((result, rowIdx) => {
        const index = indexOfResult.get(result) ?? 0;
        const selected = index === selectedIndex;
        const kind = resultRowKind(result);
        const sign = resultSign(kind);
        const rowClasses = searchResultRecipe({ kind, active: selected });
        return (
          <Tooltip
            key={index}
            layer="popover"
            content="Double-click to go to this line"
            suppressed={!actionable}
          >
            <button
              type="button"
              role="option"
              id={optionId(index)}
              aria-selected={selected}
              tabIndex={-1}
              // Not `disabled`, which the tooltip would wrap in a tab stop and which lets a press
              // move the focus.
              aria-disabled={!actionable || undefined}
              data-kind={kind}
              data-active={selected ? "" : undefined}
              className={rowClasses.row}
              // The input keeps the focus, and with it the arrow keys and Enter.
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                onSelect(index);
                // Once, however many clicks: a ⌘-double-click opens one split.
                if ((event.metaKey || event.ctrlKey) && event.detail <= 1) {
                  onOpen(index, { split: true });
                }
              }}
              onDoubleClick={(event) => {
                if (!event.metaKey && !event.ctrlKey) onOpen(index, { split: false });
              }}
            >
              <span className={rowClasses.line}>{result.line}</span>
              <span className={rowClasses.sign} aria-hidden="true">
                {sign}
              </span>
              <span
                data-search-result-text=""
                className={rowClasses.text}
                dangerouslySetInnerHTML={selected ? lineHtmlOf(result, true) : rowHtmls[rowIdx]}
              />
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
};

const NO_OPTION: ActiveOption = { expanded: false, id: undefined };

/**
 * The active tab's search (s), while it is open. Another tab, or another commit in the same tab,
 * mounts its own panel, so no result, placeholder or half-typed query of one shows in the other.
 */
export const SearchPanel = ({
  onActivate = openDiscussionResult,
}: {
  /** Opens a discussion result. */
  onActivate?: typeof openDiscussionResult;
} = {}): ReactNode => {
  const key = useUi(searchTabKey);
  const tab = useUi(selectSearch);
  // The last `openSearch` the panel took focus for: coming back to a tab whose panel is open
  // mounts one too, and must leave focus where it is.
  const focusedFor = useRef(useUi.getState().searchFocusNonce);
  if (key === null || !tab?.open) return null;
  return (
    <OpenSearchPanel
      key={`${key} ${tab.target ?? ""}`}
      tab={tab}
      focusedFor={focusedFor}
      onActivate={onActivate}
    />
  );
};

const setSearchScope = (scope: string): void => updateSearch({ scope });

/**
 * The search panel, docked below the diff: searches the scope, and the file or folder, the view
 * showed when the tab's search first opened, which its controls widen and narrow.
 * Selecting a result (arrow keys, a click) only previews it; opening one (Enter, a double-click)
 * switches the view to the searched scope and leaves the panel open. A failed refresh disables
 * the earlier results.
 *
 * In a commit tab it searches that commit (its diff, and the tree at it):
 * the revision is the commit, and a result opens in the commit's diff or as the file at the commit.
 */
const OpenSearchPanel = ({
  tab,
  focusedFor,
  onActivate,
}: {
  tab: SearchTab;
  focusedFor: RefObject<number>;
  onActivate: typeof openDiscussionResult;
}): ReactNode => {
  const { query, selected, selectedFor, scope: currentScope, include, exclude } = tab;
  const mode = useUi(selectSearchMode);
  const toggles = useUi(selectSearchToggles);
  const ctx = useUi((state) => state.searchCtx);
  const focusNonce = useUi((state) => state.searchFocusNonce);
  const height = useUi((state) => state.searchDockHeight);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const session = useSession().data;
  const viewScope = useUi((state) => state.scope);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const activeCommit = useUi((state) => state.activeCommit);
  const commitDetail = useCommitDetail(
    activeCommit?.repoPath ?? "",
    activeCommit?.oid ?? null,
    true,
    activeCommit?.parent ?? "first",
  ).data;

  // What is searched. New text, in the query or a file filter, waits for typing to pause, and what
  // changed with it (a prefill's mode, or its options ending) waits too: the old
  // query never runs with them. Everything else is searched at once.
  const [typing, setTyping] = useState(false);
  const wanted = useMemo(
    () => ({
      query: { ...toggles, text: query.trim() },
      mode,
      scope: currentScope,
      include,
      exclude,
    }),
    [query, toggles, mode, currentScope, include, exclude],
  );
  const settled = useDebouncedValue(wanted, typing ? SEARCH_DEBOUNCE_MS : 0);
  const searched =
    settled.query.text === wanted.query.text &&
    settled.include === include &&
    settled.exclude === exclude
      ? wanted
      : settled;

  useEffect(() => {
    if (focusedFor.current === focusNonce) return;
    focusedFor.current = focusNonce;
    inputRef.current?.focus();
  }, [focusNonce, focusedFor]);

  // The discussion has its own search, results and selection (`DiscussionMode`), and no files.
  const inDiscussion = searched.mode === "discussion";
  const codeMode = searched.mode === "discussion" ? "diff" : searched.mode;
  const discussionKeys = useRef<ResultKeys | null>(null);
  const [discussionOption, setDiscussionOption] = useState(NO_OPTION);

  // A search that can't run is never sent; the status line says why.
  const badQuery = searched.query.text ? queryProblem(searched.query) : null;
  const badInclude = inDiscussion ? null : pathPatternProblem(searched.include);
  const badExclude = inDiscussion ? null : pathPatternProblem(searched.exclude);
  const badPattern = badInclude ?? badExclude;
  const sendable = !inDiscussion && badQuery === null && badPattern === null;
  const params = useMemo(
    () => ({ ...searched, mode: codeMode, ctx, hideWhitespace }),
    [searched, codeMode, ctx, hideWhitespace],
  );
  const search = useSearch(params, sendable);
  // The server refuses some searches too. Not one it answered before: that is a failed refresh.
  const problem = badQuery
    ? queryProblemText(badQuery, "Search")
    : badPattern
      ? pathProblemRefusal(badPattern)
      : !inDiscussion && search.data === undefined
        ? serverRefusal(search.error)
        : null;
  const results = sendable ? (search.data?.results ?? []) : [];
  const revs = search.data?.revs ?? null;
  const isRepoGrouped = useMemo(
    () => searched.mode === "repo" && results.some((r) => r.inDiff !== undefined),
    [searched.mode, results],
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
  const selectedIndex = useMemo(
    () => (selected === null ? -1 : orderedResults.findIndex((r) => codeResultId(r) === selected)),
    [orderedResults, selected],
  );
  const resultsRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const reasonId = useId();
  const optionId = useCallback((index: number) => `${listId}-${index}`, [listId]);
  // Groups remount (invisible, observing afresh) when the response changes. A refetch that returns
  // the same results keeps the groups, their focus and their highlighting.
  const resultSetKey = responseKey(search.data);

  const commitFiles = activeCommit ? (commitDetail?.files ?? null) : null;
  const fileOf = useCallback(
    (path: string): FileView | null =>
      activeCommit
        ? (commitFiles?.find((file) => file.path === path) ?? null)
        : session
          ? fileInScope(session, searched.scope, path)
          : null,
    [activeCommit, commitFiles, session, searched.scope],
  );
  const commitRepoPath = activeCommit?.repoPath;
  const repoRef = useMemo(
    () => (commitRepoPath !== undefined ? { repoPath: commitRepoPath } : undefined),
    [commitRepoPath],
  );

  const labelOf = (scope: string): string =>
    activeCommit
      ? `@${activeCommit.oid.slice(0, 7)}`
      : session
        ? scopeCrumbLabel(session, scope)
        : scope;
  const revisionLabel = labelOf(currentScope);
  const revisionItems = activeCommit
    ? [{ key: activeCommit.oid, label: revisionLabel, checked: true }]
    : revisionMenuEntries(session, viewScope).map((scope) => ({
        key: scope,
        label: labelOf(scope),
        checked: scope === currentScope,
      }));
  const axes = axesLabel(codeMode, ctx, labelOf(searched.scope), searched);
  const canWidenScope = activeCommit === null && currentScope !== "head";
  const canWidenPath = include !== "" || exclude !== "";
  const timedOut = search.data?.timedOut === true;
  const summary = summaryText(results.length, search.data?.total ?? results.length, axes, timedOut);

  const status = searchStatus({
    query: searched.query.text,
    unsearchable: problem !== null,
    isError: search.isError,
    isPending: search.isPending,
    stale: search.isPlaceholderData,
    resultCount: results.length,
  });
  // Results of an earlier search, shown while typing settles or the next ones load, can't be used.
  const actionable = !inDiscussion && status === "results" && searched === wanted;

  const select = useCallback(
    (index: number): void => {
      const result = orderedResults[index];
      if (result) {
        updateSearch({ selected: codeResultId(result), selectedFor: params.query.text });
      }
    },
    [orderedResults, params],
  );

  // The last selection found among the results, and the search it was found in.
  const lastSelected = useRef<{ params: typeof params; index: number } | null>(null);
  // Keeps one result selected. Another text starts from its first; otherwise the selection stays
  // while its result exists. When a refetch loses it, the one now nearest its place takes over.
  useLayoutEffect(() => {
    if (!actionable) return;
    const last = lastSelected.current;
    if (selectedFor === params.query.text && selectedIndex >= 0) {
      lastSelected.current = { params, index: selectedIndex };
      return;
    }
    const refetched = selected !== null && last?.params === params;
    const index = refetched ? Math.min(last.index, orderedResults.length - 1) : 0;
    lastSelected.current = { params, index };
    select(index);
  }, [actionable, params, selected, selectedFor, selectedIndex, orderedResults, select]);

  const press = useSelectedInView(resultsRef, {
    rowId: selectedIndex >= 0 ? optionId(selectedIndex) : undefined,
    first: selectedIndex === 0,
    selected,
    search: params,
    rows: orderedResults,
    usable: actionable,
  });

  const openResult = (index: number, { split }: { split: boolean }): void => {
    const result = orderedResults[index];
    if (!actionable || !result || revs === null) return;
    jumpToSearchResult(result, { scope: searched.scope, revs, split });
  };

  const selectRow = (index: number): void => {
    const result = orderedResults[index];
    if (actionable && result) {
      press(codeResultId(result));
      select(index);
    }
    inputRef.current?.focus({ preventScroll: true });
  };

  /** After a button that goes away once pressed, so the panel's keys still work. */
  const focusInput = useCallback((): void => inputRef.current?.focus({ preventScroll: true }), []);

  const openSelected = (options: { split: boolean }): void => {
    if (inDiscussion) discussionKeys.current?.open(options);
    else openResult(selectedIndex, options);
  };
  const option: ActiveOption = inDiscussion
    ? discussionOption
    : {
        expanded: results.length > 0,
        id: selectedIndex >= 0 ? optionId(selectedIndex) : undefined,
      };

  // The first result stands in for the render before one is selected.
  const previewed = orderedResults[Math.max(selectedIndex, 0)];

  const onQueryKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const by = event.key === "ArrowDown" ? 1 : -1;
      if (inDiscussion) discussionKeys.current?.move(by);
      if (!actionable) return;
      const next = selectedIndex + by;
      select(Math.max(0, Math.min(next, orderedResults.length - 1)));
    } else if (matchesShortcut(event, "search.openResult")) {
      event.preventDefault();
      event.stopPropagation();
      openSelected({ split: false });
    }
  };

  const onPanelKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closeSearch();
      return;
    }
    if (matchesShortcut(event, "search.openResultSplit")) {
      event.preventDefault();
      event.stopPropagation();
      openSelected({ split: true });
    }
  };

  return (
    <DockPane
      aria-label="Search"
      data-search-panel=""
      resizeLabel="Resize search"
      height={height}
      onHeight={setSearchDockHeight}
      defaultHeight={SEARCH_DEFAULT_HEIGHT}
      minHeight={SEARCH_MIN_HEIGHT}
      onKeyDown={onPanelKeyDown}
    >
      <header className={searchHeaderClass}>
        <div className={searchControlsClass}>
          <div className={searchInputRowClass}>
            <div className={searchInputFieldClass}>
              <input
                {...NO_AUTOCORRECT}
                ref={inputRef}
                className={searchInputClass}
                type="search"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={option.expanded}
                aria-controls={option.expanded ? listId : undefined}
                aria-activedescendant={option.id}
                placeholder="Search…"
                value={query}
                onChange={(event) => {
                  const next = event.target.value;
                  // Another query ends a prefill's options, not its mode; a space the search trims
                  // off ends neither.
                  const same = next.trim() === query.trim();
                  setTyping(true);
                  updateSearch({
                    query: next,
                    ...(same ? {} : { toggleOverride: null }),
                  });
                }}
                onKeyDown={onQueryKeyDown}
              />
              <SearchOptionToggles />
            </div>
            {/* Its own button, not the input's tooltip: that would open whenever the panel takes
            focus, and the first Escape would close it instead of the panel. */}
            <Tooltip
              layer="popover"
              content="Case-insensitive text by default; the buttons in the input change that. With the regex button off, /regex/ is a case-sensitive JavaScript regex and /regex/i a case-insensitive one — the same in every mode."
            >
              <IconButton
                variant="ghost"
                size="xs"
                shape="pill"
                tabIndex={0}
                aria-label="Search syntax help"
                icon="?"
              />
            </Tooltip>
          </div>
          <Segmented<PanelMode>
            size="mini"
            aria-label="Search lines"
            value={mode}
            onValueChange={setSearchMode}
            options={(activeCommit ? MODES : PR_MODES).map((value) => ({
              value,
              label: LINE_LABELS[value],
            }))}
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
          {mode !== "discussion" && (
            <>
              <div className={searchCrumbsClass}>
                <SearchCrumbMenu
                  ariaLabel={`Search revision: ${revisionLabel}`}
                  icon={<CommitIcon />}
                  text={revisionLabel}
                  heading="Search in"
                  hint="Opening a result switches the view to it."
                  items={revisionItems}
                  onChoose={(key) => {
                    if (activeCommit === null) setSearchScope(key);
                  }}
                />
              </div>
              <SearchFileFilters
                include={include}
                exclude={exclude}
                // The reason shown is the query's while that is refused.
                invalid={badQuery ? null : badInclude ? "include" : badExclude ? "exclude" : null}
                reasonId={reasonId}
                onType={(change) => {
                  setTyping(true);
                  updateSearch(change);
                }}
                onSubmit={() => setTyping(false)}
                onAllFiles={() => {
                  setTyping(false);
                  updateSearch({ include: "" });
                  focusInput();
                }}
              />
            </>
          )}
        </div>
        <Button variant="ghost" size="sm" aria-label="Close search" onClick={closeSearch}>
          <X size={14} aria-hidden="true" />
        </Button>
      </header>
      <div className={searchBodyClass}>
        <SearchRefusalLine id={reasonId} refusal={problem} />
        {inDiscussion ? (
          <DiscussionMode
            query={searched.query}
            searchable={badQuery === null}
            settled={searched === wanted}
            selected={selected}
            selectedFor={selectedFor}
            listId={listId}
            keys={discussionKeys}
            onActiveOption={setDiscussionOption}
            focusInput={focusInput}
            onActivate={(row, options) => onActivate(row, searched.query, options)}
          />
        ) : (
          <>
            <SearchStatusLine
              status={status}
              error={search.error}
              hasResults={results.length > 0}
              axes={axes}
              summary={summary}
              timedOut={timedOut}
              canWidenScope={canWidenScope}
              canWidenPath={canWidenPath}
              onWidenScope={() => {
                setSearchScope("head");
                focusInput();
              }}
              onWidenPath={() => {
                setTyping(false);
                updateSearch({ include: "", exclude: "" });
                focusInput();
              }}
            />
            {results.length > 0 && (
              <div className={searchColumnsClass}>
                <div
                  ref={resultsRef}
                  id={listId}
                  role="listbox"
                  aria-label="Search results"
                  className={searchResultsClass}
                >
                  <Fragment key={resultSetKey}>
                    {sections.map((section) => (
                      <Fragment key={section.key}>
                        {section.label !== null && (
                          <div
                            className={searchSectionLabelClass}
                            data-search-section={section.key}
                          >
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
                            selectedIndex={selectedIndex}
                            indexOfResult={indexOfResult}
                            optionId={optionId}
                            onSelect={selectRow}
                            onOpen={openResult}
                          />
                        ))}
                      </Fragment>
                    ))}
                  </Fragment>
                </div>
                {previewed && revs && <SearchCodePreview result={previewed} revs={revs} />}
              </div>
            )}
          </>
        )}
      </div>
      <footer className={searchKeysClass}>
        <span>
          <Kbd>{`${formatChord({ key: "ArrowUp" })}${formatChord({ key: "ArrowDown" })}`}</Kbd> move
        </span>
        <span>
          <Kbd>{shortcutText("search.openResult")}</Kbd> {inDiscussion ? "open" : "open in diff"}
        </span>
        <span>
          <Kbd>{shortcutText("search.openResultSplit")}</Kbd> open in split
        </span>
        <span>
          <Kbd>{formatChord({ key: "Escape" })}</Kbd> close
        </span>
      </footer>
    </DockPane>
  );
};
