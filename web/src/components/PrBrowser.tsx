// The PR dashboard (design §3, feedback #18) — replaces the body of
// `Landing.tsx`. One mental model with the finder: an empty query on either
// surface lists what purr already knows; this is the "show me a table with
// filters" half of that story.
//
// DEVIATIONS from the design doc, concrete and listed here (see also the
// task report):
//
//  1. The search box is a PLAIN local-only fuzzy filter over the rows
//     already fetched (via `rankPrs`, the same ranker the finder uses) — it
//     does NOT additionally stream in a separate remote text-search tier
//     merged into the table. The design's §3.1 ("streams the remote tier in
//     below, exactly the finder's tiers") describes a fuller merge; ⌘K
//     remains the surface for an open-ended remote search. Reusing the
//     table's already-fetched ≤ 100 rows for instant local filtering covers
//     the common "find it in what I'm already looking at" case without
//     doubling the data model this component has to reconcile.
//  2. Author avatars are not fetched/rendered — the author column is a plain
//     login string. Avatars are a per-row image request the table's ≤ 100
//     rows would multiply; the existing hovercard remains a follow-up.
//
// RESOLVED, formerly deviations:
//  - The scope chip is now SHARED, live, with the finder's inline selector
//    (`lib/landingScope.ts`) — one chip, per the design, not an independent
//    one under a third `finderScope` variant.
//  - The "Unresolved" refinement is wired up (enables once the Created
//    filter is active, adds `?unresolved=1`). Its cost: MEASURED, not
//    estimated — `test/browseRoute.test.ts`'s fixture confirms 0 additional
//    gh spawns (the field rides the SAME `search(query:$q…)` call
//    `searchPrs` always makes; `withUnresolvedThreads` only widens that
//    call's own GraphQL selection set). The unmeasured part is GraphQL
//    POINT cost (`rateLimit.cost`) from the extra nested connection, which
//    would need a live call against real GitHub to observe and was not
//    spent for this pass — see src/github.ts's `REVIEW_THREADS_SELECTION`.
//  - The court column/"Waiting on you" refinement now run the REVIEW-STATE
//    LAYER's real `deriveCourt` (`lib/court.ts`), not a self-built
//    heuristic — via `lib/browseCourt.ts`'s adapter, which builds the best
//    `DeriveCourtInput` a search-based row can support. Two accepted gaps
//    from that adaptation (no per-row thread data; staleness approximated
//    by date, not head OID) are documented in `browseCourt.ts`'s own header
//    — neither one changes court's practical accuracy for the vast
//    majority of rows, and both were verified, not assumed, before adopting.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { BrowsePayload, BrowsePrRow, FinderScope, PrInvolvement } from "@purr/api-types";

import { openPr, openPrBackground } from "../actions.ts";
import { api } from "../api.ts";
import { deriveCourtForRow } from "../lib/browseCourt.ts";
import type { CourtVerdict } from "../lib/court.ts";
import { isSortDirection, type SortDirection } from "../lib/files.ts";
import {
  initialScope,
  loadRememberedScope,
  menuRepos,
  rememberScope,
  repoScopeOf,
  scopeLabel,
  scopeParam,
  widen,
} from "../lib/finderScope.ts";
import { rankPrs } from "../lib/fuzzy.ts";
import { setLandingScope, useLandingScope } from "../lib/landingScope.ts";
import {
  applyRefinements,
  groupByRepo,
  isStaleDays,
  REFINEMENTS,
  STALE_DAY_OPTIONS,
  type RefinementContext,
  type RefinementId,
  type StaleDays,
} from "../lib/prFilters.ts";
import { DEFAULT_INVOLVEMENT, INVOLVEMENT_BUTTONS } from "../lib/prInvolvement.ts";
import { prRefKey } from "../lib/prRef.ts";
import { isSortField, sortRows, type SortField } from "../lib/prSort.ts";
import { relativeTime } from "../lib/time.ts";
import { persistGlobal, readGlobal } from "../lib/uiState.ts";
import { browseRefetchInterval, useVisibleAndFocused } from "../lib/useBrowseRefresh.ts";
import { browseUrl, useBoot, useBrowsePrs, useRecentPrs, type BrowseParams } from "../queries.ts";
import { toast, useUi } from "../store.ts";

/** Statuses the design's degraded-mode banner covers (§3.7 / §2.7's vocabulary). */
const DEGRADED: ReadonlySet<string> = new Set(["rate-limited", "budget", "offline", "error"]);

