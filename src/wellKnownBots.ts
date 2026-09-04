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
// User-extensible, deliberately additive: extra logins go in
// `<stateDir>/mentionable-bots.txt` (`purr list` prints the resolved state
// dir), one per line; blank lines and lines starting with `#` are ignored. A
// login already in the built-in list below is a no-op there, not an
// override — a typo'd or since-renamed entry in that file can never make
// Copilot or Claude un-mentionable. Read fresh on every call: this file is
// tiny and rarely touched, so a cache would only cost correctness (an edit
// wouldn't take effect until restart) for no measurable benefit.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { MentionableUser } from "@purr/api-types";

import { stateDir } from "./state.ts";

/**
 * Built-in well-known mentionable GitHub Apps. Extend via the state-dir file
 * documented above, not by editing this array — that keeps the "always
 * mentionable" set correct even for someone who never touches purr's source.
 */
export const WELL_KNOWN_BOTS: readonly MentionableUser[] = [
  { login: "copilot", name: "Copilot", kind: "bot" },
  { login: "copilot-pull-request-reviewer", name: "Copilot", kind: "bot" },
  { login: "claude", name: "Claude", kind: "bot" },
  { login: "dependabot", name: "Dependabot", kind: "bot" },
  { login: "github-actions", name: "GitHub Actions", kind: "bot" },
  { login: "codecov", name: "Codecov", kind: "bot" },
];

const EXTRA_BOTS_FILE = "mentionable-bots.txt";

/** One extra login per non-blank, non-`#`-comment line. */
const parseExtraLogins = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));

/**
 * The built-in list plus whatever extra logins the user has added to the
 * state-dir file (deduped by login, case-insensitively — a built-in always
 * wins a collision). A missing or unreadable file degrades silently to
 * "no extras", same tolerance `state.ts`/`uiState.ts` give a missing bucket.
 */
export const loadWellKnownBots = (): MentionableUser[] => {
  const path = join(stateDir(), EXTRA_BOTS_FILE);
  let extraLogins: string[] = [];
  if (existsSync(path)) {
    try {
      extraLogins = parseExtraLogins(readFileSync(path, "utf8"));
    } catch {
      extraLogins = [];
    }
  }
  const builtinLogins = new Set(WELL_KNOWN_BOTS.map((bot) => bot.login.toLowerCase()));
  const extras: MentionableUser[] = extraLogins
    .filter((login) => !builtinLogins.has(login.toLowerCase()))
    .map((login) => ({ login, kind: "bot" as const }));
  return [...WELL_KNOWN_BOTS, ...extras];
};
