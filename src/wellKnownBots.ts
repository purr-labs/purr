// A small, hand-picked list of well-known GitHub Apps/bots offered as
// @-mention candidates regardless of whether they've touched the CURRENT PR.
//
// Why this needs to exist at all (verified live against GitHub, 2026-09-02):
//  - `Repository.mentionableUsers` resolves to a `UserConnection` — confirmed
//    via `gh api graphql` introspection (`__type(name:"Repository")`, the
//    `mentionableUsers` field's type is `UserConnection`, never a union that
//    could include `Bot`). GitHub Apps/bots (`copilot`, `claude`,
//    `dependabot`, `github-actions`, …) are `Bot` actors, not `User` nodes,
//    so the repo-wide remote lookup (`src/github.ts#listMentionableUsers`)
//    categorically never returns them, no matter how popular the app.
//  - `mentionParticipants` (server.ts) only ever sees a bot that has ALREADY
//    commented or reviewed on THIS pr — so the very first "@claude, please
//    look at this" or "@copilot review" on a PR neither has touched yet has
//    zero candidates from either source. That first-mention case is exactly
//    the common one (you mention a bot to get it to act, so by definition it
//    hasn't acted here yet).
// This module closes that gap with a static, always-merged list — see
// `alwaysAvailable` on `MentionableDeps` (src/mentions.ts).
//
// Each entry's `url` is `<origin>/apps/<login>` on the configured host's web
// origin — NOT `<origin>/<login>`, which is what the mention-link renderer
// (`web/src/markdown.ts`) falls back to for everyone else. Verified live,
// 2026-09-02: `gh api users/<login>` for every login below is either a 404
// (`copilot`, `github-actions`) or a real but UNRELATED account (`claude` is
// a 2009 human user, not the review bot; `dependabot`/`codecov`/
// `copilot-pull-request-reviewer` are distinct organizations). `apps/<login>`
// is what GitHub's own GraphQL `Bot.url` field returns for each of these six
// (confirmed live against a real PullRequestReview's author) — NOT a claim
// that the bare URL itself 200s: `apps/dependabot`, `apps/github-actions`,
// and `apps/copilot-pull-request-reviewer` each 301-redirect to a docs page
// (dependabot's security-updates guide, github.com/features/actions, and a
// gh.io code-review doc, respectively) rather than rendering an app listing
// page directly — still the correct, GitHub-sanctioned destination for the
// mention, just not a literal 200 on the first hop. `dedupeMentionable`
// (src/mentions.ts) makes sure this `url`/`kind` never overrides a REAL PR
// participant of the same login — see that module's own doc.
//
// Every entry also carries `unconfirmed: true`: purr has no way to confirm
// any of these apps is actually installed on THIS repo (being well-known
// doesn't mean present) — the popup shows a muted hint for it
// (`MentionAutocomplete.tsx`). That same dedup protection means the hint
// correctly disappears the moment a bot has ACTUALLY participated (its real
// participant entry, with no `unconfirmed` field, wins).
//
// User-extensible, deliberately additive: extra logins go in
// `<stateDir>/mentionable-bots.txt` (`purr list` prints the resolved state
// dir), one per line; blank lines and lines starting with `#` are ignored.
// Each line is validated with the same charset GitHub itself enforces on
// logins (`isValidLogin`) and the file is capped at `MAX_EXTRA_BOTS` entries
// — this list rides along on EVERY autocomplete response, uncached, so an
// oversized or malformed file must degrade (log-and-skip the offending/
// excess lines) rather than bloat every popup open. A login already in the
// built-in list below is a no-op there, not an override — a typo'd or
// since-renamed entry in that file can never make Copilot or Claude
// un-mentionable. Read fresh on every call: this file is tiny and rarely
// touched, so a cache would only cost correctness (an edit wouldn't take
// effect until restart) for no measurable benefit.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { MentionableUser } from "@purr/api-types";

import { stateDir } from "./state.ts";
import { canonicalWebOrigin, isValidLogin, webUrl } from "@purr/github-refs";

