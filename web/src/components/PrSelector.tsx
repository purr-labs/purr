// The PR selector: a hand-rolled command-palette combobox under a SCOPE CHIP.
//
// The chip (GitHub's own palette model) sits inside the input, left of the
// caret: a repo, its owner, or nothing at all for "everywhere". It is a hard
// filter on every tier, which is what makes the ranking legible — inside a repo
// the repo fields are constant, so the scorer spends its signal on
// number/title/branch and a slash is just a branch character.
//
// Tiers, hard (a better tier always sorts above a worse one): open tabs →
// recents → `yours` (the viewer's own open PRs, query-independent) → the scoped
// remote search. Local tiers render instantly; the remote tier streams in
// BELOW them, and selection is keyed so nothing reshuffles under the cursor.
// A pasted PR URL/ref renders an immediate "Open …" row on top.
//
// `dialog` is the only variant the live app ever mounts — via ⌘K, the tab
// strip's "+", or the landing dashboard's own toolbar search button — overlaying
// whichever surface is active, a PR or the landing (design §3, feedback #18).
// `inline` renders the bare combobox with no overlay/backdrop; nothing in the
// app wires it up anymore, but it stays a real, supported variant because
// `Help.test.tsx`/`PrSelector.test.tsx` drive the finder's own keyboard
// bindings (⌫, ⇥) against it directly, in isolation from the dialog's
// mount/backdrop machinery.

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
import type { FinderScope, RemoteSearchState, SearchResultPr } from "@purr/api-types";

import { openPr, openPrFromText } from "../actions.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import {
  initialScope,
  inScope,
  loadRememberedScope,
  menuRepos,
  narrowTo,
  rememberScope,
  repoScopeOf,
  scopeLabel,
  scopeParam,
  scopeRepo,
  widen,
} from "../lib/finderScope.ts";
import { rankPrs } from "../lib/fuzzy.ts";
import { setLandingScope, useLandingScope } from "../lib/landingScope.ts";
import { parsePrText } from "../lib/prRef.ts";
import { relativeTime, secondsUntil } from "../lib/time.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { useBoot, usePrSearch, useRecentPrs } from "../queries.ts";
import { useUi } from "../store.ts";
import { LoadingLine, Spinner } from "./Spinner.tsx";

const MAX_RESULTS = 20;

/**
 * Every element the `dialog` variant's focus trap cares about — same
 * contract as `SettingsModal.tsx`'s own `FOCUSABLE`/`focusableIn` (kept as a
 * separate copy rather than a shared import: two small self-contained
 * modals, not a dependency worth introducing for four lines).
 */
const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

const focusableIn = (root: HTMLElement): HTMLElement[] =>
  [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (node) => !node.hasAttribute("disabled"),
  );

/**
 * 300 ms, up from 250: every settled query is a potential gh call, and the
 * extra 50 ms is the difference between a word-boundary settle and a
 * per-character one for a fast typist.
 */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * Slack past `resetAt` before the automatic retry fires. The server decides
 * whether the window has reopened using its own clock; arriving a moment late
 * costs nothing, arriving early costs a refused call and another countdown.
 */
const RETRY_GRACE_MS = 500;

const keyOf = (pr: SearchResultPr): string => `${pr.owner}/${pr.repo}#${pr.number}`;

/**
 * Hard recency tiers (lower ranks first, see `rankPrs`): currently open tabs,
 * then recents (saved sessions + the cwd repo's open PRs — the server serves
 * them most-recently-used first), then the viewer's own open PRs, then the
 * scoped remote search. A remote hit never outranks a local tier, so the
 * instantly rendered tiers hold still while the remote tier streams in BELOW.
 */
const TIER_TAB = 0;
const TIER_RECENT = 1;
const TIER_YOURS = 2;
const TIER_REMOTE = 3;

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

