// The scopes a change's request names: which parameters each route takes them in, and their
// resolution before the route's handler reads them, older reviews paged in when a since baseline
// is not among those known.

import { isDeepStrictEqual } from "node:util";
import { parseScope, type Scope } from "@purr/scope";
import { ensureSignalScopes } from "./changedSinceReview.ts";
import type { RequestScopes, ScopeParam } from "./changeRoutes.ts";
import type { GitHub } from "./github.ts";
import { publishOn } from "./ledger.ts";
import { NO_CAPABILITIES } from "./providers/capabilities.ts";
import { parseSinceScope, resolveSince } from "./range.ts";
import * as review from "./review.ts";
import type { GitHubSession, Session } from "./review.ts";
import { isRecord } from "./routeReads.ts";
import {
  createScopeDeps,
  ensureScopeRevs,
  ensureScopes,
  resolvedScope,
  validateScope,
  type ScopeDeps,
} from "./scopeResolver.ts";

/** Every parameter a PR request can name a scope in (`ScopeParam`). */
export const ALL_SCOPE_PARAMS: readonly ScopeParam[] = [
  "query.commit",
  "query.scope",
  "query.since",
  "query.from+to",
  "body.scope",
  "body.commit",
];

/** Each PR route's scope parameters; a route not listed takes none. */
const ROUTE_SCOPES: Readonly<Record<string, readonly ScopeParam[]>> = {
  "GET diff": ["query.commit"],
  "GET patch": ["query.commit"],
  "GET shape": ["query.commit"],
  "GET symbols": ["query.commit"],
  "POST diff/bulk": ["body.commit"],
  "GET moves": ["query.commit"],
  "GET moves/compare": ["query.commit"],
  "GET moves/since-review": [],
  "GET range": ["query.since", "query.from+to"],
  "GET annotations": ["query.scope"],
  "GET dependencies": ["query.scope"],
  "GET artifacts": ["query.scope"],
  "GET artifacts/:key/content": ["query.scope"],
  "GET line-history": ["query.scope"],
  "GET marks": ["query.scope"],
  "GET same-edits": ["query.scope"],
  "GET search": ["query.scope"],
  "GET definition": ["query.scope"],
  "GET definitions": ["query.scope"],
  "GET rabbit-hole": ["query.scope"],
  "POST marks": ["body.scope"],
  "POST marks/batch": ["body.scope"],
  "POST reviewed": ["body.commit"],
  "POST reviewed/bulk": ["body.commit"],
  "POST ai/conversations": ["body.scope"],
  "POST ai/places": ["body.scope"],
  "GET ai/walkthrough": ["query.scope"],
};

export const routeScopeParams = (route: string): readonly ScopeParam[] => ROUTE_SCOPES[route] ?? [];

/** The scope string `param` names in this request, or null when absent. */
const rawScopeOf = (param: ScopeParam, url: URL, body: unknown): string | null => {
  const params = url.searchParams;
  switch (param) {
    case "query.commit":
      return params.get("commit") || null;
    case "query.scope":
      return params.get("scope") || null;
    case "query.since":
      return params.has("since") ? `since:${params.get("since") ?? ""}` : null;
    case "query.from+to": {
      const from = params.get("from");
      const to = params.get("to");
      return from && to ? `${from}..${to}` : null;
    }
    case "body.scope":
      return isRecord(body) && typeof body.scope === "string" && body.scope ? body.scope : null;
    case "body.commit":
      return isRecord(body) && typeof body.commit === "string" && body.commit ? body.commit : null;
  }
  return null;
};

/** The non-head scopes a request's declared parameters name, where they parse. */
export const scopesOfRequest = (
  url: URL,
  body: unknown,
  params: readonly ScopeParam[],
): Scope[] => {
  const scopes: Scope[] = [];
  for (const param of params) {
    const value = rawScopeOf(param, url, body);
    if (!value) continue;
    const parsed = parseScope(value);
    if (parsed && parsed.kind !== "head") {
      scopes.push(parsed);
      continue;
    }
    const since = parseSinceScope(value);
    if (since !== null) scopes.push({ kind: "since", oid: since });
  }
  return scopes;
};

/**
 * Resolves the declared parameters present in this request. A parameter that
 * doesn't name a scope of this PR is a 400 here, with the resolver's message.
 */
export const requestScopes = async (
  session: Session,
  url: URL,
  body: unknown,
  params: readonly ScopeParam[],
): Promise<RequestScopes> => {
  const scopes: RequestScopes = { declared: params, resolved: {}, raw: {} };
  for (const param of params) {
    const value = rawScopeOf(param, url, body);
    if (!value) continue;
    scopes.raw[param] = value;
    scopes.resolved[param] = await resolvedScope(session, value);
  }
  return scopes;
};

