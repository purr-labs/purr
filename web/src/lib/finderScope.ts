// The PR finder's scope chip: GitHub's command-palette model, as a tiny state
// machine. A repo, its owner, or everything — and the walk between them.
//
// Named `finderScope` rather than `scope` because `lib/scope.ts` already owns a
// completely unrelated notion of scope (which commits of a PR a diff covers).
// Two things called "scope" in one client is confusing enough without also
// making them share a filename.
//
// The remembered chip is declared in `lib/uiState.ts`'s schema and written
// through it, per that module's convention.
//
// Scope is a HARD filter, not a ranking boost. That is the point: inside a repo
// the repo fields carry no information, so the ranker can spend all its signal
// on number/title/branch — which is what "then the scoring might make more
// sense" (feedback #19) asks for.

import type { FinderScope, PrRefPayload } from "@purr/api-types";
import { isValidRepoSegment } from "@purr/github-refs";

import { persistSession, readSession } from "./uiState.ts";

/**
 * The `scope=` query parameter, spelled exactly as the server parses it (the
 * GitHub qualifier itself, or `all`). Also the TanStack query key and the
 * persisted value, so a scope has ONE spelling on the client too.
 */
export const scopeParam = (scope: FinderScope): string => {
  if (scope.kind === "repo") return `repo:${scope.owner}/${scope.repo}`;
  return scope.kind === "owner" ? `user:${scope.owner}` : "all";
};

/** Parses `scopeParam`'s output back. Anything unusable is `global`. */
export const parseScopeParam = (raw: string | null | undefined): FinderScope => {
  const value = (raw ?? "").trim().toLowerCase();
  const repo = /^repo:([^/\s]+)\/([^/\s]+)$/.exec(value);
  if (repo?.[1] && repo[2] && isValidRepoSegment(repo[1]) && isValidRepoSegment(repo[2])) {
    return { kind: "repo", owner: repo[1], repo: repo[2] };
  }
  const owner = /^(?:user|owner|org):([^/\s]+)$/.exec(value);
  if (owner?.[1] && isValidRepoSegment(owner[1])) return { kind: "owner", owner: owner[1] };
  return { kind: "global" };
};

/** The chip's text — null for `global`, which shows no chip at all. */
export const scopeLabel = (scope: FinderScope): string | null => {
  if (scope.kind === "repo") return `${scope.owner}/${scope.repo}`;
  return scope.kind === "owner" ? scope.owner : null;
};

/** `owner/repo` while the chip names a repo — what a bare `#42` scopes to. */
export const scopeRepo = (scope: FinderScope): string | null =>
  scope.kind === "repo" ? `${scope.owner}/${scope.repo}` : null;

/**
 * Backspace on an empty input: `repo` → `owner` → `global`, and `global`
 * stays put. Exactly GitHub's palette, and the reason it is Backspace is that
 * the chip reads as one character to the left of the caret.
 */
export const widen = (scope: FinderScope): FinderScope => {
  if (scope.kind === "repo") return { kind: "owner", owner: scope.owner };
  return { kind: "global" };
};

/**
 * A repo scope from typed or GitHub-given `owner/name` text (a query's first token, gh's repo for
 * the server's cwd) — null when it isn't one. A PR the server named narrows through
 * `repoScopeOfRef` instead: its display path is never split.
 */
export const repoScopeOf = (nameWithOwner: string | null | undefined): FinderScope | null => {
  const [owner, repo, ...rest] = (nameWithOwner ?? "").split("/");
  if (!owner || !repo || rest.length) return null;
  if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) return null;
  return { kind: "repo", owner: owner.toLowerCase(), repo: repo.toLowerCase() };
};

/** The parts of a ref the chip reads: the repo's owner and name as the server sent them. */
type RepoParts = Pick<PrRefPayload, "repoOwner" | "repoName">;

/** The repo scope of a PR the server named (Tab on a row, a chip-menu repo, the current PR). */
export const repoScopeOfRef = ({ repoOwner, repoName }: RepoParts): FinderScope => ({
  kind: "repo",
  owner: repoOwner.toLowerCase(),
  repo: repoName.toLowerCase(),
});

/** Whether a candidate survives the chip. Global keeps everything. */
export const inScope = (scope: FinderScope, pr: RepoParts): boolean => {
  if (scope.kind === "global") return true;
  if (pr.repoOwner.toLowerCase() !== scope.owner) return false;
  return scope.kind === "owner" || pr.repoName.toLowerCase() === scope.repo;
};

/** What the initial scope is decided from — every source, in one place. */
export interface InitialScopeInputs {
  /** The PR the selector opened over (`dialog` variant) — "the current one". */
  currentPr?: RepoParts | null;
  /** The last scope this variant was explicitly given (see `loadRememberedScope`). */
  remembered?: FinderScope | null;
  /** The repo of the directory purr was started in (`LaunchPayload.currentRepo`). */
  startedInRepo?: string | null;
  /** The most recently used recents entry — "the last active one". */
  recent?: RepoParts | null;
}

