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

void test('returns the built-in list, every entry kind: "bot", when there is no extras file', (t) => {
  isolateState(t);
  const bots = loadWellKnownBots();
  assert.deepEqual(bots, WELL_KNOWN_BOTS);
  assert.ok(bots.length > 0);
  for (const bot of bots) assert.equal(bot.kind, "bot");
  // Well-known apps this fix exists for — regression guard against an edit
  // that accidentally drops one.
  const logins = bots.map((bot) => bot.login);
  assert.ok(logins.includes("copilot"));
  assert.ok(logins.includes("claude"));
  assert.ok(logins.includes("dependabot"));
});

void test("adds extra logins from <stateDir>/mentionable-bots.txt, one per line", (t) => {
  const dir = isolateState(t);
  writeFileSync(join(dir, "mentionable-bots.txt"), "org-lint-bot\nsecond-bot\n");
  const bots = loadWellKnownBots();
  const logins = bots.map((bot) => bot.login);
  assert.ok(logins.includes("org-lint-bot"));
  assert.ok(logins.includes("second-bot"));
  assert.equal(bots.length, WELL_KNOWN_BOTS.length + 2);
  assert.deepEqual(
    bots.find((bot) => bot.login === "org-lint-bot"),
    { login: "org-lint-bot", kind: "bot" },
  );
});

void test("ignores blank lines and #-comment lines in the extras file", (t) => {
  const dir = isolateState(t);
  writeFileSync(
    join(dir, "mentionable-bots.txt"),
    "# extra bots for this repo\n\nreal-bot\n  \n# another comment\n",
  );
  const bots = loadWellKnownBots();
  assert.deepEqual(bots.slice(WELL_KNOWN_BOTS.length), [{ login: "real-bot", kind: "bot" }]);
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
