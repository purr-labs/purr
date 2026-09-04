// The PR dashboard (design §3, feedback #18) — replaces the body of
// `Landing.tsx`. One mental model with the finder: an empty query on either
// surface lists what purr already knows; this is the "show me a table with
// filters" half of that story.
//
// DEVIATIONS from the design doc, concrete and listed here (see also the
// task report):
//
//  1. The local filter box is a PLAIN local-only fuzzy filter over the rows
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

import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type {
  BrowsePayload,
  BrowsePrRow,
  FinderScope,
  PrInvolvement,
  RemoteSearchState,
} from "@purr/api-types";

import { openPr, openPrBackground } from "../actions.ts";
import { api } from "../api.ts";
import { HeaderSettingsSlot } from "./HeaderSettingsSlot.tsx";
import { SearchIcon, SyncIcon } from "./icons.tsx";
import { OfflineIndicator } from "./OfflineIndicator.tsx";
import { ScopeMenu } from "./ScopeMenu.tsx";
import { ButtonProgress, LoadingLine, SkeletonRows } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import {
  BROWSE_COMPACT_QUERY,
  BROWSE_LABEL_CHIP_LIMIT,
  browseColumns,
  type BrowseColumn,
  type BrowseColumnId,
} from "../lib/browseColumns.ts";
import { deriveCourtForRow, effectiveReviewDecision } from "../lib/browseCourt.ts";
import type { CourtVerdict } from "../lib/court.ts";
import { isSortDirection, type SortDirection } from "../lib/files.ts";
import {
  initialScope,
  loadRememberedScope,
  rememberScope,
  scopeLabel,
  scopeMenuChoices,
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
import { identityFromBrowseRow } from "../lib/tabIdentity.ts";
import { relativeTime, secondsUntil } from "../lib/time.ts";
import { persistGlobal, readGlobal } from "../lib/uiState.ts";
import { browseRefetchInterval, useVisibleAndFocused } from "../lib/useBrowseRefresh.ts";
import { useMediaQuery } from "../lib/useMediaQuery.ts";
import {
  browseUrl,
  useBoot,
  useBrowsePrs,
  useOpenTabCourtVerdicts,
  useRecentPrs,
  type BrowseParams,
} from "../queries.ts";
import { openExclusiveModal, toast, upsertTabIdentity, useUi } from "../store.ts";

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

const pluralPr = (n: number): string => `${n} pull request${n === 1 ? "" : "s"}`;

/**
 * The degraded-fetch banner (design §3.5/§3.7). F17: this used to render a
 * static "refresh in a moment" whenever `resetAt` was present, instead of
 * the live countdown the spec actually promises — mirrors
 * `PrSelector.tsx`'s own `RemoteStatus` (same `secondsUntil` helper, so the
 * two surfaces' countdowns can't drift apart). Module-scope for the same
 * reason `Row` is: a component defined inside `PrBrowser`'s body would get
 * remounted (and its own `setInterval` restarted) on every parent render.
 */
const DegradedBanner = ({ remote }: { remote: RemoteSearchState }): ReactNode => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const limited = remote.status === "rate-limited" || remote.status === "budget";
  useEffect(() => {
    if (!limited || remote.resetAt === undefined) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [limited, remote.resetAt]);

  if (limited) {
    const seconds = secondsUntil(remote.resetAt, nowMs);
    return (
      <p className="pr-browser-banner pr-browser-banner-warn" role="status">
        GitHub rate-limited{seconds === null ? "" : ` — retry in ${seconds}s`}. Showing what purr
        already has.
      </p>
    );
  }
  if (remote.status === "offline") {
    return (
      <p className="pr-browser-banner pr-browser-banner-warn" role="status">
        Offline — showing what purr already has.
      </p>
    );
  }
  return (
    <p className="pr-browser-banner pr-browser-banner-error" role="alert">
      {remote.message ?? "Search failed"} — showing what purr already has.
    </p>
  );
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
 * (design §3.4). The row's own title/author/state ride along as the new tab's
 * identity snapshot (tab-identity design §5) — free, and it is what a
 * BACKGROUND tab (no session, possibly ever) has to live on. `at` is the
 * fetch time of the page this row came from, never `Date.now()`: the snapshot
 * must not claim to be fresher than the data it was made from. */
const onRowClick = (
  pr: BrowsePrRow,
  at: number,
  event: { metaKey: boolean; ctrlKey: boolean },
): void => {
  const identity = identityFromBrowseRow(pr, at);
  if (event.metaKey || event.ctrlKey) openPrBackground(refOf(pr), identity);
  else openPr(refOf(pr), identity);
};

/**
 * ✓ approved / ✎ changes requested / 💬 commented / ○ requested-or-required
 * / – none (design §3.4, extended). Reads the REVIEWER-DERIVED decision
 * (`effectiveReviewDecision`), not the raw `BrowsePrRow.reviewDecision` —
 * that field is GitHub's branch-protection verdict, `""` -> `null`
 * UNCONDITIONALLY on any repo without required-reviewer protection,
 * regardless of how many people actually approved or requested changes
 * (verified live on purr's own repo — F2). `REVIEW_REQUIRED` is the one
 * exception: it IS the raw field, read directly, because it is exactly the
 * branch-protection signal with no reviewer-derived equivalent — and the
 * one case that already reads correctly on an unprotected repo (it simply
 * never appears there).
 */
const REV_GLYPH: Record<ReturnType<typeof effectiveReviewDecision>, string> = {
  APPROVED: "✓",
  CHANGES_REQUESTED: "✎",
  COMMENTED: "💬",
  REQUESTED: "○",
  NONE: "–",
};

const revGlyph = (pr: BrowsePrRow): string =>
  pr.reviewDecision === "REVIEW_REQUIRED" ? "○" : REV_GLYPH[effectiveReviewDecision(pr)];

const revTitle = (pr: BrowsePrRow): string => {
  if (pr.reviewDecision === "REVIEW_REQUIRED") return "REVIEW_REQUIRED";
  const decision = effectiveReviewDecision(pr);
  return decision === "NONE" ? "no review" : decision;
};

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
    // The repo convention is the rich `Tooltip`, not a native `title` —
    // see the README's "no browser titles".
    <Tooltip content={checks}>
      <span className={entry.className}>{entry.glyph}</span>
    </Tooltip>
  );
};

