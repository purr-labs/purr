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

const QUALIFIED_REF = /^([\w.-]+)\/([\w.-]+)#(\d+)$/; // owner/repo#N

/**
 * The PR a web URL names on `origin`: a pull link `parseGithubLink` accepts
 * (on the origin, `/<owner>/<repo>/pull/<n>` with anything after it), else null.
 */
const prFromUrl = (text: string, origin: string): PrRef | null => {
  const link = parseGithubLink(text, origin);
  return link?.kind === "pull" ? { owner: link.owner, repo: link.repo, number: link.number } : null;
};

/**
 * Schemes people paste as links. A `<scheme>:` token with one of these is a
 * link whatever follows the colon (`mailto:a@b.c`, `tel:5550100`,
 * `https:host/path`).
 */
const KNOWN_LINK_SCHEMES = new Set(
  [
    "http https ws wss ftp ftps sftp ssh git svn file",
    "mailto tel sms magnet data blob javascript vbscript about",
    "urn news nntp irc ircs xmpp geo webcal",
    "chrome edge vscode slack zoommtg market intent itms-apps",
    "sip sips h323 facetime skype callto whatsapp signal tg msteams zoomus",
    "bitcoin ethereum spotify steam maps",
  ]
    .join(" ")
    .split(" "),
);

/** A character that cannot be part of a URI scheme: where a scheme may begin. */
const SCHEME_BOUNDARY = "(?:^|[^a-z0-9+.-])";

/** Where a scheme-relative link (`//host/…`) may begin: the start, whitespace or an opener. */
const RELATIVE_LINK_START = "(?:^|[\\s<(\\[{\"'`“‘«〔*])";

/**
 * Input that contains a link anywhere, by one case-insensitive pattern:
 * - `<scheme>:` followed by `//` or a backslash spelling (`\\`, `/\`, `\/`),
 *   whatever precedes it (`+https://…` in a diff line);
 * - a known link scheme, starting a word, followed by `:` and a character that
 *   is neither `:` nor whitespace (`mailto:a@b.c`, `tel:5550100`);
 * - a scheme-relative `//host` (or `\\host`) at the start, after whitespace or
 *   after an opening wrapper.
 * Wrappers do not hide a link (`**https://…**`, `“https://…”`). Other colons
 * are text: `is:open`, `repo:a/b`, `owner:branch`, `fork-git:x`,
 * `std::vector`, `http::StatusCode`, `git: fix`, `TypeError:`, `// TODO`.
 */
const LINK_PATTERN = new RegExp(
  [
    "[a-z][a-z0-9+.-]*:[/\\\\][/\\\\]",
    `${SCHEME_BOUNDARY}(?:${[...KNOWN_LINK_SCHEMES].join("|")}):[^:\\s]`,
    `${RELATIVE_LINK_START}[/\\\\][/\\\\][a-z0-9[]`,
  ].join("|"),
  "i",
);

/** What input is: ordinary text, a usable web link, or a link purr refuses. */
export type UrlInput =
  /** No token is a link: search text, a ref, a qualifier, `owner:branch`. */
  | { kind: "text" }
  /** One token: a well-formed `http(s)://authority…` URL without credentials (any case). */
  | { kind: "web"; url: URL }
  /**
   * A link purr never acts on: malformed, credential-bearing, not a web scheme, or a link
   * inside longer input. Never searched, never looked up as a branch, never echoed.
   */
  | { kind: "unusable" };

const TEXT_INPUT: UrlInput = { kind: "text" };
const UNUSABLE_INPUT: UrlInput = { kind: "unusable" };

/**
 * The one rule for "is this input a URL?", shared by the finder, the
 * dashboard filter, the CLI and the branch lookup. Input that contains a link
 * anywhere (`LINK_PATTERN`) is a link; it is usable only when the whole
 * trimmed input is one bare, well-formed http(s) URL: an authority right after
 * `//` that is non-empty and starts with neither `/` nor `\`, no credentials,
 * no whitespace, and no trailing sentence punctuation. Every other link is
 * unusable (held, never searched, never echoed). Input with no link is text.
 */
export const urlInput = (raw: string): UrlInput => {
  const text = raw.trim();
  if (!LINK_PATTERN.test(text)) return TEXT_INPUT;
  if (/\s/.test(text) || /[.,;:!?]$/.test(text) || !/^https?:\/\/[^/\\]/i.test(text)) {
    return UNUSABLE_INPUT;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return UNUSABLE_INPUT;
  }
  if (url.username !== "" || url.password !== "" || url.hostname === "") return UNUSABLE_INPUT;
  return { kind: "web", url };
};

/**
 * The authority of a web URL exactly as written (`acme.ghe.com:443` keeps its
 * port), lowercased; null unless `urlInput` finds a usable web URL. The URL
 * parser drops a default port, which would change which host profile a host
 * spelling selects.
 */
