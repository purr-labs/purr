// A single comment and a reply posted outside a pending review are each a
// submitted review on GitHub (one comment each), so either can become the
// viewer's last review. "Since my review" anchors there, as GitHub's
// "Changes since your last review" does, and purr's own post never lights the
// refresh badge (the own-mutation window), so the route itself must re-read
// the last review, as `POST review/submit` does.
//
// A source scan, like `ownMutationEnumeration.test.ts`: the property is about
// which routes do it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serverSources } from "./helpers/serverSources.ts";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server.ts");

/**
 * The body of route `key` in the server's table of GitHub's handlers (`githubHandlers`), up to the
 * next route key. A local change's writes are its provider's: they have no last GitHub review to
 * re-read.
 */
const routeBody = (source: string, key: string): string => {
  const table = source.indexOf("const githubHandlers: GitHubHandlers = {");
  assert.notEqual(table, -1, "the GitHub route table");
  const start = source.indexOf(`    "${key}":`, table);
  assert.notEqual(start, -1, `route ${key} not found`);
  const rest = source.slice(start + key.length + 6);
  const next = rest.search(/\n {4}"(GET|POST|PUT|PATCH|DELETE) [^"]*":/);
  return next === -1 ? rest : rest.slice(0, next);
};

const PUBLISHES_A_REVIEW = ["POST review/submit", "POST review/comments", "POST review/replies"];

void test("every route that can publish a review re-reads the viewer's last review", () => {
  const source = readFileSync(SERVER, "utf8");
  for (const key of PUBLISHES_A_REVIEW) {
    // On the session being served when the post lands, not one a refresh replaced.
    assert.match(routeBody(source, key), /\breviewPublished\(ref,/, key);
  }
});

void test("a comment or reply that only joins a pending review re-reads nothing", () => {
  const source = readFileSync(SERVER, "utf8");
  // Single comments re-read inside the `single` branch only; a reply only when
  // its payload says no review is pending.
  assert.match(
    routeBody(source, "POST review/comments"),
    /if \(mode === "single"\) \{[\s\S]*reviewPublished\([\s\S]*\} else \{/,
  );
  assert.match(
    routeBody(source, "POST review/replies"),
    /if \(!payload\.pending\) await reviewPublished\(ref,/,
  );
});

void test("an offline comment or reply that syncs later re-reads the last review too", () => {
  const source = readFileSync(SERVER, "utf8");
  const start = source.indexOf(
    "const makeReplayDeps = (gh: GitHub, ctx: IdentityContext): outbox.ReplayDeps => {",
  );
  assert.notEqual(start, -1);
  const deps = source.slice(start, source.indexOf("\n  };", start));
  // The outbox calls this hook after a synced single comment or reply (pinned in outbox.test.ts).
  assert.match(deps, /onReviewPublished:[\s\S]*reviewPublished\(/);
});

void test("the routes answer with the review alone: the client learns of a moved last review by event", () => {
  for (const { file, source } of serverSources()) {
    assert.doesNotMatch(source, /lastReviewMoved/, file);
  }
});
