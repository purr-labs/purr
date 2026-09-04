// The PR selector: a hand-rolled command-palette combobox. Open tabs and
// local recents answer instantly; the gh-backed server search merges in after
// a debounce, BELOW them (hard tiers — see `rankPrs`); the fuzzy scorer (slash
// queries parse both scoped and plain) ranks within each tier. A pasted PR
// URL/ref renders an immediate "Open …" row on top. `inline` is the landing
// page's main UI; `dialog` overlays a PR view (⌘K / the tab strip's +).

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { SearchResultPr } from "@purr/api-types";

import { openPr, openPrFromText } from "../actions.ts";
import { rankPrs } from "../lib/fuzzy.ts";
import { parsePrText } from "../lib/prRef.ts";
import { relativeTime } from "../lib/time.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { useBoot, usePrSearch, useRecentPrs } from "../queries.ts";
import { useUi } from "../store.ts";

const MAX_RESULTS = 20;
const SEARCH_DEBOUNCE_MS = 250;

const keyOf = (pr: SearchResultPr): string => `${pr.owner}/${pr.repo}#${pr.number}`;

/**
 * Hard recency tiers (lower ranks first, see `rankPrs`): currently open tabs,
 * then recents (saved sessions + the cwd repo's open PRs — the server serves
 * them most-recently-used first), then remote `gh search prs` hits. A remote
 * hit never outranks tier 1/2, so the instantly rendered local tiers hold
 * still while the debounced remote tier streams in BELOW them.
 */
const TIER_TAB = 0;
const TIER_RECENT = 1;
const TIER_REMOTE = 2;

/** Earlier lists win, deduplicated by ref; a duplicate still backfills fields
 * the kept entry lacks (an open tab carries no title; its recents/search
 * duplicate does) — mirrors the server's `mergeSearchPrs`. */
const mergeCandidates = (...lists: SearchResultPr[][]): SearchResultPr[] => {
  const byKey = new Map<string, SearchResultPr>();
  for (const pr of lists.flat()) {
    const existing = byKey.get(keyOf(pr));
    if (!existing) {
      byKey.set(keyOf(pr), { ...pr });
      continue;
    }
    existing.title ??= pr.title;
    existing.branch ??= pr.branch;
    existing.updatedAt ??= pr.updatedAt;
    existing.author ??= pr.author;
    existing.isDraft ??= pr.isDraft;
  }
  return [...byKey.values()];
};

const closeSelector = (): void => {
  useUi.setState({ selectorOpen: false });
};

const open = (pr: SearchResultPr): void => {
  openPr({ owner: pr.owner, repo: pr.repo, number: pr.number });
};

const Row = ({ pr }: { pr: SearchResultPr }): ReactNode => (
  <>
    <span className="pr-result-repo">
      {pr.owner}/{pr.repo}
    </span>
    <span className="pr-result-number">#{pr.number}</span>
    <span className="pr-result-title">{pr.title ?? ""}</span>
    {pr.branch && <span className="chip">{pr.branch}</span>}
    {pr.source === "session" && <span className="chip">saved session</span>}
    {pr.updatedAt && <span className="pr-result-updated">{relativeTime(pr.updatedAt)}</span>}
  </>
);

/** The immediate "Open owner/repo#N" row a pasted/typed PR ref renders. */
interface OpenRefRow {
  key: string;
  label: string;
  run: () => void;
}

