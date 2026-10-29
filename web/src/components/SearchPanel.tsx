import {
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { SearchMode, SearchResult } from "@purr/api-types";

import { jumpToSearchResult } from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SNAPSHOT_CHANGED_NOTICE } from "./SnapshotChangedNotice.tsx";
import { cx } from "../lib/cx.ts";
import { filesInScope } from "../lib/files.ts";
import { scopeCrumbLabel } from "../lib/scope.ts";
import {
  axesLabel,
  LINE_LABELS,
  MODES,
  pathMenuEntries,
  revisionMenuEntries,
  searchStatus,
  summaryText,
  viewSearchPath,
  type SearchStatus,
} from "../lib/searchSheet.ts";
import { buildTree } from "../lib/tree.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { useSearch, useSession } from "../queries.ts";
import { prTabKey, SEARCH_MAX_CTX, setSearchCtx, setSearchMode, useUi } from "../store.ts";
import { Button } from "../ui/Button/Button.tsx";
import { Segmented } from "../ui/Segmented/Segmented.tsx";
import { Sheet, SheetKeys } from "../ui/Sheet/Sheet.tsx";
import { CommitIcon, FileIcon, FolderIcon } from "./icons.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { SearchCrumbMenu } from "./SearchCrumbMenu.tsx";
import jb from "./JumpBar.module.css";
import styles from "./SearchPanel.module.css";

/** How long after the last keystroke a search actually fires. */
const SEARCH_DEBOUNCE_MS = 300;

