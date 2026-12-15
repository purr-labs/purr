import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { prApiPath, type AuthPayload, type BootPayload } from "@purr/api-types";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { startServer } from "../src/server.ts";
import { createGitHub } from "../src/github.ts";
import { createDisposerScope } from "../src/cache.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { startPrServer, initRepo, commitFile } from "./helpers/prServer.ts";
import { builtLocator } from "./helpers/builtKeys.ts";

/** An identity's key on github.com, as the wire names it. */
const key = (userId: string): string => `github:github.com:${userId}`;

const startTestServer = async (fake: FakeGitHub) => {
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: fake.github,
    connectivity: fake.connectivity,
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return { server, base: `http://127.0.0.1:${address.port}` };
};

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("server sets X-Purr-Account on a GET", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const res = await fetch(`${base}/api/boot`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());
});

void test("GET /api/auth returns account revision and status payload", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const res = await fetch(`${base}/api/auth`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.revision, gh.account.revision());
  assert.equal(body.state, "signed-in");
  assert.equal(body.reason, null);
  assert.equal(body.source, "gh");
  assert.equal(body.host, "github.com");
  assert.equal(body.login, "octocat");
  assert.equal(body.credentialStorage, null);
});

void test("a switch discovered during boot's awaits yields body revision === header revision", async (t) => {
  const gh = fakeGitHub(t);
  const revA = gh.account.revision();

  const origViewerLogin = gh.github.getViewerLogin.bind(gh.github);
  gh.github.getViewerLogin = async () => {
    await gh.account.switchUser("token_user2", { id: "U_user2", login: "user2" });
    gh.account.advance(65_000);
    return origViewerLogin();
  };

  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const res = await fetch(`${base}/api/boot`);
  assert.equal(res.status, 200);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  const headerRev = res.headers.get("x-purr-account");
  const revB = gh.account.revision();

  assert.notEqual(revB, revA);
  assert.equal(body.revision, revB);
  assert.equal(headerRev, revB);
  assert.equal(body.revision, headerRev);
});

void test("stale header on a Set-gated route (POST .../review/comments) answers 409 account-changed", async (t) => {
  const repoDir = initRepo(t, "purr-auth-stale-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  const { server, answerOpen, pr } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  const res = await fetch(`${pr}/review/comments`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": "stale-revision-123.0",
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      side: "RIGHT",
      body: "comment text",
    }),
  });

  assert.equal(res.status, 409);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as { code?: string };
  assert.equal(body.code, "account-changed");
});

void test("missing header on a Set-gated route (POST .../review/comments) answers 400 account-revision-required", async (t) => {
  const repoDir = initRepo(t, "purr-auth-missing-");
  const { oid: baseOid } = commitFile(repoDir, "file.txt", "line1\n", "initial");
  const { oid: headOid } = commitFile(repoDir, "file.txt", "line1\nline2\n", "edit");
  const commits = [{ oid: headOid, headline: "edit" }];
  const gh = fakeGitHub(t);

  const { server, answerOpen, pr } = await startPrServer(t, {
    repoDir,
    baseOid,
    headOid,
    commits,
    gh,
  });
  t.after(() => void server.close());
  answerOpen();

  const res = await fetch(`${pr}/review/comments`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      path: "file.txt",
      line: 2,
      side: "RIGHT",
      body: "comment text",
    }),
  });

  assert.equal(res.status, 400);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as { code?: string };
  assert.equal(body.code, "account-revision-required");
});

void test("server sets X-Purr-Account on a 404 response", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const res = await fetch(`${base}/api/nonexistent-route-404`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());
});

void test("server sets X-Purr-Account on a 500 response", async (t) => {
  const gh = fakeGitHub(t);
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    openFn: () => {
      throw new Error("simulated 500 error in openFn");
    },
  });
  t.after(() => void server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const res = await fetch(
    `http://127.0.0.1:${addr.port}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "smoke", number: 1 }) })}/session`,
  );
  assert.equal(res.status, 500);
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());
});

void test("server sets X-Purr-Account on /api/events SSE response", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const controller = new AbortController();
  const res = await fetch(`${base}/api/events`, { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());
  controller.abort();
});

