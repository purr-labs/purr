// Session-per-PR management: parsing PR refs, resolving which local clone to
// review from (cwd → saved session path → bare auto-clone cache), and caching
// one open Session per `owner/repo#number`.

import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import * as git from "./git.ts";
import * as github from "./github.ts";
import * as review from "./review.ts";
import type { Session } from "./review.ts";
import * as store from "./state.ts";
import type { SessionSummary } from "./state.ts";
import type { CommitView, PrRefPayload, RecentPr } from "@purr/api-types";

/** A fully-qualified PR reference — the key everything here is scoped by. */
export type PrRef = PrRefPayload;

/**
 * GitHub names are case-insensitive, so refs canonicalize to lowercase; the
 * key (and the state filename derived from `owner/repo`) must never split by
 * case. `refKey` lowercases defensively in case a ref bypassed `makePrRef`.
 */
export const refKey = ({ owner, repo, number }: PrRef): string =>
  `${owner}/${repo}#${number}`.toLowerCase();

/**
 * A safe owner/repo path segment. Beyond the charset, `.`/`..` must never
 * reach the cache-path join (traversal out of the cache root) and a leading
 * `-` must never reach gh/git argv (it would parse as a flag).
 */
export const isValidRepoSegment = (segment: string): boolean =>
  /^[\w.-]+$/.test(segment) && segment !== "." && segment !== ".." && !segment.startsWith("-");

const makePrRef = (owner: string, repo: string, number: number): PrRef | null =>
  isValidRepoSegment(owner) && isValidRepoSegment(repo)
    ? { owner: owner.toLowerCase(), repo: repo.toLowerCase(), number }
    : null;

const REF_PATTERNS: RegExp[] = [
  /^([\w.-]+)\/([\w.-]+)#(\d+)$/, // owner/repo#N
  /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/, // PR URL
];

/**
 * Parses a PR reference: a bare number (resolved against `currentRepo`, when
 * known), a GitHub PR URL, or `owner/repo#N`. Returns null when unparseable.
 */
export const parsePrRef = (input: string, currentRepo?: string | null): PrRef | null => {
  const text = input.trim();
  if (/^#?\d+$/.test(text)) {
    if (!currentRepo) return null;
    const [owner, repo] = currentRepo.split("/");
    if (!owner || !repo) return null;
    return makePrRef(owner, repo, Number(text.replace("#", "")));
  }
  for (const pattern of REF_PATTERNS) {
    const match = pattern.exec(text);
    if (match?.[1] && match[2] && match[3]) {
      return makePrRef(match[1], match[2], Number(match[3]));
    }
  }
  return null;
};

/**
 * The clone cache follows XDG cache semantics: throwaway, rebuildable data.
 * Resolved per call so the environment can change it (tests, PURR_CACHE_DIR).
 */
export const cacheDir = (): string =>
  process.env.PURR_CACHE_DIR ||
  join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "purr");

/** Where the bare auto-clone of `owner/repo` lives. */
export const cloneCachePath = ({ owner, repo }: Pick<PrRef, "owner" | "repo">): string =>
  join(cacheDir(), "repos", owner, repo);

/** Everything `resolveRepoDir` touches, injectable so tests need no git or gh. */
export interface ResolveDeps {
  cwd: () => string;
  remoteRepoOf: (dir: string) => string | null;
  savedSessions: () => SessionSummary[];
  exists: (dir: string) => boolean;
  clone: (repo: string, dir: string) => void | Promise<void>;
  remove: (dir: string) => void;
}

const defaultResolveDeps: ResolveDeps = {
  cwd: () => process.cwd(),
  remoteRepoOf: git.remoteRepoOf,
  savedSessions: store.listSessions,
  exists: existsSync,
  clone: github.cloneBare,
  remove: (dir) => {
    rmSync(dir, { recursive: true, force: true });
  },
};

/** GitHub owner/repo names are case-insensitive. */
const sameRepo = (a: string | null, b: string): boolean =>
  a !== null && a.toLowerCase() === b.toLowerCase();

/**
 * Picks the clone to review `ref` from, in priority order: the cwd when it is
 * a clone of that repo, a saved session's recorded clone that still checks
 * out, and finally the bare auto-clone cache (cloning on first use). Async
 * because that first clone can take minutes and must not block the server.
 */
export const resolveRepoDir = async (
  ref: PrRef,
  deps: ResolveDeps = defaultResolveDeps,
): Promise<string> => {
  const repo = `${ref.owner}/${ref.repo}`;
  const cwd = deps.cwd();
  if (sameRepo(deps.remoteRepoOf(cwd), repo)) return cwd;
  for (const saved of deps.savedSessions()) {
    if (!sameRepo(saved.repo, repo) || !saved.repoPath) continue;
    if (deps.exists(saved.repoPath) && sameRepo(deps.remoteRepoOf(saved.repoPath), repo)) {
      return saved.repoPath;
    }
  }
  const dir = cloneCachePath(ref);
  if (deps.exists(dir)) {
    if (sameRepo(deps.remoteRepoOf(dir), repo)) return dir;
    // A partial or interrupted clone would otherwise poison this repo's
    // cache forever; validate like the saved-session branch and rebuild.
    deps.remove(dir);
  }
  await deps.clone(repo, dir);
  return dir;
};

/** One open PR: the session plus its memoized (git-spawn-heavy) commit views. */
export interface SessionEntry {
  session: Session;
  commitViews: () => CommitView[];
}