/**
 * The initial scope, first hit wins:
 *
 * 1. the PR the selector was opened over — you are looking at it, so it is
 *    "the current repo" in the only sense that matters, and it beats even an
 *    explicit earlier choice;
 * 2. the last scope you chose in this variant (the durable UI store);
 * 3. the repo of the directory purr was started in, once it is known;
 * 4. the most recently used recents entry's repo ("the last active one");
 * 5. everything.
 */
export const initialScope = ({
  currentPr,
  remembered,
  startedInRepo,
  recent,
}: InitialScopeInputs): FinderScope =>
  (currentPr ? repoScopeOfRef(currentPr) : null) ??
  remembered ??
  repoScopeOf(startedInRepo) ??
  (recent ? repoScopeOfRef(recent) : null) ?? { kind: "global" };

/* ------------------------------------------------------------ persistence
 *
 * Through the durable UI store (lib/uiState.ts), not localStorage: purr binds a
 * RANDOM port by default, and localStorage is keyed by ORIGIN, so a relaunch
 * lands on a new origin and cannot see anything the last session stored — a
 * remembered scope kept there would have been silently forgotten every time.
 */

export type FinderVariant = "inline" | "dialog";

/**
 * The remembered scope for a variant. The Cmd-K dialog is a different
 * surface with a different intent (jump into a PR), so it remembers its own.
 * `inline` is shared BETWEEN the landing's finder box and the PR dashboard
 * (`PrBrowser.tsx`) — one chip, per the design, not two: `lib/landingScope.ts`
 * holds the live React state both read/write, and this is where that shared
 * choice is persisted across a relaunch.
 *
 * `global` is never a remembered choice, only the FALLBACK: storing it would
 * stop the started-in repo and the last active repo from ever applying again.
 *
 * The chip lives in the per-instance SESSION bucket, not the shared `global` one —
 * see `SessionUiState.finderScope` in lib/uiState.ts for the reasoning (short
 * version: it is a working-set choice that outranks the started-in repo, so sharing it
 * let one window hijack another's starting repo). Hence `readSession` /
 * `persistSession` below; please keep it there.
 */
export const loadRememberedScope = (variant: FinderVariant): FinderScope | null => {
  const value = readSession().finderScope?.[variant];
  if (value === undefined) return null;
  const scope = parseScopeParam(value);
  return scope.kind === "global" ? null : scope;
};

/** Remembers an EXPLICIT choice only — a derived initial scope is not a choice. */
export const rememberScope = (variant: FinderVariant, scope: FinderScope): void => {
  persistSession({
    finderScope: { ...readSession().finderScope, [variant]: scopeParam(scope) },
  });
};

/* ------------------------------------------------------------- chip menu */

/** How many repos the chip menu offers before it stops being a menu. */
const MAX_MENU_REPOS = 8;

/**
 * The chip menu's repo list: open tabs first, then recents, MRU, deduplicated
 * and capped. Both callers already hold these in MRU order, so this only
 * merges and trims.
 */
export const menuRepos = (
  tabs: readonly RepoParts[],
  recents: readonly RepoParts[],
): FinderScope[] => {
  const seen = new Map<string, FinderScope>();
  for (const pr of [...tabs, ...recents]) {
    const scope = repoScopeOfRef(pr);
    seen.set(scopeParam(scope), seen.get(scopeParam(scope)) ?? scope);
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
 * SAME repo, or naming an owner from global, would be a no-op), and
 * Everywhere, always last. Built ONCE here rather than separately by each
 * caller (`PrSelector.tsx`'s chip and `PrBrowser.tsx`'s) so the two menus'
 * CONTENTS can't drift the way their interactivity already had before this
 * extraction (PrBrowser's copy had no owner entry at all).
 */
export const scopeMenuChoices = (
  scope: FinderScope,
  tabs: readonly RepoParts[],
  recents: readonly RepoParts[],
  chooseScope: (next: FinderScope) => void,
): ScopeMenuChoice[] => {
  const choices: ScopeMenuChoice[] = menuRepos(tabs, recents).map((next) => ({
    key: scopeParam(next),
    label: scopeLabel(next) ?? "",
    run: () => chooseScope(next),
  }));
  if (scope.kind === "repo") {
    choices.push({
      key: `owner:${scope.owner}`,
      label: `${scope.owner} (all repos)`,
      run: () => chooseScope({ kind: "owner", owner: scope.owner }),
    });
  }
  choices.push({ key: "global", label: "Everywhere", run: () => chooseScope({ kind: "global" }) });
  return choices;
};
