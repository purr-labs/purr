// Where an @-mention in RENDERED markdown should link, given the PR's own
// review data (threads/conversation/timeline — already fetched by
// `useReview()` for any PR view, so consulting it here costs no extra
// request). See `markdown.ts`'s `linkifyMentions`, which is the only
// consumer of `resolveMentionUrl`.
//
// Two things go wrong with the naive "github.com/<login>" default purr used
// before this module existed (verified live, 2026-09-02):
//  - A handful of well-known GitHub Apps/bots (`copilot`, `claude`,
//    `dependabot`, `github-actions`, `codecov`,
//    `copilot-pull-request-reviewer`) have NO such profile: `gh api
//    users/copilot` and `users/github-actions` 404 outright, and
//    `claude`/`dependabot`/`codecov`/`copilot-pull-request-reviewer`
//    resolve to a real but UNRELATED account (`claude` is a 2009 human
//    user, not Anthropic's review bot; the rest are organizations). Their
//    real profile is `github.com/apps/<slug>` (slug == login for all six)
//    — GitHub's own GraphQL `Bot.url` field returns exactly that string
//    (confirmed live against a real PullRequestReview's author), which is
//    what makes it the right link even though the bare URL itself isn't
//    always a 200: `apps/dependabot`, `apps/github-actions`, and
//    `apps/copilot-pull-request-reviewer` each 301-redirect to a docs page
//    rather than rendering an app listing directly. `WELL_KNOWN_BOT_URLS`
//    below is a deliberate MIRROR of `src/wellKnownBots.ts`'s built-in
//    list — update both together if that list changes.
//  - The reverse mistake is just as real: `claude`, `dependabot`, `codecov`,
//    and `copilot-pull-request-reviewer` are ALSO real, distinct human/org
//    logins TODAY. If one of those participates on a PR, ITS mentions must
//    link to its own profile, not the bot's `apps/<slug>` page. Whichever
//    the PR's own data confirms (via GraphQL's `__typename` on the
//    comment/review author, threaded through as `authorIsBot`/`actorIsBot`
//    — see `mentionParticipants` in server.ts) wins over the static list —
//    `resolveMentionUrl` checks `participantKinds` FIRST, the static list
//    only when this PR has no record of that login at all.

import type { ReviewPayload } from "@purr/api-types";

/** Mirrors `src/wellKnownBots.ts`'s built-in list. Lowercased keys — logins are case-insensitive. */
const WELL_KNOWN_BOT_URLS: ReadonlyMap<string, string> = new Map(
  [
    "copilot",
    "copilot-pull-request-reviewer",
    "claude",
    "dependabot",
    "github-actions",
    "codecov",
  ].map((login) => [login, `https://github.com/apps/${login}`]),
);

/** One login's confirmed actor type on THIS pr, from real GraphQL `__typename` data. */
export interface ParticipantKind {
  isBot: boolean;
  /** The actor's own GraphQL `url` — only meaningful (and only ever set) when `isBot`. */
  url?: string;
}

/**
 * Every comment/review author this PR's OWN data has fingerprinted via
 * GraphQL `__typename`, keyed by lowercased login. Built from `threads`,
 * `conversation`, and `timeline`'s submitted reviews — the exact same
 * sources `mentionParticipants` (server.ts) scans for autocomplete
 * candidates, so a login this PR has genuinely seen is never ambiguous.
 * Last write wins on a repeat sighting of the same login — one account's
 * `isBot`/`url` cannot differ between two of its own comments.
 */
export const buildParticipantKinds = (
  review: ReviewPayload | undefined,
): ReadonlyMap<string, ParticipantKind> => {
  const kinds = new Map<string, ParticipantKind>();
  const record = (
    login: string | undefined,
    isBot: boolean | undefined,
    url: string | undefined,
  ): void => {
    if (!login || isBot === undefined) return;
    kinds.set(login.toLowerCase(), { isBot, url });
  };
  if (!review || !Array.isArray(review.threads)) return kinds;
  for (const thread of review.threads) {
    for (const comment of thread.comments) {
      record(comment.author, comment.authorIsBot, comment.authorUrl);
    }
  }
  for (const comment of review.conversation ?? []) {
    record(comment.author, comment.authorIsBot, comment.authorUrl);
  }
  for (const event of review.timeline) {
    if (event.type === "review") record(event.actor, event.actorIsBot, event.actorUrl);
  }
  return kinds;
};

/**
 * Where `@login` should link, in priority order:
 *  1. This PR's own confirmed data — a real Bot's own `url` (or the
 *     well-known list's, if that bot has none of its own), or the plain
 *     profile for a login THIS PR has confirmed is a `User` (even if it
 *     also happens to be a well-known bot's login elsewhere).
 *  2. The well-known-bots static list, for a login this PR has no record
 *     of at all (most well-known bot mentions: the popup offers them
 *     whether or not they've participated yet).
 *  3. The plain `github.com/<login>` default, for everyone else.
 */
export const resolveMentionUrl = (
  login: string,
  participantKinds: ReadonlyMap<string, ParticipantKind>,
): string => {
  const key = login.toLowerCase();
  const defaultUrl = `https://github.com/${login}`;
  const participant = participantKinds.get(key);
  if (participant) {
    if (!participant.isBot) return defaultUrl;
    return participant.url ?? WELL_KNOWN_BOT_URLS.get(key) ?? defaultUrl;
  }
  return WELL_KNOWN_BOT_URLS.get(key) ?? defaultUrl;
};

/** An empty map — the resolver's behavior with zero participant data (still correctly favors the well-known list). */
export const NO_PARTICIPANT_KINDS: ReadonlyMap<string, ParticipantKind> = new Map();
