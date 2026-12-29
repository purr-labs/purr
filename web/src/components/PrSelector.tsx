// The PR selector: a hand-rolled command-palette combobox under a SCOPE CHIP.
//
// The chip (GitHub's own palette model) sits inside the input, left of the
// caret: a repo, its owner, or nothing at all for "everywhere". It is a hard
// filter on every tier, which is what makes the ranking legible — inside a repo
// the repo fields are constant, so the scorer spends its signal on
// number/title/branch and a slash is just a branch character.
//
// Quality bands (`rankPrs` in `lib/fuzzy.ts`): strong matches sort by score
// then recency/source tier (open tabs → recents → `yours` → `scope` prefetch →
// `search` hits), followed by GitHub text-search hits in GitHub's own order,
// then subsequence-only fuzzy matches. Local tiers render instantly; selection
// is keyed so nothing jumps under the cursor when remote results arrive.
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
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Ellipsis, X } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";
import {
  DEGRADED_REMOTE_STATUSES,
  isSearchComplete,
  isRemoteSearchable,
  mergeSearchPrs,
  ALL_SCOPE,
  type PrIdentity,
  type RemoteSearchState,
  type ScopePayload,
  type SearchResultPr,
  type TypedUnder,
} from "@purr/api-types";
import { css, cva } from "styled-system/css";
import { Box, Button, Chip, Kbd, Menu } from "@/ui";

import { openPr, openPrBackground, openPrFromText } from "../actions.ts";
import { useResolvedPr } from "../queries/resolve.ts";
import { filterPaletteCommands, type PaletteCommand } from "../lib/commandPalette.ts";
import { hasDetails, refOf } from "../lib/prRef.ts";
import {
  bareNumberRepo,
  initialScope,
  scopeLabel,
  scopeMenuChoices,
  typedUnder,
  widen,
} from "../lib/finderScope.ts";
import { rankPrs } from "../lib/fuzzy.ts";
import { setLandingScope, useLandingScope } from "../lib/landingScope.ts";
import { classifyFinderInput, searchable, type FinderInput } from "../lib/finderInput.ts";
import { openInBrowser } from "../lib/openInBrowser.ts";
import { identityFromSearchHit } from "../lib/tabIdentity.ts";
import { relativeTime } from "../lib/time.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { useFocusTrap } from "../lib/focusTrap.ts";
import { pointerMoved } from "../lib/pointerMoved.ts";
import { formatChord, matchesShortcut, shortcutText } from "../lib/shortcuts.ts";
import { useModalDismiss } from "../lib/useModalDismiss.ts";
import {
  prSearchPrefix,
  recentPrsKey,
  useStartedInRepo,
  usePrSearch,
  useRecentPrs,
  useSession,
} from "../queries.ts";
import { keepScope, useRememberedScope } from "../queries/scopes.ts";
import { originsOf } from "../lib/accounts.ts";
import { useAccounts, useSeveralFingerprint, useSignedOutHost } from "../queries/hosts.ts";
import {
  addTabsToGroup,
  buildShortcutGateSnapshot,
  closeActiveModal,
  createTabGroup,
  selectDescribedPr,
  setSelectorCommandMode,
  toast,
  useUi,
} from "../store.ts";
import { AddToGroupMenuSection } from "./SessionMenuItems.tsx";
import { HostSearchStatus, RemoteSearchStatus } from "./RemoteSearchStatus.tsx";
import { ScopeMenu } from "./ScopeMenu.tsx";
import { LoadingLine, Spinner } from "./Spinner.tsx";

import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

const overlayClass = css({
  position: "fixed",
  inset: "0",
  zIndex: "backdrop",
  display: "flex",
  justifyContent: "center",
  alignItems: "flex-start",
  // oxlint-disable-next-line @pandacss/prefer-token -- viewport-relative top offset (14vh) is not a spacing token
  paddingTop: "[14vh]",
});

const backdropClass = css({
  position: "absolute",
  inset: "0",
  border: "none",
  padding: "0",
  background: "backdrop",
  cursor: "default",
});

const selectorRecipe = cva({
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "4",
  },
  variants: {
    variant: {
      inline: {},
      dialog: {
        position: "relative",
        width: "[640px]",
        maxWidth: "[calc(100vw - 48px)]",
        background: "bg.raised",
        borderWidth: "1px",
        borderStyle: "solid",
        borderColor: "border",
        borderRadius: "lg",
        boxShadow: "pop",
        padding: "5",
      },
    },
  },
  defaultVariants: {
    variant: "dialog",
  },
});

const fieldClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  paddingBlock: "2",
  paddingInline: "4",
  borderRadius: "control",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border",
  background: "bg",
  "&:focus-within": {
    borderColor: "accent",
  },
});

const inputClass = css({
  flex: "[1]",
  minWidth: "[0]",
  font: "[inherit]",
  padding: "2",
  border: "none",
  background: "transparent",
  color: "text",
  "&:focus": {
    outline: "[none]",
  },
});

const scopeChipClass = css({
  display: "inline-flex",
  alignItems: "center",
  flex: "none",
  maxWidth: "[45%]",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "full",
  background: "bg.sunken",
  fontFamily: "mono",
  fontSize: "small",
});

const scopeChipNameClass = css({
  border: "none",
  background: "transparent",
  color: "text",
  font: "[inherit]",
  cursor: "pointer",
  paddingBlock: "1",
  paddingInlineStart: "4",
  paddingInlineEnd: "2",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const scopeChipWidenClass = css({
  border: "none",
  background: "transparent",
  color: "text.muted",
  font: "[inherit]",
  cursor: "pointer",
  paddingBlock: "1",
  paddingInlineStart: "2",
  paddingInlineEnd: "3.5",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  "&:hover": {
    color: "text",
  },
});

const statusClass = css({
  color: "text.muted",
  paddingInline: "5",
});

const statusErrorClass = css({
  color: "red",
  paddingInline: "5",
});

const remoteStatusClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "flex-start",
  gap: "loadingGap",
  color: "text.muted",
  paddingInline: "5",
  "&[data-idle]": {
    visibility: "hidden",
  },
});

const listClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
  maxHeight: "[48vh]",
  overflow: "auto",
});

const resultRecipe = cva({
  base: {
    display: "flex",
    alignItems: "baseline",
    gap: "4",
    paddingBlock: "3.5",
    paddingInline: "5",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border.muted",
    borderRadius: "control",
    cursor: "pointer",
  },
  variants: {
    active: {
      true: {
        borderColor: "accent",
        background: "bg.sunken",
      },
      false: {},
    },
    kind: {
      default: {},
      ref: {
        fontWeight: "semibold",
      },
      scope: {
        fontStyle: "italic",
      },
    },
  },
  defaultVariants: {
    active: false,
    kind: "default",
  },
});

const resultRepoClass = css({
  color: "text.muted",
  whiteSpace: "nowrap",
});

const resultNumberClass = css({
  fontFamily: "mono",
  color: "text.muted",
});

const resultTitleClass = css({
  flex: "[1]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const resultUpdatedClass = css({
  color: "text.muted",
  fontSize: "small",
  whiteSpace: "nowrap",
});

const rowActionsClass = css({
  display: "inline-flex",
  alignItems: "center",
  flex: "none",
});

const rowMenuBtnClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  background: "transparent",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "transparent",
  borderRadius: "sm",
  color: "text.muted",
  cursor: "pointer",
  paddingBlock: "0",
  paddingInline: "2",
  fontSize: "title",
  lineHeight: "[1]",
  "&:hover, &:focus-visible": {
    background: "control.hover",
    color: "text",
    borderColor: "hairline",
  },
});

const commandChipClass = css({
  display: "inline-flex",
  alignItems: "center",
  flex: "none",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "[color-mix(in srgb, {colors.accent} 34%, transparent)]",
  borderRadius: "full",
  background: "[color-mix(in srgb, {colors.accent} 12%, transparent)]",
  color: "accent",
  fontFamily: "mono",
  fontSize: "small",
  fontWeight: "semibold",
});

const commandChipLabelClass = css({
  paddingBlock: "1",
  paddingInlineStart: "4",
  paddingInlineEnd: "2",
  whiteSpace: "nowrap",
});

const commandChipCloseClass = css({
  border: "none",
  background: "transparent",
  color: "accent",
  font: "[inherit]",
  cursor: "pointer",
  paddingBlock: "1",
  paddingInlineStart: "2",
  paddingInlineEnd: "3.5",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  opacity: "[0.75]",
  "&:hover": {
    opacity: "[1]",
  },
});

const commandSectionClass = css({
  fontSize: "small",
  fontWeight: "semibold",
  color: "text.muted",
  paddingInline: "2",
  paddingTop: "3",
  paddingBottom: "1",
  "&:first-child": {
    paddingTop: "1",
  },
});

const commandRowRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "4",
    paddingBlock: "2.5",
    paddingInline: "4",
    borderRadius: "control",
    cursor: "pointer",
  },
  variants: {
    active: {
      true: {
        background: "selection.quiet",
        boxShadow: "[inset 2px 0 0 {colors.accent}]",
      },
      false: {},
    },
    disabled: {
      true: {
        color: "text.muted",
        opacity: "[0.65]",
        cursor: "default",
      },
      false: {},
    },
  },
  defaultVariants: {
    active: false,
    disabled: false,
  },
});

const commandTitleClass = css({
  flex: "[1]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontSize: "body",
});

const commandSectionTagClass = css({
  color: "text.muted",
  fontSize: "small",
  flex: "none",
  whiteSpace: "nowrap",
});

const commandHintClass = css({
  color: "text.muted",
  fontSize: "small",
  flex: "none",
  whiteSpace: "nowrap",
});

const commandChordsClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  flex: "none",
});

const footerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "4",
  paddingTop: "3",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline.soft",
  fontSize: "small",
  color: "text.muted",
});

const footerHintClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  flexWrap: "wrap",
});

const commandHintBtnClass = css({
  border: "none",
  background: "transparent",
  color: "text.muted",
  font: "[inherit]",
  fontSize: "small",
  paddingBlock: "1",
  paddingInline: "2",
  borderRadius: "sm",
  cursor: "pointer",
  flex: "none",
  whiteSpace: "nowrap",
  "&:hover": {
    background: "control.hover",
    color: "text",
  },
});

const inlineCodeHintClass = css({
  fontFamily: "mono",
  color: "text",
});

// Built once: every result row renders one.
const ROW_MENU_ICON = <Ellipsis size={14} aria-hidden="true" />;

const MAX_RESULTS = 20;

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

const keyOf = (pr: SearchResultPr): string => pr.locator;

/**
 * Source tiers (lower ranks first, see `rankPrs`): order a blank query and
 * break score ties within a quality band (`tab < recent < yours < scope < search`).
 */
const TIER_TAB = 0;
const TIER_RECENT = 1;
const TIER_YOURS = 2;
const TIER_SCOPE = 3;
const TIER_SEARCH = 4;

/**
 * Opens a hit. When the hit knows a title (every tier but the local `open`-tab
 * one, which is precisely the tier this whole layer exists to fill in), it
 * rides along as the new tab's identity snapshot — free, and it means the tab's
 * label carries its title from the first frame. `Date.now()` is honest here:
 * unlike a dashboard page, a finder hit is only ever rendered from a search the
 * user just typed.
 */
const open = (pr: SearchResultPr): void => {
  openPr(refOf(pr), identityFromSearchHit(pr, Date.now()));
};

