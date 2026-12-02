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
//    rather than rendering an app listing directly. `WELL_KNOWN_BOTS`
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
import { isOnOrigin, type WebUrlBuilder } from "@purr/github-refs";

/** Mirrors `src/wellKnownBots.ts`'s built-in list. Lowercased logins are case-insensitive. */
const WELL_KNOWN_BOTS: ReadonlySet<string> = new Set([
  "copilot",
  "copilot-pull-request-reviewer",
  "claude",
  "dependabot",
  "github-actions",
  "codecov",
]);

/** One login's confirmed actor type on THIS pr, from real GraphQL `__typename` data. */
export interface ParticipantKind {
  isBot: boolean;
  /** The actor's own GraphQL `url` — only meaningful (and only ever set) when `isBot`. */
  url?: string;
}

/**
 * Every actor this PR's OWN already-loaded data has fingerprinted via
 * GraphQL `__typename`, keyed by lowercased login. Built from the PR's
 * author (a bot author, from the session), `threads`, `conversation`, and
 * every `timeline` event that carries a typed actor — no extra request, so a
 * built-in catalog App that opened, reviewed or acted on this PR counts as
 * confirmed. Last write wins on a repeat sighting of the same login — one
 * account's `isBot`/`url` cannot differ between two of its own sightings.
 */
export const buildParticipantKinds = (
  review: ReviewPayload | undefined,
  prAuthor?: { login?: string; isBot?: boolean; url?: string },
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
  record(prAuthor?.login, prAuthor?.isBot, prAuthor?.url);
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
    record(event.actor, event.actorIsBot, event.actorUrl);
  }
  return kinds;
};

/** The origin the built-in catalog's apps are known to live on. */
const GITHUB_ORIGIN = "https://github.com";

/**
 * Where `@login` should link, in priority order:
 *  1. This PR's own confirmed data: a real Bot's own `url` (GitHub supplied it), else the
 *     well-known list's app page; or the plain profile for a login THIS PR has confirmed is a
 *     `User` (even if it also happens to be a well-known bot's login elsewhere).
 *  2. A well-known-bots login this PR has no record of: `<origin>/apps/<login>` on
 *     github.com, where the catalog's apps live. On any other origin nothing says that app
 *     exists there, so `undefined`: the mention renders as text, with no hover trigger.
 *  3. The plain `<origin>/<login>` default, for everyone else.
 * Links are built on the host's web origin (`webUrl`); without it only a URL GitHub supplied
 * is returned, else `undefined` (the mention renders as text).
 */
export const resolveMentionUrl = (
  login: string,
  participantKinds: ReadonlyMap<string, ParticipantKind>,
  webUrl: WebUrlBuilder | undefined,
): string | undefined => {
  const key = login.toLowerCase();
  const profileUrl = webUrl?.(`/${login}`);
  const appUrl = WELL_KNOWN_BOTS.has(key) ? webUrl?.(`/apps/${key}`) : undefined;
  const participant = participantKinds.get(key);
  if (participant) {
    if (!participant.isBot) return profileUrl;
    return participant.url ?? appUrl ?? profileUrl;
  }
  if (!WELL_KNOWN_BOTS.has(key)) return profileUrl;
  return appUrl !== undefined && isOnOrigin(appUrl, GITHUB_ORIGIN) ? appUrl : undefined;
};

/** An empty map — the resolver's behavior with zero participant data (still correctly favors the well-known list). */
export const NO_PARTICIPANT_KINDS: ReadonlyMap<string, ParticipantKind> = new Map();
