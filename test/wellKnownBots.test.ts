// `loadWellKnownBots` (src/wellKnownBots.ts): the always-offered
// `@copilot`/`@claude`/… candidates, plus the user-extensible state-dir file
// that adds to (never replaces) the built-in list — see that module's own
// doc comment, and README's "Extra mentionable bots".

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadWellKnownBots, WELL_KNOWN_BOTS } from "../src/wellKnownBots.ts";

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

const isolateState = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), "purr-wellknownbots-state-"));
  withEnv(t, { PURR_STATE_DIR: dir });
  return dir;
};

void test('returns the built-in list, every entry kind: "bot", unconfirmed, with an apps/<slug> url, when there is no extras file', (t) => {
  isolateState(t);
  const bots = loadWellKnownBots();
  assert.deepEqual(bots, WELL_KNOWN_BOTS);
  assert.ok(bots.length > 0);
  for (const bot of bots) {
    assert.equal(bot.kind, "bot");
    // Verified live: `github.com/<login>` 404s or resolves to an unrelated
    // account for every one of these — the real profile is the app page.
    assert.equal(bot.url, `https://github.com/apps/${bot.login}`);
    // purr has no way to confirm any well-known app is actually installed
    // on THIS repo — the popup's "may not be installed here" hint reads this.
    assert.equal(bot.unconfirmed, true);
  }
  // Well-known apps this fix exists for — regression guard against an edit
  // that accidentally drops one.
  const logins = bots.map((bot) => bot.login);
  assert.ok(logins.includes("copilot"));
  assert.ok(logins.includes("claude"));
  assert.ok(logins.includes("dependabot"));
});

void test("adds extra logins from <stateDir>/mentionable-bots.txt, one per line, with a best-effort apps/<slug> url, also unconfirmed", (t) => {
  const dir = isolateState(t);
  writeFileSync(join(dir, "mentionable-bots.txt"), "org-lint-bot\nsecond-bot\n");
  const bots = loadWellKnownBots();
  const logins = bots.map((bot) => bot.login);
  assert.ok(logins.includes("org-lint-bot"));
  assert.ok(logins.includes("second-bot"));
  assert.equal(bots.length, WELL_KNOWN_BOTS.length + 2);
  assert.deepEqual(
    bots.find((bot) => bot.login === "org-lint-bot"),
    {
      login: "org-lint-bot",
      kind: "bot",
      url: "https://github.com/apps/org-lint-bot",
      unconfirmed: true,
    },
  );
});

// `isValidLogin` (src/userProfile.ts) now accepts GitHub's own trailing
// `[bot]` suffix — widened for `Avatar.tsx`/the hovercard route, but this
// extras file goes through the exact same function, so a user-added bot
// whose real login happens to carry the suffix must not get silently
// dropped as "invalid" either.
void test("accepts an extras-file login carrying GitHub's own trailing [bot] suffix", (t) => {
  const dir = isolateState(t);
  writeFileSync(join(dir, "mentionable-bots.txt"), "custom-app[bot]\n");
  const bots = loadWellKnownBots();
  const logins = bots.map((bot) => bot.login);
  assert.ok(logins.includes("custom-app[bot]"));
  assert.equal(bots.length, WELL_KNOWN_BOTS.length + 1);
});

void test("ignores blank lines and #-comment lines in the extras file", (t) => {
  const dir = isolateState(t);
  writeFileSync(
    join(dir, "mentionable-bots.txt"),
    "# extra bots for this repo\n\nreal-bot\n  \n# another comment\n",
  );
  const bots = loadWellKnownBots();
  assert.deepEqual(bots.slice(WELL_KNOWN_BOTS.length), [
    { login: "real-bot", kind: "bot", url: "https://github.com/apps/real-bot", unconfirmed: true },
  ]);
});

void test("rejects an invalid-charset line and a line past the cap, logging and skipping rather than crashing", (t) => {
  const dir = isolateState(t);
  const tooMany = Array.from({ length: 70 }, (_, i) => `extra-bot-${i}`).join("\n");
  const previousError = console.error;
  const logged: string[] = [];
  console.error = (message: string) => logged.push(message);
  t.after(() => {
    console.error = previousError;
  });
  writeFileSync(join(dir, "mentionable-bots.txt"), `not a valid login!\nspaced out\n${tooMany}\n`);
  const bots = loadWellKnownBots();
  const extras = bots.slice(WELL_KNOWN_BOTS.length);
  // 70 candidate lines, capped at MAX_EXTRA_BOTS (64) — the two invalid
  // lines never counted against the cap at all, they're just gone.
  assert.equal(extras.length, 64);
  assert.ok(extras.every((bot) => /^extra-bot-\d+$/.test(bot.login)));
  assert.ok(logged.some((message) => message.includes("invalid or over-the-cap")));
});

void test("an extras-file login that duplicates a built-in is a no-op, not a second row", (t) => {
  const dir = isolateState(t);
  writeFileSync(join(dir, "mentionable-bots.txt"), "Copilot\ncopilot\nCLAUDE\n");
  const bots = loadWellKnownBots();
  assert.equal(bots.length, WELL_KNOWN_BOTS.length, "no new entries — both are already built in");
});

void test("a missing extras file degrades to the built-in list alone, no throw", (t) => {
  isolateState(t); // fresh empty dir — mentionable-bots.txt never created
  assert.deepEqual(loadWellKnownBots(), WELL_KNOWN_BOTS);
});
