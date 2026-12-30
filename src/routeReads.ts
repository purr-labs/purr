// What the routes that read a change, and those that read its repository, share: the checks of what
// a request names (fields, line ranges, revisions, files, scopes), and the reads that refuse a
// blob they can't answer with. Nothing here knows who hosts the change.

import type { BlobPayload, Side } from "@purr/api-types";
import { isPrRev, type PrCommitRef } from "@purr/scope";
import { createWeakCache, createWeakOwnerMemo, type Cache, type DisposerScope } from "./cache.ts";
import type { RequestScopes, RouteChange, ScopeParam } from "./changeRoutes.ts";
import * as git from "./git.ts";
import { parentEntryOf, parentMapOf, type ParentEntry } from "./parentMap.ts";
import * as review from "./review.ts";
import type { Session } from "./review.ts";
import { BadRequest } from "./scope.ts";
import { knownScopeRevs, resolvedHeadScope, type ResolvedScope } from "./scopeResolver.ts";

/** Thrown when a requested resource is not found; mapped to an HTTP 404. */
export class NotFound extends Error {}

/**
 * The PR and repository `GET blob` routes' payload: `path` at `resolved`, or,
 * past `git.MAX_BLOB_VIEW_BYTES`, its size and `tooLarge` with no content.
 */
export const blobPayloadAt = async (
  dir: string,
  at: { owner: string; repo: string; rev: string; resolved: string; path: string },
): Promise<BlobPayload> => {
  const blob = await git.fileBlobAt(at.resolved, at.path, dir);
  if (!blob) throw new NotFound(`file not found: ${at.path} at ${at.rev}`);
  const head = { owner: at.owner, repo: at.repo, rev: at.rev, oid: at.resolved, path: at.path };
  if (blob.tooLarge) return { ...head, tooLarge: true, size: blob.size };
  return {
    ...head,
    tooLarge: false,
    content: blob.content,
    lines: blob.lines,
    totalLines: blob.totalLines,
    binary: blob.binary,
    size: blob.size,
  };
};

/** A lines read, with a range too large to send (one enormous line) answered as a 400. */
export const linesOrRefuse = async <T>(read: Promise<T>): Promise<T> => {
  try {
    return await read;
  } catch (error) {
    if (error instanceof git.BlobRangeTooLargeError) throw new BadRequest(error.message);
    throw error;
  }
};

/**
 * Whole-file blame (`all=true`) reads and blames all of `path`: refused past
 * the file view's limit, by the same size check `GET blob` makes.
 */
export const refuseTooLargeForView = async (
  rev: string,
  path: string,
  dir: string,
): Promise<void> => {
  const sized = await git.viewableBlobAt(rev, path, dir);
  if (sized?.tooLarge) {
    throw new BadRequest(`${path} is too large to blame whole (${sized.size} bytes)`);
  }
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export const requireString = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new BadRequest(`${field} must be a string`);
  return value;
};

/**
 * Validates and normalizes a repo-relative file path from query/request parameters.
 * Strips leading '/' and '.' segments (a git tree lists its paths without either), and rejects
 * empty strings, NUL bytes, and '..' path segments.
 */
export const requireRepoPath = (raw: unknown, name = "path"): string => {
  const str = requireString(raw, name);
  const stripped = str
    .split("/")
    .filter((segment) => segment !== ".")
    .join("/")
    .replace(/^\/+/, "");
  if (stripped.length === 0) {
    throw new BadRequest(`${name} must not be empty`);
  }
  if (stripped.includes("\0") || stripped.split("/").includes("..")) {
    throw new BadRequest(`invalid ${name}: ${stripped}`);
  }
  return stripped;
};

export const optionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined;
  return requireString(value, field);
};

export const requireNumber = (value: unknown, field: string): number => {
  if (typeof value !== "number") throw new BadRequest(`${field} must be a number`);
  return value;
};

/** Line numbers are positive, finite integers — never NaN, Infinity, or fractional. */
export const requirePositiveInteger = (value: unknown, field: string): number => {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number <= 0) {
    throw new BadRequest(`${field} must be a positive integer`);
  }
  return number;
};

