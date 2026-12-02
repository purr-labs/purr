// Shared GitHub reference parsing and validation logic used by both the local
// server (sessions, storage, github API mapping) and the browser client (PR
// links, selector, comment navigation).
//
// Leaf module: `src/sessions.ts` owns PR-ref parsing and `src/github.ts` maps
// gh's own search results, but sessions imports github, so repo-name rules
// cannot live in either without an import cycle. In addition, comment bodies
// and link hrefs are untrusted user text, so parsing acts as a strict security
// boundary against directory traversal (cache-path joins) and flag injection
// (leading dashes forwarded to git/gh subprocesses).

/**
 * A fully-qualified PR reference.
 * Structurally matches `@purr/api-types`'s `PrRefPayload`.
 */
export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

/**
 * Discriminated result of parsing a GitHub URL that purr can service in-app.
 */
export type GithubLink =
  | { kind: "pull"; owner: string; repo: string; number: number }
  /**
   * An `/issues/N` URL, which is AMBIGUOUS: GitHub shares one numbering space
   * between issues and pull requests and serves both under this path,
   * redirecting to `/pull/N` when N turns out to be a PR. purr's own `#N`
   * linkification emits this form, so it cannot be refused outright — but
   * nothing may act on it until a lookup says which it is.
   */
  | { kind: "issue"; owner: string; repo: string; number: number }
  | {
      kind: "blob";
      owner: string;
      repo: string;
      rev: string;
      path: string;
      startLine: number | null;
      endLine: number | null;
    };

/**
 * A safe owner/repo path segment. Beyond the charset, `.`/`..` must never
 * reach the cache-path join (traversal out of the cache root), rejecting ANY
 * segment containing `..` prevents traversal even in unusual contexts, and a
 * leading `-` must never reach gh/git argv (it would parse as a flag).
 *
 * Charset: alphanumeric ASCII, dots, underscores, hyphens (`[\w.-]`).
 */
export const isValidRepoSegment = (segment: string): boolean =>
  /^[\w.-]+$/.test(segment) &&
  segment !== "." &&
  !segment.includes("..") &&
  !segment.startsWith("-");

/**
 * A PR ref in canonical form: both segments safe (`isValidRepoSegment`) and
 * lowercased, since GitHub names are case-insensitive and every key, cache
 * path and session must agree on one spelling. Null for a ref purr refuses.
 */
export const canonicalPrRef = ({ owner, repo, number }: PrRef): PrRef | null =>
  isValidRepoSegment(owner) && isValidRepoSegment(repo)
    ? { owner: owner.toLowerCase(), repo: repo.toLowerCase(), number }
    : null;

/**
 * Splits a `owner/name` pair into canonical (lowercase) halves, or null when it
 * isn't one — too many segments, or a segment purr must refuse. GitHub names
 * are case-insensitive, so lowercasing here is what makes every ref key,
 * cache path and dedupe comparison agree.
 */
export const splitRepoName = (nameWithOwner: string): { owner: string; repo: string } | null => {
  const [owner, repo, ...rest] = nameWithOwner.split("/");
  if (!owner || !repo || rest.length) return null;
  if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) return null;
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase() };
};

/**
 * GitHub's username grammar, unanchored, for every parser that looks for a
 * login (validation here, the mention linkifier): alphanumerics and single
 * inner hyphens, optionally followed by an Enterprise Managed User's `_` and
 * 3-8 character alphanumeric shortcode (`mona-cat_octo`). Non-capturing only.
 * The 39-character limit, shortcode included, is checked by `isValidUsername`.
 */
export const USERNAME_SOURCE = String.raw`[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9]))*(?:_[A-Za-z0-9]{3,8})?`;

const USERNAME_RE = new RegExp(`^${USERNAME_SOURCE}$`);

/** A whole username: the grammar, 39 characters at most. */
export const isValidUsername = (name: string): boolean =>
  name.length <= 39 && USERNAME_RE.test(name);

/**
 * Text that a username could still grow from, for a mention being typed:
 * nothing yet, or a handle so far (it starts with a letter or digit),
 * optionally with a managed user's `_` and part of a shortcode.
 */
export const isUsernamePrefix = (text: string): boolean =>
  /^(?:[A-Za-z0-9][A-Za-z0-9-]*(?:_[A-Za-z0-9]{0,8})?)?$/.test(text);
const BOT_LOGIN_PREFIX = /^app\//i;
const BOT_LOGIN_SUFFIX = /\[bot\]$/i;

/** A login carrying GitHub's `[bot]` suffix: a GitHub App's actor, never a user. */
export const isBotLogin = (login: string): boolean => BOT_LOGIN_SUFFIX.test(login);

/** Maximum number of `author:` qualifiers accepted on a dashboard browse query. */
export const MAX_BROWSE_AUTHORS = 10;

/**
 * Validates and canonicalizes a single GitHub username/login (see
 * `USERNAME_SOURCE`), with an optional `app/` prefix or `[bot]` suffix for
 * GitHub App bot accounts. Both bot spellings canonicalize to `<slug>[bot]`; invalid
 * inputs return `null`.
 */
