// The GET /api/hosts/:host/user/:login backend: validates the login against GitHub's own
// username charset, then serves a cached hovercard-shaped profile fetched
// from `github.getUserProfile`. Reuses `mentions.ts`'s single-flight TTL
// cache — a hovercard hover fires the fetch on intent-delay, and the same
// author is looked at repeatedly within a review session, so a per-login
// cache with a ~10-minute TTL keeps that from re-hitting gh every hover.

import type { UserProfilePayload } from "@purr/api-types";
import { createCache, type CacheAccount, type DisposerScope } from "./cache.ts";

export interface UserProfileDeps {
  /** The remote lookup; null means no such user, a rejection is a real failure. */
  fetch: (login: string) => Promise<UserProfilePayload | null>;
  account: CacheAccount;
  scope: DisposerScope;
  ttlMs?: number;
  now?: () => number;
}

export type UserProfileProvider = (login: string) => Promise<UserProfilePayload | null>;

/**
 * Caches by lowercased login (GitHub logins are case-insensitive) so
 * `octocat` and `Octocat` share one entry. A rejected fetch is never
 * cached — rejections are not cached by createCache — so a transient gh failure
 * doesn't wedge a login into failing for the full TTL; a resolved `null`
 * (genuinely no such user) IS cached, since that answer is stable.
 */
export const createUserProfileProvider = ({
  fetch,
  account,
  scope,
  ttlMs = 10 * 60_000,
  now = Date.now,
}: UserProfileDeps): UserProfileProvider => {
  const cache = createCache<string, UserProfilePayload | null>(
    {
      name: "userProfile",
      invalidation: { on: "shared" },
      okTtlMs: ttlMs,
      failureTtlMs: 0,
      maxEntries: 200,
    },
    { account, scope, now },
    (login) => login.toLowerCase(),
  );

  return async (login: string) => {
    const ans = await cache.get(login, async () => {
      const profile = await fetch(login);
      return { kind: "ok", value: profile };
    });
    return ans.value;
  };
};
