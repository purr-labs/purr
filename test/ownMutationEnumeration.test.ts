// Enforces the claim `withOwnMutation`'s own doc makes about itself: "Every
// mutation route wraps its `gh` call plus its `acknowledgeOwnUpdate` in this."
//
// That was prose, and prose drifted. Two routes stood outside it —
// `POST review/comments` in `mode: "single"` (a real, immediately-visible REST
// comment) and `POST review/reactions` — so a poll tick landing while either was in
// flight diffed the user's OWN action as upstream drift and logged it: a tab dot, a
// feed line and a TabCard row for your own comment.
//
// A source scan rather than a runtime probe, deliberately. The property is "no route
// is missing the wrapper", which is a statement about the SET of routes; a runtime
// test can only ever assert it for routes someone remembered to add. Here a NEW
// route key that is in neither list below fails this file until it is classified,
// which is the pinning behaviour worth having.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server.ts");

/**
 * Routes that mutate something on GITHUB and therefore need the own-mutation window:
 * they bump the PR's `updatedAt` (or its state), which the poller would otherwise
 * diff as somebody else's activity.
 */
const MUST_WRAP: readonly string[] = [
  "POST merge",
  "POST merge/delete-branch",
  "POST merge/enable-auto",
  "POST merge/disable-auto",
  "POST review/comments",
  "PATCH review/comments",
  "DELETE review/comments",
  "POST review/conversation",
  "PATCH review/conversation",
  "DELETE review/conversation",
  "POST review/replies",
  "POST review/resolve",
  "POST review/unresolve",
  "POST review/reactions",
  "POST review/submit",
  "POST review/reviewers",
  "DELETE review/reviewers",
  "POST review/reviewers/request",
  "POST review/assignees",
  "DELETE review/assignees",
  "PATCH review/description",
];

/**
 * Routes that mutate, but not in a way the poller can see — each with the reason,
 * because "this one is fine" is exactly the claim that rots. Wrapping these would be
 * actively wrong: the window PURGES events inside it, so a needless wrapper swallows
 * genuine upstream activity that happens to land during the call.
 */
const EXEMPT: readonly (readonly [route: string, why: string])[] = [
  ["POST reviewed", "purr-local reviewed state; the Viewed push is its own off-path sync"],
  ["POST reviewed/bulk", "as above"],
  [
    "POST review/undo",
    "as above: reverts purr-local records; any Viewed flip is the same off-path sync",
  ],
  ["POST notes", "purr-local notes; never leaves the machine"],
  ["POST marks", "purr-local marks; never leaves the machine"],
  ["POST marks/batch", "purr-local marks; never leaves the machine"],
  ["POST review/body", "a PENDING review's body — private to its author, no `updatedAt` bump"],
  ["DELETE review", "discards a PENDING review — same privacy, same absence of a bump"],
  ["POST refresh", "a rebuild, not a mutation; it re-seeds the poller via `track` directly"],
  ["POST /api/attachments", "uploads to GitHub's user-asset endpoint, not to the PR"],
  ["POST /api/pr/open", "opens a session; touches no GitHub state"],
  ["POST /api/storage/gc", "local clone cache only"],
  ["POST highlight/bulk", "a read: many GET highlight requests in one body; mutates nothing"],
  ["POST diff/bulk", "a read: many GET diff requests in one body; mutates nothing"],
  ["POST dependency-screen", "a read: many dependency screens in one body; mutates nothing"],
];

/** Every route key in `server.ts`, with the source between it and the next key. */
const routeBodies = (): Map<string, string> => {
  const source = readFileSync(SERVER, "utf-8");
  const keys = [...source.matchAll(/\n {4}"((?:GET|POST|PATCH|DELETE) [^"]+)":/g)];
  const bodies = new Map<string, string>();
  for (const [index, match] of keys.entries()) {
    const start = match.index;
    const end = index + 1 < keys.length ? keys[index + 1]!.index : source.length;
    bodies.set(match[1]!, source.slice(start, end));
  }
  return bodies;
};

void test("the route scan finds the routes it claims to (not vacuous)", () => {
  const bodies = routeBodies();
  // A regex typo would make every assertion below pass against an empty map.
  assert.ok(bodies.size > 25, `only found ${bodies.size} routes`);
  for (const route of MUST_WRAP) {
    assert.ok(bodies.has(route), `MUST_WRAP names a route that no longer exists: ${route}`);
  }
  for (const [route] of EXEMPT) {
    assert.ok(bodies.has(route), `EXEMPT names a route that no longer exists: ${route}`);
  }
});

void test("every GitHub-mutating route wraps its call in withOwnMutation", () => {
  const bodies = routeBodies();
  const missing = MUST_WRAP.filter((route) => !bodies.get(route)?.includes("withOwnMutation"));
  assert.deepEqual(missing, [], "these routes mutate GitHub outside the own-mutation window");
});

void test("every wrapped route also acknowledges, so the window is actually consumed", () => {
  // The window suppresses the diff; `acknowledgeOwnUpdate` is what reconciles the
  // real value into `latest`. A wrap without one leaves the poller's baseline stale
  // and the next tick diffs the change anyway — half the fix is none of it.
  const bodies = routeBodies();
  const missing = MUST_WRAP.filter((route) => !bodies.get(route)?.includes("acknowledgeOwnUpdate"));
  assert.deepEqual(missing, [], "these routes open the window but never reconcile");
});

void test("no exempt route wraps needlessly", () => {
  // The window PURGES events inside it, so a wrapper on a route the poller cannot
  // see would silently swallow genuine upstream activity.
  const bodies = routeBodies();
  const overWrapped = EXEMPT.filter(([route]) => bodies.get(route)?.includes("withOwnMutation"));
  assert.deepEqual(
    overWrapped.map(([route]) => route),
    [],
    "these routes are documented as invisible to the poller but open a window anyway",
  );
});

void test("every mutating route is classified — a new one fails this test", () => {
  const classified = new Set([...MUST_WRAP, ...EXEMPT.map(([route]) => route)]);
  const unclassified = [...routeBodies().keys()].filter(
    (route) => !route.startsWith("GET ") && !classified.has(route),
  );
  assert.deepEqual(
    unclassified,
    [],
    "add each to MUST_WRAP, or to EXEMPT with the reason it is invisible to the poller",
  );
});