export interface SessionManager {
  /** Opens (or returns the cached) session for `ref`. */
  open: (ref: PrRef) => Promise<SessionEntry>;
  /**
   * Rebuilds `ref`'s session from scratch WITHOUT evicting the cached one
   * first: the new session is built entirely off to the side and only swaps
   * in on success. A failed rebuild (gh/git unreachable — the refresh-while-
   * offline case) rejects but leaves the previously cached session serving
   * every other route, instead of stranding the PR behind a session that can
   * no longer be built. Invalidate-then-open would race that exact window.
   */
  rebuild: (ref: PrRef) => Promise<SessionEntry>;
  /** Drops the cached session so the next `open` rebuilds it from scratch. */
  invalidate: (ref: PrRef) => void;
  /** Resets only the memoized commit views (after a reviewed-state change). */
  invalidateViews: (ref: PrRef) => void;
  /** Refs with a live or opening session, in insertion order. */
  openRefs: () => PrRef[];
}

const defaultOpen = async (ref: PrRef, previous?: Session): Promise<Session> => {
  const session = review.openSessionFor({
    repo: `${ref.owner}/${ref.repo}`,
    number: ref.number,
    dir: await resolveRepoDir(ref),
  });
  // Drafts saved by a pre-native-reviews purr become a GitHub pending review
  // on first open; failure keeps them local and never fails the open.
  await review.migrateLocalDrafts(session);
  // The "since my last review" anchor and the per-commit checks rollup each
  // ride their own GraphQL call, independent of each other — run together
  // rather than sequentially, so a session build/refresh pays for the
  // slower of the two, not their sum. Neither polls; see each attach
  // function's own doc for why.
  await Promise.all([
    review.attachLastReview(session, previous?.lastReview, previous?.viewerLogin),
    review.attachCommitChecks(session, previous?.commitChecks),
  ]);
  return session;
};

interface ManagedEntry {
  entry: SessionEntry;
  resetViews: () => void;
}

interface OpenRecord {
  ref: PrRef;
  promise: Promise<ManagedEntry>;
  /** Set once `promise` resolves, for the synchronous invalidateViews. */
  managed?: ManagedEntry;
}

const build = (session: Session): ManagedEntry => {
  let commits: CommitView[] | null = null;
  return {
    entry: {
      session,
      commitViews: () => (commits ??= review.commitViews(session)),
    },
    resetViews: () => {
      commits = null;
    },
  };
};

export const createSessionManager = (
  /**
   * `previous` is the session being replaced on a rebuild, so a build step
   * whose data survives a failed refetch (the last-review lookup) can carry
   * the old answer over instead of dropping it.
   */
  openFn: (ref: PrRef, previous?: Session) => Session | Promise<Session> = defaultOpen,
): SessionManager => {
  const entries = new Map<string, OpenRecord>();

  return {
    // Single-flight per ref: the record is registered before the (possibly
    // minutes-long) open starts, so concurrent opens of the same PR share one
    // clone/fetch. A failed open evicts its record, so the next try is fresh.
    open: (ref) => {
      const key = refKey(ref);
      const existing = entries.get(key);
      if (existing) return existing.promise.then(({ entry }) => entry);
      const record: OpenRecord = {
        ref,
        promise: Promise.resolve()
          .then(() => openFn(ref))
          .then((session) => (record.managed = build(session))),
      };
      entries.set(key, record);
      record.promise.catch(() => {
        if (entries.get(key) === record) entries.delete(key);
      });
      return record.promise.then(({ entry }) => entry);
    },
    // Build-aside, swap-on-success (see the interface doc). Not single-
    // flighted with `open`: a rebuild is only ever user-initiated (the
    // Refresh button), and last-write-wins on the swap is exactly the
    // refresh semantics — the freshest successful build is the session.
    rebuild: async (ref) => {
      const key = refKey(ref);
      const session = await openFn(ref, entries.get(key)?.managed?.entry.session);
      const managed = build(session);
      const record: OpenRecord = { ref, promise: Promise.resolve(managed), managed };
      entries.set(key, record);
      return managed.entry;
    },
    invalidate: (ref) => {
      entries.delete(refKey(ref));
    },
    invalidateViews: (ref) => {
      entries.get(refKey(ref))?.managed?.resetViews();
    },
    openRefs: () => [...entries.values()].map(({ ref }) => ref),
  };
};

/**
 * Merges saved purr sessions with the cwd repo's open PRs into the
 * `/api/prs/recent` list. Open PRs come first (they carry titles and
 * freshness); saved sessions for other PRs follow, deduplicated by ref.
 */
export const mergeRecentPrs = (
  sessions: SessionSummary[],
  cwdRepo: string | null,
  openPrs: { number: number; title: string; updatedAt: string; headRefName?: string }[],
): RecentPr[] => {
  const recents: RecentPr[] = [];
  const seen = new Set<string>();
  if (cwdRepo) {
    const [owner, repo] = cwdRepo.split("/");
    if (owner && repo) {
      for (const pr of openPrs) {
        const ref = makePrRef(owner, repo, pr.number);
        if (!ref) continue; // a malformed repo name never becomes an entry
        recents.push({
          ...ref,
          title: pr.title,
          ...(pr.headRefName === undefined ? {} : { branch: pr.headRefName }),
          updatedAt: pr.updatedAt,
          source: "open",
        });
        seen.add(refKey(ref));
      }
    }
  }
  for (const saved of sessions) {
    const [owner, repo] = saved.repo.split("/");
    if (!owner || !repo) continue;
    const ref = makePrRef(owner, repo, saved.pr);
    if (!ref || seen.has(refKey(ref))) continue;
    seen.add(refKey(ref));
    // The title as of this session's last build (see `review.ts#buildSession`,
    // which is the only place purr ever learns it for a repo that isn't the
    // cwd's) — omitted, not faked, when the session predates that or was
    // never successfully built.
    recents.push({ ...ref, ...(saved.title ? { title: saved.title } : {}), source: "session" });
  }
  return recents;
};