/**
 * A hard ceiling on how many pages one `since:` miss will page back through
 * (design 2026-09-24 §7) — 2,000 reviews deep is far past anything a real PR
 * has, so this only guards against an unbounded loop if GitHub ever answered
 * `hasPreviousPage: true` forever.
 */
const MAX_OLDER_REVIEW_PAGES = 20;

/** The older-reviews paging of the sessions one account serves. */
interface OlderReviewPaging {
  /**
   * One in-flight older-reviews PAGE FETCH per session (design 2026-09-24 §7):
   * concurrent requests that each miss (the same or a different) `since:` oid
   * while a page is already in flight share that ONE fetch rather than each
   * racing GitHub with their own. The entry is removed the instant its fetch
   * settles, so the NEXT page (needed by a caller whose oid is still missing)
   * starts a fresh run rather than reusing a finished one.
   */
  readonly inFlight: WeakMap<Session, Promise<boolean>>;
  /**
   * Every page fetched so far, this session — shared across every request,
   * concurrent or sequential, so the `MAX_OLDER_REVIEW_PAGES` cap is a TOTAL
   * budget per session rather than one per caller. Once it is spent, further
   * pages are refused with no network at all.
   */
  readonly fetched: WeakMap<Session, number>;
}

/** Whom a session's reads are made as: its account, or for a local change nobody. */
type PagingOwner = GitHubSession["account"] | typeof NO_ACCOUNT;
const NO_ACCOUNT = {};

/** Kept by account, so a reset forgets its own sessions, whatever else the process serves. */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: older reviews paging, by account
const olderReviewPaging = new WeakMap<PagingOwner, OlderReviewPaging>();

const olderReviewPagingOf = (session: Session): OlderReviewPaging => {
  const owner = review.isGitHubSession(session) ? session.account : NO_ACCOUNT;
  let paging = olderReviewPaging.get(owner);
  if (paging === undefined) {
    paging = { inFlight: new WeakMap(), fetched: new WeakMap() };
    olderReviewPaging.set(owner, paging);
  }
  return paging;
};

/** Forgets the older-reviews paging of every session `account` serves. */
export const forgetOlderReviewPaging = (account: GitHubSession["account"]): void => {
  olderReviewPaging.delete(account);
};

/**
 * Fetches ONE page of older submitted reviews (`github.olderReviewCommits`)
 * starting at `before`, merges its commits into `session.reviewCommits` and
 * advances `session.reviewCommitsBefore`. `before` is the caller's already-
 * validated cursor — `ensureSinceForRequest` is the only caller, and it only
 * calls this once it has confirmed `session.reviewCommitsBefore` IS a string,
 * so there is exactly one place that decides whether paging even starts.
 *
 * Returns whether a page actually landed: `false` for a GitHub failure (swallowed
 * silently — `ensureSinceForRequest`'s caller still 400s, same as an oid that
 * was simply never a review's commit) or for the per-session cap already being
 * spent. `ensureSinceForRequest` uses this to know when to stop asking for
 * another page, rather than tracking the cap itself.
 *
 * Single-flighted PER PAGE, not per oid or per caller: this only ever pages
 * ONE page per call, so two callers wanting the SAME next page share its
 * fetch, and a caller whose own oid needs a LATER page simply calls again
 * once the shared one lands — see `ensureSinceForRequest`'s loop.
 */
const pageOlderReviews = (session: Session, before: string, gh?: GitHub): Promise<boolean> => {
  const paging = olderReviewPagingOf(session);
  const existing = paging.inFlight.get(session);
  if (existing) return existing;
  const fetched = paging.fetched.get(session) ?? 0;
  if (fetched >= MAX_OLDER_REVIEW_PAGES) return Promise.resolve(false);
  // A GitHub change pages through the client it is served with; a local change through its own
  // provider's operations, which hold no account.
  const github = review.isGitHubSession(session) ? session : null;
  // Paging asks for no capability: any column reads it the same.
  const operations = review.isGitHubSession(session)
    ? gh && review.changeOperationsOf(session, gh, session.deps?.capabilities ?? NO_CAPABILITIES)
    : session.source.operations;
  if (!operations) return Promise.resolve(false);
  const run = (async (): Promise<boolean> => {
    const genAtStart = github?.account.generation();
    let older: { commits: string[]; before: string | null };
    try {
      older = await operations.olderReviewCommits(before);
    } catch {
      return false;
    }
    if (github && github.account.generation() !== genAtStart) {
      return false;
    }
    if (session.reviewCommitsBefore !== before) return false;
    paging.fetched.set(session, fetched + 1);
    const known = new Set(session.reviewCommits ?? []);
    const merged = [...(session.reviewCommits ?? [])];
    for (const commit of older.commits) {
      if (!known.has(commit)) {
        known.add(commit);
        merged.push(commit);
      }
    }
    if (
      isDeepStrictEqual(merged, session.reviewCommits) &&
      older.before === session.reviewCommitsBefore
    ) {
      return true;
    }
    await publishOn(session, () => {
      if (session.reviewCommitsBefore !== before) return;
      session.reviewCommits = merged;
      session.reviewCommitsBefore = older.before;
    });
    return true;
  })();
  paging.inFlight.set(session, run);
  void run.finally(() => {
    if (paging.inFlight.get(session) === run) paging.inFlight.delete(session);
  });
  return run;
};

