/**
 * The review scope, shared by server and client.
 *
 * A scope is a pair of revisions, but it travels between the two sides as a
 * STRING. Historically each side parsed and resolved that string its own way,
 * and the two disagreed: for a single commit the server resolved the base to
 * the parent's oid while the client produced the symbolic `<oid>^`. Neither is
 * wrong; they are simply not comparable, and nothing in the type system said
 * so because both are strings. That cost three separate defects — a marks
 * guard that rejected every commit-scoped write, and two event matchers that
 * silently discarded every commit-scoped event.
 *
 * Hence this module. One parser, one formatter, one representation, imported
 * by both sides. Resolution to oids happens ONLY on the server, which has git;
 * the canonical string is the cross-boundary identity.
 *
 * When a symbolic revision is still fine: as a git ARGUMENT, on a local path,
 * where the value never crosses the wire and is never compared against another
 * side's resolution. `git diff <oid>^ <oid>` is idiomatic and free, whereas
 * resolving first costs a process spawn — which on the diff hot path is a
 * regression this repository has already rejected once. `src/review.ts` relies
 * on that exemption deliberately.
 *
 * The rule is about IDENTITY, not syntax: never use a separately resolved
 * revision as something to compare or transmit.
 *
 * See docs/superpowers/specs/2026-09-18-progressive-move-detection-design.md.
 */

/** The whole pull request: its base through its head. */
export interface HeadScope {
  kind: "head";
}

/** A single commit: its parent through itself. */
export interface CommitScope {
  kind: "commit";
  oid: string;
}

/** A span of commits: before `from` through `to`. */
export interface RangeScope {
  kind: "range";
  from: string;
  to: string;
}

/** Everything since a review anchor, through the head. */
export interface SinceScope {
  kind: "since";
  oid: string;
}

export type Scope = HeadScope | CommitScope | RangeScope | SinceScope;

/** The string every scope collapses to when no commit is selected. */
export const HEAD_SCOPE = "head";

/** Git's empty tree: the base a root commit's diff is taken against. */
export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** A 40-character hex object id. */
export const isOid = (value: string): boolean => /^[0-9a-f]{40}$/.test(value);

/**
 * Parses a wire scope string. Returns null for anything malformed, so callers
 * decide whether that is a bad request or simply the head scope — the two
 * differ by context and this module should not guess.
 */
export const parseScope = (raw: string | null | undefined): Scope | null => {
  if (raw === null || raw === undefined || raw === "" || raw === HEAD_SCOPE) {
    return { kind: "head" };
  }
  const since = /^since:([0-9a-f]{40})$/.exec(raw);
  if (since?.[1]) return { kind: "since", oid: since[1] };
  if (raw.includes("..")) {
    const [from, to, ...rest] = raw.split("..");
    if (rest.length > 0 || !from || !to || !isOid(from) || !isOid(to)) return null;
    return { kind: "range", from, to };
  }
  if (isOid(raw)) return { kind: "commit", oid: raw };
  return null;
};

/** The canonical wire string for a scope. Round-trips through `parseScope`. */
export const formatScope = (scope: Scope): string => {
  switch (scope.kind) {
    case "head":
      return HEAD_SCOPE;
    case "commit":
      return scope.oid;
    case "range":
      return `${scope.from}..${scope.to}`;
    case "since":
      return `since:${scope.oid}`;
    default:
      return HEAD_SCOPE;
  }
};

/**
 * Whether two scope strings name the same scope. Use this rather than comparing
 * resolved revisions: only the server can resolve them, and the two sides do it
 * differently.
 */
export const sameScope = (a: string | null | undefined, b: string | null | undefined): boolean =>
  (a || HEAD_SCOPE) === (b || HEAD_SCOPE);

/** A PR commit as the revision rules see it: its oid and, when known, its parents (first parent first). */
export interface PrCommitRef {
  oid: string;
  parents?: readonly string[];
}

/**
 * Whether `rev` is one of the PR's own revisions — its base, its head, one of
 * its commits, or a commit's first parent (`<oid>^`, or its oid when the
 * commit's parents are known — the left side a commit or range scope names):
 * the revisions purr serves line maps and blame for, and so the ones a
 * thread's anchor may name. The client asks it of the session payload; the
 * server validates requests with it.
 * `extra`: the session's since baselines (R and T, design 2026-09-24 §7),
 * exact matches only — never `<tree>^`.
 */
export const isPrRev = (
  pr: { base: string; head: string; commits: readonly PrCommitRef[] },
  rev: string,
  extra?: Iterable<string>,
): boolean => {
  if (rev === pr.base || rev === pr.head) return true;
  // A scan, not a Set: callers ask per thread per render, and `extra` is short.
  if (extra) for (const known of extra) if (known === rev) return true;
  const oid = rev.endsWith("^") ? rev.slice(0, -1) : rev;
  return pr.commits.some((commit) => commit.oid === oid || commit.parents?.[0] === rev);
};

/**
 * The PR commit `rev` names: the commit itself for a PR commit's oid, or —
 * for `<oid>^` — that commit's FIRST parent when it is a PR commit too (a
 * merge's first parent may be any earlier commit, and the first commit's is
 * the base). Null otherwise, including a `^` whose parents are not known.
 * The server resolves an anchor with it (from git's own parents); the client
 * only asks whether it is null — the symbolic string is what crosses the
 * wire, per this module's rule.
 */
export const prCommitOf = (commits: readonly PrCommitRef[], rev: string): string | null => {
  if (!rev.endsWith("^")) return commits.some((commit) => commit.oid === rev) ? rev : null;
  const parent = commits.find((commit) => commit.oid === rev.slice(0, -1))?.parents?.[0];
  return parent !== undefined && commits.some((commit) => commit.oid === parent) ? parent : null;
};

/**
 * The persistent checklist a review record belongs to. Unlike a Scope, a
 * context never moves with head for fixed comparisons: a commit or range is
 * keyed by its resolved before/after pair, All changes is one stable key, and
 * since-my-review is keyed by its baseline with a symbolic head.
 */
export type ViewContext = string;
export const ALL_CONTEXT: ViewContext = "all";

export type ParsedContext =
  | { kind: "all" }
  | { kind: "pair"; before: string; after: string }
  | { kind: "since"; oid: string };

export const formatContext = (c: ParsedContext): ViewContext => {
  switch (c.kind) {
    case "all":
      return ALL_CONTEXT;
    case "pair":
      return `pair:${c.before}..${c.after}`;
    case "since":
      return `since:${c.oid}`;
    default:
      return ALL_CONTEXT;
  }
};

export const parseContext = (key: string): ParsedContext | null => {
  if (key === ALL_CONTEXT) return { kind: "all" };
  const pair = /^pair:([0-9a-f]{40})\.\.([0-9a-f]{40})$/.exec(key);
  if (pair) return { kind: "pair", before: pair[1]!, after: pair[2]! };
  const since = /^since:([0-9a-f]{40})$/.exec(key);
  if (since) return { kind: "since", oid: since[1]! };
  return null;
};