export const normalizeGitHubLogin = (login: string): string | null => {
  const trimmed = login.trim();
  const hasPrefix = BOT_LOGIN_PREFIX.test(trimmed);
  const hasSuffix = BOT_LOGIN_SUFFIX.test(trimmed);
  if (hasPrefix && hasSuffix) return null;
  if (hasPrefix) {
    const base = trimmed.slice("app/".length);
    return isValidUsername(base) ? `${base}[bot]` : null;
  }
  if (hasSuffix) {
    const base = trimmed.slice(0, -"[bot]".length);
    return isValidUsername(base) ? `${base}[bot]` : null;
  }
  return isValidUsername(trimmed) ? trimmed : null;
};

/**
 * Validates a GitHub username/login (human user, `<slug>[bot]`, or `app/<slug>`).
 */
export const isValidGitHubLogin = (login: string): boolean => normalizeGitHubLogin(login) !== null;

/**
 * Formats a PR/comment author login for display and filtering: GitHub GraphQL
 * returns bare slugs for `Bot` actors (`"dependabot"`), so bots are rendered
 * and keyed as `"dependabot[bot]"` without double-suffixing an already-suffixed
 * login.
 */
export const formatGitHubAuthor = (author: string, isBot?: boolean): string => {
  if (!isBot) return author;
  return BOT_LOGIN_SUFFIX.test(author) ? author : `${author}[bot]`;
};

/**
 * Formats a GitHub login as a GitHub Search `author:` qualifier, or returns
 * `null` when the login is invalid. GitHub Search matches GitHub App bots via
 * `author:app/<slug>`, not `author:<slug>` or `author:<slug>[bot]`.
 */
export const githubAuthorQualifier = (login: string): string | null => {
  const normalized = normalizeGitHubLogin(login);
  if (normalized === null) return null;
  if (BOT_LOGIN_SUFFIX.test(normalized)) {
    return `author:app/${normalized.slice(0, -"[bot]".length)}`;
  }
  return `author:${normalized}`;
};

/**
 * Validates, canonicalizes, deduplicates case-insensitively, and caps a list of
 * GitHub logins at `max` (default `MAX_BROWSE_AUTHORS`). Invalid entries are
 * dropped.
 */
export const normalizeGitHubLogins = (
  raw: readonly string[],
  max = MAX_BROWSE_AUTHORS,
): string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const normalized = normalizeGitHubLogin(item);
    if (normalized === null) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
    if (out.length >= max) break;
  }
  return out;
};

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
 * Allowed GitHub hostnames. GitHub serves web content on github.com and its
 * www subdomain; all other domains or subdomains (such as gist.github.com) are rejected.
 */
const ALLOWED_HOSTS = new Set(["github.com", "www.github.com"]);

/**
 * Matches GitHub line anchors such as `#L42` or `#L10-L20`.
 *
 * On GitHub, line permalinks address 1-indexed lines in blob views. Ranges are
 * always expressed as `#L<start>-L<end>`.
 */
const LINE_ANCHOR_PATTERN = /^#L(\d+)(?:-L(\d+))?$/;

/**
 * Parses a line anchor hash into a normalized startLine/endLine range.
 *
 * Reversing ranges (e.g. `#L20-L10`) are normalized so `startLine <= endLine`.
 * Non-line hashes (e.g. `#diff-xyz`, `#readme`) or empty fragments return null
 * for both line markers.
 */
const parseLineAnchor = (hash: string): { startLine: number | null; endLine: number | null } => {
  const match = LINE_ANCHOR_PATTERN.exec(hash);
  if (!match || !match[1]) {
    return { startLine: null, endLine: null };
  }
  const first = Number.parseInt(match[1], 10);
  // Lines are 1-indexed, so `#L0` addresses nothing. Treating it as "no anchor"
  // selects the file rather than putting a nonsense line into the reader's
  // focus state.
  if (first < 1) {
    return { startLine: null, endLine: null };
  }
  if (match[2] === undefined) {
    return { startLine: first, endLine: first };
  }
  const second = Number.parseInt(match[2], 10);
  if (second < 1) {
    return { startLine: first, endLine: first };
  }
  return {
    startLine: Math.min(first, second),
    endLine: Math.max(first, second),
  };
};

/**
 * Parses a URL string to determine whether it represents a GitHub pull request
 * or blob permalink that purr can navigate to internally.
 *
 * Returns a discriminated `GithubLink` descriptor on success, or `null` if the
 * URL does not strictly match a supported shape. A `null` return directs the click
 * handler to fall through and let the browser navigate externally.
 */