const Row = ({ pr, scope }: { pr: SearchResultPr; scope: ScopePayload }): ReactNode => (
  <>
    {/* Under a repo chip every row is in that repo: repeating it 20 times is
        noise, and the chip already says it. */}
    {scope.kind !== "repo" && <span className={resultRepoClass}>{pr.repoPath}</span>}
    <span className={resultNumberClass}>#{pr.number}</span>
    <span className={resultTitleClass}>{pr.title ?? ""}</span>
    {pr.branch && <Chip>{pr.branch}</Chip>}
    {pr.source === "session" && <Chip>saved session</Chip>}
    {pr.updatedAt && <span className={resultUpdatedClass}>{relativeTime(pr.updatedAt)}</span>}
  </>
);

/** A synthetic row: the pasted-ref "Open …" row, or "Search in owner/name". */
interface ActionRow {
  key: string;
  label: string;
  run: () => void;
  kind: "ref" | "scope";
}

export const PrSelector = ({ variant }: { variant: "inline" | "dialog" }): ReactNode => {
  const selectorInitialQuery = useUi((state) => state.selectorInitialQuery);
  const selectorCommandMode = useUi((state) => state.selectorCommandMode);
  const isCommandMode = variant === "dialog" && selectorCommandMode;
  const [query, setQuery] = useState<string>(() => {
    if (variant !== "dialog") return "";
    return selectorInitialQuery.trimStart().startsWith(">")
      ? selectorInitialQuery.replace(/^\s*>\s?/, "")
      : selectorInitialQuery;
  });
  const prevStoreModeRef = useRef({
    initialQuery: selectorInitialQuery,
    commandMode: selectorCommandMode,
  });
  useEffect(() => {
    if (
      variant === "dialog" &&
      selectorInitialQuery.trimStart().startsWith(">") &&
      !useUi.getState().selectorCommandMode
    ) {
      prevStoreModeRef.current = { initialQuery: selectorInitialQuery, commandMode: true };
      setSelectorCommandMode(true);
    }
    // Only normalize a legacy initial `>` query on mount/variant switch.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [variant]);
  useEffect(() => {
    if (variant !== "dialog") return;
    const prev = prevStoreModeRef.current;
    if (prev.initialQuery === selectorInitialQuery && prev.commandMode === selectorCommandMode) {
      return;
    }
    prevStoreModeRef.current = {
      initialQuery: selectorInitialQuery,
      commandMode: selectorCommandMode,
    };
    setQuery(
      selectorInitialQuery.trimStart().startsWith(">")
        ? selectorInitialQuery.replace(/^\s*>\s?/, "")
        : selectorInitialQuery,
    );
    setActiveKey(null);
    setFailure(null);
    setMenuOpen(false);
    inputRef.current?.focus();
  }, [variant, selectorInitialQuery, selectorCommandMode]);

  // The selection is a row KEY, not an index: streamed-in remote results
  // append below the local tiers, and a keyed selection stays on the row the
  // user arrowed to instead of jumping when the list grows.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const tabGroups = useUi((state) => state.tabGroups);
  // null means "not chosen yet" — the scope stays DERIVED from the launch/recents
  // until the user says otherwise, so late-arriving data still lands.
  //
  // `inline` shares its chip LIVE with the PR dashboard (`PrBrowser.tsx`) —
  // one chip, per the design, via `lib/landingScope.ts`'s store (see that
  // module's own doc for why this variant is the only OTHER consumer, even
  // though nothing mounts it in the app itself anymore). `dialog` (⌘K, the
  // tab strip's +, or the landing toolbar's search button) is a different
  // surface with a different intent — "jump into a PR", not "browse" — and
  // keeps its own local scope regardless of which surface it overlays.
  const [localChosenScope, setLocalChosenScope] = useState<ScopePayload | null>(null);
  const sharedChosenScope = useLandingScope();
  const chosenScope = variant === "inline" ? sharedChosenScope : localChosenScope;
  const setChosenScope = variant === "inline" ? setLandingScope : setLocalChosenScope;
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const recents = useRecentPrs();
  const accounts = useAccounts();
  const signedOut = useSignedOutHost() !== null;
  const session = useSession();
  // A tab still opening by its locator alone has no repo or number to find or scope by.
  const openTabs = useUi((state) => state.tabs);
  const tabs = useMemo(() => openTabs.filter(hasDetails), [openTabs]);
  const currentPr = useUi(selectDescribedPr);
  // The repo of the directory purr was started in, once it is known, is both
  // the default scope and what a typed bare `#42` falls back to.
  const currentRepo = useStartedInRepo();

  const remembered = useRememberedScope(variant);
  // Null until the server has read the remembered chip: nothing is asked for meanwhile, for a
  // scope guessed here would send the search to another repository.
  const knownScope =
    chosenScope ??
    initialScope({
      // "The current one": the repo of the PR this dialog opened over.
      currentPr: variant === "dialog" ? currentPr : null,
      remembered: remembered.scope,
      startedIn: currentRepo?.scope,
      // "The last active one": recents are server-side MRU.
      recent: recents.data?.rows[0] ?? null,
    });
  const scope = knownScope ?? ALL_SCOPE;

  const client = useQueryClient();
  /** An EXPLICIT scope change: remembered, and it clears the stale selection. */
  const chooseScope = (next: ScopePayload, { clearQuery = false } = {}): void => {
    setChosenScope(next);
    keepScope(client, variant, next);
    setActiveKey(null);
    setFailure(null);
    setMenuOpen(false);
    if (clearQuery) setQuery("");
    inputRef.current?.focus();
  };

  const enterCommandMode = (): void => {
    if (variant !== "dialog") return;
    prevStoreModeRef.current = { initialQuery: selectorInitialQuery, commandMode: true };
    setSelectorCommandMode(true);
    setQuery("");
    setActiveKey(null);
    setFailure(null);
    setMenuOpen(false);
    inputRef.current?.focus();
  };

  const exitCommandMode = (): void => {
    prevStoreModeRef.current = { initialQuery: selectorInitialQuery, commandMode: false };
    setSelectorCommandMode(false);
    setActiveKey(null);
    setFailure(null);
    inputRef.current?.focus();
  };

  const currentScopeParam = knownScope?.scope ?? "";

  // A new search selects its top row, so the list starts at the top with it.
  const listRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query, currentScopeParam, isCommandMode]);

  const trimmedQuery = query.trim();
  // What the text is decides what happens with it (`classifyFinderInput`): a pasted URL
  // never reaches GitHub's search; typed text (a typed PR reference too) searches as before. A bare `#42` resolves against the CHIP's repo when there is one
  // (the chip is the more specific statement of intent), falling back to gh's resolved base
  // repo; a full `owner/repo#N` or URL ignores the chip — it is explicit. A pasted URL opens
  // here only when it is on a server's web origin. What depends on the chip is sent with it.
  const numberRepo = bareNumberRepo(knownScope, currentRepo?.nameWithOwner);
  const origins = useMemo(() => originsOf(accounts), [accounts]);
  const classify = (text: string): FinderInput =>
    classifyFinderInput(text, { origins, repo: numberRepo });
  const classified = useMemo(
    () => (isCommandMode ? null : classifyFinderInput(query, { origins, repo: numberRepo })),
    [isCommandMode, query, origins, numberRepo],
  );
  const debouncedQuery = useDebouncedValue(isCommandMode ? "" : trimmedQuery, SEARCH_DEBOUNCE_MS);
  // The debounced value is classified again: what is sent is what was typed AND is search text.
  const searchQuery = searchable(classify(debouncedQuery)) ? debouncedQuery : "";
  const search = usePrSearch(isCommandMode ? "" : searchQuery, currentScopeParam, {
    passive: isCommandMode || knownScope === null,
  });
  // The scope's blank-query answer (fetched on every open) says whether the
  // server holds the whole scope; subscribing keeps that reactive while a
  // typed query's own answer is still a placeholder.
  const blankScopeSearch = usePrSearch("", currentScopeParam, { passive: true });
  const scopeComplete =
    scope.kind !== "all" &&
    [search, blankScopeSearch].some(
      ({ data, isPlaceholderData }) =>
        !isPlaceholderData && data !== undefined && isSearchComplete(data.remotes),
    );

  // Recents are server-side MRU (state-file mtime), but this query would
  // otherwise be fetched once per page load (staleTime Infinity): a PR
  // opened and closed since would appear in NO tier until a full reload.
  // Every (re)appearance of the selector — dialog mount, landing mount, and
  // an inline ⌘K focus request — refetches the cheap local endpoint.
  useEffect(() => {
    void client.invalidateQueries({ queryKey: recentPrsKey() });
  }, [client]);

  const openFreeText = (text: string, under?: TypedUnder): void => {
    setOpening(true);
    setFailure(null);
    openPrFromText(text, { under })
      .catch((error: unknown) => {
        setFailure(`Could not open: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => setOpening(false));
  };

  // A PR reference renders an immediate top row — no search round-trip; the same parse the
  // server's own Enter path uses. A link on another host renders "Open in browser" instead.
  const pasted = classified?.kind === "pr" ? classified.text : null;
  const pastedUnder = useMemo(
    () => (classified?.kind === "pr" && classified.bare === true ? typedUnder(scope) : undefined),
    [classified, scope],
  );
  const pastedLabel = classified?.kind === "pr" ? (classified.label ?? classified.text) : null;
  // The pasted PR as the server reads it: its locator dedupes the row below against the list.
  const pastedResolution = useResolvedPr("pasted", pasted, pastedUnder);
  const pastedLocator = pastedResolution.data?.ref?.locator ?? null;
  const externalUrl = classified?.kind === "external" ? classified.url : null;
  const pastedRow = useMemo((): ActionRow | null => {
    if (externalUrl !== null) {
      return {
        key: `open-external:${externalUrl}`,
        label: "Open in browser",
        run: () => openInBrowser(externalUrl),
        kind: "ref",
      };
    }
    if (!pasted) return null;
    return {
      key: `open-ref:${pasted}`,
      label: `Open ${pastedLabel}`,
      run: () => openFreeText(pasted, pastedUnder),
      kind: "ref",
    };
  }, [pasted, pastedUnder, pastedLabel, externalUrl]);

  // Clearing the input drops the remote tier INSTANTLY, without waiting out the
  // debounce: `keepPreviousData` would otherwise keep the last query's hits (and
  // its warning) on screen next to an empty box. Once the empty query itself
  // settles, its payload — the scope prefetch and `yours` — is used normally.
  const justCleared = !trimmedQuery && debouncedQuery !== "";
  const remoteData = justCleared ? undefined : search.data;
  const staleRemoteQuery = search.isPlaceholderData || trimmedQuery !== debouncedQuery;

  const candidates = useMemo(() => {
    const tabCandidates = tabs.map((tab): SearchResultPr => ({ ...tab, source: "open" }));
    const rawRemotePrs = remoteData?.rows ?? [];
    const remotePrs = staleRemoteQuery
      ? rawRemotePrs.map(({ searchRank: _dropped, ...rest }) => rest)
      : rawRemotePrs;
    return {
      tabKeys: new Set(tabCandidates.map(keyOf)),
      merged: mergeSearchPrs(
        (pr) => pr.locator,
        tabCandidates,
        recents.data?.rows ?? [],
        remotePrs,
      ),
    };
  }, [tabs, recents.data, remoteData, staleRemoteQuery]);

  const results = useMemo(() => {
    if (isCommandMode || knownScope === null) return [];
    const tierOf = (pr: SearchResultPr): number => {
      if (candidates.tabKeys.has(keyOf(pr))) return TIER_TAB;
      if (pr.source === "search") return TIER_SEARCH;
      if (pr.source === "scope") return TIER_SCOPE;
      return pr.source === "yours" ? TIER_YOURS : TIER_RECENT;
    };
    // Always deduped against the pasted row — a bare `#42` resolves to a full
    // ref now, so a recents row for the same PR can't render a second time.
    return rankPrs(query, candidates.merged, tierOf, { scope: knownScope })
      .filter((pr) => pr.locator !== pastedLocator)
      .slice(0, MAX_RESULTS);
  }, [isCommandMode, candidates, query, pastedLocator, knownScope]);

  /**
   * "Search in owner/name": the replacement for the old speculative `repo:`
   * call. A first token that names the repository some candidate actually
   * lives in becomes an offer to set the chip to that candidate's own scope —
   * no guessing at GitHub's expense, because the chip IS the repo. Two
   * servers' repositories of one name are two offers.
   */
  const scopeRows = useMemo((): ActionRow[] => {
    if (isCommandMode || knownScope === null) return [];
    const named = (query.trim().split(/\s+/)[0] ?? "").toLowerCase();
    const offered = new Map<string, ScopePayload>();
    for (const { scopes } of candidates.merged) {
      // Under a repo chip, only ANOTHER repo is worth offering — naming the
      // current one is a no-op, and `withoutRedundantRepo` has already folded
      // that fragment into the query.
      if (scopes?.repo.repoPath === named && scopes.repo.scope !== knownScope.scope) {
        offered.set(scopes.repo.scope, scopes.repo);
      }
    }
    return [...offered.values()].map((repo) => ({
      key: `scope:${repo.scope}`,
      label: `Search in ${repo.label}`,
      run: () => chooseScope(repo, { clearQuery: true }),
      kind: "scope",
    }));
  }, [isCommandMode, knownScope, query, candidates.merged]);

  const prReady = Boolean(currentPr && session.data !== undefined);
  const gate = useUi(
    useShallow((ui) =>
      buildShortcutGateSnapshot(ui, { prReady, signedOut, activeModalOverride: null }),
    ),
  );

  const paletteCommands = useMemo(
    () => (isCommandMode ? filterPaletteCommands(query, gate) : []),
    [isCommandMode, query, gate],
  );

  const runPaletteCommand = (cmd: PaletteCommand): void => {
    if (!cmd.available(gate)) return;
    if (cmd.id === "global.finder") {
      prevStoreModeRef.current = { initialQuery: "", commandMode: false };
      setSelectorCommandMode(false);
      setQuery("");
      setActiveKey(null);
    }
    void cmd.run();
  };

  const actionRows = useMemo(
    () => (isCommandMode ? [] : [...(pastedRow ? [pastedRow] : []), ...scopeRows]),
    [isCommandMode, pastedRow, scopeRows],
  );

  // The rows the keyboard walks: the synthetic action rows on top, then the
  // ranked results (or filtered commands in Command Mode). The active row
  // follows its key; a key that left the list (or none yet) falls back to the top row.
  const rowKeys = useMemo(
    () =>
      isCommandMode
        ? paletteCommands.map((cmd) => `cmd:${cmd.id}`)
        : [...actionRows.map((row) => row.key), ...results.map(keyOf)],
    [isCommandMode, paletteCommands, actionRows, results],
  );
  const rowCount = rowKeys.length;
  const found = activeKey === null ? -1 : rowKeys.indexOf(activeKey);
  const activeIndex = found === -1 ? 0 : found;
  const resultOffset = actionRows.length;

  // Only meaningful where `inline` is actually mounted — nowhere in the live
  // app anymore (see the file's own doc), but `PrSelector.test.tsx`/
  // `Help.test.tsx` render it directly and reuse `activeModal` as their
  // "reopened" signal, so a ⌘K there is a focus request rather than
  // stacking a dialog on top of itself.
  const selectorOpen = useUi((state) => state.activeModal === "selector");
  useEffect(() => {
    if (variant === "inline" && selectorOpen) {
      inputRef.current?.focus();
      closeActiveModal();
      // The inline selector doesn't remount on ⌘K, so this is its
      // "reopened" moment — refresh the recents tier here too.
      void client.invalidateQueries({ queryKey: recentPrsKey() });
    }
  }, [variant, selectorOpen, client]);

  /**
   * The `dialog` variant's Tab-trap: Tab/Shift+Tab cycle within the box
   * instead of escaping to whatever is behind the backdrop. Focus moving IN
   * on open is already covered by the input's `autoFocus`; focus RESTORING
   * on close is `closeActiveModal`'s job (store.ts), not this component's —
   * a per-component `document.activeElement` capture here used to race
   * whichever OTHER modal this one swapped in from, which by the time this
   * effect ran had already had its focused element removed from the
   * document (F1, third review pass).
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
  useFocusTrap(boxRef, variant === "dialog");

  /**
   * Escape, via the shared dismiss stack (C1, whole-batch review): the
   * dialog used to handle Escape ONLY in the input's own bubble-phase
   * `onKeyDown` below, so any already-open dismissible (a tooltip, the
   * merge box's editor-collapse) consumed the SAME Escape first, at
   * document capture, and the dialog never saw it. `enabled` gates this to
   * the `dialog` variant only — `inline` has no backdrop to peel off from
   * under anything, and keeps handling its own Escape below exactly as
   * before. The two-stage behavior (clear the query first; only close once
   * it's already empty) is preserved here — `useModalDismiss` calls this
   * on EVERY Escape while the dialog is topmost, not just the last one.
   */
  const escapeAction = (): void => {
    if (query) {
      setQuery("");
      setActiveKey(null);
      return;
    }
    closeActiveModal();
  };
  useModalDismiss("selector", variant === "dialog", escapeAction);

  const selectListboxIndex = (nextIndex: number): void => {
    setActiveKey(rowKeys[nextIndex] ?? null);
    document.getElementById(`${listId}-${nextIndex}`)?.scrollIntoView?.({ block: "nearest" });
  };

  const selectOnPointerMove = (event: MouseEvent, key: string): void => {
    if (pointerMoved(event)) setActiveKey(key);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // Mid-composition (an IME candidate window is open) the arrows and Enter
    // belong to the IME: Enter commits the candidate, the arrows walk it. Acting
    // on them here would open a PR out from under someone picking a character.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!rowCount) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      selectListboxIndex((activeIndex + delta + rowCount) % rowCount);
      return;
    }
    if (isCommandMode && (event.key === "Home" || event.key === "End")) {
      event.preventDefault();
      if (!rowCount) return;
      selectListboxIndex(event.key === "Home" ? 0 : rowCount - 1);
      return;
    }
    // Backspace on an EMPTY command input exits Command Mode back to PR search.
    if (isCommandMode && matchesShortcut(event, "finder.widenScope") && !query) {
      event.preventDefault();
      exitCommandMode();
      return;
    }
    // Backspace on an EMPTY input widens the chip: repo → owner → everything.
    // Nothing else changes the scope on Backspace — the chip reads as one
    // character left of the caret, so this is where the key already points.
    if (
      !isCommandMode &&
      matchesShortcut(event, "finder.widenScope") &&
      !query &&
      scope.kind !== "all"
    ) {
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
    if (
      !isCommandMode &&
      matchesShortcut(event, "finder.narrowScope") &&
      activeKey !== null &&
      found !== -1
    ) {
      const selected = results[activeIndex - resultOffset];
      const narrowed = selected?.scopes?.repo;
      if (narrowed) {
        event.preventDefault();
        chooseScope(narrowed, { clearQuery: true });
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
        closeActiveModal();
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (isCommandMode) {
        const selectedCommand = paletteCommands[activeIndex];
        if (selectedCommand) runPaletteCommand(selectedCommand);
        return;
      }
      if (opening) return;
      // Held input (a URL purr cannot act on) does nothing: never a search, never an open.
      if (classified?.kind === "held") return;
      const action = actionRows[activeIndex];
      if (action) {
        action.run();
        return;
      }
      // Anything else typed may be read on the chip's repository, which isn't known yet.
      if (knownScope === null) return;
      const selected = results[activeIndex - resultOffset];
      if (selected) open(selected);
      // Under a chip of a server purr doesn't have, words name nothing: the status line says why.
      else if (query.trim() && classified?.kind !== "external" && !scope.unserved)
        openFreeText(query.trim(), typedUnder(scope));
    }
  };

  const several = useSeveralFingerprint() !== null;
  const remotes = remoteData?.remotes ?? [];
  // One of several servers that has not answered yet, and is asked again.
  const hostLoading = remotes.some((said) => said.remote.status === "loading");
  const searching =
    !isCommandMode &&
    classified !== null &&
    searchable(classified) &&
    isRemoteSearchable(trimmedQuery) &&
    !scopeComplete &&
    (trimmedQuery !== debouncedQuery || search.isFetching || hostLoading);
  const failed = search.isError && !justCleared;
  // The whole search's own state: with several servers each says its own (`hostFailures`).
  const remote: RemoteSearchState = failed
    ? { status: "error", message: search.error.message }
    : ((several ? undefined : remotes[0]?.remote) ?? { status: "skipped" });
  const degraded = failed
    ? []
    : remotes.filter((said) => DEGRADED_REMOTE_STATUSES.has(said.remote.status));
  const hostFailures = [
    ...degraded,
    ...(recents.data?.hosts ?? []).flatMap(({ host, status: said, remote: why }) =>
      said === "failed" && why !== undefined && !degraded.some((named) => named.host === host)
        ? [{ host, remote: why }]
        : [],
    ),
  ];
  const chipLabel = scopeLabel(scope);

  // The countdown promises a retry; this delivers it. Without it the status line
  // reaches "retry in 0s" and then nothing happens — `staleTime` is 60s and
  // there is no interval — so the only way out of degraded mode was to type.
  // The small grace period keeps the refetch on the far side of the server's own
  // view of `resetAt`, whose clock is not this one.
  // Each server's countdown has its own retry, for the one that ended may be named a while yet; a
  // countdown that is over already is retried only when no other is still ahead.
  const resets = isCommandMode
    ? ""
    : [...new Set(degraded.flatMap((said) => said.remote.resetAt ?? []))].toSorted().join(",");
  useEffect(() => {
    const now = Date.now();
    const ends = resets
      .split(",")
      .map((at) => Date.parse(at))
      .filter((at) => !Number.isNaN(at));
    const ahead = ends.filter((at) => at > now);
    const timers = (ahead.length > 0 ? ahead : ends.slice(0, 1)).map((at) =>
      setTimeout(
        () => void client.invalidateQueries({ queryKey: prSearchPrefix() }),
        Math.max(at - now, 0) + RETRY_GRACE_MS,
      ),
    );
    return () => timers.forEach(clearTimeout);
  }, [resets, client]);

  const status = ((): ReactNode => {
    if (isCommandMode) {
      if (rowCount === 0) {
        return (
          <div className={statusClass}>
            No matching commands for “{query.trim()}”. Backspace on empty returns to PR search.
          </div>
        );
      }
      return null;
    }
    if (opening)
      return <LoadingLine text={`Opening ${query.trim()}…`} size="sm" inline inset="md" />;
    if (failure)
      return (
        <div className={statusErrorClass} role="alert">
          {failure}
        </div>
      );
    if (knownScope === null && remembered.error !== null)
      return (
        <div className={statusErrorClass} role="alert">
          Could not read the saved scope: {remembered.error.message}{" "}
          <Button
            size="sm"
            onClick={() => {
              // The button goes as it is used.
              inputRef.current?.focus();
              remembered.retry();
            }}
          >
            Try again
          </Button>{" "}
          <Button
            size="sm"
            data-scope-menu-part="trigger"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(!menuOpen)}
          >
            Search in owner/repo…
          </Button>
        </div>
      );
    if (DEGRADED_REMOTE_STATUSES.has(remote.status)) return <RemoteSearchStatus remote={remote} />;
    if (recents.isError)
      return (
        <div className={statusErrorClass} role="alert">
          Search failed ({recents.error.message}) — showing what purr knows locally.
        </div>
      );
    if (!rowCount) {
      if (
        knownScope === null ||
        searching ||
        recents.isPending ||
        hostLoading ||
        (search.isFetching && search.data === undefined)
      )
        return <LoadingLine text="Searching…" size="sm" inline inset="md" />;
      if (query.trim())
        return (
          <div className={statusClass}>
            No matches{chipLabel ? ` in ${chipLabel}` : ""}. Backspace widens the scope; Enter opens
            owner/repo#42, a PR URL, or a bare number.
          </div>
        );
      return (
        <div className={statusClass}>
          {chipLabel
            ? `No open pull requests in ${chipLabel}. Backspace widens the scope.`
            : "No recent pull requests. Type to search everything gh can see."}
        </div>
      );
    }
    // Rows already rendered (the local tiers, instant) live right below this
    // slot — mounting/unmounting it as `searching` flips the remote tier on
    // and off shifted every row under whatever the pointer happened to be
    // resting on. Always mount it; `aria-hidden` plus `[data-idle]` hide it —
    // WITHOUT dropping its layout box — the instant there is nothing to report.
    return (
      <div
        className={remoteStatusClass}
        data-pr-selector-remote-status=""
        data-idle={searching ? undefined : ""}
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
   * The chip menu's choices, as data — shared with `PrBrowser.tsx`'s own chip
   * via `lib/finderScope.ts`'s `scopeMenuChoices`, so the two menus' CONTENTS
   * can't drift (`ScopeMenu.tsx` is the shared INTERACTIVE shell for the
   * same reason).
   */
  const menuChoices = useMemo(
    () => scopeMenuChoices(scope, tabs, recents.data?.rows ?? [], chooseScope),
    // `chooseScope` is stable enough for this: it closes over setState setters
    // and refs only.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [tabs, recents.data, scope],
  );

  const box = (
    <div
      className={selectorRecipe({ variant })}
      data-pr-selector={variant}
      ref={boxRef}
      // `role="dialog"`/`aria-modal`/`aria-label` only for the overlay
      // variant — `inline` is a plain page section, not a dialog, same
      // distinction `SettingsModal.tsx` draws between its dialog and a bare
      // panel like `Help.tsx`. No `aria-labelledby`: there is no visible
      // heading here (chip + input IS the whole UI), so a label is the
      // right call over inventing one.
      {...(variant === "dialog"
        ? ({
            role: "dialog",
            "aria-modal": true,
            "data-exclusive-modal": "",
            "aria-label": isCommandMode ? "Command palette" : "Open a pull request",
          } as const)
        : {})}
    >
      <div className={fieldClass}>
        {isCommandMode ? (
          <span className={commandChipClass} data-command-mode-chip="">
            <span className={commandChipLabelClass}>&gt; Commands</span>
            <button
              type="button"
              className={commandChipCloseClass}
              aria-label="Exit command mode"
              onClick={exitCommandMode}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </span>
        ) : (
          chipLabel !== null && (
            <span className={scopeChipClass} data-scope-menu-part="trigger">
              <button
                type="button"
                className={scopeChipNameClass}
                aria-label={`Scope: ${chipLabel}. Change scope`}
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen(!menuOpen)}
              >
                {chipLabel}
              </button>
              <button
                type="button"
                className={scopeChipWidenClass}
                aria-label={`Widen scope from ${chipLabel}`}
                onClick={() => chooseScope(widen(scope))}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          )
        )}
        <input
          {...NO_AUTOCORRECT}
          ref={inputRef}
          // The selector is the page's single entry point; focus belongs here.
          // oxlint-disable-next-line no-autofocus
          autoFocus
          type="text"
          role="combobox"
          className={inputClass}
          aria-expanded={rowCount > 0}
          aria-controls={listId}
          aria-activedescendant={rowCount ? `${listId}-${activeIndex}` : undefined}
          aria-autocomplete="list"
          aria-label={isCommandMode ? "Run a command" : "Open a pull request"}
          placeholder={
            isCommandMode
              ? "Type a command or action…"
              : knownScope === null || knownScope.unserved === true
                ? undefined
                : chipLabel === null
                  ? "Search all of GitHub — repo/title, #number, branch, URL…"
                  : `Search ${chipLabel} — title, #number, branch…`
          }
          value={query}
          onChange={(event) => {
            const nextValue = event.target.value;
            if (variant === "dialog" && !isCommandMode && nextValue.trimStart().startsWith(">")) {
              prevStoreModeRef.current = { initialQuery: selectorInitialQuery, commandMode: true };
              setSelectorCommandMode(true);
              setQuery(nextValue.replace(/^\s*>\s?/, ""));
              setActiveKey(null);
              setFailure(null);
              setMenuOpen(false);
              return;
            }
            setQuery(nextValue);
            setActiveKey(null);
            setFailure(null);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      {!isCommandMode && menuOpen && (
        <ScopeMenu
          choices={menuChoices}
          onClose={() => {
            // Dismissing returns focus where it came from — the input —
            // rather than leaving it on a button that no longer exists.
            setMenuOpen(false);
            inputRef.current?.focus();
          }}
        />
      )}
      {several &&
        !isCommandMode &&
        hostFailures.map((said) => (
          <HostSearchStatus
            key={said.host}
            {...said}
            hasOthers={remotes.length > 1 && !remoteData?.rows.some((pr) => pr.host === said.host)}
          />
        ))}
      {status}
      <div
        ref={listRef}
        role="listbox"
        id={listId}
        aria-label={isCommandMode ? "Commands" : "Pull requests"}
        className={listClass}
      >
        {isCommandMode ? (
          paletteCommands.map((cmd, index) => {
            const isAvailable = cmd.available(gate);
            const isActive = index === activeIndex;
            const prev = index > 0 ? paletteCommands[index - 1] : undefined;
            const prevAvailable = prev ? prev.available(gate) : undefined;
            const showSectionHeader =
              !trimmedQuery &&
              (index === 0 ||
                (isAvailable ? prev?.section !== cmd.section : prevAvailable !== false));
            const sectionHeading = !isAvailable ? "Unavailable right now" : cmd.section;
            const chords = cmd.chordsText();
            return (
              <Fragment key={`cmd:${cmd.id}`}>
                {showSectionHeader && (
                  <div role="presentation" className={commandSectionClass}>
                    {sectionHeading}
                  </div>
                )}
                <div
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={isActive}
                  aria-disabled={isAvailable ? undefined : "true"}
                  data-active={isActive ? "" : undefined}
                  data-disabled={isAvailable ? undefined : ""}
                  data-command-id={cmd.id}
                  className={commandRowRecipe({ active: isActive, disabled: !isAvailable })}
                  onMouseMove={(event) => selectOnPointerMove(event, `cmd:${cmd.id}`)}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    if (!isAvailable) return;
                    runPaletteCommand(cmd);
                  }}
                >
                  <span className={commandTitleClass}>{cmd.title}</span>
                  {trimmedQuery && <span className={commandSectionTagClass}>{cmd.section}</span>}
                  {!isAvailable && cmd.unavailableHint && (
                    <span className={commandHintClass}>{cmd.unavailableHint}</span>
                  )}
                  {chords.length > 0 && (
                    <span className={commandChordsClass}>
                      {chords.map((chord) => (
                        <Kbd key={chord} variant="subtle">
                          {chord}
                        </Kbd>
                      ))}
                    </span>
                  )}
                </div>
              </Fragment>
            );
          })
        ) : (
          <>
            {actionRows.map((row, index) => {
              const isActive = activeIndex === index;
              return (
                <div
                  key={row.key}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={isActive}
                  data-active={isActive ? "" : undefined}
                  className={resultRecipe({ active: isActive, kind: row.kind })}
                  onMouseMove={(event) => selectOnPointerMove(event, row.key)}
                  onMouseDown={(event) => {
                    // mousedown, not click: the input keeps focus and blur never races the open.
                    event.preventDefault();
                    row.run();
                  }}
                >
                  <span className={resultTitleClass}>{row.label}</span>
                </div>
              );
            })}
            {results.map((pr, index) => {
              const isActive = index + resultOffset === activeIndex;
              return (
                <div
                  key={keyOf(pr)}
                  id={`${listId}-${index + resultOffset}`}
                  role="option"
                  aria-selected={isActive}
                  data-active={isActive ? "" : undefined}
                  className={resultRecipe({ active: isActive, kind: "default" })}
                  onMouseMove={(event) => selectOnPointerMove(event, keyOf(pr))}
                  onMouseDown={(event) => {
                    // mousedown, not click: the input keeps focus and blur never races the open.
                    event.preventDefault();
                    open(pr);
                  }}
                >
                  <Row pr={pr} scope={scope} />
                  <span
                    className={rowActionsClass}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <Menu.Root>
                      <Menu.Trigger
                        type="button"
                        tabIndex={-1}
                        className={rowMenuBtnClass}
                        aria-label={`Actions for #${pr.number}`}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={(event) => event.stopPropagation()}
                      >
                        {ROW_MENU_ICON}
                      </Menu.Trigger>
                      <Menu.Portal>
                        <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                          <Menu.Popup tone="pop">
                            {tabGroups && tabGroups.length > 0 && (
                              <>
                                <AddToGroupMenuSection
                                  groups={tabGroups}
                                  onSelect={(g, event) => {
                                    event.stopPropagation();
                                    const ref = refOf(pr);
                                    const identity: PrIdentity = {
                                      title: pr.title ?? "",
                                      headRefName: pr.branch,
                                      asOf: new Date().toISOString(),
                                    };
                                    openPrBackground(ref, identity);
                                    addTabsToGroup(g.id, [ref.locator]);
                                    toast(`Added to ${g.name}`);
                                  }}
                                />
                                <Menu.Separator />
                              </>
                            )}
                            <Menu.Item
                              onClick={(event) => {
                                event.stopPropagation();
                                const ref = refOf(pr);
                                const identity: PrIdentity = {
                                  title: pr.title ?? "",
                                  headRefName: pr.branch,
                                  asOf: new Date().toISOString(),
                                };
                                openPrBackground(ref, identity);
                                createTabGroup([ref.locator], pr.title ?? `#${pr.number}`);
                                toast("Created group");
                              }}
                            >
                              New group with this PR
                            </Menu.Item>
                          </Menu.Popup>
                        </Menu.Positioner>
                      </Menu.Portal>
                    </Menu.Root>
                  </span>
                </div>
              );
            })}
          </>
        )}
      </div>
      {variant === "dialog" && (
        <div className={footerClass} data-pr-selector-footer="">
          {isCommandMode ? (
            <span className={footerHintClass}>
              <Kbd variant="subtle">{shortcutText("finder.widenScope")}</Kbd> on empty returns to PR
              search
              {" · "}
              <Kbd variant="subtle">{formatChord({ key: "Enter" })}</Kbd> run command
            </span>
          ) : (
            <>
              <span className={footerHintClass}>
                <Kbd variant="subtle">{shortcutText("finder.widenScope")}</Kbd> widen scope
                {" · "}
                <Kbd variant="subtle">{shortcutText("finder.narrowScope")}</Kbd> narrow
              </span>
              <button
                type="button"
                tabIndex={-1}
                className={commandHintBtnClass}
                onMouseDown={(event) => {
                  event.preventDefault();
                  enterCommandMode();
                }}
                onClick={enterCommandMode}
              >
                Type <code className={inlineCodeHintClass}>&gt;</code> for commands
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );

  if (variant === "inline") return <Box css={{ paddingTop: "6" }}>{box}</Box>;
  return (
    <div data-pr-selector-overlay="" className={overlayClass}>
      <button
        type="button"
        className={backdropClass}
        aria-label="Close the PR selector"
        onClick={closeActiveModal}
      />
      {box}
    </div>
  );
};
