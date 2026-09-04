// The PR selector: a hand-rolled command-palette combobox. Local recents
// answer instantly; the gh-backed server search merges in after a debounce;
// the fuzzy scorer ranks the union against the live query. `inline` is the
// landing page's main UI; `dialog` overlays a PR view (⌘K / the tab strip's +).

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { SearchResultPr } from "@purr/api-types";

import { openPr, openPrFromText } from "../actions.ts";
import { rankPrs } from "../lib/fuzzy.ts";
import { relativeTime } from "../lib/time.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { usePrSearch, useRecentPrs } from "../queries.ts";
import { useUi } from "../store.ts";

const MAX_RESULTS = 20;
const SEARCH_DEBOUNCE_MS = 250;

const keyOf = (pr: SearchResultPr): string => `${pr.owner}/${pr.repo}#${pr.number}`;

/** Recents first, then search hits, deduplicated — mirrors the server merge. */
const mergeCandidates = (
  recents: SearchResultPr[],
  searched: SearchResultPr[],
): SearchResultPr[] => {
  const seen = new Set<string>();
  const merged: SearchResultPr[] = [];
  for (const pr of [...recents, ...searched]) {
    if (seen.has(keyOf(pr))) continue;
    seen.add(keyOf(pr));
    merged.push(pr);
  }
  return merged;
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

export const PrSelector = ({ variant }: { variant: "inline" | "dialog" }): ReactNode => {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const recents = useRecentPrs();
  const debouncedQuery = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);
  const search = usePrSearch(debouncedQuery);

  // Remote results (and their errors) only exist while there is a live
  // query; a cleared input is recents-only even before the debounce settles.
  const hasQuery = query.trim().length > 0;
  const results = useMemo(() => {
    const merged = mergeCandidates(
      recents.data?.prs ?? [],
      hasQuery ? (search.data?.prs ?? []) : [],
    );
    return rankPrs(query, merged).slice(0, MAX_RESULTS);
  }, [recents.data, search.data, query, hasQuery]);

  // The active row follows the results: reset on a new query, clamp on shrink.
  const activeIndex = Math.min(active, Math.max(results.length - 1, 0));

  // On the landing the selector is always visible, so a ⌘K "open" request is
  // consumed as a focus request instead of stacking a dialog on top.
  const selectorOpen = useUi((state) => state.selectorOpen);
  useEffect(() => {
    if (variant === "inline" && selectorOpen) {
      inputRef.current?.focus();
      closeSelector();
    }
  }, [variant, selectorOpen]);

  const openFreeText = (text: string): void => {
    setOpening(true);
    setOpenError(null);
    openPrFromText(text)
      .catch((error: unknown) => {
        setOpenError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setOpening(false));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!results.length) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActive((activeIndex + delta + results.length) % results.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (opening) return;
      const selected = results[activeIndex];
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
    if (!results.length) {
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
        aria-expanded={results.length > 0}
        aria-controls={listId}
        aria-activedescendant={results.length ? `${listId}-${activeIndex}` : undefined}
        aria-autocomplete="list"
        aria-label="Open a pull request"
        placeholder="Search PRs — repo, #number, title, branch…"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
          setOpenError(null);
        }}
        onKeyDown={onKeyDown}
      />
      {status}
      <ul role="listbox" id={listId} aria-label="Pull requests" className="pr-selector-list">
        {results.map((pr, index) => (
          <li
            key={keyOf(pr)}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={index === activeIndex}
            className={index === activeIndex ? "pr-result active" : "pr-result"}
            onMouseEnter={() => setActive(index)}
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
