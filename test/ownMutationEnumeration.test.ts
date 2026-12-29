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
import { parseSync } from "oxc-parser";
import { serverSources } from "./helpers/serverSources.ts";

const MERGE_SERVICE = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "mergeService.ts");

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
  "POST merge/dequeue",
  "POST merge/update-branch",
  "POST merge/rebase-stack",
  "POST review/comments",
  "PATCH review/comments",
  "DELETE review/comments",
  "POST review/conversation",
  "PATCH review/conversation",
  "DELETE review/conversation",
  "PATCH review/reviews",
  "POST review/replies",
  "POST review/resolve",
  "POST review/unresolve",
  "POST review/reactions",
  "POST review/submit",
  "POST review/reviewers",
  "DELETE review/reviewers",
  "POST review/reviewers/request",
  "POST review/assignees",
  "POST review/draft",
  "POST review/state",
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
  [
    "POST recover",
    "a local change's own session: releases and reopens it; touches no GitHub state",
  ],
  ["POST asset-urls", "a read: classifies attachment URLs; mutates nothing"],
  ["POST artifacts/search", "a read: searches the artifacts purr holds; mutates nothing"],
  ["POST artifacts/load", "a read: reads the artifact list again and searches it; mutates nothing"],
  ["POST repo/:owner/:repo/*", "a read of the change's repository (highlighting); mutates nothing"],
  ["PATCH notes/:id", "purr-local notes; never leaves the machine"],
  ["DELETE notes/:id", "purr-local notes; never leaves the machine"],
  ["POST ai/conversations", "purr's own conversation with a model; posts nothing to GitHub"],
  ["POST ai/conversations/:id/turns", "as above"],
  ["POST ai/conversations/:id/seen", "as above"],
  ["POST ai/conversations/:id/turns/:turn/stop", "as above"],
  ["DELETE ai/conversations/:id", "as above"],
  ["DELETE ai/conversations", "as above"],
  ["POST ai/places", "a read whose question does not fit a URL; mutates nothing"],
  ["DELETE acting/remembered", "forgets a locally remembered identity choice; no GitHub state"],
  [
    "POST attachments",
    "uploads a file to the attachment store; the PR changes only once a comment embedding it posts",
  ],
  ["POST merge/ack", "acknowledges a persisted merge outcome in purr's own state"],
  [
    "POST :provider/:operation",
    "a local provider's declared operation; reaches no GitHub PR the poller watches",
  ],
  ["POST /api/pr/open", "opens a session; touches no GitHub state"],
  ["POST /api/prs/resolve", "a read: parses text to a PR ref; mutates nothing"],
  ["POST /api/scopes/resolve", "a read: says which scope a name stands for; mutates nothing"],
  ["POST /api/lists/browse", "a read: the list over every server, its cursors in the body"],
  ["POST /api/lists/search", "a read: the finder's search over every server; mutates nothing"],
  ["POST /api/lists/identity", "a read: the tabs' titles on every server; mutates nothing"],
  ["POST /api/storage/cleanup", "local clone cache only"],
  ["DELETE /api/ai/key", "removes a saved AI key; local state only"],
  ["DELETE /api/ai/conversations", "deletes the saved AI conversations; local state only"],
  ["POST /api/ai/options", "a read: starts a local AI agent to list its models; mutates nothing"],
  ["POST /api/ai/test", "asks an AI provider a fixed question; touches no GitHub state"],
  ["POST /api/usage/notice", "usage telemetry notice dismissal; local state only"],
  ["POST highlight/bulk", "a read: many GET highlight requests in one body; mutates nothing"],
  ["POST highlight/snippets", "a read: syntax-highlights markdown code fences; mutates nothing"],
  ["POST diff/bulk", "a read: many GET diff requests in one body; mutates nothing"],
  ["POST dependency-screen", "a read: many dependency screens in one body; mutates nothing"],
  ["POST outbox/adopt", "purr-local outbox state; the replay is its own off-path sync"],
  ["POST outbox/discard", "purr-local outbox state; drops local queued writes"],
  ["POST outbox/requeue", "purr-local outbox state; the replay is its own off-path sync"],
  ["POST auth/device", "starts OAuth device flow; touches no PR state"],
  ["DELETE auth/device", "cancels active device flow; touches no PR state"],
  ["POST auth/gh", "selects gh source; touches no PR state"],
  ["POST auth/token", "activates personal access token; touches no PR state"],
  ["POST auth/keychain-retry", "retries reading stored keychain credential; touches no PR state"],
  ["POST auth/sign-out", "signs out account; touches no PR state"],
  ["POST auth/identities/activate", "switches the active identity; touches no PR state"],
  ["POST auth/identities/remove", "removes a stored identity; touches no PR state"],
  [
    "POST auth/identities/reach-refresh",
    "re-reads an identity's reach (Check again); touches no PR state",
  ],
  [
    "POST auth/identities/load",
    "loads a stored identity's context (one credential read, Load on the browse list); writes nothing on any PR",
  ],
  [
    "POST auth/identities/profile",
    "updates a stored identity's local display label and color; touches no PR or GitHub state",
  ],
  ["POST auth/confirm", "confirms the active identity's source; touches no PR state"],
];