void test("viewerLogin: an ok answer under account A is not served under B", async (t) => {
  const gh = fakeGitHub(t);
  let viewerCalls = 0;
  gh.github.getViewerLogin = async () => {
    viewerCalls++;
    return `user-${viewerCalls}`;
  };

  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const res1 = await fetch(`${base}/api/boot`);
  const body1 = await json<{ viewer?: string | null }>(res1);
  assert.equal(body1.viewer, "user-1");
  assert.equal(viewerCalls, 1);

  // Cached under same account
  const resCached = await fetch(`${base}/api/boot`);
  const bodyCached = await json<{ viewer?: string | null }>(resCached);
  assert.equal(bodyCached.viewer, "user-1");
  assert.equal(viewerCalls, 1);

  // Switch to Bob
  await gh.account.switchUser("token_bob", { id: "U_bob", login: "bob" });
  gh.account.advance(60_000);
  await gh.account.lease();

  const res2 = await fetch(`${base}/api/boot`);
  const body2 = await json<{ viewer?: string | null }>(res2);
  assert.equal(body2.viewer, "user-2", "must re-fetch viewer login after account change");
  assert.equal(viewerCalls, 2);
});

void test("viewerLogin: a signed-out answer is not served after sign-in", async (t) => {
  const gh = fakeGitHub(t);
  let viewerCalls = 0;
  gh.github.getViewerLogin = async () => {
    viewerCalls++;
    if (!gh.account.state() || gh.account.state().kind !== "signed-in") {
      return null;
    }
    return "octocat";
  };

  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  await gh.account.signOut();
  const res1 = await fetch(`${base}/api/boot`);
  const body1 = await json<{ viewer?: string | null }>(res1);
  assert.equal(body1.viewer, null);

  await gh.account.useGh(null);
  const res2 = await fetch(`${base}/api/boot`);
  const body2 = await json<{ viewer?: string | null }>(res2);
  assert.equal(body2.viewer, "octocat", "signed-out null must not be served after sign-in");
  assert.equal(viewerCalls, 1);
});

void test("viewerLogin: a same-user rotation keeps the cached failure (spec §6: a rotation keeps caches)", async (t) => {
  const gh = fakeGitHub(t);
  let viewerCalls = 0;
  let fail = true;
  gh.github.getViewerLogin = async () => {
    viewerCalls++;
    if (fail) return null;
    return "octocat";
  };

  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const res1 = await fetch(`${base}/api/boot`);
  const body1 = await json<{ viewer?: string | null }>(res1);
  assert.equal(body1.viewer, null);
  assert.equal(viewerCalls, 1);

  // Same-user rotation: new token, same principal
  fail = false;
  gh.account.switchTo("token_gen2", { id: "U_octocat", login: "octocat" });
  gh.account.advance(60_000);
  await gh.account.lease();

  const res2 = await fetch(`${base}/api/boot`);
  const body2 = await json<{ viewer?: string | null }>(res2);
  assert.equal(body2.viewer, null, "the failure's own backoff, not a rotation, ends it");
  assert.equal(viewerCalls, 1);
});

void test("launch resolution across account switch does not install old account's resolved PR", async (t) => {
  const root = initRepo(t, "launch-switch-");
  commitFile(root, "a", "a", "base");
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const origGhRepo = process.env.GH_REPO;
  process.env.GH_REPO = "octo/smoke";
  t.after(() => {
    if (origGhRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = origGhRepo;
  });

  const gh = fakeGitHub(t);
  await gh.account.signOut();

  // Start server unauthenticated with a pending launch target
  const gate = gh.respondWhenGated(
    "PurrCanonicalRepository",
    JSON.stringify({ data: { repository: { nameWithOwner: "octo/smoke" } } }),
  );

  const server = await startServer({
    initial: null,
    launchTarget: "1",
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());

  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  // Sign in as user A to trigger resolution
  await gh.account.useGh(null);
  await gh.account.switchUser("token_A", { id: "U_A", login: "userA" });
  gh.account.advance(60_000);
  await gh.account.lease();

  // Boot request triggers startPendingResolution under user A
  const bootPromiseA = fetch(`http://127.0.0.1:${addr.port}/api/boot`);
  await gate.reached();

  // Switch to user B while resolution is in flight
  await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
  gh.account.advance(60_000);
  await gh.account.lease();

  gate.release();
  await bootPromiseA;

  // Boot request under user B must NOT see user A's resolved PR as initialPr
  const bootResB = await fetch(`http://127.0.0.1:${addr.port}/api/boot`);
  const bodyB = await json<BootPayload>(bootResB);
  assert.equal(bodyB.initialPr, null, "user A's resolution must not install into user B");
});

void test("server close unregisters every cache and controller registered on account, counted by identity", async (t) => {
  const gh = fakeGitHub(t);
  const entries = new Set<object>();
  const originalRegister = gh.account.registerScoped.bind(gh.account);
  gh.account.registerScoped = (entry) => {
    entries.add(entry);
    const unregister = originalRegister(entry);
    return () => {
      entries.delete(entry);
      unregister();
    };
  };

  const scope = createDisposerScope();
  const github = createGitHub({
    account: gh.account,
    connectivity: gh.connectivity,
    http: gh.http,
    scope,
  });

  assert.equal(
    entries.size,
    0,
    "root GitHub registers no account-scoped caches: repositoryIds and cachedRepo are shared caches, which register no reset (spec §5.1, AGENTS.md §2.6)",
  );

  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github,
    connectivity: gh.connectivity,
  });

  assert.ok(entries.size >= 5, `expected multiple registered entries, got ${entries.size}`);

  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });

  assert.equal(
    entries.size,
    0,
    "all entries registered while serving must be unregistered on server close",
  );
});