const prUrl = (pr: BrowsePrRow): string =>
  `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;

/** Same guarded-clipboard shape as `DiffPane.tsx`'s `copyCommentLink`. */
const copyPrUrl = (pr: BrowsePrRow): void => {
  let clipboard: Clipboard | undefined;
  try {
    clipboard = navigator.clipboard;
  } catch {
    clipboard = undefined;
  }
  if (!clipboard) {
    toast("Could not copy link");
    return;
  }
  void clipboard
    .writeText(prUrl(pr))
    .then(() => toast("Link copied"))
    .catch(() => toast("Could not copy link"));
};

const openOnGithub = (pr: BrowsePrRow): void => {
  window.open(prUrl(pr), "_blank", "noopener");
};

/** A row carries a lot more than a ref (title, checks, reviews…); `openTab`
 * stores whatever it's handed as `pr`, so this is what keeps the store's
 * active-PR ref a plain `{owner, repo, number}` rather than a whole row —
 * the same narrowing `PrSelector.tsx`'s own `open` does. */
const refOf = ({
  owner,
  repo,
  number,
}: BrowsePrRow): { owner: string; repo: string; number: number } => ({
  owner,
  repo,
  number,
});

/** Row click/Enter: plain click opens (non-blocking, activates the tab);
 * ⌘/Ctrl-click opens in the background and keeps the dashboard on screen
 * (design §3.4). */
const onRowClick = (pr: BrowsePrRow, event: { metaKey: boolean; ctrlKey: boolean }): void => {
  if (event.metaKey || event.ctrlKey) openPrBackground(refOf(pr));
  else openPr(refOf(pr));
};

/** ✓ approved / ✎ changes requested / ○ required / – none (design §3.4). */
const REV_GLYPH: Record<string, string> = {
  APPROVED: "✓",
  CHANGES_REQUESTED: "✎",
  REVIEW_REQUIRED: "○",
};
const revGlyph = (decision: BrowsePrRow["reviewDecision"]): string =>
  decision === null ? "–" : (REV_GLYPH[decision] ?? "–");

/** Own compact glyph — `ChecksIndicator` expects the full per-check rollup
 * payload the search API doesn't return, only the head commit's aggregate
 * state, so this is a small dedicated mapping (deviation #4's sibling: same
 * color tokens, not the same component). */
const CHECKS_GLYPH: Record<string, { glyph: string; className: string }> = {
  SUCCESS: { glyph: "✓", className: "pr-browser-checks-success" },
  FAILURE: { glyph: "✗", className: "pr-browser-checks-failing" },
  ERROR: { glyph: "✗", className: "pr-browser-checks-failing" },
  PENDING: { glyph: "●", className: "pr-browser-checks-pending" },
  EXPECTED: { glyph: "●", className: "pr-browser-checks-pending" },
};
const ChecksGlyph = ({ checks }: { checks: BrowsePrRow["checks"] }): ReactNode => {
  const entry = checks === null ? null : CHECKS_GLYPH[checks];
  if (!entry) return <span className="pr-browser-checks-unknown">–</span>;
  return (
    <span className={entry.className} title={checks ?? undefined}>
      {entry.glyph}
    </span>
  );
};

/** Filled when it's the viewer's own move (`verdict.yours`), hollow
 * otherwise; the class also carries `side` for author/reviewers/nobody
 * styling. Tooltip is `deriveCourt`'s own `headline`+`why` — the real
 * heuristic's prose, not a re-derived string. */
const CourtDot = ({ verdict }: { verdict: CourtVerdict }): ReactNode => {
  const label = verdict.headline ? `${verdict.headline} — ${verdict.why}` : verdict.why;
  return (
    <span
      className={`pr-browser-court pr-browser-court-${verdict.side}${verdict.yours ? " pr-browser-court-yours" : ""}`}
      title={label}
      aria-label={label}
    >
      ●
    </span>
  );
};

/** A/R/V glyph cluster — author / requested-reviewer / already-reviewed.
 * `M` (mentioned) is only ever known while the Mentioned filter is active
 * (accepted gap §5), so it is derived from `filter`, not from a row field. */
const yourRole = (pr: BrowsePrRow, viewer: string | null, filter: PrInvolvement): string => {
  if (viewer === null) return "";
  const login = viewer.toLowerCase();
  const parts: string[] = [];
  if (pr.author?.toLowerCase() === login) parts.push("A");
  if (pr.reviewRequests.some((r) => r.login?.toLowerCase() === login)) parts.push("R");
  if (pr.latestReviews.some((r) => r.author.toLowerCase() === login)) parts.push("V");
  if (filter === "mentions") parts.push("M");
  return parts.join("");
};

/**
 * One table row. Module-scope, not defined inside `PrBrowser` — a component
 * defined INSIDE another component's body gets a fresh function identity on
 * every parent render, which makes React treat every render's `<Row/>` as a
 * different element TYPE and remount its `<tr>` from scratch. That is
 * silent in normal use but fatal to anything that holds a DOM reference
 * across a render (a test's `fireEvent.click(previouslyFoundRow)`, but also
 * a real browser's own text selection or focus inside a row) — the node
 * goes stale the moment anything upstream re-renders.
 */
const Row = ({
  pr,
  index,
  activeIndex,
  viewer,
  filter,
  repoColumnVisible,
  isOpenTab,
  onSelect,
}: {
  pr: BrowsePrRow;
  index: number;
  activeIndex: number;
  viewer: string | null;
  filter: PrInvolvement;
  repoColumnVisible: boolean;
  isOpenTab: boolean;
  onSelect: (key: string) => void;
}): ReactNode => {
  const verdict = deriveCourtForRow(pr, viewer);
  const role = yourRole(pr, viewer, filter);
  return (
    <tr
      className={index === activeIndex ? "pr-browser-row active" : "pr-browser-row"}
      aria-selected={index === activeIndex}
      onMouseEnter={() => onSelect(keyOf(pr))}
      onClick={(event) => onRowClick(pr, event)}
    >
      <td>
        <CourtDot verdict={verdict} />
      </td>
      {repoColumnVisible && (
        <td className="pr-browser-repo">
          {pr.owner}/{pr.repo}
        </td>
      )}
      <td className="pr-browser-number">#{pr.number}</td>
      <td className="pr-browser-title">
        {isOpenTab && <span className="pr-browser-open-tab-glyph">●</span>}
        {pr.title}
        {pr.isDraft && <span className="chip">draft</span>}
        {pr.labels.map((label) => (
          <span key={label.name} className="chip" style={{ background: `#${label.color}22` }}>
            {label.name}
          </span>
        ))}
      </td>
      <td className="pr-browser-author">{pr.author ?? ""}</td>
      <td className="pr-browser-role">{role}</td>
      <td className="pr-browser-rev" title={pr.reviewDecision ?? "no review"}>
        {revGlyph(pr.reviewDecision)}
      </td>
      <td>
        <ChecksGlyph checks={pr.checks} />
      </td>
      <td
        className={pr.unresolvedThreads ? "pr-browser-comments unresolved" : "pr-browser-comments"}
      >
        {pr.commentsCount}
      </td>
      <td className="pr-browser-created">{relativeTime(pr.createdAt)}</td>
      <td className="pr-browser-updated">{relativeTime(pr.updatedAt)}</td>
      <td className="pr-browser-row-actions">
        <button
          type="button"
          aria-label={`Copy link to ${pr.owner}/${pr.repo}#${pr.number}`}
          onClick={(event) => {
            event.stopPropagation();
            copyPrUrl(pr);
          }}
        >
          y
        </button>
        <button
          type="button"
          aria-label={`Open ${pr.owner}/${pr.repo}#${pr.number} on GitHub`}
          onClick={(event) => {
            event.stopPropagation();
            openOnGithub(pr);
          }}
        >
          o
        </button>
      </td>
    </tr>
  );
};

