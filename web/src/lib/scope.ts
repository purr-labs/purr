// Commit-range scopes, GitHub's "select a span of commits" view. A range
// scope is the string `from..to` (inclusive endpoints, PR commit order) —
// scope stays a plain string everywhere ("head", one oid, or a range), so the
// store, stash, and hash carry it unchanged; these helpers are the one place
// the range form is parsed and manipulated.

import type { CommitView, FileView, RangeViewPayload, SessionPayload } from "@purr/api-types";

/** A parsed range scope's endpoints (inclusive, PR commit order). */
export interface ScopeRange {
  from: string;
  to: string;
}

// Oids never contain dots, so `..` splits unambiguously; both sides must be
// hex (real oids are 40-hex — the looser floor keeps fixture oids testable).
const RANGE_SCOPE = /^([0-9a-f]{4,40})\.\.([0-9a-f]{4,40})$/;

/** Parses a range scope — null for every other scope ("head", one oid). */
export const parseRangeScope = (scope: string): ScopeRange | null => {
  const match = RANGE_SCOPE.exec(scope);
  if (!match?.[1] || !match[2]) return null;
  return { from: match[1], to: match[2] };
};

/**
 * The "changes since my last review" scope: an anchor oid only, with the far
 * end always the PR's current head (see `src/range.ts` — the server resolves
 * `since:<oid>` to the exclusive range `oid..head`). Spelled as its own form
 * rather than a baked-in `oid..head` range for two reasons: the range form
 * means `from^..to` (it INCLUDES `from`'s own changes, which is exactly the
 * commit already reviewed), and an anchor-only scope keeps meaning "since my
 * review" as new commits land under a shared deep link.
 */
const SINCE_SCOPE = /^since:([0-9a-f]{4,40})$/;

/** Parses a `since:<oid>` scope into its anchor oid — null for every other scope. */
export const parseSinceScope = (scope: string): string | null =>
  SINCE_SCOPE.exec(scope)?.[1] ?? null;

/** The scope string anchored at `oid`. */
export const sinceScope = (oid: string): string => `since:${oid}`;

/**
 * The since scope this session actually offers, or null when there is nothing
 * to show: no prior review of the viewer's, a review whose commit no longer
 * resolves (force-push), or a review submitted at the current head. The rail
 * still explains those last two — see `CommitRail` — but they are not
 * selectable scopes.
 */
export const sinceScopeOf = (session: SessionPayload | undefined): string | null => {
  const last = session?.lastReview;
  // `sinceOid` is non-null exactly when the status is `changes`; the check is
  // on both so the type narrows and neither can drift into offering a scope
  // for an `at-head`/`dropped` review.
  if (!last || last.status !== "changes" || last.sinceOid === null) return null;
  return sinceScope(last.sinceOid);
};

/**
 * Whether this scope's files come from a view fetched on demand (`/range`)
 * rather than straight out of the session payload — true for both
 * multi-commit scopes, which share the `ranges` cache and every code path
 * that waits for it.
 */
export const isFetchedScope = (scope: string): boolean =>
  parseRangeScope(scope) !== null || parseSinceScope(scope) !== null;

/** The `/range` query string a fetched scope needs, or null if it isn't one. */
export const fetchedScopeQuery = (scope: string): string | null => {
  const range = parseRangeScope(scope);
  if (range) return `from=${range.from}&to=${range.to}`;
  const since = parseSinceScope(scope);
  return since === null ? null : `since=${since}`;
};

/**
 * A session as the client caches it: the server payload plus any loaded
 * range views, keyed by their scope string (`from..to`). Client-side only —
 * ranges are fetched on demand (`ensureRangeView` in actions.ts) and merged
 * into the cached session, so `filesInScope` stays synchronous.
 */
export type SessionWithRanges = SessionPayload & {
  ranges?: Record<string, RangeViewPayload>;
};

/** The loaded range view for a range scope, if it has been fetched. */
export const rangeViewOf = (
  session: SessionWithRanges | undefined,
  scope: string,
): RangeViewPayload | undefined => session?.ranges?.[scope];

/** The files a range scope shows — empty until its view has been fetched. */
export const rangeFilesOf = (session: SessionWithRanges, scope: string): FileView[] =>
  rangeViewOf(session, scope)?.files ?? [];

/**
 * The two revs a scope's diff spans, mirroring the server's own
 * `rawDiff`/`git.blameLines` span choice exactly: the whole-PR span for
 * `"head"`, one commit's parent..commit for a single-commit scope, a range's
 * `from^..to`, and — for a since scope, whose range is EXCLUSIVE of its
 * anchor (`CommitRange.exclusiveFrom`, see `src/range.ts`) — the anchor
 * itself..head, with no `^`. Used by the Blame gutter affordance to pick which rev to
 * blame a LEFT (pre-image) vs RIGHT (post-image) line at — the server's
 * `requireKnownRev` accepts the `<oid>^` form for any commit of this PR, so
 * `base` here is always something the route will validate successfully.
 *
 * TOTAL over every scope string, including ones that name no diff scope this
 * session knows (a stale oid after a refresh, a hand-edited deep link) — the
 * Blame panel is mounted unconditionally and its header button stays enabled
 * regardless. The single-commit branch only fires for a scope that's actually
 * one of this PR's commit oids; anything else (a stale/removed commit, plain
 * garbage) falls back to the head span rather than fabricating a bogus
 * `<scope>^` rev — "blame at head" is the sensible reading of "history with
 * no diff scope selected".
 */
