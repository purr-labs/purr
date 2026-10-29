// The GET /api/user/:login backend: validates the login against GitHub's own
// username charset, then serves a cached hovercard-shaped profile fetched
// from `github.getUserProfile`. Reuses `mentions.ts`'s single-flight TTL
// cache — a hovercard hover fires the fetch on intent-delay, and the same
// author is looked at repeatedly within a review session, so a per-login
// cache with a ~10-minute TTL keeps that from re-hitting gh every hover.

import type { UserProfilePayload } from "@purr/api-types";
import { createCache, type CacheAccount, type DisposerScope } from "./cache.ts";

/**
 * GitHub usernames: 1-39 characters, alphanumeric or hyphen, no leading,
 * trailing, or consecutive hyphens, with an optional trailing `[bot]` —
 * GitHub's own suffix for a GitHub App/bot actor's login (`dependabot[bot]`,
 * `github-actions[bot]`, `copilot[bot]`, `renovate[bot]`, …), which the REST
 * API (and `src/wellKnownBots.ts`'s user-extensible extras file) can hand
 * this route just as readily as a human login. This MUST stay the same rule
 * as the web client's own copy (`web/src/lib/author.ts`'s `isValidLogin`/
 * `GITHUB_LOGIN_RE`) — a login this route rejects 400s the hovercard fetch
 * before it ever reaches `gh`, and a login the client rejects never even
 * asks. Both are tested against the same bot-suffix cases.
 */
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(\[bot\])?$/;

export const isValidLogin = (login: string): boolean => GITHUB_LOGIN_RE.test(login);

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
      invalidation: { on: "generation" },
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