/**
 * Resolves every since baseline a request names BEFORE its handler runs, so
 * the scope code downstream (`requireSince` with a lookup) only ever reads
 * the cache. An oid that isn't a valid candidate is skipped here and
 * 400s in the handler, with the handler's own message.
 *
 * A miss pages older reviews (design 2026-09-24 §7) one page at a time,
 * re-checking `resolveSince` after each, only while there is a concrete
 * cursor to page from (`reviewCommitsBefore` is a STRING) and the network is
 * reachable. `null` means paging already reached the start, so a further miss
 * costs no network; `undefined` means no page has ever been fetched for this
 * session (never resolved online yet) — "unknown, may page" once the next
 * successful session build/refresh learns a real cursor, but nothing to page
 * with right now, so this request just 400s as before.
 *
 * Looping (rather than a single page) matters when two DIFFERENT oids miss
 * concurrently: a shared page fetch might resolve one caller's oid but not
 * the other's, and that other caller must keep paging on its own rather than
 * giving up once the page it happened to share came back — `pageOlderReviews`
 * single-flights per PAGE, not per request, so this loop is what lets it
 * reach a later page. `pageOlderReviews` returning `false` (a failure, or the
 * per-session cap spent) is what stops it — never an unbounded loop, since
 * that cap is shared and finite.
 */
export const ensureScopesForRequest = async (
  session: Session,
  url: URL,
  body: unknown,
  params: readonly ScopeParam[],
  deps?: ScopeDeps,
  gh?: GitHub,
): Promise<void> => {
  const effectiveScopeDeps =
    deps ??
    session.deps?.scopeDeps ??
    createScopeDeps({
      ...(session.account === undefined ? {} : { account: session.account }),
      scope: review.sessionScopeOf(session),
      connectivity: session.deps?.connectivity,
    });
  // A GitHub change pages older reviews online, through its client; a local change through its
  // own provider, which needs neither.
  const canPage = (): boolean =>
    !review.isGitHubSession(session) ||
    (effectiveScopeDeps.isOnline() && (gh ?? session.deps?.github) !== undefined);
  const scopes: Scope[] = [];
  for (const scope of scopesOfRequest(url, body, params)) {
    if (scope.kind === "since") {
      const known = () =>
        resolveSince(
          session.pr.commits,
          session.head,
          scope.oid,
          session.base,
          session.reviewCommits ?? [],
        );
      while (!known()) {
        const before = session.reviewCommitsBefore;
        if (typeof before !== "string" || !canPage()) break;
        if (!(await pageOlderReviews(session, before, gh ?? session.deps?.github))) break;
      }
      if (!known()) continue;
    } else {
      try {
        validateScope(session, scope, effectiveScopeDeps);
      } catch {
        continue;
      }
    }
    scopes.push(scope);
  }
  await ensureScopes(session, scopes, effectiveScopeDeps);
};

/** The revisions a revision-only read names (`rev`, `from`, `to`) — since R/T among them get re-ensured. */
const revParamsOf = (url: URL): string[] =>
  ["rev", "from", "to"].flatMap((name) => {
    const value = url.searchParams.get(name);
    return value ? [value] : [];
  });

/**
 * What every change's request on route `route` needs from the since resolver before its handler
 * reads it from the cache: every scope the request names resolved, and every since R/T it names
 * directly present again (regenerated or re-fetched after a gc). `deps` and `gh` are the identity
 * serving it; a local change, which reads as no one, has neither.
 */
export const resolveRequestScopes = async (
  session: Session,
  url: URL,
  body: unknown,
  route: string,
  deps?: ScopeDeps,
  gh?: GitHub,
): Promise<RequestScopes> => {
  const params = routeScopeParams(route);
  await ensureScopesForRequest(session, url, body, params, deps, gh);
  await ensureScopeRevs(session, revParamsOf(url), deps);
  // The changed-since signal maps each group into its since view, which
  // must be resolved before a handler reads the signal.
  await ensureSignalScopes(session, deps);
  return requestScopes(session, url, body, params);
};