/** Filled when it's the viewer's own move (`verdict.yours`), hollow
 * otherwise; the class also carries `side` for author/reviewers/nobody
 * styling. Tooltip is `deriveCourt`'s own `headline`+`why` — the real
 * heuristic's prose, not a re-derived string. `threadBlind` (item 6,
 * final-batch review) says so explicitly when this verdict came from
 * `browseCourt.ts`'s adapter (no per-row thread data) rather than the
 * header's own full-fidelity session+review payload — so this dot never
 * reads as equally authoritative as a verdict that actually had thread
 * data to work with. */
const CourtDot = ({
  verdict,
  threadBlind,
}: {
  verdict: CourtVerdict;
  threadBlind: boolean;
}): ReactNode => {
  const label = verdict.headline ? `${verdict.headline} — ${verdict.why}` : verdict.why;
  const tooltip = threadBlind ? `${label} (without thread data)` : label;
  return (
    // The repo convention is the rich `Tooltip`, not a native `title`. No
    // `tabIndex` here (unlike `Header.tsx`'s single court/state chip): this
    // glyph repeats up to 100 times per page, and each row is already
    // keyboard-reachable via j/k, not Tab — adding a tab stop per row would
    // make Tab-only navigation of the page impractical. `aria-label` still
    // carries the same text to a screen reader without needing focus.
    <Tooltip content={tooltip}>
      <span
        className={`pr-browser-court pr-browser-court-${verdict.side}${verdict.yours ? " pr-browser-court-yours" : ""}`}
        aria-label={tooltip}
      >
        ●
      </span>
    </Tooltip>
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
 * Each column's header cell, keyed the same way the row's cells are, so the
 * `<thead>` is generated from `columns` rather than hand-ordered beside it.
 * The glyph columns carry an `aria-label` and no visible text — a header
 * reading "●" or "y" would be noise for a sighted reader and nonsense for a
 * screen reader.
 */
const COLUMN_HEADERS: Record<BrowseColumnId, { children?: ReactNode; "aria-label"?: string }> = {
  court: { "aria-label": "Court" },
  repo: { children: "Repo" },
  number: { children: "#" },
  title: { children: "Title" },
  author: { children: "Author" },
  role: { "aria-label": "Your role" },
  rev: { children: "Rev", "aria-label": "Review" },
  checks: { children: "CI", "aria-label": "Checks" },
  comments: { children: "💬", "aria-label": "Comments" },
  created: { children: "Created" },
  updated: { children: "Updated" },
  actions: { "aria-label": "Actions" },
};

/**
 * A tooltip body that names an action AND shows the key that runs it — the
 * app's convention for a control whose visible glyph IS its key hint
 * (`Header.tsx` spells its keys into the tooltip text instead, because its
 * glyphs are icons that already say what they do). The `<kbd>` is the
 * accessible, styleable form of "press this"; the trigger keeps its own
 * `aria-label`, so the accessible NAME is still the action, never the key.
 */
const KeyHintTip = ({ label, hint }: { label: string; hint: string }): ReactNode => (
  <>
    {label} <kbd>{hint}</kbd>
  </>
);

/**
 * A row's GitHub labels, as chips — capped at `BROWSE_LABEL_CHIP_LIMIT` with
 * a "+N" for the rest.
 *
 * Two reasons for the cap: the table is `table-layout: fixed`, so a long
 * label list has nowhere to go but DOWN, and a row that grows to two lines
 * for its labels breaks the scan rhythm of every row around it (a real
 * six-label PR measured 52px against its neighbours' 33px). The chips share
 * the PR view's own label-chip shape — one flex container, one gap token,
 * `vertical-align: middle` against the title — rather than the bare
 * `.chip` siblings this used to render with no spacing between them at all.
 */
const LabelChips = ({ labels }: { labels: BrowsePrRow["labels"] }): ReactNode => {
  if (labels.length === 0) return null;
  const shown = labels.slice(0, BROWSE_LABEL_CHIP_LIMIT);
  const rest = labels.slice(BROWSE_LABEL_CHIP_LIMIT);
  return (
    <span className="pr-browser-labels">
      {shown.map((label) => (
        <span key={label.name} className="chip" style={{ background: `#${label.color}22` }}>
          {label.name}
        </span>
      ))}
      {rest.length > 0 && (
        <Tooltip content={rest.map((label) => label.name).join(", ")}>
          <span className="chip pr-browser-labels-more">+{rest.length}</span>
        </Tooltip>
      )}
    </span>
  );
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
  columns,
  isOpenTab,
  fullFidelityVerdict,
  rowsAt,
  onSelect,
}: {
  pr: BrowsePrRow;
  index: number;
  activeIndex: number;
  viewer: string | null;
  filter: PrInvolvement;
  /** The visible column set, in order — the SAME list the `<colgroup>` and
   * the `<thead>` are built from, so a row can never hand a cell to the
   * wrong `<col>`'s width. See `lib/browseColumns.ts`. */
  columns: readonly BrowseColumn[];
  isOpenTab: boolean;
  /** When the page these rows came from was fetched — the `asOf` any identity
   * snapshot taken from this row is stamped with. */
  rowsAt: number;
  /** The header's own full-fidelity verdict, when this row is ALSO an open
   * tab with a session+review payload already cached (item 6, final-batch
   * review) — `undefined` otherwise, in which case `deriveCourtForRow`'s
   * thread-blind adapter is the best this row can do, and `CourtDot` says
   * so in its tooltip rather than presenting it as equally authoritative. */
  fullFidelityVerdict: CourtVerdict | undefined;
  onSelect: (key: string) => void;
}): ReactNode => {
  const verdict = fullFidelityVerdict ?? deriveCourtForRow(pr, viewer);
  const role = yourRole(pr, viewer, filter);
  const ref = `${pr.owner}/${pr.repo}#${pr.number}`;
  // Keyed by column id and rendered through `columns` below — never as a
  // hand-ordered JSX list. See `lib/browseColumns.ts` for why.
  const cells: Record<BrowseColumnId, ReactNode> = {
    court: (
      <td key="court" className="pr-browser-court-cell">
        <CourtDot verdict={verdict} threadBlind={fullFidelityVerdict === undefined} />
      </td>
    ),
    repo: (
      <td key="repo" className="pr-browser-repo">
        {/* Truncation (the shared cell rule clips every fixed-width column —
         * see `.pr-browser-table td`) would otherwise silently eat the tail
         * of a long `owner/repo`, so the full ref is one hover away, the
         * same treatment the title gets. */}
        <Tooltip content={`${pr.owner}/${pr.repo}`}>
          <span className="pr-browser-repo-text">
            {pr.owner}/{pr.repo}
          </span>
        </Tooltip>
      </td>
    ),
    number: (
      <td key="number" className="pr-browser-number">
        #{pr.number}
      </td>
    ),
    title: (
      <td key="title" className="pr-browser-title">
        {/* The flex line lives on this wrapper, not on the `<td>` — see
         * `.pr-browser-title-inner`/`.pr-browser-row-actions` in styles.css
         * for what `display: flex` on a table cell costs. */}
        <span className="pr-browser-title-inner">
          {isOpenTab && <span className="pr-browser-open-tab-glyph">●</span>}
          {/* F15: the title text alone gets the ellipsis treatment — the
           * glyph/chips beside it stay full-size regardless of how long the
           * title is, rather than the whole cell (and everything in it)
           * getting clipped together. The repo convention is the rich
           * `Tooltip`, not a native `title`; unlike `Header.tsx`'s own
           * truncation-aware title, this always shows on hover rather than
           * measuring actual overflow per row — a deliberate simplification
           * for a column repeated up to 100 times per page. No `tabIndex`
           * either, for the same reason `CourtDot` skips it — see its own
           * comment. */}
          <Tooltip content={pr.title}>
            <span className="pr-browser-title-text">{pr.title}</span>
          </Tooltip>
          {pr.state !== "OPEN" && (
            <span className="chip pr-browser-state-badge">
              {pr.state === "MERGED" ? "merged" : "closed"}
            </span>
          )}
          {pr.isDraft && <span className="chip">draft</span>}
          <LabelChips labels={pr.labels} />
        </span>
      </td>
    ),
    author: (
      <td key="author" className="pr-browser-author">
        {pr.author ?? ""}
      </td>
    ),
    role: (
      <td key="role" className="pr-browser-role">
        {role}
      </td>
    ),
    rev: (
      <Tooltip key="rev" content={revTitle(pr)}>
        <td className="pr-browser-rev">{revGlyph(pr)}</td>
      </Tooltip>
    ),
    checks: (
      <td key="checks" className="pr-browser-checks">
        <ChecksGlyph checks={pr.checks} />
      </td>
    ),
    comments: (
      <td
        key="comments"
        className={pr.unresolvedThreads ? "pr-browser-comments unresolved" : "pr-browser-comments"}
      >
        {pr.commentsCount}
      </td>
    ),
    created: (
      <td key="created" className="pr-browser-created">
        {relativeTime(pr.createdAt)}
      </td>
    ),
    updated: (
      <td key="updated" className="pr-browser-updated">
        {relativeTime(pr.updatedAt)}
      </td>
    ),
    // Item 4: a plain table cell with an inline-flex wrapper INSIDE it — this
    // used to be `display: flex` on the `<td>` itself, which takes the cell
    // out of the table's own layout: it stopped stretching to the row's
    // height (30px inside a 33px row, 30px inside a 52px one), lost the
    // `vertical-align: middle` every other cell has, and left its
    // border-bottom floating short of the row's. The buttons' `y`/`o` are
    // KEY HINTS, not names — the name is the `aria-label`, the tooltip
    // spells the action out and renders the key as a `<kbd>`.
    actions: (
      <td key="actions" className="pr-browser-row-actions">
        <span className="pr-browser-row-actions-inner">
          <Tooltip content={<KeyHintTip label={`Copy link to ${ref}`} hint="y" />}>
            <button
              type="button"
              aria-label={`Copy link to ${ref}`}
              onClick={(event) => {
                event.stopPropagation();
                copyPrUrl(pr);
              }}
            >
              <kbd>y</kbd>
            </button>
          </Tooltip>
          <Tooltip content={<KeyHintTip label="Open on GitHub" hint="o" />}>
            <button
              type="button"
              aria-label={`Open ${ref} on GitHub`}
              onClick={(event) => {
                event.stopPropagation();
                openOnGithub(pr);
              }}
            >
              <kbd>o</kbd>
            </button>
          </Tooltip>
        </span>
      </td>
    ),
  };
  return (
    <tr
      className={index === activeIndex ? "pr-browser-row active" : "pr-browser-row"}
      aria-selected={index === activeIndex}
      // F17: `onMouseEnter` used to move the KEYBOARD cursor to whatever row
      // the mouse happened to pass over — casually moving the mouse (no
      // click) silently redirected what Enter/y/o would act on next. Pure
      // hover styling already exists in CSS (`.pr-browser-row:hover`), so
      // there is nothing left needing this handler; `onSelect` now fires
      // only from an explicit click.
      onClick={(event) => {
        onSelect(keyOf(pr));
        onRowClick(pr, rowsAt, event);
      }}
    >
      {columns.map((column) => cells[column.id])}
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
  const containerRef = useRef<HTMLDivElement>(null);
  // Whichever of the two scope-menu triggers is currently rendered — the
  // chip's own name button, or its global-scope "Search in owner/repo…"
  // stand-in — never both at once, so one ref covers either: `ScopeMenu`'s
  // `onClose` refocuses it, matching `PrSelector.tsx`'s own chip.
  const scopeTriggerRef = useRef<HTMLButtonElement>(null);
  const pendingG = useRef(false);

  // F6: the keyboard layer (`onKeyDown` below) lives on this DIV, but a
  // keydown event only ever reaches a listener if the event's TARGET is
  // the element itself or one of its descendants — a div with no
  // `tabIndex` is never a valid focus target, so until the user clicked
  // something focusable INSIDE the table (a row, the search box), every
  // keystroke's target was `document.body` and never bubbled in at all.
  // `tabIndex={-1}` makes the container programmatically focusable
  // (without adding it to the Tab order — there's nothing to visibly focus
  // ON, it's a capture zone) and this effect claims focus once on mount,
  // so `/`, `j`/`k`, `1`-`6` etc. all work the instant the dashboard opens.
  useEffect(() => {
    containerRef.current?.focus();
  }, []);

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
  // `browse.isFetching` is true for a silent background poll too (the
  // refetch interval above) — spinning the toolbar icon on every one of
  // those would animate the chrome every few seconds with nothing the user
  // did to explain it. Tracked separately so only an explicit click spins
  // the icon, the same split Header's own refresh button makes between its
  // in-flight action key and the header's other, unrelated polls.
  const [manualRefreshing, setManualRefreshing] = useState(false);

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
    // F5: `lastGoodRows` degrade-fallback was NOT keyed by the fetch — a
    // filter/scope/state/sort switch that then degrades before its first
    // success showed the PREVIOUS key's stale rows under the NEW button
    // (e.g. Created's rows under Involved's pressed state). Clearing it in
    // the same effect that already resets "load more" for a key change
    // keeps both invariants next to each other instead of drifting apart.
    setLastGoodRows([]);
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
  // When these rows were fetched — what an identity snapshot taken from one is
  // stamped with (never `Date.now()`, which would claim a stale row is fresh).
  const rowsAt = browse.dataUpdatedAt;

  const textFiltered = useMemo(
    () => rankPrs(searchText, rows, () => 0, { scope }),
    [searchText, rows, scope],
  );
  const refinementCtx: RefinementContext = { viewer, now: Date.now(), staleDays: prefs.staleDays };
  // F8: `prefs.refinements` PERSISTS across filter switches and relaunches,
  // but "Unresolved"'s own button is only enabled under the Created
  // filter (`unresolvedAvailable` above) — a stale `unresolved: true` from
  // a previous session applied unconditionally under every OTHER filter
  // too, where `unresolvedThreads` was never fetched for a row, so the
  // predicate (`(pr.unresolvedThreads ?? 0) > 0`) failed for every row: an
  // empty table behind a disabled button, with no visible refinement chip
  // to explain why. Drop it from the ACTIVE set whenever its button isn't
  // enabled, without touching the persisted preference itself — flipping
  // back to Created still shows it toggled on.
  const activeRefinements = useMemo(() => {
    if (unresolvedAvailable || !prefs.refinements.has("unresolved")) return prefs.refinements;
    const next = new Set(prefs.refinements);
    next.delete("unresolved");
    return next;
  }, [prefs.refinements, unresolvedAvailable]);
  const refined = useMemo(
    () => applyRefinements(textFiltered, activeRefinements, refinementCtx),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- refinementCtx is a fresh object every render; its own fields are the real deps
    [textFiltered, activeRefinements, viewer, prefs.staleDays],
  );
  const sorted = useMemo(
    () => sortRows(refined, prefs.sortField, prefs.sortDirection, viewer),
    [refined, prefs.sortField, prefs.sortDirection, viewer],
  );
  const groups = prefs.groupByRepoOn && scope.kind !== "repo" ? groupByRepo(sorted) : null;

  const rowKeys = useMemo(() => sorted.map(keyOf), [sorted]);
  // F17: a refetch that drops the previously active row (merged out of an
  // "open" filter, say) used to clamp the missing index to 0 — snapping
  // the keyboard cursor to the TOP row as if the user had pressed Home, not
  // just losing track of where they were. `-1` (no `Row` ever matches it)
  // is a deliberately unforced "nothing's active right now" instead;
  // `activeKey === null` (never selected yet) is the one case that still
  // defaults to row 0, so Enter works immediately on a fresh table.
  const activeIndex = activeKey === null ? 0 : rowKeys.indexOf(activeKey);
  const activeRow = activeIndex >= 0 ? (sorted[activeIndex] ?? null) : null;

  const openTabKeys = useMemo(() => new Set(tabs.map(prRefKey)), [tabs]);
  // Free consistency (tab-identity design §5's "dashboard rows render" row):
  // every fetched row that happens to BE an open tab refreshes that tab's
  // identity snapshot. The dashboard paid for these rows already, and the
  // newest-wins merge means a row can never regress a fresher session's
  // fields — it only fills in what the strip didn't know.
  useEffect(() => {
    for (const row of rows) {
      if (!openTabKeys.has(keyOf(row))) continue;
      const identity = identityFromBrowseRow(row, rowsAt);
      if (identity) upsertTabIdentity(refOf(row), identity);
    }
    // `rows` is a fresh array every render (it concatenates paged results), so
    // its own FETCH TIME is the dependency that actually marks a new answer.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [rowsAt, extraRows, openTabKeys]);
  // Item 6 (final-batch review): reuse the header's own full-fidelity
  // verdict for any row that's ALSO an open tab with a session+review
  // payload already cached — see the hook's own doc for why two DIFFERENT
  // verdicts for the same PR on one screen is the bug this closes.
  const fullFidelityVerdicts = useOpenTabCourtVerdicts(tabs, viewer);

  const scopeLabelText = scopeLabel(scope);
  const filterLabel = INVOLVEMENT_BUTTONS.find((button) => button.id === prefs.filter)?.label ?? "";

  const moveActive = (delta: 1 | -1): void => {
    if (rowKeys.length === 0) return;
    const next = (activeIndex + delta + rowKeys.length) % rowKeys.length;
    setActiveKey(rowKeys[next] ?? null);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // F7: every shortcut below is a BARE key ("o", "1", "y", …) — with no
    // modifier check, a held Ctrl/Alt/Meta turned an unrelated OS/browser
    // chord into a purr action instead (Ctrl+O opened GitHub, Ctrl+1 both
    // switched the filter AND spent a fetch, ⌘K moved the row cursor).
    // `Enter`'s own Shift-to-open-background is the one deliberate
    // exception, handled inside its own branch below.
    if (
      (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) &&
      event.key !== "Enter"
    ) {
      return;
    }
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
      const identity = identityFromBrowseRow(activeRow, rowsAt);
      if (event.shiftKey) openPrBackground(refOf(activeRow), identity);
      else openPr(refOf(activeRow), identity);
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

  // Shared with `PrSelector.tsx`'s own chip menu via `lib/finderScope.ts`'s
  // `scopeMenuChoices` — the two menus' CONTENTS can't drift the way they
  // had before this extraction (this menu had no owner-level entry at all).
  const menuChoices = useMemo(
    () => scopeMenuChoices(scope, tabs, recents.data?.prs ?? [], chooseScope),
    // `chooseScope` is stable enough for this: it closes over setState
    // setters only (mirrors `PrSelector.tsx`'s identical memo).
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [tabs, recents.data, scope],
  );

  // The ONE column set (`lib/browseColumns.ts`) the `<colgroup>`, the
  // `<thead>` and every row are all built from — F11's hand-counted colSpan
  // (and the CSS-only responsive hiding that used to shift each row's tail
  // one column left of its `<col>`) are both gone: `columns.length` IS the
  // group header's span, by construction.
  const compact = useMediaQuery(BROWSE_COMPACT_QUERY);
  const columns = browseColumns({ repo: scope.kind !== "repo", compact });

  const renderRow = (pr: BrowsePrRow, index: number): ReactNode => (
    <Row
      key={keyOf(pr)}
      pr={pr}
      index={index}
      activeIndex={activeIndex}
      viewer={viewer}
      filter={prefs.filter}
      columns={columns}
      isOpenTab={openTabKeys.has(keyOf(pr))}
      fullFidelityVerdict={fullFidelityVerdicts.get(keyOf(pr))}
      rowsAt={rowsAt}
      onSelect={setActiveKey}
    />
  );

  const tableBody = ((): ReactNode => {
    if (groups) {
      let index = 0;
      return groups.map(([repoKey, groupRows]) => (
        // F16: was a bare `<>` — unkeyed, so React had no stable identity
        // for a whole group across a re-order (a sort-field flip moving a
        // repo's position in `groups`), only for the `tr`s inside it.
        <Fragment key={repoKey}>
          <tr key={`${repoKey}-header`} className="pr-browser-group-header">
            <td colSpan={columns.length}>{repoKey}</td>
          </tr>
          {groupRows.map((pr) => {
            const rowIndex = index;
            index += 1;
            return renderRow(pr, rowIndex);
          })}
        </Fragment>
      ));
    }
    return sorted.map((pr, index) => renderRow(pr, index));
  })();

  const emptyMessage = (): string => {
    const where = scope.kind === "global" ? "anywhere" : `in ${scopeLabelText}`;
    return `No ${filterLabel.toLowerCase()} pull requests ${where}.`;
  };

  // F17: a zero-row result under a NARROW scope offered no way out other
  // than the search bar's own Backspace-to-widen shortcut — spelled out
  // here as a visible link, mirroring the scope chip's own "×" widen.
  const widenLink = (): ReactNode => {
    if (scope.kind === "global") return null;
    const next = widen(scope);
    const label = next.kind === "global" ? "everywhere" : `owner ${next.owner}`;
    return (
      <>
        {" "}
        <button type="button" className="pr-browser-widen-link" onClick={() => chooseScope(next)}>
          Widen to {label}
        </button>
      </>
    );
  };

  return (
    <div className="pr-browser" ref={containerRef} tabIndex={-1} onKeyDown={onKeyDown}>
      {/* The toolbar (design §3, consistent with the PR header's row 2): the
          ONE scope chip and the involvement filter group on the left — the
          chip is `landingScope`'s, the same store a `PrSelector` dialog
          opened from here would read if it chose to (it keeps its own local
          scope by design, see that file's own doc) — the search icon, the
          settings cogwheel, and the fetch/refresh state on the right. */}
      <div className="pr-browser-toolbar">
        <div className="pr-browser-toolbar-left">
          {scopeLabelText !== null ? (
            <span className="pr-scope-chip">
              <button
                type="button"
                ref={scopeTriggerRef}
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
          ) : (
            // The chip itself has nothing to show at global scope, but
            // narrowing FROM global still needs a visible way in — the widen
            // link only ever widens, and the modal's Tab-narrows-a-row
            // shortcut (Help.tsx) is real but undiscoverable without opening
            // it first. Same menu the chip's own name button opens, once
            // there IS a scope (`scopeMenuChoices`'s tabs/recents list, plus
            // "Everywhere" — see `<ScopeMenu>` below, unconditional on
            // `menuOpen` regardless of which button raised it).
            <button
              type="button"
              ref={scopeTriggerRef}
              className="pr-scope-chip pr-scope-chip-search"
              aria-label="Search in a repo or owner"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(!menuOpen)}
            >
              Search in owner/repo…
            </button>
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
          <OfflineIndicator variant="landing" />
        </div>
        <div className="pr-browser-toolbar-right">
          {/* The one way to open the finder from here: same `dialog` variant
              ⌘K and the tab strip's "+" open, never embedded inline — see
              `Landing.tsx`'s own doc. */}
          <Tooltip content="Open a pull request (⌘K)">
            <button
              type="button"
              className="btn btn-icon-btn"
              aria-label="Open a pull request"
              // `openExclusiveModal`, not a bare `selectorOpen: true`: closes
              // Settings or Help first if either was open (F1, second
              // review pass) — otherwise this button could stack the
              // finder's dialog on top of one of them.
              onClick={() => openExclusiveModal("selector")}
            >
              <SearchIcon />
            </button>
          </Tooltip>
          <HeaderSettingsSlot />
          <Tooltip
            content={
              degraded
                ? "GitHub is unreachable or rate-limited — refresh is paused"
                : "Refresh the pull request list"
            }
          >
            <button
              type="button"
              className={`btn btn-icon-btn${manualRefreshing ? " btn-icon-spinning" : ""}`}
              disabled={degraded || browse.isFetching}
              aria-busy={manualRefreshing || undefined}
              aria-label={manualRefreshing ? "Refreshing…" : "Refresh"}
              onClick={() => {
                setManualRefreshing(true);
                void browse.refetch().finally(() => setManualRefreshing(false));
              }}
            >
              <SyncIcon />
            </button>
          </Tooltip>
        </div>
      </div>
      {menuOpen && (
        <ScopeMenu
          choices={menuChoices}
          onClose={() => {
            // Dismissing returns focus where it came from — the chip's own
            // name button, or its global-scope stand-in — rather than
            // leaving it on a button that no longer exists.
            setMenuOpen(false);
            scopeTriggerRef.current?.focus();
          }}
        />
      )}

      {/* The dashboard's OWN local text filter — a plain fuzzy filter over
          rows already fetched (see the file's header doc, deviation #1), not
          a second finder; labelled and placed as one. No Backspace-widens-the-
          scope coupling here (the finder's own convention) — the chip lives in
          the toolbar now, not beside this box, so tying the two together
          would move state the user can no longer see change right next to it. */}
      <div className="pr-browser-searchbar">
        <input
          ref={inputRef}
          type="text"
          aria-label="Filter visible pull requests"
          placeholder="Filter…"
          value={searchText}
          onChange={(event) => setSearchText(event.target.value)}
        />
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
          const reason =
            refinement.id === "unresolved" && !unresolvedAvailable
              ? "Only counted for the Created filter (an opt-in extra fetch)"
              : disabled
                ? "No signed-in viewer"
                : undefined;
          const button = (
            <button
              type="button"
              className="btn btn-toggle"
              aria-pressed={prefs.refinements.has(refinement.id)}
              disabled={disabled}
              onClick={() => toggleRefinement(refinement.id)}
            >
              {refinement.label}
            </button>
          );
          // The repo convention is the rich `Tooltip`, not a native `title`
          // — only wrapped when there's actually a reason to show (a bare
          // enabled button needs no tooltip at all).
          return (
            <span key={refinement.id}>
              {reason === undefined ? button : <Tooltip content={reason}>{button}</Tooltip>}
            </span>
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

      {browse.data && degraded && <DegradedBanner remote={browse.data.remote} />}

      {browse.isPending ? (
        <div className="pr-browser-loading">
          <LoadingLine
            text="Loading…"
            size="sm"
            className="pr-browser-status loading-line-inline"
          />
          <SkeletonRows count={8} widths={[40, 10, 14, 10, 10]} />
        </div>
      ) : sorted.length === 0 ? (
        <p className="pr-browser-status">
          {(() => {
            // F12: this used to always blame "refinements" (with a `clear`
            // that only ever cleared REFINEMENTS) whenever `rows.length` was
            // nonzero, even when the SEARCH TEXT — filtered in first, via
            // `textFiltered` — was what actually hid everything; that
            // "clear" was then a no-op against the real cause, and the
            // refinements branch never pluralized its own count correctly
            // either ("1 pull requests"). Distinguish which stage actually
            // emptied the table and offer the matching clear action.
            if (rows.length === 0) {
              return (
                <>
                  {emptyMessage()}
                  {widenLink()}
                </>
              );
            }
            if (textFiltered.length === 0) {
              return (
                <>
                  No pull requests match “{searchText}”.{" "}
                  <button
                    type="button"
                    className="pr-browser-clear-refinements"
                    onClick={() => setSearchText("")}
                  >
                    clear search
                  </button>
                </>
              );
            }
            return (
              <>
                {pluralPr(textFiltered.length)} hidden by refinements —{" "}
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
              </>
            );
          })()}
        </p>
      ) : (
        // F15: no overflow container at all meant a narrow viewport (e.g.
        // 1024px, 12 nowrap columns) just pushed the row-actions column off
        // the right edge, unreachable — not merely requiring a scroll, but
        // invisible outright, since nothing here scrolled.
        <div className="pr-browser-table-scroll">
          <table className="pr-browser-table">
            {/* F15: `table-layout: fixed` (below) sizes columns off the
             * FIRST row of cells, which for a table with no per-`<th>`
             * width would just split evenly — a `<colgroup>` gives every
             * column a reserved width and lets Title (the one column with
             * no width set) absorb whatever's left. Both this and the
             * `<thead>` come off `columns`, the same list the rows do. */}
            <colgroup>
              {columns.map((column) => (
                <col key={column.id} className={column.colClass ?? undefined} />
              ))}
            </colgroup>
            <thead>
              <tr>
                {columns.map((column) => (
                  <th key={column.id} {...COLUMN_HEADERS[column.id]} />
                ))}
              </tr>
            </thead>
            <tbody>{tableBody}</tbody>
          </table>
        </div>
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
                aria-busy={loadingMore || undefined}
                onClick={loadMore}
              >
                <ButtonProgress busy={loadingMore} idleLabel="load more" busyLabel="loading…" />
              </button>
            </>
          )}
          .
        </p>
      )}
    </div>
  );
};
