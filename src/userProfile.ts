// The GET /api/user/:login backend: validates the login against GitHub's own
// username charset, then serves a cached hovercard-shaped profile fetched
// from `github.getUserProfile`. Reuses `mentions.ts`'s single-flight TTL
// cache — a hovercard hover fires the fetch on intent-delay, and the same
// author is looked at repeatedly within a review session, so a per-login
// cache with a ~10-minute TTL keeps that from re-hitting gh every hover.

import type { UserProfilePayload } from "@purr/api-types";

import { createTtlCache } from "./mentions.ts";

/**
 * GitHub usernames: 1-39 characters, alphanumeric or hyphen, no leading,
 * trailing, or consecutive hyphens (mirrors GitHub's own login validation).
 */
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export const isValidLogin = (login: string): boolean => GITHUB_LOGIN_RE.test(login);

export interface UserProfileDeps {
  /** The remote lookup; null means no such user, a rejection is a real failure. */
  fetch: (login: string) => Promise<UserProfilePayload | null>;
  ttlMs?: number;
  now?: () => number;
}

export type UserProfileProvider = (login: string) => Promise<UserProfilePayload | null>;

/**
 * Caches by lowercased login (GitHub logins are case-insensitive) so
 * `octocat` and `Octocat` share one entry. A rejected fetch is never
 * cached — `createTtlCache`'s single-flight promise evicts itself on
 * rejection — so a transient gh failure doesn't wedge a login into failing
 * for the full TTL; a resolved `null` (genuinely no such user) IS cached,
 * since that answer is stable.
 */
export const createUserProfileProvider = ({
  fetch,
  ttlMs = 10 * 60_000,
  now = Date.now,
}: UserProfileDeps): UserProfileProvider => {
  const cache = createTtlCache<UserProfilePayload | null>(ttlMs, now);
  return (login) => cache.get(login.toLowerCase(), () => fetch(login));
};