export const requireBoolean = (value: unknown, field: string): boolean => {
  if (typeof value !== "boolean") throw new BadRequest(`${field} must be a boolean`);
  return value;
};

export const requireStringArray = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new BadRequest(`${field} must be an array of strings`);
  }
  return value;
};

export const optionalSide = (value: unknown, field: string): Side | undefined => {
  if (value === undefined) return undefined;
  if (value !== "LEFT" && value !== "RIGHT") throw new BadRequest(`${field} must be LEFT or RIGHT`);
  return value;
};

export const requireSide = (value: unknown, field: string): Side => {
  if (value !== "LEFT" && value !== "RIGHT") throw new BadRequest(`${field} must be LEFT or RIGHT`);
  return value;
};

/**
 * The `context` of a reviewed diff: at least 1. Git's edit script is the same
 * at every positive context, but `-U0` first trims the common tail, which can
 * move a change (design 2026-12-09 §4.1), so the pane, the review overlay and
 * the move worker would disagree on which line changed.
 */
export const requireContext = (raw: string | null): number => {
  if (raw === null) return 3;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new BadRequest("context must be a positive integer");
  }
  return value;
};

/** The `ws` query param: `ws=hide` asks for the hidden view derived from the shown diff. */
export const isWhitespaceHidden = (raw: string | null): boolean => raw === "hide";

/** The most lines GET .../blame will blame in one request — the gutter
 * affordance only ever asks for one, but a "blame whole file" expand
 * shouldn't be able to spawn `git blame` over an unbounded range. Also the
 * bound on GET .../lines (same `requireLineRange`), which the client mirrors
 * as `MAX_CONTEXT_LINES` (web/src/lib/threadPlacement.ts) so a wider context
 * region is never requested at all — a 400 there would leave a thread with no
 * rows to render under. Keep the two in step. */
const MAX_BLAME_LINES = 2000;

/**
 * A line number sane enough to ever spawn `git blame -L` with — well past
 * any real file's line count, but far short of `Number.MAX_SAFE_INTEGER`.
 * `requirePositiveInteger` alone doesn't reject something like `"1e21"`:
 * `Number.isInteger(1e21)` is true (large round doubles have no fractional
 * part even once they've lost integer precision), and with `from === to`
 * the span check below never fires either — so an unbounded huge value used
 * to sail through validation and land in `git`'s own argv, where the CLI's
 * usage-message text (not purr's own clean 400) became the error body.
 * Rejecting anything past this bound here, close to the git spawn, is
 * narrower than tightening the shared `requirePositiveInteger` for every
 * other caller of it.
 */
export const MAX_LINE_NUMBER = 10_000_000;

/** The `ignoreRevs` query param on the blame routes: absent or `1` honours
 * `.git-blame-ignore-revs` (GitHub's default), `0` blames plainly. */
export const requireIgnoreRevs = (raw: string | null): boolean => {
  if (raw === null || raw === "1") return true;
  if (raw === "0") return false;
  throw new BadRequest(`ignoreRevs must be 0 or 1, got: ${raw}`);
};

/** A line number in a query param, from 1. */
export const requireLine = (raw: string | undefined, field: string): number => {
  const line = requirePositiveInteger(Number(raw), field);
  if (line > MAX_LINE_NUMBER) throw new BadRequest(`${field} must be ${MAX_LINE_NUMBER} or less`);
  return line;
};

/** The `from`/`to` query params on GET .../blame: an ordered, bounded, 1-based inclusive range. */
export const requireLineRange = (
  fromRaw: string | null,
  toRaw: string | null,
): { from: number; to: number } => {
  if (fromRaw === null || toRaw === null) throw new BadRequest("from and to are required");
  const from = requirePositiveInteger(Number(fromRaw), "from");
  const to = requirePositiveInteger(Number(toRaw), "to");
  if (from > MAX_LINE_NUMBER || to > MAX_LINE_NUMBER) {
    throw new BadRequest(`from and to must be ${MAX_LINE_NUMBER} or less`);
  }
  if (from > to) throw new BadRequest("from must be less than or equal to to");
  if (to - from + 1 > MAX_BLAME_LINES) {
    throw new BadRequest(`from..to must span ${MAX_BLAME_LINES} lines or fewer`);
  }
  return { from, to };
};

