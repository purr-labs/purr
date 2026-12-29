// Which server a list's scope is on, and what the scope is called. With one server, what its lists
// ask that server is pinned by each list's own tests.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ALL_SCOPE, type FinderScope, type PrResolveResult } from "@purr/api-types";
import {
  formatScopeParam,
  mintScope,
  parseScopeParam,
  prScopes,
  readScope,
  requestedScope,
  resolveScope,
  scopePayload,
  UnservedHostError,
  type Scope,
  type ScopeHosts,
} from "../src/scopes.ts";
import { BadRequest } from "../src/scope.ts";
import { startTwoEngines, type TwoEngines, type TwoEnginesOptions } from "./helpers/twoEngines.ts";

const DOTCOM = "github.com";
const GHE = "ghe.example.com";
const ONE = [DOTCOM] as const;
const SMOKE = { owner: "octo", repo: "smoke" };

/** The configured servers `names`; `settled` once `until` is. */
const having = (
  names: readonly string[],
  until: Promise<void> = Promise.resolve(),
): ScopeHosts => ({
  only: () => (names.length === 1 ? names[0] : undefined),
  serves: (host) => names.includes(host),
  settled: () => until,
});

const smoke = (host: string): Scope => ({ kind: "repo", host, owner: "octo", repo: "smoke" });
const refused = (code: string) => (error: unknown) =>
  error instanceof BadRequest && error.code === code;
const signal = new AbortController().signal;

void test("a scope is read as it was made, and nothing else is one", () => {
  const scopes: Scope[] = [
    { kind: "all" },
    smoke(DOTCOM),
    smoke("ghe.example.com:8443"),
    { kind: "owner", host: GHE, owner: "octo" },
  ];
  for (const scope of scopes) assert.deepEqual(readScope(mintScope(scope)), scope);
  assert.equal(mintScope(smoke(GHE)), "repo:ghe.example.com/octo/smoke");
  assert.equal(
    mintScope({ kind: "owner", host: DOTCOM, owner: "Octo" }),
    "owner:github.com/octo",
    "one spelling for a name of any case",
  );
  const unreadable = [
    "",
    "global",
    "nonsense",
    " all",
    "repo:octo/smoke",
    "user:octo",
    "repo:github.com/octo",
    "repo:github.com/octo/smoke/more",
    "repo:github.com/../smoke",
    "repo:github.com/-flag/smoke",
    "repo:../octo/smoke",
    "repo:git hub/octo/smoke",
    "owner:github.com/..",
    "owner:github.com/octo/smoke",
    "repo:github.com/Octo/smoke",
    "repo:www.github.com/octo/smoke",
  ];
  for (const text of unreadable) assert.equal(readScope(text), null, text);
});

void test("a server's own spelling of a scope names no server, and nothing unusable is one", () => {
  const scopes: [string, FinderScope][] = [
    ["repo:octo/smoke", { kind: "repo", ...SMOKE }],
    ["user:octo", { kind: "owner", owner: "octo" }],
    ["all", { kind: "global" }],
  ];
  for (const [text, scope] of scopes) {
    assert.equal(formatScopeParam(scope), text);
    assert.deepEqual(parseScopeParam(text), scope);
  }
  assert.deepEqual(parseScopeParam("repo:Octo/Smoke"), scopes[0]?.[1], "names have no case");
  // A name purr would refuse anywhere else must not reach a query.
  const unusable = ["", "repo:../x/y", "repo:-flag/repo", "repo:only-one-half", "user:.."];
  for (const text of unusable) assert.equal(parseScopeParam(text), null, text);
});

void test("a list's scope: every server's, a served one's, or refused", () => {
  const two = having([DOTCOM, GHE]);
  assert.deepEqual(requestedScope("all", two), { kind: "all" });
  assert.deepEqual(requestedScope(mintScope(smoke(GHE)), two), smoke(GHE));
  assert.throws(
    () => requestedScope("repo:other.example/octo/smoke", two),
    (error) => error instanceof UnservedHostError && error.host === "other.example",
  );
  assert.throws(() => requestedScope("nonsense", two), refused("unreadable-scope"));
});

void test("a list's scope without a server is refused, also while there is one it could mean", () => {
  for (const names of [[GHE], [DOTCOM, GHE]]) {
    for (const text of ["repo:octo/smoke", "user:octo"]) {
      assert.throws(() => requestedScope(text, having(names)), refused("unreadable-scope"));
    }
  }
});

