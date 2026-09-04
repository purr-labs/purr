/**
 * Whether `login` is the PR's own author (#15 of the design spec, §5.2) —
 * case-insensitive, since GitHub logins are. `undefined` on either side
 * (an anonymized comment, or a session built before `pr.author` resolved)
 * never matches — the chip is additive information, never a guess.
 */
export const isPrAuthor = (login: string | undefined, prAuthor: string | undefined): boolean =>
  login !== undefined && prAuthor !== undefined && login.toLowerCase() === prAuthor.toLowerCase();
