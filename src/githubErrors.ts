import { trimTrailingSlashes } from "@purr/github-refs";
import type { HostProfile } from "./account/hostProfile.ts";

export class GitHubApiError extends Error {
  status: number;
  headers: Headers;
  body: unknown;
  errors: { type?: string; message: string; path?: (string | number)[] }[];

  constructor(
    message: string,
    options: {
      status: number;
      headers: Headers;
      body: unknown;
      errors?: { type?: string; message: string; path?: (string | number)[] }[];
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "GitHubApiError";
    this.status = options.status;
    this.headers = options.headers;
    this.body = options.body;
    this.errors = options.errors ?? [];
  }
}

export class GitHubNetworkError extends Error {
  constructor(message = "GitHub network error", options?: ErrorOptions) {
    super(message, options);
    this.name = "GitHubNetworkError";
  }
}

export class GitHubAbortError extends Error {
  constructor(message = "GitHub request aborted", options?: ErrorOptions) {
    super(message, options);
    this.name = "GitHubAbortError";
  }
}

export class GitHubTimeoutError extends Error {
  constructor(message = "GitHub request timed out", options?: ErrorOptions) {
    super(message, options);
    this.name = "GitHubTimeoutError";
  }
}

/** The answer is longer than the caller takes (`GitHubRequest.maxBytes`). */
export class GitHubTooLongError extends Error {
  constructor(message = "GitHub's answer is too long", options?: ErrorOptions) {
    super(message, options);
    this.name = "GitHubTooLongError";
  }
}

export class RepositoryMovedError extends Error {
  constructor(message = "repository moved", options?: ErrorOptions) {
    super(message, options);
    this.name = "RepositoryMovedError";
  }
}

export class SubjectNotFoundError extends Error {
  constructor(message = "subject not found", options?: ErrorOptions) {
    super(message, options);
    this.name = "SubjectNotFoundError";
  }
}

export type RateLimitClass =
  | { kind: "primary"; resetAt: number | null; resource: string | null }
  | { kind: "secondary"; retryAfterMs: number };

const MAX_FIELD_MESSAGES = 3;
const MAX_DETAIL_LENGTH = 300;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPath = (val: unknown): val is (string | number)[] =>
  Array.isArray(val) && val.every((p) => typeof p === "string" || typeof p === "number");

const fieldMessages = (errors: unknown): string[] => {
  if (typeof errors === "string" && errors.trim()) return [errors.trim()];
  if (!Array.isArray(errors)) return [];
  return errors.flatMap((entry: unknown) => {
    if (typeof entry === "string" && entry.trim()) return [entry.trim()];
    if (!isRecord(entry)) return [];
    const { message, field, code } = entry;
    if (typeof message === "string" && message.trim()) return [message.trim()];
    if (typeof field === "string" && typeof code === "string") return [`${field}: ${code}`];
    return [];
  });
};

export interface DescribeGitHubFailureOptions {
  truncate?: boolean;
}

export const describeGitHubFailure = (
  e: GitHubApiError,
  { truncate = true }: DescribeGitHubFailureOptions = {},
): string => {
  const body = isRecord(e.body) ? e.body : null;
  const bodyMessage = typeof body?.message === "string" ? body.message.trim() : "";
  const fields = fieldMessages(body?.errors);
  const documentation =
    typeof body?.documentation_url === "string" ? body.documentation_url.trim() : "";

  const summary = bodyMessage;
  const parts: string[] = [];
  if (summary) parts.push(summary);

  const uniqueFields: string[] = [];
  for (const f of fields) {
    if (f !== summary && !uniqueFields.includes(f)) {
      uniqueFields.push(f);
    }
  }

  if (uniqueFields.length > MAX_FIELD_MESSAGES) {
    parts.push(...uniqueFields.slice(0, MAX_FIELD_MESSAGES));
    parts.push(`and ${uniqueFields.length - MAX_FIELD_MESSAGES} more`);
  } else {
    parts.push(...uniqueFields);
  }

  if (uniqueFields.length === 0 && documentation && parts.length > 0) {
    parts.push(`see ${documentation}`);
  }

  if (parts.length > 0) {
    const full = parts.join(" — ");
    if (truncate && full.length > MAX_DETAIL_LENGTH) {
      const slice = Array.from(full)
        .slice(0, MAX_DETAIL_LENGTH - 1)
        .join("");
      return `${slice}…`;
    }
    return full;
  }

  if (typeof e.body === "string" && e.body.trim()) {
    const text = e.body.trim();
    if (truncate && text.length > MAX_DETAIL_LENGTH) {
      const slice = Array.from(text)
        .slice(0, MAX_DETAIL_LENGTH - 1)
        .join("");
      return `${slice}…`;
    }
    return text;
  }

  return e.status ? `HTTP ${e.status}` : "GitHub API request failed";
};

export const apiErrorFrom = (r: {
  status: number;
  headers: Headers;
  body: string;
}): GitHubApiError => {
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(r.body);
  } catch {
    parsedBody = r.body;
  }