const Row = ({ pr, scope }: { pr: SearchResultPr; scope: FinderScope }): ReactNode => (
  <>
    {/* Under a repo chip every row is in that repo: repeating it 20 times is
        noise, and the chip already says it. */}
    {scope.kind !== "repo" && (
      <span className="pr-result-repo">
        {pr.owner}/{pr.repo}
      </span>
    )}
    <span className="pr-result-number">#{pr.number}</span>
    <span className="pr-result-title">{pr.title ?? ""}</span>
    {pr.branch && <span className="chip">{pr.branch}</span>}
    {pr.source === "session" && <span className="chip">saved session</span>}
    {pr.updatedAt && <span className="pr-result-updated">{relativeTime(pr.updatedAt)}</span>}
  </>
);

/** A synthetic row: the pasted-ref "Open …" row, or "Search in owner/name". */
interface ActionRow {
  key: string;
  label: string;
  run: () => void;
  className: string;
}

/**
 * The remote statuses that have something to SAY. The other four (`ok`,
 * `local-complete`, `skipped`, `superseded`) are silent by design — a finder
 * that narrates its successes is noise. Membership is checked explicitly
 * rather than by rendering `RemoteStatus` and testing the result, because a
 * JSX element is always truthy: that mistake silently swallowed every other
 * status line below it.
 */
const DEGRADED: ReadonlySet<RemoteSearchState["status"]> = new Set([
  "rate-limited",
  "budget",
  "offline",
  "error",
]);

/**
 * The degraded-mode status line. Rate limits get a LIVE countdown, because the
 * only useful thing to tell someone who cannot search is when they can again —
 * and because the honest message is "purr is still searching what it knows",
 * not "search failed".
 */
const RemoteStatus = ({ remote }: { remote: RemoteSearchState }): ReactNode => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const limited = remote.status === "rate-limited" || remote.status === "budget";
  useEffect(() => {
    if (!limited || remote.resetAt === undefined) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [limited, remote.resetAt]);

  if (limited) {
    const seconds = secondsUntil(remote.resetAt, nowMs);
    const who =
      remote.status === "budget"
        ? "GitHub search paused to save rate budget"
        : "GitHub search rate-limited";
    return (
      <p className="pr-selector-status pr-selector-warn" role="status">
        {who}
        {seconds === null ? "" : ` — retry in ${seconds}s`}. Searching locally.
      </p>
    );
  }
  if (remote.status === "offline") {
    return (
      <p className="pr-selector-status pr-selector-warn" role="status">
        Offline — showing PRs purr knows locally.
      </p>
    );
  }
  if (remote.status === "error") {
    return (
      <p className="pr-selector-status pr-selector-error" role="alert">
        Search failed ({remote.message}) — showing what purr knows locally.
      </p>
    );
  }
  return null;
};