/** Renders `text` with `[start, end)` wrapped in `<mark>`, when a span is given. */
const highlighted = (text: string, start?: number, end?: number): ReactNode => {
  if (start === undefined || end === undefined || start >= end || start < 0) return text;
  return (
    <>
      {text.slice(0, start)}
      <mark>{text.slice(start, end)}</mark>
      {text.slice(end)}
    </>
  );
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
  canWidenScope,
  canWidenPath,
  onWidenScope,
  onWidenPath,
}: SearchStatusLineProps): ReactNode => {
  switch (status) {
    case "idle":
      return <div className="empty">Type to search.</div>;
    case "searching":
      return <LoadingLine text="Searching…" className="empty" />;
    case "failed":
      if (isSnapshotChangedError(error) && hasResults) {
        return <div className={styles["search-summary"]}>{summary}</div>;
      }
      return (
        <div className="empty">
          {isSnapshotChangedError(error) ? SNAPSHOT_CHANGED_NOTICE : "Search failed"}
        </div>
      );
    case "empty":
      return (
        <>
          <div className="empty">No matches · {axes}</div>
          {(canWidenScope || canWidenPath) && (
            <div className={styles["search-widen"]}>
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
      return <div className={styles["search-summary"]}>{summary}</div>;
  }
};

/**
 * The diff-search sheet (s): searches the scope and path the view shows,
 * which can be widened or narrowed from the crumbs. Opening a result switches
 * the view to the searched scope. A failed refresh disables the earlier
 * results. Drops from the toolbar as a Base UI Dialog sheet.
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
  const prKey = pr ? prTabKey(pr) : null;
  const [prevPrefill, setPrevPrefill] = useState<typeof prefill>(null);
  // The revision and path being searched, and the PR they were picked on.
  // They outlive a close: reopening searches what was picked last, wherever
  // the view has gone since. They are taken from the view on the first open
  // in a PR (null here, or another PR's picks) and on a prefill, which comes
  // from the view's own find bar. Settled during render, not in an effect: an
  // effect would first fire one search with the stale picks (useSearch runs
  // below, before the closed gate).
  const [savedPicks, setPicks] = useState<{
    pr: string | null;
    scope: string;
    path: string | null;
  } | null>(null);
  let picks = savedPicks?.pr === prKey ? savedPicks : null;
  if (prefill === null && prevPrefill !== null) setPrevPrefill(null);
  if (open && prefill !== null && prefill !== prevPrefill) {
    setPrevPrefill(prefill);
    setQuery(prefill.query);
    picks = { pr: prKey, scope: viewScope, path: prefill.path };
    setPicks(picks);
  } else if (open && picks === null) {
    picks = { pr: prKey, scope: viewScope, path: viewSearchPath(viewPath, viewDir) };
    setPicks(picks);
  }
  const currentScope = picks?.scope ?? viewScope;
  const currentPath = picks ? picks.path : viewSearchPath(viewPath, viewDir);
  const setSearchScope = (scope: string): void => setPicks({ pr: prKey, scope, path: currentPath });
  const setSearchPath = (path: string | null): void =>
    setPicks({ pr: prKey, scope: currentScope, path });

  useEffect(() => {
    if (open && prefill) useUi.setState({ searchPrefill: null });
  }, [open, prefill]);

  const search = useSearch(
    { q: debouncedQuery, mode, ctx, scope: currentScope, path: currentPath, hideWhitespace },
    open,
  );
  const results = search.data?.results ?? [];
  const groups = useMemo(() => groupByPath(results), [results]);
  const indexOfResult = useMemo(() => new Map(results.map((r, i) => [r, i])), [results]);

  const tree = useMemo(
    () => (session ? buildTree(filesInScope(session, viewScope)) : []),
    [session, viewScope],
  );

  const revisionLabel = session ? scopeCrumbLabel(session, currentScope) : currentScope;
  const axes = axesLabel(mode, ctx, revisionLabel, currentPath);
  const canWidenScope = currentScope !== "head";
  const canWidenPath = currentPath !== null;
  const summary = summaryText(results.length, search.data?.truncated ?? false, axes);

  const status = searchStatus({
    query: debouncedQuery,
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
      setActiveIndex((index) => Math.min(index + 1, Math.max(results.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(index - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const result = results[activeIndex];
      if (result) openResult(result, { split: event.metaKey || event.ctrlKey });
    }
  };

  const onPanelKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const result = results[activeIndex];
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
      className={styles["search-panel"]}
      onKeyDown={onPanelKeyDown}
    >
      <header className={styles["search-header"]}>
        <h3>Search</h3>
        <Button
          variant="ghost"
          aria-label="Close search"
          onClick={() => useUi.setState({ searchPanelOpen: false })}
        >
          ×
        </Button>
      </header>
      <div className={styles["search-input-row"]}>
        <input
          className={styles["search-input"]}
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
          content="Case-insensitive substring by default. Wrap in /regex/ for a case-sensitive regex, /regex/i for case-insensitive — Whole tree runs it through git grep's POSIX ERE, not JS regex (e.g. \d/\w/\s are translated for you; lookaheads and other JS-only syntax aren't supported there)."
        >
          <Button
            variant="ghost"
            tabIndex={0}
            className={styles["search-help"]}
            aria-label="Search syntax help"
          >
            ?
          </Button>
        </Tooltip>
      </div>
      <div className={styles["search-lines"]}>
        <Segmented<SearchMode>
          size="mini"
          aria-label="Search lines"
          value={mode}
          onValueChange={setSearchMode}
          options={MODES.map((value) => ({ value, label: LINE_LABELS[value] }))}
        />
        {mode === "context" && (
          <label className={styles["search-ctx"]}>
            ±
            <input type="number" min={0} max={SEARCH_MAX_CTX} value={ctx} onChange={ctxOnChange} />
            lines
          </label>
        )}
      </div>
      <div className={styles["search-crumbs"]}>
        <SearchCrumbMenu
          ariaLabel={`Search revision: ${revisionLabel}`}
          icon={<CommitIcon />}
          text={revisionLabel}
          wide
          heading="Search in"
          hint="Opening a result switches the view to it."
          items={revisionMenuEntries(session, viewScope).map((scope) => ({
            key: scope,
            label: session ? scopeCrumbLabel(session, scope) : scope,
            checked: scope === currentScope,
          }))}
          onChoose={setSearchScope}
        />
        <span className={jb["jb-sepc"]}>/</span>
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
            className={cx("btn btn-quiet", jb["jb-seg-btn"], styles["search-clear-path"])}
            onClick={() => setSearchPath(null)}
          >
            × all files
          </button>
        )}
      </div>
      <SearchStatusLine
        status={status}
        error={search.error}
        hasResults={results.length > 0}
        axes={axes}
        summary={summary}
        canWidenScope={canWidenScope}
        canWidenPath={canWidenPath}
        onWidenScope={() => setSearchScope("head")}
        onWidenPath={() => setSearchPath(null)}
      />
      {results.length > 0 && (
        <div className={styles["search-results"]}>
          {groups.map((group) => (
            <div key={group.path} className={styles["search-group"]}>
              <div className={styles["search-group-path"]}>{group.path}</div>
              {group.results.map((result) => {
                const index = indexOfResult.get(result) ?? 0;
                return (
                  <Tooltip key={index} layer="popover" content="Jump to this line">
                    <button
                      type="button"
                      disabled={!actionable}
                      className={cx(
                        styles["search-result"],
                        index === activeIndex && styles["active"],
                      )}
                      onFocus={() => setActiveIndex(index)}
                      onClick={(event) =>
                        openResult(result, { split: event.metaKey || event.ctrlKey })
                      }
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          event.stopPropagation();
                          openResult(result, { split: event.metaKey || event.ctrlKey });
                        }
                      }}
                    >
                      <span className={styles["search-result-line"]}>{result.line}</span>
                      <span className={styles["search-result-text"]}>
                        {highlighted(result.text, result.matchStart, result.matchEnd)}
                      </span>
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          ))}
        </div>
      )}
      <SheetKeys>
        <span>
          <kbd>↑↓</kbd> move
        </span>
        <span>
          <kbd>↩</kbd> open in diff
        </span>
        <span>
          <kbd>⌘↩</kbd> open in split
        </span>
        <span>
          <kbd>esc</kbd> close
        </span>
      </SheetKeys>
    </Sheet>
  );
};
