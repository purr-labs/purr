import { test } from "node:test";
import assert from "node:assert/strict";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { ghIdentity } from "./helpers/accountFakes.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { initRepo, commitFile, startPrServer } from "./helpers/prServer.ts";
import { builtIdentityKey } from "./helpers/builtKeys.ts";
import { serverSources } from "./helpers/serverSources.ts";

void test("mutation admission: switch source to B, advance TTL, POST reaction with A revision -> 409 and zero remote writes", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "mutation-admit-reaction-");
  const base = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });

  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());

  const revA = gh.account.revision();
  const stateA = gh.account.state();
  assert.equal(stateA.kind, "signed-in");

  // Switch source to B (replacing A so single-identity account switch is exercised) and advance past TTL (60s)
  await gh.account.replaceUser("fake-B", { id: "U_B", login: "B" });
  gh.account.advance(60_001);

  let remoteWriteAttempted = false;
  const origAddReaction = gh.github.addReaction;
  gh.github.addReaction = async (...args) => {
    remoteWriteAttempted = true;
    return origAddReaction(...args);
  };
  gh.respondWhen(
    "addReaction",
    JSON.stringify({ data: { addReaction: { reaction: { content: "THUMBS_UP" } } } }),
  );

  // Send mutation carrying A's revision
  const res = await fetch(`${s.pr}/review/reactions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": revA,
    },
    body: JSON.stringify({ subjectId: "S", content: "THUMBS_UP" }),
  });

  assert.equal(res.status, 409);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body["code"], "account-changed");
  assert.equal(remoteWriteAttempted, false, "must not attempt remote write under new account");
  const reactionRequests = gh
    .requests()
    .filter(
      (x) =>
        String(x.body).includes("addReaction") || JSON.stringify(x.body).includes("addReaction"),
    );
  assert.equal(reactionRequests.length, 0, "zero remote reaction mutations dispatched");
});

void test("mutation admission: account switch discovered between read and write steps of review submit throws 409 and does not write as B", async (t) => {
  const gh = fakeGitHub(t);
  const root = initRepo(t, "mutation-admit-submit-");
  const base = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });

  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());

  const revA = gh.account.revision();

  // Gate the read step so we can switch accounts between read and write
  const gate = gh.respondWhenGated(
    "reviews(states:[PENDING]",
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: "PR_smoke1",
            reviews: { nodes: [{ id: "PRR_1", body: "" }] },
          },
        },
      },
    }),
  );

  gh.respondWhen(
    "submitPullRequestReview",
    JSON.stringify({
      data: {
        submitPullRequestReview: {
          pullRequestReview: {
            state: "COMMENTED",
            url: "https://github.com/octo/smoke/pull/1#review",
          },
        },
      },
    }),
  );

  const submitPromise = fetch(`${s.pr}/review/submit`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": revA,
    },
    body: JSON.stringify({ event: "COMMENT", body: "Review text" }),
  });

  await gate.reached();

  // Switch account to B and discover the switch via lease (e.g. background poll or concurrent request)
  await gh.account.switchUser("fake-B", { id: "U_B", login: "B" });
  gh.account.advance(60_001);
  await gh.account.lease();

  gate.release();

  const res = await submitPromise;
  assert.equal(res.status, 409);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body["code"], "account-changed");

  const submitRequests = gh
    .requests()
    .filter(
      (x) =>
        String(x.body).includes("submitPullRequestReview") ||
        JSON.stringify(x.body).includes("submitPullRequestReview"),
    );
  assert.equal(submitRequests.length, 0, "no submit mutation dispatched as B");
});

void test("mutation admission: an unconfirmed identity's mutation is refused 409 account-unconfirmed before any request, and goes through after confirm", async (t) => {
  const gh = fakeGitHub(t, {
    settings: createInMemorySettingsStore({
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat", { confirmed: false })],
    }),
  });
  const root = initRepo(t, "mutation-admit-unconfirmed-");
  const base = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());
  gh.respondWhen(
    "addReaction",
    JSON.stringify({ data: { addReaction: { reaction: { content: "THUMBS_UP" } } } }),
  );
  const react = () =>
    fetch(`${s.pr}/review/reactions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({ subjectId: "S", content: "THUMBS_UP" }),
    });
  const reactions = () =>
    gh.requests().filter((x) => JSON.stringify(x.body ?? "").includes("addReaction"));

  const before = gh.requests().length;
  const refused = await react();
  assert.equal(refused.status, 409);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  assert.equal(((await refused.json()) as Record<string, unknown>)["code"], "account-unconfirmed");
  assert.equal(gh.requests().length, before, "refused before the lease sends anything");

  const confirmed = await fetch(`${new URL(s.pr).origin}/api/hosts/github.com/auth/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ identityKey: builtIdentityKey("github.com", "U_octocat") }),
  });
  assert.equal(confirmed.status, 200, await confirmed.text());

  const res = await react();
  assert.equal(res.status, 200, await res.text());
  assert.equal(reactions().length, 1);
});

void test("default-bound responses keep the default revision", async (t) => {
  const gh = fakeGitHub(t, { others: [{ login: "hubot", userId: "U_hubot" }] });
  const root = initRepo(t, "mutation-admit-default-stamp-");
  const base = commitFile(root, "a", "a", "base");
  const head = commitFile(root, "a", "b", "head");
  const s = await startPrServer(t, {
    repoDir: root,
    baseOid: base.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
  });
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200, await opened.text());
  assert.equal(opened.headers.get("x-purr-account"), gh.account.revision());

  // Confirm the default identity for this multi-identity tab before posting a GitHub mutation.
  const confirmed = await fetch(`${s.pr}/acting`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      identityKey: builtIdentityKey("github.com", gh.account.storedUserId()!),
    }),
  });
  assert.equal(confirmed.status, 200, await confirmed.text());

  gh.respondWhen(
    "addReaction",
    JSON.stringify({ data: { addReaction: { reaction: { content: "THUMBS_UP" } } } }),
  );
  const res = await fetch(`${s.pr}/review/reactions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({ subjectId: "S", content: "THUMBS_UP" }),
  });
  assert.equal(res.status, 200, await res.text());
  assert.equal(res.headers.get("x-purr-account"), gh.account.revision());
  const reactions = gh
    .requests()
    .filter((x) => JSON.stringify(x.body ?? "").includes("addReaction"));
  assert.deepEqual(
    reactions.map((x) => x.login),
    ["octocat"],
    "the default identity posted it",
  );

  // A refused write is stamped as the default too.
  const refused = await fetch(`${s.pr}/review/reactions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": "stale.1" },
    body: JSON.stringify({ subjectId: "S", content: "THUMBS_UP" }),
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.headers.get("x-purr-account"), gh.account.revision());
});

void test("source-scan discipline: mutation handlers do not reference unadmittedRootGithub", () => {
  const [server, engine, ...moved] = serverSources();
  assert.equal(server?.file, "server.ts");
  assert.equal(engine?.file, "engine.ts");
  const engineTs = engine.source;

  // Verify that options.github was renamed to unadmittedRootGithub
  assert.ok(
    engineTs.includes("github: unadmittedRootGithub"),
    "engine.ts must name root client unadmittedRootGithub",
  );

  // The change routes' handler tables: GitHub's in `engine.ts`, a local change's and the neutral
  // ones in files of their own. A route both GitHub and a local change serve is in each one's.
  const prRoutesStart = engineTs.indexOf("const githubHandlers: GitHubHandlers = {");
  assert.ok(prRoutesStart !== -1, "the change route handler tables must exist");
  const prRoutesEnd = engineTs.indexOf(
    "const hostRoutes: Readonly<Record<HostRouteKey, RouteHandler>> = {",
    prRoutesStart,
  );
  assert.ok(prRoutesEnd !== -1, "routes table must exist");
  const prRoutesCode = [
    server.source,
    engineTs.slice(prRoutesStart, prRoutesEnd),
    // `changeRoutes.ts` names every route, and handles none.
    ...moved.filter(({ file }) => file !== "changeRoutes.ts").map(({ source }) => source),
  ].join("\n");

  // Extract MUTATION_ROUTES handlers from prRoutesCode
  // None of the mutation route bodies may contain unadmittedRootGithub
  const mutationRouteKeys = [
    "POST review/comments",
    "PATCH review/comments",
    "DELETE review/comments",
    "POST review/replies",
    "POST review/resolve",
    "POST review/unresolve",
    "POST review/reactions",
    "POST review/body",
    "POST review/submit",
    "DELETE review",
    "POST review/conversation",
    "PATCH review/conversation",
    "DELETE review/conversation",
    "PATCH review/reviews",
    "POST outbox/adopt",
    "POST outbox/discard",
    "PATCH review/description",
    "POST merge",
    "POST merge/delete-branch",
    "POST merge/enable-auto",
    "POST merge/disable-auto",
    "POST merge/dequeue",
    "POST review/reviewers/request",
    "POST review/reviewers",
    "DELETE review/reviewers",
    "POST review/assignees",
    "DELETE review/assignees",
  ];

  for (const key of mutationRouteKeys) {
    let keyIdx = prRoutesCode.indexOf(`"${key}":`);
    assert.ok(keyIdx !== -1, `mutation route ${key} must exist in the handler tables`);
    while (keyIdx !== -1) {
      const nextKeyIdx = prRoutesCode.indexOf('":', keyIdx + key.length + 3);
      const handlerBody = prRoutesCode.slice(keyIdx, nextKeyIdx !== -1 ? nextKeyIdx : undefined);
      assert.ok(
        !handlerBody.includes("unadmittedRootGithub"),
        `mutation route ${key} must not reference unadmittedRootGithub`,
      );
      keyIdx = prRoutesCode.indexOf(`"${key}":`, keyIdx + 1);
    }
  }
});
