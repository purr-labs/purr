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
