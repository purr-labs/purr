// Review scopes (head, commit, range, since), using @purr/scope for canonical parsing and formatting.

import type { CommitView, FileView, RangeViewPayload, SessionPayload } from "@purr/api-types";
import {
  parseScope as sharedParseScope,
  formatScope,
  sameScope,
  isOid,
  HEAD_SCOPE,
  type Scope,
  type HeadScope,
  type CommitScope,
  type RangeScope,
  type SinceScope,
} from "@purr/scope";

/**
 * Parses a wire scope string using @purr/scope, with a looser floor for test fixtures
 * that use short hex oids (< 40 chars). Returns null for anything malformed.
 */
export const parseScope = (raw: string | null | undefined): Scope | null => {
  const parsed = sharedParseScope(raw);
  if (parsed) return parsed;
  if (!raw) return null;
  const since = /^since:([0-9a-f]{4,40})$/.exec(raw);
  if (since?.[1]) return { kind: "since", oid: since[1] };
  if (raw.includes("..")) {
    const parts = raw.split("..");
    if (parts.length === 2 && parts[0] && parts[1]) {
      const [from, to] = parts;
      if (/^[0-9a-f]{4,40}$/.test(from) && /^[0-9a-f]{4,40}$/.test(to)) {
        return { kind: "range", from, to };
      }
    }
  }
  if (/^[0-9a-f]{4,40}$/.test(raw)) return { kind: "commit", oid: raw };
  return null;
};

export {
  formatScope,
  sameScope,
  isOid,
  HEAD_SCOPE,
  type Scope,
  type HeadScope,
  type CommitScope,
  type RangeScope,
  type SinceScope,
};

/**
 * The since scope this session offers, or null when there is nothing to
 * show (no prior review of the viewer's, nothing new, or a review at head).
 * Always spelled with the reviewed commit itself (design 2026-09-24 §7).
 */
export const sinceScopeOf = (session: SessionPayload | undefined): string | null => {
  const last = session?.lastReview;
  if (!last || last.status !== "changes") return null;
  return formatScope({ kind: "since", oid: last.reviewedOid });
};

/**
 * Whether this tab's own session holds commit `oid`, so its commit scope has files to show. The
 * check behind "Commit … is no longer in this PR" (`leaveDroppedCommitScope`). No session yet
 * holds none.
 */
export const sessionHasCommit = (
  session: Pick<SessionPayload, "commits"> | null | undefined,
  oid: string,
): boolean => session?.commits.some((commit) => commit.oid === oid) ?? false;

/** What a reader calls all that `scope` shows. */
export const scopeWords = (
  scope: string,
): "this pull request" | "this commit" | "these commits" => {
  const kind = parseScope(scope)?.kind;
  if (kind === "commit") return "this commit";
  return kind === "range" || kind === "since" ? "these commits" : "this pull request";
};

/**
 * Whether this scope's files come from a view fetched on demand (`/range`)
 * rather than straight out of the session payload.
 */
export const isFetchedScope = (scope: string): boolean => {
  const parsed = parseScope(scope);
  return parsed?.kind === "range" || parsed?.kind === "since";
};

/** The `/range` query string a fetched scope needs, or null if it isn't one. */
export const fetchedScopeQuery = (scope: string): string | null => {
  const parsed = parseScope(scope);
  if (!parsed) return null;
  if (parsed.kind === "range") return `from=${parsed.from}&to=${parsed.to}`;
  if (parsed.kind === "since") return `since=${parsed.oid}`;
  return null;
};

/**
 * A session as the client caches it: the server payload plus any loaded
 * range views, keyed by their scope string (`from..to`).
 */
export type SessionWithRanges = SessionPayload & {
  ranges?: Record<string, RangeViewPayload>;
};

/** The loaded range view for a range scope, if it has been fetched. */
export const rangeViewOf = (
  session: SessionWithRanges | undefined,
  scope: string,
): RangeViewPayload | undefined => session?.ranges?.[scope];