const prCommitRefsCacheOf = createWeakOwnerMemo<
  DisposerScope,
  Cache<ReadonlyMap<string, ParentEntry>, PrCommitRef[]>
>((scope) =>
  createWeakCache<ReadonlyMap<string, ParentEntry>, PrCommitRef[]>(
    {
      name: "server-pr-commit-refs",
      invalidation: {
        on: "never",
        why: "immutable commit parent relationships",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
    },
    { scope },
  ),
);

/** `rev` as a commit oid, else as any object oid; null when the clone can't resolve it. */
export const resolveRev = (dir: string, rev: string): Promise<string | null> =>
  git.resolveRev(rev, dir);

/** `rev`'s commit oid in `dir` (a tag peels to its commit), or null when it names no commit. */
export const resolveCommit = async (dir: string, rev: string): Promise<string | null> =>
  (
    await git.gitOrNull(
      ...git.inDir(dir, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]),
    )
  )?.trim() || null;

export const prCommitRefsOf = async (session: Session): Promise<PrCommitRef[]> => {
  const map = await parentMapOf(session);
  const scope = review.sessionScopeOf(session);
  const cache = prCommitRefsCacheOf(scope);
  const peeked = cache.peek(map);
  if (peeked) return peeked.value;
  const refs: PrCommitRef[] = [];
  for (const commit of session.pr.commits) {
    refs.push({ oid: commit.oid, parents: (await parentEntryOf(session, commit.oid)).parents });
  }
  cache.put(map, { kind: "ok", value: refs });
  return refs;
};

/** Whether `rev` is one `session` serves, by the rule the client's placement asks (@purr/scope). */
export const isSessionRev = async (session: Session, rev: string): Promise<boolean> =>
  isPrRev(
    { base: session.base, head: session.head, commits: await prCommitRefsOf(session) },
    rev,
    knownScopeRevs(session),
  );

/**
 * The `rev` query param on GET .../blame and GET .../history: absent (or
 * `"head"`) defaults to the session's head; otherwise it must name a commit
 * of THIS pull request — its base, one of its commits, or (for blaming a
 * LEFT/pre-image line of a single-commit or range scope) a known commit's
 * `<oid>^` parent form, which the client's `lib/scope.ts#scopeRevs` produces
 * for exactly that case. Never an arbitrary rev, which would let a client
 * blame content this PR's clone happens to have fetched but has no business
 * exposing here.
 */
export const requireKnownRev = async (session: Session, raw: string | null): Promise<string> => {
  if (raw === null || raw === "head") return session.head;
  if (raw === "base") return session.base;
  if (await isSessionRev(session, raw)) return raw;
  throw new BadRequest("rev must be a commit of this pull request");
};

/** The `path` query param on GET .../blame and GET .../history: must name a
 * file this PR actually touched (see `review.isKnownPath`). */
export const requireKnownPath = async (
  entry: Pick<RouteChange, "session" | "commitViews">,
  raw: string | null,
): Promise<string> => {
  const path = requireRepoPath(raw);
  // Pure path lookup reads no coverage
  if (!(await review.isKnownPath(entry.session, await entry.commitViews("shown"), path))) {
    throw new BadRequest(`path is not part of this pull request: ${path}`);
  }
  return path;
};

/**
 * A route's scope: the resolved `param`, or the head scope when the request
 * didn't name one. Asking for a parameter the route didn't declare is a
 * server bug.
 */
export const scopeFor = (
  session: Session,
  scopes: RequestScopes,
  param: ScopeParam,
): ResolvedScope => {
  if (!scopes.declared.includes(param)) {
    throw new Error(`scope parameter ${param} was not declared for this route`);
  }
  return scopes.resolved[param] ?? resolvedHeadScope(session);
};

/** Splits `owner/name` on its first `/`. Local git only; never a validation gate. */
export const splitOwnerRepo = (repo: string): { owner: string; name: string } => {
  const slash = repo.indexOf("/");
  return slash === -1
    ? { owner: repo, name: "" }
    : { owner: repo.slice(0, slash), name: repo.slice(slash + 1) };
};