  const errors: { type?: string; message: string; path?: (string | number)[] }[] = [];
  if (isRecord(parsedBody) && Array.isArray(parsedBody.errors)) {
    for (const entry of parsedBody.errors) {
      if (typeof entry === "string" && entry.trim()) {
        errors.push({ message: entry.trim() });
      } else if (isRecord(entry)) {
        const type = typeof entry.type === "string" ? entry.type : undefined;
        const path = isPath(entry.path) ? entry.path : undefined;
        let message = typeof entry.message === "string" ? entry.message.trim() : "";
        if (!message && typeof entry.field === "string" && typeof entry.code === "string") {
          message = `${entry.field}: ${entry.code}`;
        }
        if (message || type !== undefined || path !== undefined) {
          errors.push({
            ...(type !== undefined ? { type } : {}),
            message: message || "Unknown error",
            ...(path !== undefined ? { path } : {}),
          });
        }
      }
    }
  }

  if (r.status >= 300 && r.status < 400) {
    return new GitHubApiError("repository moved", {
      status: r.status,
      headers: r.headers,
      body: parsedBody,
      errors,
    });
  }

  const err = new GitHubApiError("", {
    status: r.status,
    headers: r.headers,
    body: parsedBody,
    errors,
  });
  err.message = describeGitHubFailure(err);
  return err;
};

const SECONDARY_PATTERN = /secondary rate limit|abuse detection mechanism/i;

export const classifyRateLimit = (e: GitHubApiError): RateLimitClass | null => {
  if (e.status === 403 || e.status === 429) {
    const retryAfter = e.headers.get("retry-after");
    if (retryAfter) {
      const seconds = Number.parseFloat(retryAfter);
      if (!Number.isNaN(seconds) && seconds >= 0) {
        return { kind: "secondary", retryAfterMs: Math.round(seconds * 1000) };
      }
    }
  }

  const bodyText = isRecord(e.body) && typeof e.body.message === "string" ? e.body.message : "";
  const messageText = bodyText || e.message;

  if (SECONDARY_PATTERN.test(messageText)) {
    return { kind: "secondary", retryAfterMs: 60_000 };
  }

  // GitHub documentation ("Rate limits for the REST API"): "When you exceed a secondary rate limit,
  // GitHub returns an HTTP 429 Too Many Requests response... If the Retry-After header is not present,
  // wait at least one minute before retrying."
  const remaining = e.headers.get("x-ratelimit-remaining");
  if (e.status === 429 && remaining !== "0") {
    return { kind: "secondary", retryAfterMs: 60_000 };
  }

  const hasGraphqlRateLimit = e.errors.some((err) => err.type === "RATE_LIMITED");
  const isRemainingZero = (e.status === 403 || e.status === 429) && remaining === "0";
  // GitHub occasionally returns an HTTP 403 or 429 response whose body explains
  // that a rate limit was exceeded but omits the x-ratelimit-* headers entirely.
  // Because secondary rate limit text patterns and Retry-After headers are always
  // evaluated above first, any remaining 403/429 mentioning a rate limit is classified
  // as a primary limit so the caller can back off and fall back to /rate_limit lookup.
  const isMessageRateLimit =
    (e.status === 403 || e.status === 429) && /rate limit/i.test(messageText);

  if (hasGraphqlRateLimit || isRemainingZero || isMessageRateLimit) {
    const resetHeader = e.headers.get("x-ratelimit-reset");
    let resetAt: number | null = null;
    if (resetHeader) {
      const resetSec = Number.parseInt(resetHeader, 10);
      if (!Number.isNaN(resetSec) && resetSec > 0) {
        resetAt = resetSec * 1000;
      }
    }
    if (resetAt === null && isRecord(e.body)) {
      const bodyData = isRecord(e.body.data) ? e.body.data : null;
      const rateLimitObj = isRecord(bodyData?.rateLimit)
        ? bodyData.rateLimit
        : isRecord(e.body.rateLimit)
          ? e.body.rateLimit
          : null;
      if (rateLimitObj && typeof rateLimitObj.resetAt === "string") {
        const parsedMs = Date.parse(rateLimitObj.resetAt);
        if (!Number.isNaN(parsedMs)) {
          resetAt = parsedMs;
        }
      }
    }
    const resource = e.headers.get("x-ratelimit-resource") || null;
    return { kind: "primary", resetAt, resource };
  }

  return null;
};

