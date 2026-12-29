// The PR finder's scope chip: GitHub's command-palette model, as a tiny state
// machine. A repo, its owner, or everything — and the walk between them.
//
// Named `finderScope` rather than `scope` because `lib/scope.ts` already owns a
// completely unrelated notion of scope (which commits of a PR a diff covers).
// Two things called "scope" in one client is confusing enough without also
// making them share a filename.
//
// The server makes every scope (`ScopePayload`), for it names a server: here one is
// compared, held and sent back, and never built or read.
//
// The remembered chip is declared in `lib/uiState.ts`'s schema and written
// through it, per that module's convention.
//
// Scope is a HARD filter, not a ranking boost. That is the point: inside a repo
// the repo fields carry no information, so the ranker can spend all its signal
// on number/title/branch — which is what "then the scoring might make more
// sense" (feedback #19) asks for.

import { ALL_SCOPE, type PrRefPayload, type ScopePayload, type TypedUnder } from "@purr/api-types";

import { persistSession, readSession } from "./uiState.ts";

/** The chip's text: null for everything, which shows no chip at all. */
export const scopeLabel = (scope: ScopePayload): string | null =>
  scope.kind === "all" ? null : scope.label;

/**
 * Backspace on an empty input: a repo → its owner → everything, and everything
 * stays put. Exactly GitHub's palette, and the reason it is Backspace is that
 * the chip reads as one character to the left of the caret.
 */
export const widen = (scope: ScopePayload): ScopePayload => scope.wider ?? scope;

/**
 * The repository a bare `#42` typed under `scope` is on: the chip's, else the one purr was started
 * in. None while the chip isn't known yet (null), nor under one of a server purr doesn't have: its
 * number would be read on another server.
 */
export const bareNumberRepo = (
  scope: ScopePayload | null,
  startedIn: string | undefined,
): string | null =>
  scope === null || scope.unserved === true ? null : (scope.repoPath ?? startedIn ?? null);

/** What the server is told of the chip that typed text depends on: nothing for everything. */
export const typedUnder = ({ kind, scope }: ScopePayload): TypedUnder =>
  kind === "all" ? {} : { scope };

/** What the chip reads of a PR. */
type Scoped = Pick<PrRefPayload, "scopes">;

/** Whether a candidate survives the chip. Everything keeps every one, a change on no server too. */
export const inScope = ({ kind, scope }: ScopePayload, { scopes }: Scoped): boolean =>
  kind === "all" || scope === scopes?.repo.scope || scope === scopes?.owner.scope;

/** What the initial scope is decided from — every source, in one place. */
export interface InitialScopeInputs {
  /** The PR the selector opened over (`dialog` variant) — "the current one". */
  currentPr?: Scoped | null;
  /** The last scope this variant was explicitly given: undefined while the server reads it. */
  remembered: ScopePayload | null | undefined;
  /** The scope of the repo purr was started in (`LaunchPayload.currentRepo`). */
  startedIn?: ScopePayload | null;
  /** The most recently used recents entry — "the last active one". */
  recent?: Scoped | null;
}

/**
 * The initial scope, first hit wins:
 *
 * 1. the PR the selector was opened over — you are looking at it, so it is
 *    "the current repo" in the only sense that matters, and it beats even an
 *    explicit earlier choice (for a change on no server that is everything,
 *    the only scope that has it);
 * 2. the last scope you chose in this variant (the durable UI store);
 * 3. the repo of the directory purr was started in, once it is known;
 * 4. the most recently used recents entry's repo ("the last active one");
 * 5. everything.
 *
 * Null while the remembered one would decide and is still being read: nothing
 * may be asked for yet.
 */
export const initialScope = ({
  currentPr,
  remembered,
  startedIn,
  recent,
}: InitialScopeInputs): ScopePayload | null => {
  if (currentPr) return currentPr.scopes?.repo ?? ALL_SCOPE;
  if (remembered === undefined) return null;
  return remembered ?? startedIn ?? recent?.scopes?.repo ?? ALL_SCOPE;
};