/** The server-owned resolution token for a scope, from the session or cached range view. */
export const scopeResolutionOf = (
  session: SessionPayload | SessionWithRanges | undefined,
  scope: string,
): string => {
  if (!session) return "";
  const parsed = parseScope(scope);
  if (!parsed || parsed.kind === "head") return "";
  if (parsed.kind === "commit") {
    return session.commits?.find((c) => c.oid === parsed.oid)?.resolution ?? "";
  }
  if ("ranges" in session && session.ranges?.[scope]) {
    return session.ranges[scope].resolution ?? "";
  }
  return "";
};

/** The server's token for what `scope` shows in `session`; "" while its view is not loaded. */
export const viewResolutionOf = (session: SessionPayload, scope: string): string =>
  scope === HEAD_SCOPE ? session.identities.head : scopeResolutionOf(session, scope);

/** The files a range scope shows — empty until its view has been fetched. */
export const rangeFilesOf = (session: SessionWithRanges, scope: string): FileView[] =>
  rangeViewOf(session, scope)?.files ?? [];

/**
 * The commit that holds exactly a scope file's left-side blob (design
 * 2026-09-24 §7, 2026-09-25 §5) — for blame and commit-anchored comments only, never scope
 * identity. The server states it per file (`leftCommit`); nothing here infers
 * it. Null before the view loads, or when no commit holds that content (a
 * replayed-only blob, a root commit's empty tree).
 */
export const leftCommitOf = (
  session: SessionWithRanges | undefined,
  scope: string,
  leftPath: string,
): string | null => {
  if (!session) return null;
  const parsed = parseScope(scope);
  if (parsed?.kind === "since" || parsed?.kind === "range") {
    return (
      rangeViewOf(session, scope)?.files.find(
        (file) => file.oldPath === leftPath || file.path === leftPath,
      )?.leftCommit ?? null
    );
  }
  const commitOid = parsed?.kind === "commit" ? parsed.oid : scope;
  const commit = session.commits?.find((c) => c.oid === commitOid);
  const file = commit?.files.find((f) => f.oldPath === leftPath || f.path === leftPath);
  return file?.leftCommit ?? null;
};

/**
 * Resolves the two revs a scope's diff spans for Blame gutter and line-map resolution.
 * Note: base derived here is for git blame and rev-parse; cross-boundary network requests
 * (like marks batch writes) must take the server's own base rather than recomputing.
 *
 * For a since scope, the base is the server-resolved baseline T (design
 * 2026-09-24 §7), which only that scope's range view carries —
 * `session.ranges[scope].left`. Until the view has loaded (or after a
 * baseline change dropped it) the base is `null`: unresolved, never a guess.
 * The reviewed oid in the scope string is NOT the left side once the replay
 * ran, so a left-side line read against it could name a different line.
 * Every left-side consumer waits for a non-null base.
 */
export const scopeRevs = (
  session: Pick<SessionPayload, "base" | "head"> & {
    commits: readonly { oid: string; left: string }[];
    ranges?: Record<string, RangeViewPayload>;
  },
  scope: string,
): { base: string | null; head: string } => {
  const parsed = parseScope(scope);
  // A fetched scope's two sides are its own view's: consistent with its
  // files even while the session and the view briefly disagree about head.
  if (parsed?.kind === "since") {
    const view = session.ranges?.[scope];
    return { base: view?.left ?? null, head: view?.to ?? session.head };
  }
  if (parsed?.kind === "range") {
    const view = session.ranges?.[scope];
    return { base: view?.left ?? null, head: view?.to ?? parsed.to };
  }
  if (parsed?.kind === "commit") {
    const view = session.commits.find((commit) => commit.oid === parsed.oid);
    if (view) return { base: view.left, head: parsed.oid };
  }
  const commit = session.commits.find((c) => c.oid === scope);
  if (commit) return { base: commit.left, head: scope };
  return { base: session.base, head: session.head };
};

/**
 * Extends the current scope to `oid`, GitHub's shift-click.
 */