void test("a label names the server only when purr has several", () => {
  assert.deepEqual(scopePayload(smoke(DOTCOM), { several: false }), {
    scope: "repo:github.com/octo/smoke",
    kind: "repo",
    label: "octo/smoke",
    repoPath: "octo/smoke",
    wider: {
      scope: "owner:github.com/octo",
      kind: "owner",
      label: "octo",
      wider: { scope: "all", kind: "all", label: "Everywhere" },
    },
  });
  const named = scopePayload(smoke(GHE), { several: true });
  assert.equal(named.label, "octo/smoke · ghe.example.com");
  assert.equal(named.wider?.label, "octo · ghe.example.com");
  assert.equal(named.wider?.wider?.label, "Everywhere");
  assert.equal(
    prScopes(DOTCOM, { owner: "Octo", repo: "Smoke" }, { several: false })?.repo.label,
    "octo/smoke",
    "the chip has one spelling, however the provider writes the name",
  );
  assert.equal(prScopes(DOTCOM, { ...SMOKE, owner: ".." }, { several: false }), undefined);
});

void test("a saved scope without a server is kept with one server, and dropped with two", async () => {
  const one = having([GHE]);
  const saved = async (text: string, hosts: ScopeHosts) =>
    await resolveScope({ saved: text }, hosts, signal);
  assert.deepEqual(
    await saved("repo:octo/smoke", one),
    scopePayload(smoke(GHE), { several: false }),
  );
  assert.deepEqual(
    await saved("user:octo", one),
    scopePayload({ kind: "owner", host: GHE, owner: "octo" }, { several: false }),
  );
  const two = having([DOTCOM, GHE]);
  assert.deepEqual(await saved("repo:octo/smoke", two), { dropped: true });
  assert.deepEqual(await saved("user:octo", two), { dropped: true });
  assert.deepEqual(
    await saved(mintScope(smoke(GHE)), two),
    scopePayload(smoke(GHE), { several: true }),
    "one that names its server is kept",
  );
  await assert.rejects(saved("nonsense", one), refused("unreadable-scope"));
});