export const scopeRevs = (
  session: Pick<SessionPayload, "base" | "head"> & { commits: readonly { oid: string }[] },
  scope: string,
): { base: string; head: string } => {
  if (scope === "head") return { base: session.base, head: session.head };
  const since = parseSinceScope(scope);
  if (since !== null) return { base: since, head: session.head };
  const range = parseRangeScope(scope);
  if (range) return { base: `${range.from}^`, head: range.to };
  const isKnownCommit = session.commits.some((commit) => commit.oid === scope);
  if (isKnownCommit) return { base: `${scope}^`, head: scope };
  return { base: session.base, head: session.head };
};

/**
 * Extends the current scope to `oid`, GitHub's shift-click: from a
 * single-commit scope the range spans the active commit and the clicked one
 * (either order — normalized to PR order); from a range, the range's `from`
 * anchors and the clicked commit becomes the far edge (clicking before the
 * anchor grows leftward instead, keeping `to`). Clicking the anchor itself
 * collapses back to a single-commit scope. From the head scope (no commit to
 * anchor on), or with any unknown oid, it falls back to plain selection.
 */
export const extendScopeTo = (
  commits: readonly CommitView[],
  scope: string,
  oid: string,
): string => {
  const clicked = commits.findIndex((commit) => commit.oid === oid);
  if (clicked === -1) return scope;
  const range = parseRangeScope(scope);
  const since = parseSinceScope(scope);
  // From a since scope the anchor is the FIRST commit the scope covers (the
  // reviewed commit itself is excluded from it), so shift-click extends the
  // since span instead of throwing the anchor away and selecting one commit.
  const sinceIndex = since === null ? -1 : commits.findIndex((commit) => commit.oid === since);
  const sinceAnchor = sinceIndex === -1 ? null : (commits[sinceIndex + 1]?.oid ?? null);
  const anchorOid = range ? range.from : (sinceAnchor ?? scope);
  const anchor = commits.findIndex((commit) => commit.oid === anchorOid);
  if (anchor === -1) return oid;
  let from = anchor;
  let to = clicked;
  if (range) {
    const rangeTo = commits.findIndex((commit) => commit.oid === range.to);
    // Clicking before the anchor grows the range leftward, keeping its right
    // edge — otherwise the anchor holds and the click sets the right edge.
    if (clicked < anchor && rangeTo !== -1) to = rangeTo;
    from = Math.min(anchor, clicked);
  }
  if (from > to) [from, to] = [to, from];
  if (from === to) return commits[from]?.oid ?? scope;
  const fromOid = commits[from]?.oid;
  const toOid = commits[to]?.oid;
  return fromOid && toOid ? `${fromOid}..${toOid}` : scope;
};

/**
 * The rail-order index span a multi-commit scope covers, for highlighting —
 * null when the scope isn't one, or its endpoints aren't known commits. A
 * since scope spans everything AFTER its anchor (the anchor is the reviewed
 * commit, which the scope's diff excludes) through the last commit.
 */
export const scopeIndexSpan = (
  commits: readonly CommitView[],
  scope: string,
): { from: number; to: number } | null => {
  const since = parseSinceScope(scope);
  if (since !== null) {
    const anchor = commits.findIndex((commit) => commit.oid === since);
    return anchor === -1 || anchor === commits.length - 1
      ? null
      : { from: anchor + 1, to: commits.length - 1 };
  }
  const range = parseRangeScope(scope);
  if (!range) return null;
  const from = commits.findIndex((commit) => commit.oid === range.from);
  const to = commits.findIndex((commit) => commit.oid === range.to);
  if (from === -1 || to === -1) return null;
  return from <= to ? { from, to } : { from: to, to: from };
};

/**
 * The scope chip's text for a multi-commit scope: `N commits: <short1>..<short2>`
 * for a range, `Since my review · <short>` for a since scope (naming the
 * reviewed commit it diffs from) — null for every other scope.
 */
export const scopeChipLabel = (commits: readonly CommitView[], scope: string): string | null => {
  const since = parseSinceScope(scope);
  if (since !== null) {
    const anchor = commits.find((commit) => commit.oid === since);
    return `Since my review · ${anchor?.short ?? since.slice(0, 7)}`;
  }
  const span = scopeIndexSpan(commits, scope);
  if (!span) return null;
  const from = commits[span.from];
  const to = commits[span.to];
  if (!from || !to) return null;
  return `${span.to - span.from + 1} commits: ${from.short}..${to.short}`;
};