/** `<origin>/apps/<login>` on the configured host's web origin — see the module doc above. */
const appUrl = (origin: string, login: string): string => webUrl(origin, `/apps/${login}`);

/**
 * Built-in well-known mentionable GitHub Apps, by login and display name. Extend via the
 * state-dir file documented above, not by editing this array — that keeps the "always
 * mentionable" set correct even for someone who never touches purr's source.
 */
const WELL_KNOWN_BOT_NAMES: readonly { login: string; name: string }[] = [
  { login: "copilot", name: "Copilot" },
  { login: "copilot-pull-request-reviewer", name: "Copilot" },
  { login: "claude", name: "Claude" },
  { login: "dependabot", name: "Dependabot" },
  { login: "github-actions", name: "GitHub Actions" },
  { login: "codecov", name: "Codecov" },
];

/** The built-in apps as mention candidates, their app pages on `origin` (a canonical web origin). */
export const wellKnownBots = (origin: string): MentionableUser[] =>
  WELL_KNOWN_BOT_NAMES.map(({ login, name }) => ({
    login,
    name,
    kind: "bot" as const,
    url: appUrl(origin, login),
    unconfirmed: true as const,
  }));

const EXTRA_BOTS_FILE = "mentionable-bots.txt";

/**
 * Every extra login the extras file may contribute in one call — this list
 * is merged into EVERY `GET .../mentionable` response, uncached, so an
 * unbounded file would mean an unbounded payload on every keystroke.
 */
export const MAX_EXTRA_BOTS = 64;

/**
 * One extra, VALID login per non-blank, non-`#`-comment line, capped at
 * `MAX_EXTRA_BOTS`. A line that doesn't pass GitHub's own login charset
 * (`isValidLogin` — same rule the hovercard route enforces) is skipped with
 * a `console.error`, same as a truncated review thread elsewhere in this
 * codebase — this is user-authored config, not a crash-worthy input.
 */
const parseExtraLogins = (text: string): string[] => {
  const logins: string[] = [];
  let skipped = 0;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (!isValidLogin(line)) {
      skipped++;
      continue;
    }
    if (logins.length >= MAX_EXTRA_BOTS) {
      skipped++;
      continue;
    }
    logins.push(line);
  }
  if (skipped > 0) {
    console.error(
      `purr: mentionable-bots.txt has ${skipped} invalid or over-the-cap (${MAX_EXTRA_BOTS}) line(s); skipping them`,
    );
  }
  return logins;
};

/**
 * The built-in list plus whatever extra logins the user has added to the
 * state-dir file (deduped by login, case-insensitively — a built-in always
 * wins a collision). A missing or unreadable file degrades silently to
 * "no extras", same tolerance `state.ts`/`uiState.ts` give a missing bucket.
 * An extra's `url` is only a best-effort GUESS (`<origin>/apps/<login>`,
 * same slug-equals-login assumption verified for the six built-ins) — the
 * popup marks it accordingly (see `MentionAutocomplete.tsx`'s "may not be
 * installed here" hint), since purr has no way to confirm a self-declared
 * extra is actually installed on this repo.
 */
export const loadWellKnownBots = (web: string): MentionableUser[] => {
  // The host profile's `web`, canonical (`ghe.example:443` is `https://ghe.example`). A host
  // with no valid web origin offers no app pages at all.
  const origin = canonicalWebOrigin(web);
  if (origin === null) return [];
  const path = join(stateDir(), EXTRA_BOTS_FILE);
  let extraLogins: string[] = [];
  if (existsSync(path)) {
    try {
      extraLogins = parseExtraLogins(readFileSync(path, "utf8"));
    } catch {
      extraLogins = [];
    }
  }
  const builtinLogins = new Set(WELL_KNOWN_BOT_NAMES.map((bot) => bot.login.toLowerCase()));
  const extras: MentionableUser[] = extraLogins
    .filter((login) => !builtinLogins.has(login.toLowerCase()))
    .map((login) => ({
      login,
      kind: "bot" as const,
      url: appUrl(origin, login),
      unconfirmed: true as const,
    }));
  return [...wellKnownBots(origin), ...extras];
};
