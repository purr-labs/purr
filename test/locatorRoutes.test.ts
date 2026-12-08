// A PR's routes are named by its locator (`/api/pr/<locator>/…`, one encoded segment); the
// retired owner, repo and number shape is refused as an outdated client, and a locator for
// another host, or one that is not valid, is refused before anything is read.
// `X-Purr-Identity` takes this host's identity key.

import { test } from "node:test";
import assert from "node:assert/strict";

import { isHeaderSafeId, parsePrApiPath, prApiPath } from "@purr/api-types";

import { parsePrPath } from "../src/server.ts";
import { createChangeDispatch, githubChangeId } from "../src/providers/dispatch.ts";
import { identityFromKey, identityKey, userIdOfKey } from "../src/providers/github/identityKeys.ts";
import { locator } from "../src/providers/github/prKeys.ts";
import { isRecord } from "../src/moveService.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";

const REF = { owner: "octo", repo: "smoke", number: 1 };

/** A JSON object answer, as a record. */
const jsonOf = (text: string): Record<string, unknown> => {
  const value: unknown = JSON.parse(text);
  assert.ok(isRecord(value), text);
  return value;
};

const bodyOf = async (res: Response): Promise<Record<string, unknown>> => jsonOf(await res.text());

/** A stored user id that starts like an identity key (`github:github.com:…`). */
const LEGACY_ID = "github:github.com:U_legacy";

/** A stored identity other than the default, so naming it is not where a PR falls back to. */
const OTHER_ID = "U_other42";

const start = async (t: Parameters<typeof initRepo>[0], prefix: string, host?: string) => {
  const others = [
    { login: "legacy", userId: LEGACY_ID },
    { login: "other", userId: OTHER_ID },
  ];
  const gh = fakeGitHub(t, host === undefined ? { others } : { host, others });
  const root = initRepo(t, prefix);
  const base = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    account: gh.account,
  });
  t.after(() => s.close());
  const origin = new URL(s.pr).origin;
  const byLocator = (value: string) => `${origin}${prApiPath({ locator: value })}`;
  return { gh, pr: s.pr, origin, byLocator };
};

void test("prApiPath and parsePrApiPath round-trip one encoded segment", () => {
  const value = "github:ghe.example:8443:octo/smoke#12";
  const path = prApiPath({ locator: value });
  assert.equal(path, "/api/pr/github%3Aghe.example%3A8443%3Aocto%2Fsmoke%2312");
  assert.deepEqual(parsePrApiPath(`${path}/review/comments`), {
    locator: value,
    tail: "review/comments",
  });
  assert.equal(parsePrApiPath(path), null, "a locator without a tail is not a route");
  assert.equal(parsePrApiPath("/api/pr/open"), null);
  // A segment that does not decode is still a locator, kept undecoded for the server to refuse.
  assert.deepEqual(parsePrApiPath("/api/pr/%E0%A4%A/session"), {
    locator: "%E0%A4%A",
    tail: "session",
  });
  assert.deepEqual(parsePrApiPath("/api/pr/github%3Agithub.com%3Ao%2Fr%E0%A4%A/session"), {
    locator: "github%3Agithub.com%3Ao%2Fr%E0%A4%A",
    tail: "session",
  });
});

/** The server's dispatcher on `host`, with no local provider. */
const dispatchOn = (host: string) =>
  createChangeDispatch({ providers: new Map(), host: () => host, origin: () => `https://${host}` });

void test("parsePrPath routes a locator and refuses the retired owner-named shape", async () => {
  const github = dispatchOn("github.com");
  const named = await parsePrPath(
    `${prApiPath({ locator: builtLocator("github.com", REF) })}/session`,
    github,
  );
  assert.deepEqual(named, { id: githubChangeId("github.com", REF), tail: "session" });
  const retired = await parsePrPath("/api/pr/Octo/Smoke/1/session", github);
  assert.ok(retired && "refused" in retired);
  assert.equal(retired.refused.code, "client-outdated");
  // A port is part of the host: the served host must match it exactly.
  const ghe = `${prApiPath({ locator: builtLocator("ghe.example:8443", REF) })}/session`;
  assert.deepEqual(await parsePrPath(ghe, dispatchOn("GHE.example:8443")), {
    id: githubChangeId("ghe.example:8443", REF),
    tail: "session",
  });
  const refused = await parsePrPath(ghe, dispatchOn("ghe.example"));
  assert.ok(refused && "refused" in refused);
  assert.equal(refused.refused.code, "unserved-host");
  const invalid = await parsePrPath(
    "/api/pr/github%3Agithub.com%3AOcto%2Fsmoke%231/session",
    github,
  );
  assert.ok(invalid && "refused" in invalid);
  assert.equal(invalid.refused.code, "invalid-locator");
});

void test("a PR's routes answer by locator; the retired owner-named routes are outdated", async (t) => {
  const { pr, origin, byLocator } = await start(t, "locator-routes-same-");
  assert.equal(pr, byLocator(builtLocator("github.com", REF)));
  for (const tail of ["session", "acting"]) {
    const res = await fetch(`${pr}/${tail}`);
    assert.equal(res.status, 200, await res.text());
    const retired = await fetch(`${origin}/api/pr/octo/smoke/1/${tail}`);
    const body = await bodyOf(retired);
    assert.equal(retired.status, 409, tail);
    assert.equal(body.code, "client-outdated", tail);
  }
});