/**
 * `refusedUntil`: the budget's own deadline once it has recorded this
 * failure (`GitHubBudget.snapshot(...).exhaustedUntil`), which every caller
 * that has a budget passes, so the error names what the budget enforces.
 */
export const toRateLimitedError = (
  e: GitHubApiError,
  c: RateLimitClass,
  refusedUntil?: string | null,
): RateLimitedError => {
  const resetAt =
    refusedUntil ??
    (c.kind === "primary" && c.resetAt !== null
      ? new Date(c.resetAt).toISOString()
      : c.kind === "secondary"
        ? new Date(Date.now() + c.retryAfterMs).toISOString()
        : undefined);

  const err = new RateLimitedError(e.message, {
    resetAt,
    secondary: c.kind === "secondary",
  });
  err.cause = e;
  return err;
};

/**
 * GitHub's "Could not edit a review with a missing body" quirk (verified
 * live): reviews created without a body permanently reject body edits.
 * GitHub answers it with no error code, so the message is all there is.
 */
export const isMissingBodyQuirk = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("missing body");

export const isNotFoundOrInaccessible = (e: unknown): boolean =>
  e instanceof SubjectNotFoundError ||
  (e instanceof GitHubApiError &&
    (e.status === 404 || e.errors.some((err) => err.type === "NOT_FOUND")));

export const isUnauthorized = (e: unknown): boolean => {
  if (e instanceof GitHubApiError) {
    return e.status === 401;
  }
  if (isRecord(e)) {
    return typeof e.status === "number" && e.status === 401;
  }
  return false;
};

export const ssoUrl = (e: GitHubApiError, accountHost: string): string | null => {
  if (e.status !== 403) return null;
  const ssoHeader = e.headers.get("x-github-sso");
  if (!ssoHeader || !/\brequired\b/i.test(ssoHeader)) return null;

  const match = /\burl=([^\s;]+)/i.exec(ssoHeader);
  if (!match?.[1]) return null;

  let raw = match[1];
  if (raw.startsWith('"') && raw.endsWith('"')) {
    raw = raw.slice(1, -1);
  }

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;

    const expectedHost = accountHost.trim().toLowerCase();
    if (parsed.host.toLowerCase() !== expectedHost) return null;

    return raw;
  } catch {
    return null;
  }
};

/**
 * Extracts the validated SAML org login from an `X-GitHub-SSO: required; url=…/orgs/<org>/sso`
 * header on `error` (confining the URL to `accountHost` via `ssoUrl`). Null when no validated
 * `/orgs/<login>/sso` path is present.
 */
export const ssoOrgFromError = (e: GitHubApiError, accountHost: string): string | null => {
  const url = ssoUrl(e, accountHost);
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    const match = /^\/orgs\/([^/]+)\/sso(?:\/|$)/i.exec(parsed.pathname);
    const login = match?.[1];
    if (!login || !VALID_GITHUB_ORG_LOGIN.test(login)) return null;
    return login;
  } catch {
    return null;
  }
};