/** octocat (active) and B, both gh identities; gh holds a token for each. */
const twoIdentities = (t: TestContext, octocatConfirmed = true) => {
  const gh = fakeGitHub(t, {
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat", { confirmed: octocatConfirmed }), ghIdentity("B")],
    }),
  });
  gh.account.switchTo("token_B", { id: "U_B", login: "B" });
  return gh;
};

const postAuth = (base: string, route: string, revision: string, body: unknown) =>
  fetch(`${base}/api/auth/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": revision },
    body: JSON.stringify(body),
  });

void test("identities: list, activate and remove round trip", async (t) => {
  const gh = twoIdentities(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const listed = await json<AuthPayload>(await fetch(`${base}/api/auth`));
  assert.deepEqual(listed.identities, [
    {
      identityKey: key("U_octocat"),
      login: "octocat",
      source: "gh",
      status: "active",
      confirmed: true,
      color: "purple",
      label: null,
    },
    {
      identityKey: key("U_B"),
      login: "B",
      source: "gh",
      status: "available",
      confirmed: true,
      color: "purple",
      label: null,
    },
  ]);
  assert.equal(listed.confirmed, true);

  const activatedRes = await postAuth(base, "identities/activate", listed.revision, {
    identityKey: key("U_B"),
  });
  assert.equal(activatedRes.status, 200);
  const activated = await json<AuthPayload>(activatedRes);
  assert.equal(activated.login, "B");
  assert.equal(activatedRes.headers.get("x-purr-account"), activated.revision);
  assert.notEqual(activated.revision, listed.revision);
  assert.deepEqual(
    activated.identities.map((i) => [i.login, i.status]),
    [
      ["octocat", "available"],
      ["B", "active"],
    ],
  );

  const stale = await postAuth(base, "identities/remove", listed.revision, {
    identityKey: key("U_octocat"),
  });
  assert.equal(stale.status, 409);
  assert.equal((await json<{ code?: string }>(stale)).code, "account-changed");
  assert.equal(gh.account.identities().length, 2, "a stale request removes nothing");

  const removedRes = await postAuth(base, "identities/remove", activated.revision, {
    identityKey: key("U_octocat"),
  });
  assert.equal(removedRes.status, 200);
  const removed = await json<AuthPayload>(removedRes);
  assert.equal(removed.login, "B");
  assert.deepEqual(
    removed.identities.map((i) => [i.login, i.status]),
    [["B", "active"]],
  );
  assert.deepEqual(
    gh.account.identities().map((i) => i.userId),
    ["U_B"],
  );
});

void test("POST /api/auth/confirm confirms a stored identity and refuses an unknown one with 409", async (t) => {
  const gh = twoIdentities(t, false);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const before = await json<AuthPayload>(await fetch(`${base}/api/auth`));
  assert.equal(before.confirmed, false);
  assert.equal(before.identities[0]?.confirmed, false);

  const unknown = await postAuth(base, "confirm", before.revision, { identityKey: key("U_ghost") });
  assert.equal(unknown.status, 409);
  assert.equal((await json<{ code?: string }>(unknown)).code, "account-changed");
  assert.equal(gh.account.confirmed(), false);

  // Another stored identity is confirmed for its own tabs; the active one stays unconfirmed.
  const other = await postAuth(base, "confirm", before.revision, { identityKey: key("U_B") });
  assert.equal(other.status, 200);
  assert.equal((await json<AuthPayload>(other)).revision, before.revision);
  assert.equal(gh.account.confirmed(), false);

  const res = await postAuth(base, "confirm", before.revision, { identityKey: key("U_octocat") });
  assert.equal(res.status, 200);
  const after = await json<AuthPayload>(res);
  assert.equal(after.confirmed, true);
  assert.equal(after.identities[0]?.confirmed, true);
  assert.equal(after.revision, before.revision, "confirming starts no new generation");
});

void test("GET /api/auth reports confirmed while signed out, even with an unconfirmed identity listed active", async (t) => {
  const gh = fakeGitHub(t, {
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat"), ghIdentity("B", { confirmed: false })],
    }),
  });
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());
  // B is next, but gh has no sign-in for it: B stays listed active and needs sign-in.
  await gh.account.removeIdentity("U_octocat");
  assert.equal(gh.account.confirmed(), false);
  const body = await json<AuthPayload>(await fetch(`${base}/api/auth`));
  assert.equal(body.state, "signed-out");
  assert.equal(body.confirmed, true);
  assert.deepEqual(
    body.identities.map((i) => [i.login, i.status]),
    [["B", "needs-sign-in"]],
  );
});

void test("POST /api/auth/identities/profile updates label and color without bumping revision and preserves color after removal", async (t) => {
  const gh = fakeGitHub(t, { others: [{ login: "B", userId: "U_B" }] });
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());

  const before = await json<AuthPayload>(await fetch(`${base}/api/auth`));
  assert.deepEqual(
    before.identities.map((i) => [i.identityKey, i.color, i.label]),
    [
      [key("U_octocat"), "purple", null],
      [key("U_B"), "teal", null],
    ],
  );

  // Stale revision is rejected with 409.
  const stale = await postAuth(base, "identities/profile", "stale.rev", {
    identityKey: key("U_B"),
    label: "Work",
    color: "amber",
  });
  assert.equal(stale.status, 409);

  // Invalid color or too-long label is rejected with 400.
  const badColor = await postAuth(base, "identities/profile", before.revision, {
    identityKey: key("U_B"),
    color: "neon-green",
  });
  assert.equal(badColor.status, 400);

  const badLabel = await postAuth(base, "identities/profile", before.revision, {
    identityKey: key("U_B"),
    label: "x".repeat(25),
  });
  assert.equal(badLabel.status, 400);

  // Valid update persists label and color without changing account revision.
  const updatedRes = await postAuth(base, "identities/profile", before.revision, {
    identityKey: key("U_B"),
    label: "  Work  ",
    color: "amber",
  });
  assert.equal(updatedRes.status, 200);
  const updated = await json<AuthPayload>(updatedRes);
  assert.equal(updated.revision, before.revision, "profile update does not bump generation");
  assert.deepEqual(
    updated.identities.map((i) => [i.identityKey, i.color, i.label]),
    [
      [key("U_octocat"), "purple", null],
      [key("U_B"), "amber", "Work"],
    ],
  );

  // Removing the first identity keeps U_B's configured color and label stable.
  const removedRes = await postAuth(base, "identities/remove", updated.revision, {
    identityKey: key("U_octocat"),
  });
  assert.equal(removedRes.status, 200);
  const afterRemove = await json<AuthPayload>(removedRes);
  assert.deepEqual(
    afterRemove.identities.map((i) => [i.identityKey, i.color, i.label]),
    [[key("U_B"), "amber", "Work"]],
  );
});

void test("GET /api/auth reports the configured host even when the signed-in principal names another", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());
  assert.equal((await json<AuthPayload>(await fetch(`${base}/api/auth`))).state, "signed-in");

  // A saved principal from another host (a stale fingerprint-cache entry): the
  // client builds avatar URLs from `host`, so it must stay the configured one.
  const configured = gh.account.host();
  gh.account.host = () => ({ ...configured, host: "ghe.example", web: "https://ghe.example" });
  const state = gh.account.state();
  assert.equal(state.kind, "signed-in");
  if (state.kind !== "signed-in") return;
  gh.account.state = () => ({ ...state, principal: { ...state.principal, host: "github.com" } });

  const body = await json<AuthPayload>(await fetch(`${base}/api/auth`));
  assert.equal(body.state, "signed-in");
  assert.equal(body.host, "ghe.example");
  assert.equal(body.webOrigin, "https://ghe.example");
});

void test("every auth state carries the canonical web origin beside the host as spelled", async (t) => {
  const gh = fakeGitHub(t);
  const { server, base } = await startTestServer(gh);
  t.after(() => void server.close());
  assert.equal((await json<AuthPayload>(await fetch(`${base}/api/auth`))).state, "signed-in");

  // The host keeps its spelling (storage and the keychain key on it); the origin drops `:443`.
  const configured = gh.account.host();
  gh.account.host = () => ({
    ...configured,
    host: "ghe.example:443",
    web: "https://GHE.example:443",
  });
  const signedIn = gh.account.state();
  const states = [
    signedIn,
    { kind: "unverified" as const, source: "gh" as const },
    { kind: "signed-out" as const, reason: "user" as const },
  ];
  for (const state of states) {
    gh.account.state = () => state;
    for (const route of ["auth", "boot"]) {
      const body = await json<Partial<AuthPayload>>(await fetch(`${base}/api/${route}`));
      assert.equal(body.state, state.kind, `${route} ${state.kind}`);
      assert.equal(body.host, "ghe.example:443", `${route} ${state.kind}`);
      assert.equal(body.webOrigin, "https://ghe.example", `${route} ${state.kind}`);
    }
  }
});