void test("it is not read as the first server's while a second one may still be found", async () => {
  const found = Promise.withResolvers<void>();
  const names: string[] = [DOTCOM];
  const answered = resolveScope({ saved: "repo:octo/smoke" }, having(names, found.promise), signal);
  let settled = false;
  void answered.then(() => (settled = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "nothing is said while servers are looked for");
  names.push(GHE);
  found.resolve();
  assert.deepEqual(await answered, { dropped: true });
});

void test("whoever asked and left is not waited for", async () => {
  const gone = new AbortController();
  const never = new Promise<void>(() => {});
  const answered = resolveScope({ saved: "user:octo" }, having(ONE, never), gone.signal);
  gone.abort(new Error("left"));
  await assert.rejects(answered, /left/);
});

void test("a saved scope of a server purr no longer has says which one", async () => {
  const answered = await resolveScope({ saved: mintScope(smoke(GHE)) }, having(ONE), signal);
  assert.deepEqual(answered, scopePayload(smoke(GHE), { several: true, unserved: true }));
  // Nothing is read on it, its owner's or its own: no name is left to read a number on.
  const { unserved, label, repoPath, wider } = "dropped" in answered ? ALL_SCOPE : answered;
  assert.deepEqual(
    [unserved, label, repoPath, wider?.unserved, wider?.label, wider?.wider],
    [true, `octo/smoke · ${GHE}`, undefined, true, `octo · ${GHE}`, ALL_SCOPE],
  );
});

/* ------------------------------------------------------------- over HTTP */

const started = async (
  t: TestContext,
  options: TwoEnginesOptions = {},
): Promise<TwoEngines & { ask: (path: string, body?: unknown) => Promise<[number, unknown]> }> => {
  const servers = await startTwoEngines(t, options);
  const ask = async (path: string, body?: unknown): Promise<[number, unknown]> => {
    const response = await fetch(
      `${servers.base}${path}`,
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    );
    return [response.status, await response.json()];
  };
  return { ...servers, ask };
};

void test("a scope purr can't read is refused, not searched everywhere", async (t) => {
  const { ask, gh } = await started(t, { hosts: ONE });
  const before = gh[DOTCOM].requests().length;
  const codeOf = async (path: string, asked: unknown) => {
    const [status, body] = await ask(path, asked);
    assert.ok(typeof body === "object" && body !== null);
    return [status, "code" in body ? body.code : undefined, "host" in body ? body.host : undefined];
  };
  const lists = {
    "/api/lists/search": { q: "smoke" },
    "/api/lists/browse": { filter: "involves", state: "open", sort: "updated-desc", q: "smoke" },
  };
  for (const [list, asked] of Object.entries(lists)) {
    assert.deepEqual(await codeOf(list, asked), [400, undefined, undefined], `${list}, none given`);
    // The last two name no server.
    for (const scope of [
      "",
      "nonsense",
      "global",
      "repo:../x/y",
      "repo:-flag/repo",
      "user:..",
      "repo:octo/smoke",
      "user:octo",
    ]) {
      assert.deepEqual(
        await codeOf(list, { ...asked, scope }),
        [400, "unreadable-scope", undefined],
        `${list}, ${scope}`,
      );
    }
    assert.deepEqual(await codeOf(list, { ...asked, scope: `repo:${GHE}/octo/smoke` }), [
      404,
      "unserved-host",
      GHE,
    ]);
  }
  assert.equal(gh[DOTCOM].requests().length, before, "nothing was asked of the server");
});

void test("what is typed under a chip is read on the chip's server, or refused with nothing asked", async (t) => {
  const { ask, gh, locator } = await started(t, { hosts: ONE });
  const before = gh[DOTCOM].requests().length;
  const routes = [
    ["/api/pr/open", "ref"],
    ["/api/prs/resolve", "text"],
  ] as const;
  const gone = [`repo:${GHE}/octo/smoke`, `owner:${GHE}/octo`];
  for (const [route, field] of routes) {
    // The last is a branch's name, which would be looked up on GitHub.
    for (const text of ["octo/smoke#1", "#1", "1", "feature"]) {
      for (const scope of gone) {
        const [status, body] = await ask(route, { [field]: text, scope });
        assert.equal(status, 404, `${route}, ${text} under ${scope}`);
        assert.deepEqual(body, {
          error: `purr serves no server ${GHE}`,
          code: "unserved-host",
          host: GHE,
        });
      }
    }
    for (const scope of ["", "octo/smoke", "repo:octo/smoke", 7]) {
      const [status] = await ask(route, { [field]: "octo/smoke#1", scope });
      assert.equal(status, 400, `${route}, ${JSON.stringify(scope)}`);
    }
    // What names its server itself, and a chip purr serves.
    for (const asked of [
      { [field]: locator(DOTCOM), scope: gone[0] },
      { [field]: "octo/smoke#1" },
      { [field]: "octo/smoke#1", scope: `repo:${DOTCOM}/octo/smoke` },
      { [field]: "octo/smoke#1", scope: "all" },
    ]) {
      const [status, body] = await ask(route, asked);
      // oxlint-disable-next-line no-unsafe-type-assertion -- the route's own answer
      const { ref } = body as PrResolveResult;
      assert.deepEqual([status, ref?.locator], [200, locator(DOTCOM)], JSON.stringify(asked));
    }
  }
  assert.equal(gh[DOTCOM].requests().length, before, "nothing was asked of the server");
});

void test("a scope is asked of its server in GitHub's own spelling", async (t) => {
  const { ask, gh } = await started(t, { hosts: ONE });
  /** What GitHub is asked to search for in `scope`, which is answered. */
  const searchesFor = async (scope: string): Promise<string[]> => {
    const before = gh[DOTCOM].requests().length;
    assert.equal((await ask("/api/lists/search", { q: "", scope }))[0], 200, scope);
    return gh[DOTCOM]
      .requests()
      .slice(before)
      .flatMap(({ body }) => /is:open (\S+) /.exec(JSON.stringify(body ?? ""))?.[1] ?? []);
  };
  for (const [scope, qualifier] of [
    ["repo:github.com/octo/smoke", "repo:octo/smoke"],
    ["owner:github.com/octo", "user:octo"],
  ] as const) {
    const asked = await searchesFor(scope);
    assert.ok(asked.includes(qualifier), `${scope} asked for ${asked.join(", ")}`);
  }
});

void test("a PR says which scopes it is in, and with several servers on which", async (t) => {
  const { ask, locator } = await started(t);
  const answered = await ask("/api/prs/resolve", { text: locator(GHE) });
  assert.equal(answered[0], 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the route's own answer
  const resolved = answered[1] as PrResolveResult;
  assert.deepEqual(resolved.ref?.scopes, {
    repo: scopePayload(smoke(GHE), { several: true }),
    owner: scopePayload({ kind: "owner", host: GHE, owner: "octo" }, { several: true }),
  });
});

void test("the resolver answers a saved scope, and refuses a body it can't read", async (t) => {
  const { ask } = await started(t, { hosts: ONE });
  const bodies = [{}, { saved: 1 }, { typed: "octo/smoke" }, [], "all"];
  for (const body of bodies) {
    assert.equal((await ask("/api/scopes/resolve", body))[0], 400, JSON.stringify(body));
  }
  assert.deepEqual(await ask("/api/scopes/resolve", { saved: "repo:Octo/Smoke" }), [
    200,
    scopePayload(smoke(DOTCOM), { several: false }),
  ]);
  const long = { saved: `repo:o/${"r".repeat(4096)}` };
  assert.equal((await ask("/api/scopes/resolve", long))[0], 400);
});