export const orgRestriction = (e: GitHubApiError): { org: string } | null => {
  const texts: string[] = [];
  if (isRecord(e.body) && typeof e.body.message === "string") texts.push(e.body.message);
  for (const err of e.errors) {
    if (typeof err.message === "string") texts.push(err.message);
  }
  if (e.message) texts.push(e.message);

  const messageText = texts.join("\n");
  if (!/OAuth App access restrictions/i.test(messageText)) return null;

  const match = /the\s+[`'"]?([a-zA-Z0-9_.-]+)[`'"]?\s+organization/i.exec(messageText);
  if (!match?.[1]) return null;

  return { org: match[1] };
};

export type ParsedSsoHeader =
  | { kind: "none" }
  | { kind: "partial-results"; orgIds: string[]; hasInvalidOrgId: boolean }
  | { kind: "required" }
  | { kind: "unknown" };

const VALID_GITHUB_ORG_ID = /^\d{1,20}$/;
const VALID_GITHUB_ORG_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * Parses GitHub's `X-GitHub-SSO` response header:
 * - `required; url=...` on HTTP 403 SAML challenges → `{ kind: "required" }`;
 * - `partial-results; organizations=<id>,...` when SAML-protected orgs were withheld from a 200
 *   response → `{ kind: "partial-results", orgIds, hasInvalidOrgId }`, retaining only `/^\d{1,20}$/`
 *   numeric org IDs in `orgIds` and flagging any empty or malformed token via `hasInvalidOrgId`;
 * - absent/blank → `{ kind: "none" }`; any other non-empty directive → `{ kind: "unknown" }`.
 */
export const parseSsoHeader = (value: string | null): ParsedSsoHeader => {
  if (value === null) return { kind: "none" };
  const trimmed = value.trim();
  if (trimmed === "") return { kind: "none" };

  const directives = trimmed
    .split(";")
    .map((directive) => directive.trim())
    .filter((directive) => directive.length > 0);
  if (directives.length === 0) return { kind: "unknown" };

  const head = directives[0]?.toLowerCase();
  if (head === "required") return { kind: "required" };
  if (head !== "partial-results") return { kind: "unknown" };

  const orgIds: string[] = [];
  const seen = new Set<string>();
  let hasInvalidOrgId = false;
  let sawOrganizations = false;

  for (let i = 1; i < directives.length; i++) {
    const directive = directives[i]!;
    const match = /^organizations=(.*)$/i.exec(directive);
    if (!match) continue;
    sawOrganizations = true;
    let rawValue = (match[1] ?? "").trim();
    if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
      rawValue = rawValue.slice(1, -1);
    }
    if (rawValue === "") {
      hasInvalidOrgId = true;
      continue;
    }
    for (const part of rawValue.split(",")) {
      const token = part.trim();
      if (VALID_GITHUB_ORG_ID.test(token)) {
        if (!seen.has(token)) {
          seen.add(token);
          orgIds.push(token);
        }
      } else {
        hasInvalidOrgId = true;
      }
    }
  }

  if (!sawOrganizations) {
    hasInvalidOrgId = true;
  }

  return { kind: "partial-results", orgIds, hasInvalidOrgId };
};

/**
 * True when `error` is a GitHub SAML SSO enforcement refusal: either HTTP 403 with
 * `X-GitHub-SSO: required`, or a 403 / GraphQL `FORBIDDEN` error whose message names `SAML`
 * (excluding OAuth App access restrictions). Deliberately ignores `X-GitHub-SSO: partial-results`
 * on its own: GitHub attaches `partial-results` for unrelated SAML orgs even when a repository
 * `FORBIDDEN` came from a non-SAML policy such as an IP allow list.
 */
export const isSamlForbidden = (error: GitHubApiError): boolean => {
  const sso = parseSsoHeader(error.headers.get("x-github-sso"));
  const hasForbiddenError = error.errors.some((err) => err.type === "FORBIDDEN");
  if (error.status !== 403 && !hasForbiddenError) return false;

  if (error.status === 403 && sso.kind === "required") return true;
  if (orgRestriction(error) !== null) return false;

  const texts: string[] = [];
  if (isRecord(error.body) && typeof error.body.message === "string") {
    texts.push(error.body.message);
  }
  for (const err of error.errors) {
    if (typeof err.message === "string") texts.push(err.message);
  }
  if (error.message) texts.push(error.message);
  const combined = texts.join("\n");

  return /\bsaml\b/i.test(combined);
};

export const isValidGitHubOrgLogin = (login: unknown): login is string =>
  typeof login === "string" && VALID_GITHUB_ORG_LOGIN.test(login);

/**
 * `${profile.web}/orgs/${orgLogin}/sso` when `orgLogin` matches
 * `/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/`, else `null` (AGENTS.md §6, ruling I3).
 * Note: enterprise-level SAML (`/enterprises/<slug>/sso` with no per-org `/orgs/<login>/sso`
 * page) is unverified; in-app "Check again" after browser authentication covers it.
 */
export const ssoAuthoriseUrl = (
  profile: HostProfile,
  orgLogin: string | null | undefined,
): string | null => {
  if (!isValidGitHubOrgLogin(orgLogin)) return null;
  try {
    const parsed = new URL(profile.web);
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    return `${trimTrailingSlashes(profile.web)}/orgs/${orgLogin}/sso`;
  } catch {
    return null;
  }
};

/**
 * A rate limit is not an error to report and retry — it is a window to wait
 * out. Typed so callers can degrade (serve local tiers, show a countdown)
 * instead of treating it as "search is broken"; `resetAt` comes from the
 * budget meter, which learned it in-band or from one free `gh api rate_limit`.
 */
export class RateLimitedError extends Error {
  readonly resetAt: string | undefined;
  readonly secondary: boolean;
  constructor(message: string, { resetAt, secondary }: { resetAt?: string; secondary: boolean }) {
    super(message);
    this.name = "RateLimitedError";
    this.resetAt = resetAt;
    this.secondary = secondary;
  }
}