export const writtenAuthority = (raw: string): string | null => {
  if (urlInput(raw).kind !== "web") return null;
  return /^https?:\/\/([^/?#]+)/i.exec(raw.trim())?.[1]?.toLowerCase() ?? null;
};

/**
 * Input that is a link (`urlInput`): never search text, never a branch name.
 * One `parsePrRef` refuses is refused outright, not handed to a branch lookup
 * (which would read it as `owner:branch` at the scheme's colon).
 */
export const isUrlShaped = (text: string): boolean => urlInput(text).kind !== "text";

/**
 * The `pr` param of purr's location hash (`#pr=owner/repo/number&…`): `owner/repo/number`.
 * Case-insensitive, like GitHub. Segments are not validated here (`canonicalPrRef` does that):
 * the web client reads its own hash with it, and the server reads a pasted one.
 */
export const parsePrParam = (value: string | null): PrRef | null => {
  if (!value) return null;
  const match = /^([^/]+)\/([^/]+)\/(\d+)$/.exec(value);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return { owner: match[1].toLowerCase(), repo: match[2].toLowerCase(), number: Number(match[3]) };
};

/**
 * Whether `text` (trimmed) is a bare PR number, `42` or `#42`: the one form `parsePrRef` reads
 * against `currentRepo`, so the one a caller looks the current repo up for.
 */
export const isBareNumber = (text: string): boolean => /^#?\d+$/.test(text.trim());

/**
 * Parses a PR reference: a bare number or `#N` (resolved against
 * `currentRepo`, when known), `owner/repo#N`, or a PR URL on `origin` (the
 * configured host's web origin). A URL on any other host, or with no origin
 * known, is not a reference to this purr's PRs. Returns null when unparseable.
 */
export const parsePrRef = (
  input: string,
  options: { origin?: string | null; currentRepo?: string | null } = {},
): PrRef | null => {
  const text = input.trim();
  if (isBareNumber(text)) {
    const currentRepo = options.currentRepo;
    if (!currentRepo) return null;
    const [owner, repo] = currentRepo.split("/");
    if (!owner || !repo) return null;
    return makePrRef(owner, repo, Number(text.replace("#", "")));
  }
  const qualified = QUALIFIED_REF.exec(text);
  if (qualified?.[1] && qualified[2] && qualified[3]) {
    return makePrRef(qualified[1], qualified[2], Number(qualified[3]));
  }
  const link = urlInput(text);
  return link.kind === "web" && options.origin ? prFromUrl(link.url.href, options.origin) : null;
};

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
 * Only a URL on `origin` (the configured host's web origin, compared by
 * `isOnOrigin`: https, no credentials, same host and port) is one: a link to
 * any other host, `www.github.com` and plain `http` included, is external.
 *
 * Returns a discriminated `GithubLink` descriptor on success, or `null` if the
 * URL does not strictly match a supported shape. A `null` return directs the click
 * handler to fall through and let the browser navigate externally.
 */
export const parseGithubLink = (href: string, origin: string): GithubLink | null => {
  if (!href || !isOnOrigin(href, origin)) return null;

  const url = new URL(href);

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

/**
 * The one spelling of a web origin purr compares and builds links from:
 * `https://<host>[:port]`, the host lowercased and the default port dropped
 * (`:443` is no port; `:8443` stays). Only an https URL without userinfo has
 * one; anything else (plain http, credentials, another scheme, unparseable)
 * is null. Path, query and fragment are not part of it.
 */
export const canonicalWebOrigin = (input: string): string | null => {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  if (url.hostname === "") return null;
  return url.origin;
};

/**
 * Whether `href` is on `origin`, compared canonically (`canonicalWebOrigin`
 * on both sides): the one rule for "this purr's host". False when either has
 * no canonical origin.
 */
export const isOnOrigin = (href: string, origin: string): boolean => {
  const expected = canonicalWebOrigin(origin);
  return expected !== null && canonicalWebOrigin(href) === expected;
};

/**
 * `text` without its trailing slashes, in linear time. The regex `/\/+$/`
 * backtracks over every run of slashes that doesn't end the string, which is
 * quadratic on a long one.
 */
export const trimTrailingSlashes = (text: string): string => {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x2f) end--;
  return text.slice(0, end);
};

/**
 * A web URL on `origin` (a canonical origin, `AuthPayload.webOrigin`):
 * `path` is absolute and already encoded (`/owner/repo/pull/1`).
 */
export const webUrl = (origin: string, path: string): string =>
  `${trimTrailingSlashes(origin)}/${path.replace(/^\/+/, "")}`;

/** `webUrl` bound to one origin: what link builders on the client take. */
export type WebUrlBuilder = (path: string) => string;