/* ------------------------------------------------------------ persistence
 *
 * Through the durable UI store (lib/uiState.ts), not localStorage: purr binds a
 * RANDOM port by default, and localStorage is keyed by ORIGIN, so a relaunch
 * lands on a new origin and cannot see anything the last session stored — a
 * remembered scope kept there would have been silently forgotten every time.
 */

export type FinderVariant = "inline" | "dialog";

/**
 * The remembered scope for a variant, as it was stored: the server says what it stands for now
 * (`useRememberedScope`). The Cmd-K dialog is a different surface with a different intent (jump
 * into a PR), so it remembers its own.
 * `inline` is shared BETWEEN the landing's finder box and the PR dashboard
 * (`PrBrowser.tsx`) — one chip, per the design, not two: `lib/landingScope.ts`
 * holds the live React state both read/write, and this is where that shared
 * choice is persisted across a relaunch.
 *
 * Everything is never a remembered choice, only the FALLBACK: storing it would
 * stop the started-in repo and the last active repo from ever applying again.
 *
 * The chip lives in the per-instance SESSION bucket, not the shared `global` one —
 * see `SessionUiState.finderScope` in lib/uiState.ts for the reasoning (short
 * version: it is a working-set choice that outranks the started-in repo, so sharing it
 * let one window hijack another's starting repo). Hence `readSession` /
 * `persistSession` below; please keep it there.
 */
export const loadRememberedScope = (variant: FinderVariant): string | null => {
  const value = readSession().finderScope?.[variant];
  return value === undefined || value === "" || value === ALL_SCOPE.scope ? null : value;
};

/** Remembers an EXPLICIT choice only — a derived initial scope is not a choice. */
export const rememberScope = (variant: FinderVariant, { scope }: ScopePayload): void => {
  persistSession({ finderScope: { ...readSession().finderScope, [variant]: scope } });
};

/* ------------------------------------------------------------- chip menu */

/** How many repos the chip menu offers before it stops being a menu. */
const MAX_MENU_REPOS = 8;

/**
 * The chip menu's repo list: open tabs first, then recents, MRU, deduplicated
 * and capped. Both callers already hold these in MRU order, so this only
 * merges and trims.
 */
export const menuRepos = (tabs: readonly Scoped[], recents: readonly Scoped[]): ScopePayload[] => {
  const seen = new Map<string, ScopePayload>();
  for (const { scopes } of [...tabs, ...recents]) {
    if (scopes === undefined) continue;
    seen.set(scopes.repo.scope, seen.get(scopes.repo.scope) ?? scopes.repo);
    if (seen.size === MAX_MENU_REPOS) break;
  }
  return [...seen.values()];
};

/** One `<ScopeMenu>` item — the shape both `PrSelector`'s chip and
 * `PrBrowser`'s build, so the shared component (`components/ScopeMenu.tsx`)
 * has one input type regardless of caller. */
export interface ScopeMenuChoice {
  key: string;
  label: string;
  run: () => void;
}

/**
 * The scope menu's choices, as data: `menuRepos`'s tabs/recents list, the
 * current owner (only when the chip already names a repo — narrowing to the
 * SAME repo, or naming an owner from everything, would be a no-op), and
 * Everywhere, always last. Built ONCE here rather than separately by each
 * caller (`PrSelector.tsx`'s chip and `PrBrowser.tsx`'s) so the two menus'
 * CONTENTS can't drift the way their interactivity already had before this
 * extraction (PrBrowser's copy had no owner entry at all).
 */
export const scopeMenuChoices = (
  scope: ScopePayload,
  tabs: readonly Scoped[],
  recents: readonly Scoped[],
  chooseScope: (next: ScopePayload) => void,
): ScopeMenuChoice[] => {
  const choiceOf = (next: ScopePayload, label = next.label): ScopeMenuChoice => ({
    key: next.scope,
    label,
    run: () => chooseScope(next),
  });
  const owner = scope.kind === "repo" ? scope.wider : undefined;
  return [
    ...menuRepos(tabs, recents).map((next) => choiceOf(next)),
    ...(owner === undefined ? [] : [choiceOf(owner, `${owner.label} (all repos)`)]),
    choiceOf(ALL_SCOPE),
  ];
};
