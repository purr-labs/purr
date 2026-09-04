// @-mention autocomplete: pure functions only — trigger detection (given a
// textarea's value + caret position), client-side candidate filtering, and
// text insertion. `MentionAutocomplete.tsx` wires these to a real textarea
// (native DOM listeners) and renders the popup.

import type { MentionableUser } from "@purr/api-types";

/** One active `@fragment` under the caret, ready to be shown or accepted. */
export interface MentionTrigger {
  /** Index of the `@` itself. */
  start: number;
  /** The caret position (exclusive end of the fragment). */
  end: number;
  /** Text typed after `@`, before the caret — may be empty. */
  query: string;
}

/** A GitHub login is letters, digits, and hyphens — never at the very edges, but that's GitHub's rule to enforce, not this popup's. */
const VALID_FRAGMENT = /^[A-Za-z0-9-]*$/;

/**
 * The `@fragment` immediately before `caret` in `value`, or null when there
 * isn't one. Deliberately narrow, to dodge the common false positives:
 *  - mid-word / email-like text (`foo@bar.com`): the character right before
 *    `@` must not be a word character, so typing after the `@` in an email
 *    never pops the popup.
 *  - the fragment has moved on: once whitespace appears between the `@` and
 *    the caret, the mention is "closed" (the user kept typing past it) — the
 *    nearest earlier `@` no longer counts as active.
 *  - non-username characters (anything but `[A-Za-z0-9-]`) in the fragment
 *    also close it out, same reasoning.
 * Code-fence/inline-code awareness is deliberately NOT applied here — an `@`
 * inside a code span is still a fine place to trigger the editor's popup;
 * only rendered *output* (see `markdown.ts`) needs to skip those.
 */
export const findMentionTrigger = (value: string, caret: number): MentionTrigger | null => {
  if (caret < 0 || caret > value.length) return null;
  const upToCaret = value.slice(0, caret);
  const at = upToCaret.lastIndexOf("@");
  if (at === -1) return null;
  const query = upToCaret.slice(at + 1);
  if (!VALID_FRAGMENT.test(query)) return null;
  const before = at > 0 ? upToCaret[at - 1] : undefined;
  if (before !== undefined && /[A-Za-z0-9_]/.test(before)) return null;
  return { start: at, end: caret, query };
};

/**
 * Replaces the active trigger's `@fragment` with `@login ` (trailing space,
 * so typing continues past the mention rather than into it), preserving
 * everything outside the replaced range. Returns the new value and where the
 * caret belongs — right after the inserted space.
 */
export const insertMention = (
  value: string,
  trigger: MentionTrigger,
  login: string,
): { value: string; caret: number } => {
  const inserted = `@${login} `;
  return {
    value: value.slice(0, trigger.start) + inserted + value.slice(trigger.end),
    caret: trigger.start + inserted.length,
  };
};

/** How well `query` matches one candidate: lower is better; null is no match. */
const matchRank = (user: MentionableUser, query: string): number | null => {
  const login = user.login.toLowerCase();
  const name = (user.name ?? "").toLowerCase();
  if (login.startsWith(query)) return 0;
  if (name.startsWith(query)) return 1;
  if (login.includes(query)) return 2;
  if (name.includes(query)) return 3;
  return null;
};

/** How many rows the popup shows at once. */
export const MAX_MENTION_CANDIDATES = 8;

/**
 * `candidates` ranked against `query` (prefix beats substring, login beats
 * name), capped to `MAX_MENTION_CANDIDATES`. An empty query keeps the input
 * order (no ranking to do) — the caller's own candidate order (participants
 * first) stands.
 */
export const filterMentionCandidates = (
  candidates: MentionableUser[],
  query: string,
): MentionableUser[] => {
  const q = query.toLowerCase();
  if (!q) return candidates.slice(0, MAX_MENTION_CANDIDATES);
  return candidates
    .map((user) => ({ user, rank: matchRank(user, q) }))
    .filter((entry): entry is { user: MentionableUser; rank: number } => entry.rank !== null)
    .toSorted((a, b) => a.rank - b.rank)
    .slice(0, MAX_MENTION_CANDIDATES)
    .map((entry) => entry.user);
};

/** One entry per login (case-insensitive), first occurrence's casing wins. */
export const dedupeMentionCandidates = (users: MentionableUser[]): MentionableUser[] => {
  const seen = new Set<string>();
  const deduped: MentionableUser[] = [];
  for (const user of users) {
    const key = user.login.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(user);
  }
  return deduped;
};
