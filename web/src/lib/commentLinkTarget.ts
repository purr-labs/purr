// Evaluates GitHub URLs encountered in comment bodies to decide whether purr
// can resolve and navigate to the target locally within the active PR session.
//
// Kept strictly pure: no React hooks, no DOM manipulation, and no store or query
// subscriptions. Comment bodies are untrusted author input; every gate here acts
// as a defensive boundary ensuring that only links purr can fully service (same
// repo, a known commit of the PR or its base, a file in the diff or purr's file
// view at that commit) are intercepted.
//
// Returning null is always the safe, default fallback — it signals to the click
// handler not to preventDefault, allowing the browser to follow the real link
// to external navigation.

import { parseGithubLink } from "@purr/github-refs";

export interface CommentLinkContext {
  /**
   * The configured host's web origin (`AuthPayload.webOrigin`): only a link on it can open in
   * purr; a link to any other host is external. Undefined while unknown: every link is.
   */
  origin?: string;
  /** The routed PR's repo (`owner/name`, its `repoPath`), or undefined when none is routed. */
  repo?: string;
  /** Number of the routed PR, or undefined when none is routed. */
  number?: number;
  /** Commit oids in this PR (full sha strings). */
  revs: readonly string[];
  /**
   * The PR's base oid (the session's `base`), or undefined while unknown. A blob link at the base
   * opens purr's file view there; it is never a diff target, since no diff scope shows the base.
   */
  base: string | undefined;
  /** File paths present in this PR's diff. */
  paths: readonly string[];
  /**
   * `owner/repo#number` references (as `collectReferenceKeys` writes them) confirmed by
   * GitHub to be PULL REQUESTS.
   *
   * Needed because purr's own `#N` linkification emits an `/issues/N` URL —
   * GitHub shares one numbering space between issues and pull requests, so the
   * URL alone cannot say which it is. Only a key in this set may be opened as a
   * PR; anything unconfirmed stays an ordinary link, which also covers the
   * window before the lookup has answered.
   */
  confirmedPulls: ReadonlySet<string>;
}

/** git's default `core.abbrev`; GitHub never abbreviates a permalink below it. */
const MIN_ABBREVIATED_REV = 7;

export type CommentLinkTarget =
  | { kind: "file"; path: string; line: number | null }
  /**
   * A file at a revision with no diff section for it: one the PR didn't change at one of its
   * commits, or any file at its base. Opens read-only in purr's file view (`viewFileAtCommit`).
   * `rev` is the full oid the link's revision resolved to.
   */
  | { kind: "blob"; path: string; rev: string; line: number | null }
  /** A PR to open: the link as written, which the server resolves (`openPrFromText`). */
  | { kind: "pr"; text: string }
  | { kind: "conversation" };

/**
 * Resolves a GitHub link href against the current review context.
 *
 * Returns a discriminated CommentLinkTarget when purr can handle the link in-app,
 * or null when the link should remain an external browser navigation.
 */
