/**
 * Whether two GitHub logins are the same account — case-insensitive, since
 * GitHub logins are (`OctoCat`/`octocat` resolve to the one account, and
 * telling the viewer it's "someone else's court" over a case difference is
 * a real bug, not a defensible reading). `null`/`undefined` on either side
 * never matches: an absent value is "unknown", never "matches everything".
 * The one normalization point for every login-equality check across the
 * review-state layer (`court.ts`'s role/thread-tally comparisons,
 * `reviewPill.ts`'s viewer-is-in-this-list check, `ReviewStatusPill.tsx`'s
 * "(you)"/requestable checks, and `isPrAuthor` below) — adversarial review
 * finding F6 was exactly these comparisons drifting to their own
 * case-sensitive `===`/`.includes` while this file did the right thing.
 */
export const sameLogin = (a: string | null | undefined, b: string | null | undefined): boolean =>
  a != null && b != null && a.toLowerCase() === b.toLowerCase();

/**
 * Whether `login` is the PR's own author (#15 of the design spec, §5.2).
 * `undefined` on either side (an anonymized comment, or a session built
 * before `pr.author` resolved) never matches — the chip is additive
 * information, never a guess.
 */
export const isPrAuthor = (login: string | undefined, prAuthor: string | undefined): boolean =>
  sameLogin(login, prAuthor);

/**
 * GitHub usernames: 1-39 characters, alphanumeric or hyphen, no leading,
 * trailing, or consecutive hyphens, with an optional trailing `[bot]` —
 * GitHub's own suffix for a GitHub App/bot actor's login (`dependabot[bot]`,
 * `github-actions[bot]`, `copilot[bot]`, `renovate[bot]`, …). This MUST stay
 * the same rule as the server's own login validation
 * (`src/userProfile.ts`'s `isValidLogin`/`GITHUB_LOGIN_RE`) — the two are
 * tested against the same cases (`author.test.ts`, `test/userProfile.test.ts`)
 * for exactly that reason. `Avatar.tsx` uses this to refuse to build a
 * `github.com/<login>.png` URL out of a login that didn't come from GitHub
 * itself (an anonymized or otherwise adversarial value), falling back to the
 * initials placeholder instead of handing an attacker-controlled string to
 * an `<img src>` — before the `[bot]` allowance, that fallback fired for
 * every real bot author too, since a bot's login legitimately carries the
 * suffix.
 */
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(\[bot\])?$/;

export const isValidLogin = (login: string): boolean => GITHUB_LOGIN_RE.test(login);