export const PrSelector = ({ variant }: { variant: "inline" | "dialog" }): ReactNode => {
  const [query, setQuery] = useState("");
  // The selection is a row KEY, not an index: streamed-in remote results
  // append below the local tiers, and a keyed selection stays on the row the
  // user arrowed to instead of jumping when the list grows.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // null means "not chosen yet" — the scope stays DERIVED from boot/recents
  // until the user says otherwise, so late-arriving data still lands.
  //
  // `inline` shares its chip LIVE with the PR dashboard (`PrBrowser.tsx`) —
  // one chip, per the design, via `lib/landingScope.ts`'s store (see that
  // module's own doc for why this variant is the only OTHER consumer, even
  // though nothing mounts it in the app itself anymore). `dialog` (⌘K, the
  // tab strip's +, or the landing toolbar's search button) is a different
  // surface with a different intent — "jump into a PR", not "browse" — and
  // keeps its own local scope regardless of which surface it overlays.
  const [localChosenScope, setLocalChosenScope] = useState<FinderScope | null>(null);
  const sharedChosenScope = useLandingScope();
  const chosenScope = variant === "inline" ? sharedChosenScope : localChosenScope;
  const setChosenScope = variant === "inline" ? setLandingScope : setLocalChosenScope;
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const recents = useRecentPrs();
  const tabs = useUi((state) => state.tabs);
  const currentPr = useUi((state) => state.pr);
  // The boot payload carries gh's resolved base repo (staleTime Infinity —
  // one cheap fetch, shared with the route's own boot query), which is both
  // the default scope and what a typed bare `#42` falls back to.
  const currentRepo = useBoot(true).data?.currentRepo ?? null;

  const remembered = useMemo(() => loadRememberedScope(variant), [variant]);
  const scope =
    chosenScope ??
    initialScope({
      // "The current one": the repo of the PR this dialog opened over.
      currentPrRepo:
        variant === "dialog" && currentPr ? `${currentPr.owner}/${currentPr.repo}` : null,
      remembered,
      bootRepo: currentRepo,
      // "The last active one": recents are server-side MRU.
      recentRepo: recents.data?.prs?.[0]
        ? `${recents.data.prs[0].owner}/${recents.data.prs[0].repo}`
        : null,
    });

  /** An EXPLICIT scope change: remembered, and it clears the stale selection. */
  const chooseScope = (next: FinderScope, { clearQuery = false } = {}): void => {
    setChosenScope(next);
    rememberScope(variant, next);
    setActiveKey(null);
    setMenuOpen(false);
    if (clearQuery) setQuery("");
    inputRef.current?.focus();
  };

  const debouncedQuery = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);
  const search = usePrSearch(debouncedQuery, scopeParam(scope));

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

  // A parseable PR ref (a pasted URL, owner/repo#N, a bare number) renders an
  // immediate top row — no search round-trip; the same parse the server's own
  // Enter path uses. A bare `#42` resolves against the CHIP's repo when there
  // is one (the chip is the more specific statement of intent), falling back to
  // gh's resolved base repo. A full `owner/repo#N` or URL ignores the chip —
  // it is explicit.
  const bareNumberRepo = scopeRepo(scope) ?? currentRepo;
  const pasted = useMemo(() => parsePrText(query, bareNumberRepo), [query, bareNumberRepo]);
  const pastedRow = useMemo((): ActionRow | null => {
    if (!pasted) return null;
    const { owner, repo, number } = pasted;
    return {
      key: `open-ref:${owner}/${repo}#${number}`,
      label: `Open ${owner}/${repo}#${number}`,
      run: () => openPr(pasted),
      className: "pr-result pr-result-ref",
    };
  }, [pasted]);

  // Clearing the input drops the remote tier INSTANTLY, without waiting out the
  // debounce: `keepPreviousData` would otherwise keep the last query's hits (and
  // its warning) on screen next to an empty box. Once the empty query itself
  // settles, its payload — the scope prefetch and `yours` — is used normally.
  const justCleared = !query.trim() && debouncedQuery !== "";
  const remoteData = justCleared ? undefined : search.data;

  const candidates = useMemo(() => {
    const tabCandidates = tabs.map((tab): SearchResultPr => ({ ...tab, source: "open" }));
    return {
      tabKeys: new Set(tabCandidates.map(keyOf)),
      merged: mergeCandidates(tabCandidates, recents.data?.prs ?? [], remoteData?.prs ?? []),
    };
  }, [tabs, recents.data, remoteData]);

  const results = useMemo(() => {
    const tierOf = (pr: SearchResultPr): number => {
      if (candidates.tabKeys.has(keyOf(pr))) return TIER_TAB;
      if (pr.source === "search") return TIER_REMOTE;
      return pr.source === "yours" ? TIER_YOURS : TIER_RECENT;
    };
    // Always deduped against the pasted row — a bare `#42` resolves to a full
    // ref now, so a recents row for the same PR can't render a second time.
    const pastedKey = pasted ? keyOf({ ...pasted, source: "open" }) : null;
    return rankPrs(query, candidates.merged, tierOf, { scope })
      .filter((pr) => keyOf(pr) !== pastedKey)
      .slice(0, MAX_RESULTS);
  }, [candidates, query, pasted, scope]);

  /**
   * "Search in owner/name": the replacement for the old speculative `repo:`
   * call. A fully-valid `owner/name` first token that some candidate actually
   * lives in becomes an offer to set the chip — no guessing at GitHub's
   * expense, because the chip IS the repo.
   */
  const scopeRow = useMemo((): ActionRow | null => {
    const first = query.trim().split(/\s+/)[0] ?? "";
    const typed = repoScopeOf(first);
    if (!typed || typed.kind !== "repo") return null;
    // Under a repo chip, only ANOTHER repo is worth offering — naming the
    // current one is a no-op, and `withoutRedundantRepo` has already folded
    // that fragment into the query.
    if (scope.kind === "repo" && scopeParam(typed) === scopeParam(scope)) return null;
    if (!candidates.merged.some((pr) => inScope(typed, pr))) return null;
    const label = `${typed.owner}/${typed.repo}`;
    return {
      key: `scope:${label}`,
      label: `Search in ${label}`,
      run: () => chooseScope(typed, { clearQuery: true }),
      className: "pr-result pr-result-scope",
    };
  }, [scope, query, candidates.merged]);

  const actionRows = useMemo(
    () => [...(pastedRow ? [pastedRow] : []), ...(scopeRow ? [scopeRow] : [])],
    [pastedRow, scopeRow],
  );

  // The rows the keyboard walks: the synthetic action rows on top, then the
  // ranked results. The active row follows its key; a key that left the list
  // (or none yet) falls back to the top row.
  const rowKeys = useMemo(
    () => [...actionRows.map((row) => row.key), ...results.map(keyOf)],
    [actionRows, results],
  );
  const rowCount = rowKeys.length;
  const found = activeKey === null ? -1 : rowKeys.indexOf(activeKey);
  const activeIndex = found === -1 ? 0 : found;
  const resultOffset = actionRows.length;

  // Only meaningful where `inline` is actually mounted — nowhere in the live
  // app anymore (see the file's own doc), but `PrSelector.test.tsx`/
  // `Help.test.tsx` render it directly and reuse `selectorOpen` as their
  // "reopened" signal, so a ⌘K there is a focus request rather than
  // stacking a dialog on top of itself.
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

  /**
   * The opener, captured via a LAZY `useState` initializer rather than
   * inside the effect below: that initializer runs during THIS component's
   * first render, before React commits it — which is before the input's own
   * `autoFocus` steals focus into the dialog. Capturing it inside the effect
   * instead (a passive effect, which fires AFTER commit) would read back the
   * input itself, having already lost the real opener — the exact ordering
   * bug that would have shipped here without the note.
   */
  const [previouslyFocused] = useState<Element | null>(() =>
    variant === "dialog" ? document.activeElement : null,
  );

  /**
   * The `dialog` variant's modal contract — the same one `SettingsModal.tsx`
   * keeps (see its own doc): focus moves in on open (already covered by the
   * input's `autoFocus`), Tab/Shift+Tab cycle within the box instead of
   * escaping to whatever is behind the backdrop, and focus RESTORES to
   * whatever had it before once the dialog closes — Escape, a backdrop
   * click, and opening a PR (`openTab` sets `selectorOpen: false`) all
   * unmount this component the same way, so one mount/unmount effect covers
   * every close path without a separate handler per trigger.
   *
   * `event.defaultPrevented` is checked first: the input's OWN `onKeyDown`
   * already claims a plain Tab as "narrow the chip to the highlighted row"
   * (see `onKeyDown` below) and calls `preventDefault` for it — were this
   * trap to act on that SAME keypress too, it would additionally yank focus
   * off the input onto the chip button the instant the scope narrowed,
   * fighting the feature it's supposed to leave alone. Only an
   * un-claimed Tab (nothing highlighted, or Shift+Tab, which the chip
   * feature never touches) reaches the wrap-around logic.
   */
  useEffect(() => {
    if (variant !== "dialog") return undefined;
    // Typed `Event`, not the file's own `KeyboardEvent` import (React's
    // SYNTHETIC event type, imported above for the input's own `onKeyDown`)
    // — this listener is native `document.addEventListener`, so narrowing
    // with `instanceof KeyboardEvent` here resolves to the global DOM
    // constructor (the type-only import never touches the value namespace).
    const onTabTrap = (event: Event): void => {
      if (!(event instanceof KeyboardEvent)) return;
      if (event.key !== "Tab" || event.defaultPrevented) return;
      const root = boxRef.current;
      if (!root) return;
      const nodes = focusableIn(root);
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", onTabTrap);
    return () => {
      document.removeEventListener("keydown", onTabTrap);
      if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
    };
  }, [variant]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // Mid-composition (an IME candidate window is open) the arrows and Enter
    // belong to the IME: Enter commits the candidate, the arrows walk it. Acting
    // on them here would open a PR out from under someone picking a character.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!rowCount) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActiveKey(rowKeys[(activeIndex + delta + rowCount) % rowCount] ?? null);
      return;
    }
    // Backspace on an EMPTY input widens the chip: repo → owner → global.
    // Nothing else changes the scope on Backspace — the chip reads as one
    // character left of the caret, so this is where the key already points.
    if (event.key === "Backspace" && !query && scope.kind !== "global") {
      event.preventDefault();
      chooseScope(widen(scope));
      return;
    }
    // Tab narrows to the highlighted row's repo — GitHub's "jump into". Only
    // when a row is EXPLICITLY highlighted: `activeIndex` falls back to 0, and
    // on the landing there is almost always a row, so keying off that would
    // swallow every forward-Tab (a keyboard trap — nothing after the input
    // could be reached) and rewrite the scope from a selection the user never
    // made. With no highlight, Tab is just Tab.
    if (event.key === "Tab" && !event.shiftKey && activeKey !== null && found !== -1) {
      const selected = results[activeIndex - resultOffset];
      if (selected) {
        event.preventDefault();
        chooseScope(narrowTo(selected), { clearQuery: true });
      }
      return;
    }
    if (event.key === "Escape") {
      if (query) {
        event.preventDefault();
        setQuery("");
        setActiveKey(null);
        return;
      }
      if (variant === "dialog") {
        event.preventDefault();
        closeSelector();
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (opening) return;
      const action = actionRows[activeIndex];
      if (action) {
        action.run();
        return;
      }
      const selected = results[activeIndex - resultOffset];
      if (selected) open(selected);
      else if (query.trim()) openFreeText(query.trim());
    }
  };

  const searching = search.isFetching || query.trim() !== debouncedQuery;
  const remote: RemoteSearchState =
    search.isError && !justCleared
      ? { status: "error", message: search.error.message }
      : (remoteData?.remote ?? { status: "skipped" });
  const chipLabel = scopeLabel(scope);

  // The countdown promises a retry; this delivers it. Without it the status line
  // reaches "retry in 0s" and then nothing happens — `staleTime` is 60s and
  // there is no interval — so the only way out of degraded mode was to type.
  // The small grace period keeps the refetch on the far side of the server's own
  // view of `resetAt`, whose clock is not this one.
  const retryAt = DEGRADED.has(remote.status) ? remote.resetAt : undefined;
  useEffect(() => {
    if (retryAt === undefined) return undefined;
    const at = Date.parse(retryAt);
    if (Number.isNaN(at)) return undefined;
    const timer = setTimeout(
      () => void client.invalidateQueries({ queryKey: ["pr-search"] }),
      Math.max(at - Date.now(), 0) + RETRY_GRACE_MS,
    );
    return () => clearTimeout(timer);
  }, [retryAt, client]);

  const status = ((): ReactNode => {
    if (opening)
      return (
        <LoadingLine
          text={`Opening ${query.trim()}…`}
          size="sm"
          className="pr-selector-status loading-line-inline"
        />
      );
    if (openError)
      return (
        <p className="pr-selector-status pr-selector-error" role="alert">
          Could not open: {openError}
        </p>
      );
    if (DEGRADED.has(remote.status)) return <RemoteStatus remote={remote} />;
    if (recents.isError)
      return (
        <p className="pr-selector-status pr-selector-error" role="alert">
          Search failed ({recents.error.message}) — showing what purr knows locally.
        </p>
      );
    if (!rowCount) {
      if (searching || recents.isPending)
        return (
          <LoadingLine
            text="Searching…"
            size="sm"
            className="pr-selector-status loading-line-inline"
          />
        );
      if (query.trim())
        return (
          <p className="pr-selector-status">
            No matches{chipLabel ? ` in ${chipLabel}` : ""}. Backspace widens the scope; Enter opens
            owner/repo#42, a PR URL, or a bare number.
          </p>
        );
      return (
        <p className="pr-selector-status">
          {chipLabel
            ? `No open pull requests in ${chipLabel}. Backspace widens the scope.`
            : "No recent pull requests. Type to search everything gh can see."}
        </p>
      );
    }
    // Rows already rendered (the local tiers, instant) live right below this
    // slot — mounting/unmounting it as `searching` flips the remote tier on
    // and off shifted every row under whatever the pointer happened to be
    // resting on. Always mount it; `aria-hidden` plus the CSS visibility it
    // drives (`.pr-selector-remote-status-idle`) hide it — WITHOUT dropping
    // its layout box — the instant there is nothing to report.
    return (
      <div
        className={`pr-selector-status loading-line-inline pr-selector-remote-status${
          searching ? "" : " pr-selector-remote-status-idle"
        }`}
        role="status"
        aria-live="polite"
        aria-hidden={!searching}
      >
        <Spinner size="sm" />
        <span>Searching…</span>
      </div>
    );
  })();

  /**
   * Moves DOM focus between the menu's buttons. The menu is a real focus
   * container, not a list of things only a mouse can reach: opening it focuses
   * the first item, the arrows walk them, and Enter/Space activate natively.
   */
  const moveMenuFocus = (delta: number): void => {
    const items = [...(menuRef.current?.querySelectorAll("button") ?? [])];
    if (items.length === 0) return;
    const at = items.findIndex((item) => item === document.activeElement);
    const next =
      at === -1
        ? items[delta > 0 ? 0 : items.length - 1]
        : items[(at + delta + items.length) % items.length];
    next?.focus();
  };

  // Focus follows the menu open, so a keyboard user lands ON the choices rather
  // than having to guess that they exist.
  useEffect(() => {
    if (menuOpen) menuRef.current?.querySelector("button")?.focus();
  }, [menuOpen]);

  // Every other popover in purr is Escape-dismissible through the shared stack
  // (WCAG 1.4.13) and closes on an outside click.
  useEffect(() => {
    if (!menuOpen) return undefined;
    // Dismissing returns focus where it came from — the input — rather than
    // leaving it on a button that no longer exists.
    const close = (): void => {
      setMenuOpen(false);
      inputRef.current?.focus();
    };
    // The chip itself counts as inside: it owns the toggle, and closing here
    // first would let its own click reopen the menu we just dismissed.
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target;
      if (target instanceof Element && target.closest(".pr-scope-chip, .pr-scope-menu")) return;
      close();
    };
    const untrack = pushDismissible(close);
    document.addEventListener("mousedown", onPointerDown, true);
    return () => {
      untrack();
      document.removeEventListener("mousedown", onPointerDown, true);
    };
  }, [menuOpen]);

  /**
   * The chip menu's choices, as data: the repos of open tabs and recents (MRU,
   * capped), the current owner, and everywhere. One list so the keyboard walk
   * and the render agree on what the items ARE.
   */
  const menuChoices = useMemo(() => {
    const choices = menuRepos(tabs, recents.data?.prs ?? []).map((name) => ({
      key: `repo:${name}`,
      label: name,
      run: () => {
        const next = repoScopeOf(name);
        if (next) chooseScope(next);
      },
    }));
    if (scope.kind === "repo") {
      choices.push({
        key: `owner:${scope.owner}`,
        label: `${scope.owner} (all repos)`,
        run: () => chooseScope({ kind: "owner", owner: scope.owner }),
      });
    }
    choices.push({
      key: "global",
      label: "Everywhere",
      run: () => chooseScope({ kind: "global" }),
    });
    return choices;
    // `chooseScope` is stable enough for this: it closes over setState setters
    // and refs only.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, recents.data, scope]);

  const box = (
    <div
      className={`pr-selector pr-selector-${variant}`}
      ref={boxRef}
      // `role="dialog"`/`aria-modal`/`aria-label` only for the overlay
      // variant — `inline` is a plain page section, not a dialog, same
      // distinction `SettingsModal.tsx` draws between its dialog and a bare
      // panel like `Help.tsx`. No `aria-labelledby`: there is no visible
      // heading here (chip + input IS the whole UI), so a label is the
      // right call over inventing one.
      {...(variant === "dialog"
        ? ({ role: "dialog", "aria-modal": true, "aria-label": "Open a pull request" } as const)
        : {})}
    >
      <div className="pr-selector-field">
        {chipLabel !== null && (
          <span className="pr-scope-chip">
            <button
              type="button"
              className="pr-scope-chip-name"
              aria-label={`Scope: ${chipLabel}. Change scope`}
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(!menuOpen)}
            >
              {chipLabel}
            </button>
            <button
              type="button"
              className="pr-scope-chip-widen"
              aria-label={`Widen scope from ${chipLabel}`}
              onClick={() => chooseScope(widen(scope))}
            >
              ×
            </button>
          </span>
        )}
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
          placeholder={
            chipLabel === null
              ? "Search all of GitHub — repo/title, #number, branch, URL…"
              : `Search ${chipLabel} — title, #number, branch…`
          }
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveKey(null);
            setOpenError(null);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      {menuOpen && (
        <ul
          className="pr-scope-menu"
          aria-label="Choose a scope"
          ref={menuRef}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              event.stopPropagation();
              moveMenuFocus(event.key === "ArrowDown" ? 1 : -1);
              return;
            }
            // Enter/Space are the button's own activation; stopping them HERE is
            // what keeps them from ALSO reaching a global handler. On the
            // dashboard, an Enter on the focused "Everywhere" item bubbled to the
            // row handler and opened a pull request instead of changing scope.
            if (event.key === "Enter" || event.key === " ") event.stopPropagation();
          }}
        >
          {menuChoices.map((choice) => (
            <li key={choice.key}>
              <button
                type="button"
                // The action is on CLICK, not mousedown: keyboard activation
                // synthesizes a click and never a mousedown, so a mousedown-only
                // handler made every item mouse-only. mousedown still suppresses
                // the focus shift so the input does not blur under a pointer.
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  event.stopPropagation();
                  choice.run();
                }}
              >
                {choice.label}
              </button>
            </li>
          ))}
        </ul>
      )}
      {status}
      <ul role="listbox" id={listId} aria-label="Pull requests" className="pr-selector-list">
        {actionRows.map((row, index) => (
          <li
            key={row.key}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={activeIndex === index}
            className={activeIndex === index ? `${row.className} active` : row.className}
            onMouseEnter={() => setActiveKey(row.key)}
            onMouseDown={(event) => {
              // mousedown, not click: the input keeps focus and blur never races the open.
              event.preventDefault();
              row.run();
            }}
          >
            <span className="pr-result-title">{row.label}</span>
          </li>
        ))}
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
            <Row pr={pr} scope={scope} />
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
