// Commit-range scopes, GitHub's "select a span of commits" view. A range
// scope is the string `from..to` (inclusive endpoints, PR commit order) —
// scope stays a plain string everywhere ("overview", "head", one oid, or a
// range), so the store, stash, and hash carry it unchanged; these helpers are
// the one place the range form is parsed and manipulated.

import type { CommitView, FileView, RangeViewPayload, SessionPayload } from "@purr/api-types";

/** A parsed range scope's endpoints (inclusive, PR commit order). */
export interface ScopeRange {
  from: string;
  to: string;
}

// Oids never contain dots, so `..` splits unambiguously; both sides must be
// hex (real oids are 40-hex — the looser floor keeps fixture oids testable).
const RANGE_SCOPE = /^([0-9a-f]{4,40})\.\.([0-9a-f]{4,40})$/;

/** Parses a range scope — null for every other scope ("head", "overview", one oid). */
export const parseRangeScope = (scope: string): ScopeRange | null => {
  const match = RANGE_SCOPE.exec(scope);
  if (!match?.[1] || !match[2]) return null;
  return { from: match[1], to: match[2] };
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
 * Extends the current scope to `oid`, GitHub's shift-click: from a
 * single-commit scope the range spans the active commit and the clicked one
 * (either order — normalized to PR order); from a range, the range's `from`
 * anchors and the clicked commit becomes the far edge (clicking before the
 * anchor grows leftward instead, keeping `to`). Clicking the anchor itself
 * collapses back to a single-commit scope. From head/overview (no commit to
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
  const anchorOid = range ? range.from : scope;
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
 * The rail-order index span a range scope covers, for highlighting — null
 * when the scope isn't a range or its endpoints aren't known commits.
 */
export const rangeIndexSpan = (
  commits: readonly CommitView[],
  scope: string,
): { from: number; to: number } | null => {
  const range = parseRangeScope(scope);
  if (!range) return null;
  const from = commits.findIndex((commit) => commit.oid === range.from);
  const to = commits.findIndex((commit) => commit.oid === range.to);
  if (from === -1 || to === -1) return null;
  return from <= to ? { from, to } : { from: to, to: from };
};

/** The scope chip's text for a range: `N commits: <short1>..<short2>`. */
export const rangeScopeLabel = (commits: readonly CommitView[], scope: string): string | null => {
  const span = rangeIndexSpan(commits, scope);
  if (!span) return null;
  const from = commits[span.from];
  const to = commits[span.to];
  if (!from || !to) return null;
  return `${span.to - span.from + 1} commits: ${from.short}..${to.short}`;
};