interface Delegate {
  helper: string;
}

/**
 * Routes whose GitHub call lives in a named helper in `mergeService.ts`:
 * the route in `engine.ts` must call the helper, and within `mergeService.ts`
 * the mutating call is structurally checked below.
 */
const DELEGATES: ReadonlyMap<string, Delegate> = new Map([
  ["POST merge", { helper: "mergeService.startMerge" }],
  ["POST merge/enable-auto", { helper: "mergeService.startAutoMerge" }],
  ["POST merge/delete-branch", { helper: "mergeService.cancel" }],
  ["POST merge/disable-auto", { helper: "mergeService.cancel" }],
  ["POST merge/dequeue", { helper: "mergeService.cancel" }],
  ["POST merge/update-branch", { helper: "mergeService.updateBranch" }],
  ["POST merge/rebase-stack", { helper: "mergeService.rebaseStack" }],
]);
/**
 * Every route key in the files the server's routes are served in, with the source between it and
 * the next key of its file: for a route in both GitHub's and the local handler table, both.
 */
const routeBodies = (): Map<string, string> => {
  const bodies = new Map<string, string>();
  for (const { file, source } of serverSources()) {
    // Their route keys name each route's scopes, or what it needs, and handle none.
    if (file === "requestScopes.ts" || file === "changeRoutes.ts") continue;
    // In `engine.ts` a table of handlers is inside `createEngine`.
    const key = /\n( +)"((?:GET|POST|PATCH|DELETE) [^"]+)":/g;
    const keys = [...source.matchAll(key)].filter(
      ([, indent]) => file !== "engine.ts" || indent === "    ",
    );
    for (const [index, match] of keys.entries()) {
      const start = match.index;
      const end = index + 1 < keys.length ? keys[index + 1]!.index : source.length;
      bodies.set(match[2]!, (bodies.get(match[2]!) ?? "") + source.slice(start, end));
    }
  }
  return bodies;
};

interface AstNode {
  type: string;
  start: number;
  end: number;
  parent?: AstNode;
  [k: string]: unknown;
}

const isAstNode = (n: unknown): n is AstNode =>
  typeof n === "object" &&
  n !== null &&
  "type" in n &&
  typeof (n as { type?: unknown }).type === "string";

const walk = (node: unknown, parent: AstNode | undefined, cb: (n: AstNode) => void): void => {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, parent, cb);
    return;
  }
  if (!isAstNode(node)) return;
  node.parent = parent;
  cb(node);
  for (const key in node) {
    if (key === "parent" || key === "loc" || key === "range" || key === "start" || key === "end") {
      continue;
    }
    walk(node[key], node, cb);
  }
};

const getCalleeSrc = (node: AstNode, source: string): string =>
  isAstNode(node.callee)
    ? source.slice(node.callee.start, node.callee.end).replace(/\s+/g, "")
    : "";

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

void test("every GitHub-mutating route wraps its call in withOwnMutation or delegates to mergeService", () => {
  const bodies = routeBodies();
  const missing = MUST_WRAP.filter((route) => {
    const delegate = DELEGATES.get(route);
    const body = bodies.get(route);
    if (delegate !== undefined) {
      return !body?.includes(delegate.helper);
    }
    return !body?.includes("withOwnMutation");
  });
  assert.deepEqual(missing, [], "these routes mutate GitHub outside the own-mutation window");
});

void test("every wrapped engine.ts route also acknowledges, so the window is actually consumed", () => {
  const bodies = routeBodies();
  const missing = MUST_WRAP.filter((route) => {
    if (DELEGATES.has(route)) return false;
    return !bodies.get(route)?.includes("acknowledgeOwnUpdate");
  });
  assert.deepEqual(missing, [], "these routes open the window but never reconcile");
});