export const parseGithubLink = (href: string): GithubLink | null => {
  if (!href) return null;

  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }

  // Enforce secure HTTPS protocol. Plain HTTP, javascript: URLs, and data: URIs
  // must never be treated as application-navigable targets.
  if (url.protocol !== "https:") {
    return null;
  }

  // Exact hostname check. The URL parser extracts the canonical hostname after
  // handling userinfo and authority delimiters. This ensures lookalike hostnames
  // like `github.com.evil.test` or credential spoofing like `github.com@evil.test`
  // evaluate to their real destination hosts and are rejected here.
  if (!ALLOWED_HOSTS.has(url.hostname)) {
    return null;
  }

  // GitHub serves web routes exclusively on standard HTTPS (port 443). Reject any
  // URL specifying an explicit non-standard port or containing embedded credentials.
  if (url.port !== "" || url.username !== "" || url.password !== "") {
    return null;
  }

  // Path segments: url.pathname always begins with a leading `/`, making segments[0]
  // an empty string. A valid target requires at least:
  //   [1] owner
  //   [2] repo
  //   [3] kind ("pull" | "blob")
  const segments = url.pathname.split("/");
  if (segments.length < 4) {
    return null;
  }

  const rawOwner = segments[1];
  const rawRepo = segments[2];
  const kind = segments[3];

  if (!rawOwner || !rawRepo || !isValidRepoSegment(rawOwner) || !isValidRepoSegment(rawRepo)) {
    return null;
  }

  // GitHub names are case-insensitive. Canonicalize to lowercase to mirror `parsePrRef`
  // so that same-repository checks in the client agree with the server's session cache keys.
  const owner = rawOwner.toLowerCase();
  const repo = rawRepo.toLowerCase();

  if (kind === "pull" || kind === "issues") {
    const numberStr = segments[4];
    if (!numberStr || !/^\d+$/.test(numberStr)) {
      return null;
    }
    const number = Number.parseInt(numberStr, 10);
    if (number <= 0) {
      return null;
    }
    return {
      kind: kind === "pull" ? "pull" : "issue",
      owner,
      repo,
      number,
    };
  }

  if (kind === "blob") {
    // A blob permalink must specify both a revision and a non-empty relative file path:
    // `/{owner}/{repo}/blob/{rev}/{path...}`
    if (segments.length < 6) {
      return null;
    }

    const rev = segments[4];
    if (!rev || rev === "." || rev.includes("..")) {
      return null;
    }

    const rawPath = segments.slice(5).join("/");
    if (!rawPath) {
      return null;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      return null;
    }

    if (!decodedPath) {
      return null;
    }

    // Path traversal defense: reject any path containing a `..` segment or invalid
    // empty directory segments (e.g. leading, trailing, or double slashes).
    const decodedSegments = decodedPath.split("/");
    if (decodedSegments.some((seg) => seg === ".." || seg === "." || seg === "")) {
      return null;
    }

    const { startLine, endLine } = parseLineAnchor(url.hash);

    return {
      kind: "blob",
      owner,
      repo,
      rev,
      path: decodedPath,
      startLine,
      endLine,
    };
  }

  // All other GitHub routes (e.g. issues, discussions, actions, commits, tree listings,
  // releases) are out of scope for in-app navigation and fall through to external links.
  return null;
};

/**
 * A login, the one rule the server and the web client both apply before a
 * login reaches `gh` or an `<img src>`: a username, optionally followed by
 * GitHub's own `[bot]` suffix for a GitHub App actor (`dependabot[bot]`).
 */
export const isValidLogin = (login: string): boolean =>
  isValidUsername(login.endsWith("[bot]") ? login.slice(0, -"[bot]".length) : login);

/**
 * Resolves the effective host from a repository or API URL.
 * HTTP(S) preserves host:port; SSH transports keep only the hostname.
 */
export const urlHostOf = (url: URL): string =>
  url.protocol === "https:" || url.protocol === "http:" ? url.host : url.hostname;

/** No credentials, no explicit port, https only: the shape every proxied asset URL must have. */
export const isPlainHttps = (url: URL): boolean =>
  url.protocol === "https:" && url.username === "" && url.password === "" && url.port === "";

/**
 * A GitHub Enterprise Cloud tenant host: exactly one label before ghe.com
 * (acme.ghe.com). Purr's deliberate tightening of gh's suffix check: a
 * multi-label .ghe.com host is never a tenant. The one definition, used by
 * the account's host profiles and the asset proxy.
 */
export const isTenantHost = (host: string): boolean => {
  const parts = host.toLowerCase().split(".");
  return parts.length === 3 && Boolean(parts[0]) && parts[1] === "ghe" && parts[2] === "com";
};

/**
 * The URLs `/api/asset-proxy` starts from: comment attachments on github.com
 * or tenant ghe.com (which need the user's token when matching accountHost) and
 * GitHub's user-content hosts. Everything else on github.com or the tenant host,
 * api endpoints included, is refused, so the proxy is never a GitHub API client
 * for whatever script runs in purr's page.
 */
export const assetProxyEntry = (url: URL, accountHost: string): { sendToken: boolean } | null => {
  if (!isPlainHttps(url)) return null;
  const normalizedAccountHost = accountHost.trim().toLowerCase();
  const host = url.hostname.toLowerCase();
  if (host === "github.com" && url.pathname.startsWith("/user-attachments/assets/")) {
    return { sendToken: normalizedAccountHost === "github.com" };
  }
  if (
    isTenantHost(host) &&
    host === normalizedAccountHost &&
    url.pathname.startsWith("/user-attachments/assets/")
  ) {
    return { sendToken: true };
  }
  if (host.endsWith(".githubusercontent.com")) return { sendToken: false };
  return null;
};