export const PrSelector = ({ variant }: { variant: "inline" | "dialog" }): ReactNode => {
  const [query, setQuery] = useState("");
  // The selection is a row KEY, not an index: streamed-in remote results
  // append below the local tiers, and a keyed selection stays on the row the
  // user arrowed to instead of jumping when the list grows.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const recents = useRecentPrs();
  const tabs = useUi((state) => state.tabs);
  const debouncedQuery = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);
  const search = usePrSearch(debouncedQuery);
  // The boot payload carries gh's resolved base repo (staleTime Infinity —
  // one cheap fetch, shared with the route's own boot query), which is what
  // a typed bare `#42` scopes to.
  const currentRepo = useBoot(true).data?.currentRepo ?? null;

  // Recents are server-side MRU (state-file mtime), but this query would
  // otherwise be fetched once per page load (staleTime Infinity): a PR
  // opened and closed since would appear in NO tier until a full reload.
  // Every (re)appearance of the selector — dialog mount, landing mount, and
  // an inline ⌘K focus request — refetches the cheap local endpoint.
  const client = useQueryClient();
  useEffect(() => {
    void client.invalidateQueries({ queryKey: ["recent-prs"] });
  }, [client]);

  const openFreeText = (text: string): void => {
    setOpening(true);
    setOpenError(null);
    openPrFromText(text)
      .catch((error: unknown) => {
        setOpenError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setOpening(false));
  };

  // A parseable PR ref (a pasted URL, owner/repo#N, a bare number scoped to
  // the boot repo) renders an immediate top row — no search round-trip; the
  // same parse the server's own Enter path uses. Opening is a plain tab
  // open: the session builds in the background.
  const pasted = useMemo(() => parsePrText(query, currentRepo), [query, currentRepo]);
  const pastedRow = useMemo((): OpenRefRow | null => {
    if (!pasted) return null;
    const { owner, repo, number } = pasted;
    return {
      key: `open-ref:${owner}/${repo}#${number}`,
      label: `Open ${owner}/${repo}#${number}`,
      run: () => openPr(pasted),
    };
  }, [pasted]);

  // Remote results (and their errors) only exist while there is a live
  // query; a cleared input is recents-only even before the debounce settles.
  const hasQuery = query.trim().length > 0;
  const results = useMemo(() => {
    const tabCandidates = tabs.map((tab): SearchResultPr => ({ ...tab, source: "open" }));
    const tabKeys = new Set(tabCandidates.map(keyOf));
    const merged = mergeCandidates(
      tabCandidates,
      recents.data?.prs ?? [],
      hasQuery ? (search.data?.prs ?? []) : [],
    );
    const tierOf = (pr: SearchResultPr): number =>
      tabKeys.has(keyOf(pr)) ? TIER_TAB : pr.source === "search" ? TIER_REMOTE : TIER_RECENT;
    // Always deduped against the pasted row — a bare `#42` resolves to a full
    // ref now, so a recents row for the same PR can't render a second time.
    const pastedKey = pasted ? keyOf({ ...pasted, source: "open" }) : null;
    return rankPrs(query, merged, tierOf)
      .filter((pr) => keyOf(pr) !== pastedKey)
      .slice(0, MAX_RESULTS);
  }, [tabs, recents.data, search.data, query, hasQuery, pasted]);

  // The rows the keyboard walks: the pasted-ref row (when present) on top,
  // then the ranked results. The active row follows its key; a key that left
  // the list (or none yet) falls back to the top row.
  const rowKeys = useMemo(
    () => [...(pastedRow ? [pastedRow.key] : []), ...results.map(keyOf)],
    [pastedRow, results],
  );
  const rowCount = rowKeys.length;
  const found = activeKey === null ? -1 : rowKeys.indexOf(activeKey);
  const activeIndex = found === -1 ? 0 : found;
  const resultOffset = pastedRow ? 1 : 0;

  // On the landing the selector is always visible, so a ⌘K "open" request is
  // consumed as a focus request instead of stacking a dialog on top.
  const selectorOpen = useUi((state) => state.selectorOpen);
  useEffect(() => {
    if (variant === "inline" && selectorOpen) {
      inputRef.current?.focus();
      closeSelector();
      // The inline selector doesn't remount on ⌘K, so this is its
      // "reopened" moment — refresh the recents tier here too.
      void client.invalidateQueries({ queryKey: ["recent-prs"] });
    }
  }, [variant, selectorOpen, client]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!rowCount) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActiveKey(rowKeys[(activeIndex + delta + rowCount) % rowCount] ?? null);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (opening) return;
      if (pastedRow && activeIndex === 0) {
        pastedRow.run();
        return;
      }
      const selected = results[activeIndex - resultOffset];
      if (selected) open(selected);
      else if (query.trim()) openFreeText(query.trim());
    }
  };

  const searching = hasQuery && (search.isFetching || query.trim() !== debouncedQuery);
  const remoteIssue = hasQuery
    ? search.isError
      ? search.error.message
      : search.data?.remoteError
    : undefined;
  const searchError = remoteIssue ?? (recents.isError ? recents.error.message : null);

  const status = ((): ReactNode => {
    if (opening) return <p className="pr-selector-status">Opening {query.trim()}…</p>;
    if (openError)
      return (
        <p className="pr-selector-status pr-selector-error" role="alert">
          Could not open: {openError}
        </p>
      );
    if (searchError)
      return (
        <p className="pr-selector-status pr-selector-error" role="alert">
          Search failed ({searchError}) — showing what purr knows locally.
        </p>
      );
    if (!rowCount) {
      if (searching || recents.isPending) return <p className="pr-selector-status">Searching…</p>;
      return (
        <p className="pr-selector-status">
          {query.trim()
            ? "No matches. Enter opens owner/repo#42, a PR URL, or a bare number."
            : "No recent pull requests. Type to search everything gh can see."}
        </p>
      );
    }
    return searching ? <p className="pr-selector-status">Searching…</p> : null;
  })();

  const box = (
    <div className={`pr-selector pr-selector-${variant}`}>
      <input
        ref={inputRef}
        // The selector is the page's single entry point; focus belongs here.
        // oxlint-disable-next-line no-autofocus
        autoFocus
        type="text"
        role="combobox"
        aria-expanded={rowCount > 0}
        aria-controls={listId}
        aria-activedescendant={rowCount ? `${listId}-${activeIndex}` : undefined}
        aria-autocomplete="list"
        aria-label="Open a pull request"
        placeholder="Search PRs — repo/title, #number, branch, URL…"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActiveKey(null);
          setOpenError(null);
        }}
        onKeyDown={onKeyDown}
      />
      {status}
      <ul role="listbox" id={listId} aria-label="Pull requests" className="pr-selector-list">
        {pastedRow && (
          <li
            key={pastedRow.key}
            id={`${listId}-0`}
            role="option"
            aria-selected={activeIndex === 0}
            className={
              activeIndex === 0 ? "pr-result pr-result-ref active" : "pr-result pr-result-ref"
            }
            onMouseEnter={() => setActiveKey(pastedRow.key)}
            onMouseDown={(event) => {
              // mousedown, not click: the input keeps focus and blur never races the open.
              event.preventDefault();
              pastedRow.run();
            }}
          >
            <span className="pr-result-title">{pastedRow.label}</span>
          </li>
        )}
        {results.map((pr, index) => (
          <li
            key={keyOf(pr)}
            id={`${listId}-${index + resultOffset}`}
            role="option"
            aria-selected={index + resultOffset === activeIndex}
            className={index + resultOffset === activeIndex ? "pr-result active" : "pr-result"}
            onMouseEnter={() => setActiveKey(keyOf(pr))}
            onMouseDown={(event) => {
              // mousedown, not click: the input keeps focus and blur never races the open.
              event.preventDefault();
              open(pr);
            }}
          >
            <Row pr={pr} />
          </li>
        ))}
      </ul>
    </div>
  );

  if (variant === "inline") return box;
  return (
    <div className="pr-selector-overlay">
      <button
        type="button"
        className="pr-selector-backdrop"
        aria-label="Close the PR selector"
        onClick={closeSelector}
      />
      {box}
    </div>
  );
};