void test("every GitHub-mutating call in mergeService.ts is wrapped in withOwnMutation and followed by acknowledgeOwnUpdate", () => {
  const source = readFileSync(MERGE_SERVICE, "utf-8");
  const parsed = parseSync(MERGE_SERVICE, source, { lang: "ts", sourceType: "module" });
  assert.equal(parsed.errors.length, 0, `oxc parse errors in ${MERGE_SERVICE}`);

  const callNodes: AstNode[] = [];
  walk(parsed.program, undefined, (node) => {
    if (node.type === "CallExpression") callNodes.push(node);
  });

  const withOwnMutationCalls = callNodes.filter((n) =>
    getCalleeSrc(n, source).endsWith("withOwnMutation"),
  );
  assert.ok(withOwnMutationCalls.length > 0, "must find withOwnMutation calls in mergeService.ts");

  const isActProperty = (node: AstNode): boolean => {
    if (node.type !== "Property" && node.type !== "ObjectProperty") return false;
    const key = isAstNode(node.key) ? node.key : undefined;
    return key?.name === "act" || key?.value === "act";
  };

  const findWithOwnMutationScope = (
    node: AstNode,
  ): { fn: AstNode; withOwnMutationCall: AstNode; direct: boolean } | null => {
    // 1. Direct syntactic enclosing
    let curr = node.parent;
    while (curr) {
      if (curr.type === "ArrowFunctionExpression" || curr.type === "FunctionExpression") {
        const p = curr.parent;
        if (
          p &&
          p.type === "CallExpression" &&
          getCalleeSrc(p, source).endsWith("withOwnMutation")
        ) {
          return { fn: curr, withOwnMutationCall: p, direct: true };
        }
      }
      curr = curr.parent;
    }

    // 2. A named helper — a cancel row's `act`, or a local function such as
    // `updateLayer` — whose call sits inside a withOwnMutation body.
    let helperName: string | null = null;
    let helperFn: AstNode | null = null;
    curr = node.parent;
    while (curr) {
      if (isActProperty(curr)) {
        helperName = "act";
        break;
      }
      if (
        curr.type === "VariableDeclarator" &&
        isAstNode(curr.id) &&
        isAstNode(curr.init) &&
        (curr.init.type === "ArrowFunctionExpression" || curr.init.type === "FunctionExpression")
      ) {
        const name = curr.id.name;
        if (typeof name === "string") {
          helperName = name;
          helperFn = curr.init;
          break;
        }
      }
      curr = curr.parent;
    }

    if (helperName !== null) {
      // EVERY call of the helper must sit in a withOwnMutation body: one
      // wrapped caller must not vouch for another that isn't.
      const callee = helperName === "act" ? ".act" : helperName;
      const sites = callNodes.filter((n) => {
        const src = getCalleeSrc(n, source);
        return helperName === "act" ? src.endsWith(callee) : src === callee;
      });
      const windows = sites.map((site) => {
        let up = site.parent;
        while (up) {
          if (up.type === "ArrowFunctionExpression" || up.type === "FunctionExpression") {
            const p = up.parent;
            if (
              p &&
              p.type === "CallExpression" &&
              getCalleeSrc(p, source).endsWith("withOwnMutation")
            ) {
              return { fn: up, withOwnMutationCall: p };
            }
          }
          up = up.parent;
        }
        return null;
      });
      const first = windows[0];
      if (sites.length > 0 && first && windows.every((w) => w !== null)) {
        // A cancel row acknowledges in the window after `act`; a local helper
        // acknowledges inside itself, after its own mutation.
        return helperFn === null
          ? { fn: first.fn, withOwnMutationCall: first.withOwnMutationCall, direct: false }
          : { fn: helperFn, withOwnMutationCall: first.withOwnMutationCall, direct: true };
      }
    }

    return null;
  };

  const mutatingCalls: { name: string; node: AstNode | undefined }[] = [
    {
      name: "the change's merge",
      node: callNodes.find((n) => getCalleeSrc(n, source).endsWith(".merge")),
    },
    {
      name: "enableAutoMerge",
      node: callNodes.find((n) => getCalleeSrc(n, source).endsWith(".enableAutoMerge")),
    },
    {
      name: "disableAutoMerge",
      node: callNodes.find((n) => getCalleeSrc(n, source).endsWith(".disableAutoMerge")),
    },
    {
      name: "dequeue",
      node: callNodes.find((n) => getCalleeSrc(n, source).endsWith(".dequeue")),
    },
    {
      name: "the cancel row's deleteHeadRef",
      node: callNodes.find((n) => {
        if (getCalleeSrc(n, source) !== "deleteHeadRef") return false;
        let curr = n.parent;
        while (curr) {
          if (isActProperty(curr)) return true;
          curr = curr.parent;
        }
        return false;
      }),
    },
    {
      name: "deleteMergedHeadRef",
      node: callNodes.find((n) => getCalleeSrc(n, source).endsWith("deleteMergedHeadRef")),
    },
    {
      name: "rebaseStack",
      node: callNodes.find((n) => getCalleeSrc(n, source).endsWith(".rebaseStack")),
    },
    {
      name: "updateBranch",
      node: callNodes.find((n) => getCalleeSrc(n, source).endsWith(".updateBranch")),
    },
  ];

  for (const mc of mutatingCalls) {
    assert.ok(mc.node !== undefined, `mutating call ${mc.name} must exist in mergeService.ts`);
    const scope = findWithOwnMutationScope(mc.node);
    assert.ok(
      scope !== null,
      `${mc.name} must lie inside the function argument of a withOwnMutation call`,
    );

    let ackCall: AstNode | null = null;
    walk(scope.fn.body, scope.fn, (n) => {
      if (
        n.type === "CallExpression" &&
        /acknowledge(?:OwnUpdate|HeadMove)/.test(getCalleeSrc(n, source))
      ) {
        const checkPos = scope.direct ? mc.node!.start : scope.fn.start;
        if (n.start > checkPos) {
          ackCall = n;
        }
      }
    });
    assert.ok(
      ackCall !== null,
      `${mc.name} must be followed by an acknowledgeOwnUpdate* call in the same withOwnMutation body`,
    );
  }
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