const DEFAULT_STALE_DAYS: StaleDays = 7;

/** Persisted browse prefs, read once at mount — later changes go through
 * `persistGlobal` from the setters below, same convention as every other
 * `uiState` consumer. */
const initialPrefs = () => {
  const saved = readGlobal();
  return {
    filter: saved.browseFilter ?? DEFAULT_INVOLVEMENT,
    // "Open" / "Recently closed" (design §3.2's state toggle) — the one
    // refinement-shaped control that DOES refetch, because it changes the
    // row set rather than filtering what's already in hand.
    state: saved.browseState ?? "open",
    sortField: saved.browseSortField ?? "updated",
    sortDirection: saved.browseSortDirection ?? "desc",
    groupByRepoOn: saved.browseGroupByRepo ?? false,
    refinements: new Set<RefinementId>(saved.browseRefinements ?? []),
    staleDays: saved.browseStaleDays ?? DEFAULT_STALE_DAYS,
  };
};

const keyOf = (pr: BrowsePrRow): string => prRefKey(pr);

export const PrBrowser = (): ReactNode => {
  const boot = useBoot(true).data;
  const currentRepo = boot?.currentRepo ?? null;
  const viewer = boot?.viewer ?? null;
  const recents = useRecentPrs();
  const tabs = useUi((state) => state.tabs);

  const [prefs, setPrefs] = useState(initialPrefs);
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [lastGoodRows, setLastGoodRows] = useState<BrowsePrRow[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingG = useRef(false);

  // SHARED with the finder's inline selector (`PrSelector.tsx` variant=
  // "inline") — one chip, per the design, via `lib/landingScope.ts`: an
  // explicit choice made in either surface is visible in the other on the
  // same render, and both persist under the SAME `finderScope.inline` slot.
  const chosenScope = useLandingScope();
  const remembered = useMemo(() => loadRememberedScope("inline"), []);
  const scope =
    chosenScope ??
    initialScope({
      currentPrRepo: null,
      remembered,
      bootRepo: currentRepo,
      recentRepo: recents.data?.prs[0]
        ? `${recents.data.prs[0].owner}/${recents.data.prs[0].repo}`
        : null,
    });

  const chooseScope = (next: FinderScope): void => {
    setLandingScope(next);
    rememberScope("inline", next);
    setMenuOpen(false);
  };

  const setFilter = (next: PrInvolvement): void => {
    setPrefs((prev) => ({ ...prev, filter: next }));
    persistGlobal({ browseFilter: next });
  };
  const setBrowseState = (next: "open" | "closed"): void => {
    setPrefs((prev) => ({ ...prev, state: next }));
    persistGlobal({ browseState: next });
  };
  const setSortField = (next: SortField): void => {
    setPrefs((prev) => ({ ...prev, sortField: next }));
    persistGlobal({ browseSortField: next });
  };
  const setSortDirection = (next: SortDirection): void => {
    setPrefs((prev) => ({ ...prev, sortDirection: next }));
    persistGlobal({ browseSortDirection: next });
  };
  const setGroupByRepoOn = (next: boolean): void => {
    setPrefs((prev) => ({ ...prev, groupByRepoOn: next }));
    persistGlobal({ browseGroupByRepo: next });
  };
  const setStaleDays = (next: StaleDays): void => {
    setPrefs((prev) => ({ ...prev, staleDays: next }));
    persistGlobal({ browseStaleDays: next });
  };
  const toggleRefinement = (id: RefinementId): void => {
    setPrefs((prev) => {
      const next = new Set(prev.refinements);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      persistGlobal({ browseRefinements: [...next] });
      return { ...prev, refinements: next };
    });
  };

  // Only `updated`/`created` are real fetch qualifiers; `court`/`checks` are
  // purely local re-orderings of whatever the server already returned
  // (sorted `updated-desc`, a reasonable base order for either).
  const fetchSort = prefs.sortField === "created" ? "created-desc" : "updated-desc";
  // The Created filter's own opt-in (src/browse.ts's `withUnresolvedThreads`
  // — never measured against a live budget, so it rides on the fetch only
  // when BOTH the filter that makes it meaningful AND the refinement that
  // consumes it are active).
  const unresolvedAvailable = prefs.filter === "author";
  const unresolvedThreads = unresolvedAvailable && prefs.refinements.has("unresolved");
  const browseParams: BrowseParams = {
    scope: scopeParam(scope),
    filter: prefs.filter,
    state: prefs.state,
    sort: fetchSort,
    recentlyClosed: prefs.state === "closed",
    unresolvedThreads,
  };

  // Gated per design §3.5: 60s while visible+focused, paused whenever the
  // LAST fetch itself landed in a degraded status (rate-limited/budget/
  // offline/error) OR the shared budget's `remaining` dropped under the
  // design's literal 500-point floor — see `useBrowseRefresh.ts`'s own doc
  // on why both checks are one render behind and why that's the right
  // tradeoff.
  const activeAndFocused = useVisibleAndFocused();
  const [lastRemoteStatus, setLastRemoteStatus] = useState<string | undefined>(undefined);
  const [lastRemaining, setLastRemaining] = useState<number | null | undefined>(undefined);
  const refetchInterval = browseRefetchInterval(activeAndFocused, lastRemoteStatus, lastRemaining);
  const browse = useBrowsePrs(browseParams, refetchInterval);

  useEffect(() => {
    if (!browse.data) return;
    setLastRemoteStatus(browse.data.remote.status);
    setLastRemaining(browse.data.remote.remaining);
    if (browse.data.remote.status === "ok") setLastGoodRows(browse.data.rows);
  }, [browse.data]);

  // "Load more" (design §3.5/§7): an imperative fetch per page, kept OUTSIDE
  // React Query's own cache (a cursor-keyed query per page would just be
  // more cache entries to invalidate together) and reset whenever the
  // FETCH KEY itself changes — a filter/scope/state/sort switch starts over
  // at page 1, but a same-key background refresh does not disturb pages
  // already loaded.
  const [extraRows, setExtraRows] = useState<BrowsePrRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => {
    setExtraRows([]);
    setNextCursor(undefined);
  }, [
    browseParams.scope,
    browseParams.filter,
    browseParams.state,
    browseParams.sort,
    browseParams.recentlyClosed,
    browseParams.unresolvedThreads,
  ]);
  const cursor = nextCursor ?? browse.data?.cursor;
  const loadMore = (): void => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    void api<BrowsePayload>(browseUrl(browseParams, cursor))
      .then((page) => {
        setExtraRows((prev) => [...prev, ...page.rows]);
        setNextCursor(page.cursor);
      })
      .catch(() => toast("Could not load more"))
      .finally(() => setLoadingMore(false));
  };

  const degraded = browse.data ? DEGRADED.has(browse.data.remote.status) : false;
  const rows = [...(degraded ? lastGoodRows : (browse.data?.rows ?? [])), ...extraRows];

  const textFiltered = useMemo(
    () => rankPrs(searchText, rows, () => 0, { scope }),
    [searchText, rows, scope],
  );
  const refinementCtx: RefinementContext = { viewer, now: Date.now(), staleDays: prefs.staleDays };
  const refined = useMemo(
    () => applyRefinements(textFiltered, prefs.refinements, refinementCtx),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- refinementCtx is a fresh object every render; its own fields are the real deps
    [textFiltered, prefs.refinements, viewer, prefs.staleDays],
  );
  const sorted = useMemo(
    () => sortRows(refined, prefs.sortField, prefs.sortDirection, viewer),
    [refined, prefs.sortField, prefs.sortDirection, viewer],
  );
  const groups = prefs.groupByRepoOn && scope.kind !== "repo" ? groupByRepo(sorted) : null;

  const rowKeys = useMemo(() => sorted.map(keyOf), [sorted]);
  const activeIndex = activeKey === null ? 0 : Math.max(rowKeys.indexOf(activeKey), 0);
  const activeRow = sorted[activeIndex] ?? null;

  const openTabKeys = useMemo(() => new Set(tabs.map(prRefKey)), [tabs]);

  const scopeLabelText = scopeLabel(scope);
  const filterLabel = INVOLVEMENT_BUTTONS.find((button) => button.id === prefs.filter)?.label ?? "";

  const moveActive = (delta: 1 | -1): void => {
    if (rowKeys.length === 0) return;
    const next = (activeIndex + delta + rowKeys.length) % rowKeys.length;
    setActiveKey(rowKeys[next] ?? null);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const typingInSearch = event.target === inputRef.current;
    if (event.key === "g" && !typingInSearch) {
      pendingG.current = true;
      return;
    }
    const wasPendingG = pendingG.current;
    pendingG.current = false;

    if (event.key === "/" && !typingInSearch) {
      event.preventDefault();
      inputRef.current?.focus();
      return;
    }
    if (event.key === "ArrowDown" || (!typingInSearch && event.key === "j")) {
      event.preventDefault();
      moveActive(1);
      return;
    }
    if (event.key === "ArrowUp" || (!typingInSearch && event.key === "k")) {
      event.preventDefault();
      moveActive(-1);
      return;
    }
    if (event.key === "Enter") {
      if (!activeRow) return;
      event.preventDefault();
      if (event.shiftKey) openPrBackground(refOf(activeRow));
      else openPr(refOf(activeRow));
      return;
    }
    if (!typingInSearch && /^[1-6]$/.test(event.key)) {
      const button = INVOLVEMENT_BUTTONS[Number(event.key) - 1];
      if (button) {
        event.preventDefault();
        setFilter(button.id);
      }
      return;
    }
    if (!typingInSearch && event.key === "r" && wasPendingG) {
      event.preventDefault();
      setGroupByRepoOn(!prefs.groupByRepoOn);
      return;
    }
    if (!typingInSearch && event.key === "y" && activeRow) {
      event.preventDefault();
      copyPrUrl(activeRow);
      return;
    }
    if (!typingInSearch && event.key === "o" && activeRow) {
      event.preventDefault();
      openOnGithub(activeRow);
    }
  };

  const repos = menuRepos(tabs, recents.data?.prs ?? []);

  const columns = scope.kind === "repo" ? 10 : 11;
  const repoColumnVisible = scope.kind !== "repo";

  const renderRow = (pr: BrowsePrRow, index: number): ReactNode => (
    <Row
      key={keyOf(pr)}
      pr={pr}
      index={index}
      activeIndex={activeIndex}
      viewer={viewer}
      filter={prefs.filter}
      repoColumnVisible={repoColumnVisible}
      isOpenTab={openTabKeys.has(keyOf(pr))}
      onSelect={setActiveKey}
    />
  );

  const tableBody = ((): ReactNode => {
    if (groups) {
      let index = 0;
      return groups.map(([repoKey, groupRows]) => (
        <>
          <tr key={`${repoKey}-header`} className="pr-browser-group-header">
            <td colSpan={columns}>{repoKey}</td>
          </tr>
          {groupRows.map((pr) => {
            const rowIndex = index;
            index += 1;
            return renderRow(pr, rowIndex);
          })}
        </>
      ));
    }
    return sorted.map((pr, index) => renderRow(pr, index));
  })();

  const emptyMessage = (): string => {
    const where = scope.kind === "global" ? "anywhere" : `in ${scopeLabelText}`;
    return `No ${filterLabel.toLowerCase()} pull requests ${where}.`;
  };

  const bannerFor = (): ReactNode => {
    if (!browse.data || !degraded) return null;
    const { status, resetAt, message } = browse.data.remote;
    if (status === "rate-limited" || status === "budget") {
      return (
        <p className="pr-browser-banner pr-browser-banner-warn" role="status">
          GitHub rate-limited{resetAt ? ` — refresh in a moment` : ""}. Showing what purr already
          has.
        </p>
      );
    }
    if (status === "offline") {
      return (
        <p className="pr-browser-banner pr-browser-banner-warn" role="status">
          Offline — showing what purr already has.
        </p>
      );
    }
    return (
      <p className="pr-browser-banner pr-browser-banner-error" role="alert">
        {message ?? "Search failed"} — showing what purr already has.
      </p>
    );
  };

  return (
    <div className="pr-browser" onKeyDown={onKeyDown}>
      <div className="pr-browser-searchbar">
        {scopeLabelText !== null && (
          <span className="pr-scope-chip">
            <button
              type="button"
              className="pr-scope-chip-name"
              aria-label={`Scope: ${scopeLabelText}. Change scope`}
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(!menuOpen)}
            >
              {scopeLabelText}
            </button>
            <button
              type="button"
              className="pr-scope-chip-widen"
              aria-label={`Widen scope from ${scopeLabelText}`}
              onClick={() => chooseScope(widen(scope))}
            >
              ×
            </button>
          </span>
        )}
        <input
          ref={inputRef}
          type="text"
          aria-label="Filter visible pull requests"
          placeholder="Filter…"
          value={searchText}
          onChange={(event) => setSearchText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Backspace" && !searchText && scope.kind !== "global") {
              event.preventDefault();
              chooseScope(widen(scope));
            }
          }}
        />
      </div>
      {menuOpen && (
        <ul className="pr-scope-menu" aria-label="Choose a scope">
          {repos.map((name) => (
            <li key={name}>
              <button
                type="button"
                onClick={() => {
                  const next = repoScopeOf(name);
                  if (next) chooseScope(next);
                }}
              >
                {name}
              </button>
            </li>
          ))}
          <li>
            <button type="button" onClick={() => chooseScope({ kind: "global" })}>
              Everywhere
            </button>
          </li>
        </ul>
      )}

      <div className="pr-browser-filters" role="group" aria-label="Involvement">
        {INVOLVEMENT_BUTTONS.map((button) => (
          <button
            key={button.id}
            type="button"
            className="btn btn-toggle"
            aria-pressed={prefs.filter === button.id}
            onClick={() => setFilter(button.id)}
          >
            {button.label}
          </button>
        ))}
      </div>

      <div className="pr-browser-refine" role="group" aria-label="Refine">
        <div className="pr-browser-state" role="group" aria-label="State">
          <button
            type="button"
            className="btn btn-toggle"
            aria-pressed={prefs.state === "open"}
            onClick={() => setBrowseState("open")}
          >
            Open
          </button>
          <button
            type="button"
            className="btn btn-toggle"
            aria-pressed={prefs.state === "closed"}
            onClick={() => setBrowseState("closed")}
          >
            Recently closed
          </button>
        </div>
        {REFINEMENTS.map((refinement) => {
          const disabled =
            (refinement.id === "waitingOnYou" && viewer === null) ||
            (refinement.id === "unresolved" && !unresolvedAvailable);
          return (
            <button
              key={refinement.id}
              type="button"
              className="btn btn-toggle"
              aria-pressed={prefs.refinements.has(refinement.id)}
              disabled={disabled}
              title={
                refinement.id === "unresolved" && !unresolvedAvailable
                  ? "Only counted for the Created filter (an opt-in extra fetch)"
                  : disabled
                    ? "No signed-in viewer"
                    : undefined
              }
              onClick={() => toggleRefinement(refinement.id)}
            >
              {refinement.label}
            </button>
          );
        })}
        {prefs.refinements.has("stale") && (
          <select
            aria-label="Stale threshold"
            value={prefs.staleDays}
            onChange={(event) => {
              const days = Number(event.target.value);
              if (isStaleDays(days)) setStaleDays(days);
            }}
          >
            {STALE_DAY_OPTIONS.map((days) => (
              <option key={days} value={days}>
                {days}d
              </option>
            ))}
          </select>
        )}
        {scope.kind !== "repo" && (
          <button
            type="button"
            className="btn btn-toggle"
            aria-pressed={prefs.groupByRepoOn}
            onClick={() => setGroupByRepoOn(!prefs.groupByRepoOn)}
          >
            Group by repo
          </button>
        )}
        <label className="pr-browser-sort">
          Sort:
          <select
            aria-label="Sort field"
            value={prefs.sortField}
            onChange={(event) => {
              if (isSortField(event.target.value)) setSortField(event.target.value);
            }}
          >
            <option value="updated">Updated</option>
            <option value="created">Created</option>
            <option value="court">Court</option>
            <option value="checks">Checks</option>
          </select>
          <select
            aria-label="Sort direction"
            value={prefs.sortDirection}
            onChange={(event) => {
              if (isSortDirection(event.target.value)) setSortDirection(event.target.value);
            }}
          >
            <option value="desc">↓</option>
            <option value="asc">↑</option>
          </select>
        </label>
      </div>

      {bannerFor()}

      {browse.isPending ? (
        <p className="pr-browser-status">Loading…</p>
      ) : sorted.length === 0 ? (
        <p className="pr-browser-status">
          {rows.length === 0
            ? emptyMessage()
            : `${rows.length} pull requests hidden by refinements — `}
          {rows.length > 0 && (
            <button
              type="button"
              className="pr-browser-clear-refinements"
              onClick={() => {
                setPrefs((prev) => ({ ...prev, refinements: new Set() }));
                persistGlobal({ browseRefinements: [] });
              }}
            >
              clear
            </button>
          )}
        </p>
      ) : (
        <table className="pr-browser-table">
          <thead>
            <tr>
              <th aria-label="Court" />
              {scope.kind !== "repo" && <th>Repo</th>}
              <th>#</th>
              <th>Title</th>
              <th>Author</th>
              <th aria-label="Your role" />
              <th aria-label="Review">Rev</th>
              <th aria-label="Checks">CI</th>
              <th aria-label="Comments">💬</th>
              <th>Created</th>
              <th>Updated</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>{tableBody}</tbody>
        </table>
      )}
      {browse.data && browse.data.total > rows.length && !degraded && (
        <p className="pr-browser-footer">
          Showing {rows.length} of {browse.data.total} — narrow the scope
          {cursor && (
            <>
              , or{" "}
              <button
                type="button"
                className="pr-browser-load-more"
                disabled={loadingMore}
                onClick={loadMore}
              >
                {loadingMore ? "loading…" : "load more"}
              </button>
            </>
          )}
          .
        </p>
      )}
    </div>
  );
};