export const extendScopeTo = (
  commits: readonly CommitView[],
  scope: string,
  oid: string,
): string => {
  const clicked = commits.findIndex((commit) => commit.oid === oid);
  if (clicked === -1) return scope;
  const parsed = parseScope(scope);
  const range = parsed?.kind === "range" ? parsed : null;
  const since = parsed?.kind === "since" ? parsed.oid : null;
  const sinceIndex = since === null ? -1 : commits.findIndex((commit) => commit.oid === since);
  const sinceAnchor = sinceIndex === -1 ? null : (commits[sinceIndex + 1]?.oid ?? null);
  const anchorOid = range ? range.from : (sinceAnchor ?? scope);
  const anchor = commits.findIndex((commit) => commit.oid === anchorOid);
  if (anchor === -1) return oid;
  let from = anchor;
  let to = clicked;
  if (range) {
    const rangeTo = commits.findIndex((commit) => commit.oid === range.to);
    if (clicked < anchor && rangeTo !== -1) to = rangeTo;
    from = Math.min(anchor, clicked);
  }
  if (from > to) [from, to] = [to, from];
  if (from === to) return commits[from]?.oid ?? scope;
  const fromOid = commits[from]?.oid;
  const toOid = commits[to]?.oid;
  return fromOid && toOid ? formatScope({ kind: "range", from: fromOid, to: toOid }) : scope;
};

/**
 * The rail-order index span a multi-commit scope covers, for highlighting.
 */
export const scopeIndexSpan = (
  commits: readonly CommitView[],
  scope: string,
): { from: number; to: number } | null => {
  const parsed = parseScope(scope);
  if (parsed?.kind === "since") {
    const anchor = commits.findIndex((commit) => commit.oid === parsed.oid);
    return anchor === -1 || anchor === commits.length - 1
      ? null
      : { from: anchor + 1, to: commits.length - 1 };
  }
  if (parsed?.kind === "range") {
    const from = commits.findIndex((commit) => commit.oid === parsed.from);
    const to = commits.findIndex((commit) => commit.oid === parsed.to);
    if (from === -1 || to === -1) return null;
    return from <= to ? { from, to } : { from: to, to: from };
  }
  return null;
};

/**
 * The scope chip's text for a multi-commit scope.
 */
export const scopeChipLabel = (commits: readonly CommitView[], scope: string): string | null => {
  const parsed = parseScope(scope);
  if (parsed?.kind === "since") {
    const anchor = commits.find((commit) => commit.oid === parsed.oid);
    return `Since my review · ${anchor?.short ?? parsed.oid.slice(0, 7)}`;
  }
  const span = scopeIndexSpan(commits, scope);
  if (!span) return null;
  const from = commits[span.from];
  const to = commits[span.to];
  if (!from || !to) return null;
  return `${span.to - span.from + 1} commits: ${from.short}..${to.short}`;
};

/**
 * The breadcrumb label of `scope` in the search panel's revision crumb. Labels
 * a since or range scope whose range view isn't loaded too (the reviewed
 * commit's short oid).
 */
export const scopeCrumbLabel = (session: SessionWithRanges, scope: string): string => {
  if (scope === "head") return "All changes";
  if (scope.startsWith("since:")) {
    const oid = scope.slice("since:".length);
    const last = session.lastReview;
    // Which review an abbreviated link names is the server's answer, on
    // the loaded view; never a prefix match here.
    const names = (reviewed: string): boolean =>
      oid === reviewed || rangeViewOf(session, scope)?.reviewed === reviewed;
    const short =
      last && names(last.reviewedOid)
        ? last.reviewedShort
        : (session.commits.find((commit) => commit.oid === oid)?.short ?? oid.slice(0, 7));
    return `Since my review · ${short}`;
  }
  if (scope.includes("..")) return scope;
  const index = session.commits.findIndex((c) => c.oid === scope);
  if (index !== -1) return `${index + 1} · ${session.commits[index]!.subject}`;
  return scope;
};