void test("a locator for another host is refused, and nothing is asked of any host", async (t) => {
  const { gh, origin, byLocator } = await start(t, "locator-routes-other-host-");
  const before = gh.requests().length;
  for (const host of ["ghe.example", "github.com:8443", "evil.example:443"]) {
    const res = await fetch(`${byLocator(builtLocator(host, REF))}/session`);
    const body = await bodyOf(res);
    assert.equal(res.status, 404, host);
    assert.equal(body.code, "unserved-host", host);
    assert.match(String(body.error), /serves github\.com/);
  }
  const bad = await fetch(`${byLocator("github:github.com:Octo/Smoke#1")}/session`);
  assert.equal(bad.status, 400);
  assert.equal((await bodyOf(bad)).code, "invalid-locator");
  const undecodable = await fetch(
    `${origin}/api/pr/github%3Agithub.com%3Aocto%2Fsmoke%23%E0%A4%A/session`,
  );
  assert.equal(undecodable.status, 400, "bad percent-encoding in a locator");
  assert.equal((await bodyOf(undecodable)).code, "invalid-locator");
  assert.equal(gh.requests().length, before, "no request reached GitHub");
});

void test("X-Purr-Identity takes this host's identity key, not a bare user id", async (t) => {
  const { gh, pr } = await start(t, "locator-routes-identity-");
  const userId = gh.account.storedUserId();
  assert.ok(userId);
  const acting = (header: string) =>
    fetch(`${pr}/acting`, { headers: { "x-purr-identity": header } });
  const keyed = await acting(builtIdentityKey("github.com", userId));
  assert.equal(keyed.status, 200, await keyed.clone().text());
  assert.equal((await bodyOf(keyed)).identityKey, builtIdentityKey("github.com", userId));

  const bare = await acting(userId);
  assert.equal(bare.status, 400, "a bare user id is not a key");

  const other = await acting(builtIdentityKey("ghe.example", userId));
  assert.equal(other.status, 400);
  assert.match(String((await bodyOf(other)).error), /ghe\.example/);
});

/** A GHE host of `length` characters with a port: labels of at most 63 characters. */
const longHost = (length: number): string => {
  const port = ":8443";
  const labels: string[] = [];
  let room = length - port.length;
  while (room > 0) {
    // Never leave one character: a label after it would need a dot and at least one more.
    const size = Math.min(63, room === 64 ? 62 : room);
    labels.push("g".repeat(size));
    room -= size + 1;
  }
  return `${labels.join(".")}${port}`;
};

void test("X-Purr-Identity is read whole up to 256 characters, and refused past them", async (t) => {
  for (const length of [256, 257]) {
    // A host sized so the key of the stored, non-default identity is `length` long: a key read
    // short would name no stored user, and the PR would fall back to the default one.
    const host = longHost(length - "github:".length - 1 - OTHER_ID.length);
    const { gh, pr } = await start(t, `locator-routes-limit-${length}-`, host);
    assert.notEqual(gh.account.storedUserId(), OTHER_ID);
    const key = `github:${host}:${OTHER_ID}`;
    assert.equal(key.length, length);
    const res = await fetch(`${pr}/acting`, { headers: { "x-purr-identity": key } });
    const body = await bodyOf(res);
    if (length === 256) {
      assert.equal(key, builtIdentityKey(host, OTHER_ID), "the key the server builds");
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.identityKey, key, "the key was read whole");
    } else {
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(String(body.error), /256 characters/);
    }
  }
});

void test("X-Purr-Identity names a stored user id that starts like a key by its own key", async (t) => {
  // Each header on a fresh server, so no earlier answer has bound the PR.
  const actingAs = async (header: string) => {
    const { pr } = await start(t, "locator-routes-legacy-id-");
    const res = await fetch(`${pr}/acting`, { headers: { "x-purr-identity": header } });
    const body = await bodyOf(res);
    assert.equal(res.status, 200, JSON.stringify(body));
    return body.identityKey;
  };
  const legacyKey = builtIdentityKey("github.com", LEGACY_ID);
  assert.equal(await actingAs(legacyKey), legacyKey, "its key");
  // The unencoded text is a key naming `U_legacy`, whom nothing stores: the PR falls back.
  assert.notEqual(await actingAs(LEGACY_ID), legacyKey, "read as a key, not the stored id");
  const nobody = builtIdentityKey("github.com", "U_nobody");
  assert.notEqual(await actingAs(nobody), nobody, "an unknown identity falls back");
});

void test("every key a builder answers is accepted by the route that reads it", async () => {
  const hosts = ["github.com", "GitHub.com", "ghe.example:8443", "GHE.Example", "x.y.z:1"];
  const names = ["octo", "Octo", "a.b", "a-b_c", "..", ".x", "-x", "a b", "", "x".repeat(101)];
  const numbers = [-1, 0, 1, 7, 1.5, 999999999, 1000000000, 1234567890, Number.NaN];
  let located = 0;
  for (const host of hosts) {
    for (const owner of names) {
      for (const repo of names) {
        for (const number of numbers) {
          const value = locator(host, { owner, repo, number });
          if (value === undefined) continue;
          located += 1;
          const routed = await parsePrPath(`${prApiPath({ locator: value })}/session`, dispatchOn(host));
          assert.deepEqual(
            routed,
            {
              id: githubChangeId(host, {
                owner: owner.toLowerCase(),
                repo: repo.toLowerCase(),
                number,
              }),
              tail: "session",
            },
            value,
          );
        }
      }
    }
  }
  assert.ok(located > 0);
  const ids = ["U_kgDOA", "12345", "8443:abc", "a%b", "github:github.com:U_1", "\ud800", "", "U 1"];
  let keyed = 0;
  for (const host of hosts) {
    for (const userId of [...ids, "x".repeat(230), "x".repeat(260)]) {
      const value = identityKey(host, userId);
      if (value === undefined) continue;
      keyed += 1;
      assert.ok(isHeaderSafeId(value), value);
      assert.ok(identityFromKey(value), value);
      assert.deepEqual(userIdOfKey(value, host), { userId }, value);
    }
  }
  assert.ok(keyed > 0);
});