export const resolveCommentLink = (
  href: string,
  context: CommentLinkContext,
): CommentLinkTarget | null => {
  // Gate 1: URL parser gate.
  // Comment bodies contain untrusted user text that may contain arbitrary URLs.
  // `parseGithubLink` accepts only a link on the configured host's web origin
  // (another host, `www.github.com`, plain `http`, credentials: external),
  // rejects traversal attempts and unsupported routes (such as commits,
  // actions, or releases). If the link cannot be parsed as a supported link on
  // this purr's host, bail out and leave it external.
  if (context.origin === undefined) return null;
  const parsed = parseGithubLink(href, context.origin);
  if (!parsed) {
    return null;
  }

  // Gate 2: Routed PR context gate.
  // When no PR is currently routed (e.g. composer previews or offline outbox
  // queues), purr has no commit range, loaded diff, or repo context to resolve
  // against. We must refuse all interception here so that preview links degrade
  // to standard browser navigation instead of navigating into an undefined state.
  if (!context.repo || context.number === undefined) {
    return null;
  }

  // The link's repo, as its own parts, against the routed PR's whole `owner/name`.
  const sameRepo = `${parsed.owner}/${parsed.repo}` === context.repo.toLowerCase();

  // An `/issues/N` URL is only actionable once GitHub has said it is a PR.
  // Unconfirmed — including while the lookup is still in flight — falls through
  // to the browser, which is where the link pointed anyway.
  if (
    parsed.kind === "issue" &&
    !context.confirmedPulls.has(`${parsed.owner}/${parsed.repo}#${String(parsed.number)}`)
  ) {
    return null;
  }

  if (parsed.kind === "pull" || parsed.kind === "issue") {
    // A pull request is opened wherever it lives. purr opens PRs across
    // repositories routinely — a pasted ref and any finder row both do, clone
    // included — so restricting a clicked link to the current repository would
    // be an arbitrary exception, not a safety property.
    if (sameRepo && parsed.number === context.number) {
      return { kind: "conversation" };
    }

    // Another PR opens in a review tab. The link is handed over as written:
    // which PR it names is the server's to say.
    return { kind: "pr", text: href };
  }

  if (parsed.kind === "blob") {
    // A blob is different: purr's diff is scoped to the PR being reviewed, so a
    // file in another repository has no section to land on at all.
    if (!sameRepo) {
      return null;
    }

    // Gate 5: Commit revision containment and uniqueness gate.
    // A blob permalink targets a file at a specific commit. purr serves the PR's
    // commits and its base; a commit outside them cannot be shown here.
    //
    // GitHub permalinks frequently use abbreviated commit SHAs. We accept either
    // an exact commit SHA match or a unique prefix match against `context.revs`.
    // If zero commits match, the revision is out of range. If multiple commits
    // match, the prefix is ambiguous and we cannot guess the author's intent.
    // In both cases, refusing interception lets the browser navigate to GitHub.
    // Oids are lowercase hex, but a hand-edited or copied permalink can carry
    // uppercase; comparing case-sensitively would silently drop a valid link.
    const rev = parsed.rev.toLowerCase();
    const known = context.base === undefined ? context.revs : [...context.revs, context.base];
    const revs = known.map((candidate) => candidate.toLowerCase());

    const exactMatches = revs.filter((candidate) => candidate === rev);
    // A unique prefix is not the same as an intentional one. git abbreviates to
    // 7 characters by default and GitHub never goes shorter, so anything below
    // that is far more likely a branch name or a typo that happens to be unique
    // in this PR than a commit the author meant to cite.
    const matchingRevs =
      exactMatches.length === 1
        ? exactMatches
        : rev.length < MIN_ABBREVIATED_REV
          ? []
          : revs.filter((candidate) => candidate.startsWith(rev));

    const [matched] = matchingRevs;
    if (matchingRevs.length !== 1 || matched === undefined) {
      return null;
    }

    // Gate 6: Diff file presence.
    // Purr's diff pane only renders files modified as part of the pull request,
    // and no diff scope shows the base. A file untouched at that commit, or any
    // file at the base, has no diff section, so it opens in purr's read-only file
    // view at the resolved commit instead (spec §5.9), at the cited start line.
    const isBase = context.base !== undefined && matched === context.base.toLowerCase();
    if (isBase || !context.paths.includes(parsed.path)) {
      return {
        kind: "blob",
        path: parsed.path,
        rev: matched,
        line: parsed.startLine,
      };
    }

    // Success: target the file in the active diff.
    // When a line anchor or range is present (e.g. `#L42` or `#L10-L20`), direct
    // the reader to `startLine` (the beginning of the cited range). When no line
    // anchor is present, `startLine` is null and only the file is selected.
    return {
      kind: "file",
      path: parsed.path,
      line: parsed.startLine,
    };
  }

  return null;
};
