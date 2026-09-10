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
import { cx } from "../lib/cx.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { isSearchResultOpenable } from "../lib/search.ts";
import { useSearch, useSession } from "../queries.ts";
import { SEARCH_MAX_CTX, setSearchCtx, setSearchMode, useUi } from "../store.ts";
import { Button } from "../ui/Button/Button.tsx";
import { Sheet, SheetKeys } from "../ui/Sheet/Sheet.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./SearchPanel.module.css";

/** How long after the last keystroke a search actually fires. */
const SEARCH_DEBOUNCE_MS = 300;

const MODE_LABELS: Record<SearchMode, string> = {
  diff: "PR diff",
  context: "PR diff + context",
  repo: "Repo",
};

const MODES: SearchMode[] = ["diff", "context", "repo"];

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

/**
 * The diff-search sheet (s): search the head diff's changed lines, the same plus
 * nearby context lines, or the whole repo at head. Drops from the toolbar as a
 * Base UI Dialog sheet, preserving the three segmented scopes, query debounce,
 * keyboard navigation, and result opening behaviors.
 */
export const SearchPanel = (): ReactNode => {
  const open = useUi((state) => state.searchPanelOpen);
  const mode = useUi((state) => state.searchMode);
  const ctx = useUi((state) => state.searchCtx);
  const session = useSession().data;
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const debouncedQuery = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);
  const search = useSearch(debouncedQuery, mode, ctx, open);
  const results = search.data?.results ?? [];
  const groups = useMemo(() => groupByPath(results), [results]);
  const indexOfResult = useMemo(() => new Map(results.map((r, i) => [r, i])), [results]);

  // A fresh result set (new query, mode, or ctx) always starts the keyboard
  // cursor back at the top.
  useEffect(() => setActiveIndex(0), [search.data]);

  const openResult = (result: SearchResult, options?: { split?: boolean }): void => {
    if (!session || !isSearchResultOpenable(session.headFiles, result)) return;
    jumpToSearchResult(result, options);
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
        <Tooltip content="Case-insensitive substring by default. Wrap in /regex/ for a regex — Repo mode runs it through git grep's POSIX ERE, not JS regex (e.g. \d/\w/\s are translated for you; lookaheads and other JS-only syntax aren't supported there).">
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
      <div className={styles["search-mode"]} role="radiogroup" aria-label="Search scope">
        {MODES.map((value) => (
          <label key={value} className={styles["search-mode-option"]}>
            <input
              type="radio"
              name="search-mode"
              checked={mode === value}
              onChange={() => setSearchMode(value)}
            />
            {MODE_LABELS[value]}
          </label>
        ))}
      </div>
      {mode === "context" && (
        <label className={styles["search-ctx"]}>
          Context lines
          <input type="number" min={0} max={SEARCH_MAX_CTX} value={ctx} onChange={ctxOnChange} />
        </label>
      )}
      {debouncedQuery === "" && <div className="empty">Type to search.</div>}
      {debouncedQuery !== "" && search.isPending && (
        <LoadingLine text="Searching…" className="empty" />
      )}
      {debouncedQuery !== "" && search.isError && <div className="empty">Search failed</div>}
      {debouncedQuery !== "" && search.data && results.length === 0 && (
        <div className="empty">No matches</div>
      )}
      {results.length > 0 && (
        <div className={styles["search-summary"]}>
          {results.length} match{results.length === 1 ? "" : "es"}
          {search.data?.truncated && " — showing the first batch, refine your search"}
        </div>
      )}
      <div className={styles["search-results"]}>
        {groups.map((group) => (
          <div key={group.path} className={styles["search-group"]}>
            <div className={styles["search-group-path"]}>{group.path}</div>
            {group.results.map((result) => {
              const index = indexOfResult.get(result) ?? 0;
              const openable = session ? isSearchResultOpenable(session.headFiles, result) : true;
              return (
                <Tooltip
                  key={index}
                  content={
                    openable
                      ? "Jump to this line"
                      : "Not part of the PR diff — nothing to open here"
                  }
                >
                  <button
                    type="button"
                    className={cx(
                      styles["search-result"],
                      index === activeIndex && styles["active"],
                      !openable && styles["unopenable"],
                    )}
                    disabled={!openable}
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
