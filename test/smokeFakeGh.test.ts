// Tests for the smoke harness fake GitHub fetch (.smoke/fakeGitHubFetch.ts).
// F0 fixture extension: PersonPicker candidate users and Hovercard profiles.

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { createFakeFetch } from "../.smoke/fakeGitHubFetch.ts";
import { PR_ROUTING_QUERY, REPO_PERMISSION_QUERY } from "../src/prQueries.ts";
import { tmpDir } from "./helpers/tmp.ts";

const isRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === "object" && val !== null && !Array.isArray(val);

void test("smoke fake fetch: PR query defaults title, assignees, and reviewRequests", async (t) => {
  const dir = tmpDir(t, "smoke-fake-fetch-");
  const fakeFetch = createFakeFetch(dir);
  const res = await fakeFetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: "Bearer smoke_token_octocat" },
    body: JSON.stringify({
      query: "query PurrPullRequest { repository { pullRequest { title } } }",
    }),
  });
  assert.equal(res.status, 200);
  const payload: unknown = await res.json();
  assert.ok(isRecord(payload));
  const data = isRecord(payload["data"]) ? payload["data"] : {};
  const repo = isRecord(data["repository"]) ? data["repository"] : {};
  const pr = isRecord(repo["pullRequest"]) ? repo["pullRequest"] : {};

  assert.equal(pr["title"], "Teach the widget to purr");
  const assignees = isRecord(pr["assignees"]) ? pr["assignees"] : {};
  assert.deepEqual(assignees["nodes"], []);
  const reviewRequests = isRecord(pr["reviewRequests"]) ? pr["reviewRequests"] : {};
  assert.deepEqual(reviewRequests["nodes"], []);
});

void test("smoke fake fetch: PR query respects state.json overrides for title, assignees, and reviewRequests", async (t) => {
  const dir = tmpDir(t, "smoke-fake-fetch-");
  const statePath = join(dir, "state.json");
  writeFileSync(
    statePath,
    JSON.stringify({
      headOid: "1111222233334444555566667777888899990000",
      title:
        "An overflowing custom title for smoke testing that exceeds 100 characters in total length",
      assignees: [{ login: "mona" }],
      reviewRequests: [{ login: "hubot" }],
    }),
  );
  const fakeFetch = createFakeFetch(dir);

  // Full pr view
  const fullRes = await fakeFetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: "Bearer smoke_token_octocat" },
    body: JSON.stringify({
      query: "query PurrPullRequest { repository { pullRequest { title } } }",
    }),
  });
  assert.equal(fullRes.status, 200);
  const fullPayload: unknown = await fullRes.json();
  assert.ok(isRecord(fullPayload));
  const fullData = isRecord(fullPayload["data"]) ? fullPayload["data"] : {};
  const fullRepo = isRecord(fullData["repository"]) ? fullData["repository"] : {};
  const fullPr = isRecord(fullRepo["pullRequest"]) ? fullRepo["pullRequest"] : {};

  assert.equal(
    fullPr["title"],
    "An overflowing custom title for smoke testing that exceeds 100 characters in total length",
  );
  const fullAssignees = isRecord(fullPr["assignees"]) ? fullPr["assignees"] : {};
  assert.deepEqual(fullAssignees["nodes"], [{ id: "U_mona", login: "mona", name: "" }]);
  const fullReviewRequests = isRecord(fullPr["reviewRequests"]) ? fullPr["reviewRequests"] : {};
  assert.deepEqual(fullReviewRequests["nodes"], [
    { requestedReviewer: { __typename: "User", login: "hubot", name: "" } },
  ]);
  assert.equal(fullPr["headRefOid"], "1111222233334444555566667777888899990000");

  // Status poll
  const statusRes = await fakeFetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: "Bearer smoke_token_octocat" },
    body: JSON.stringify({
      query: "query PurrPullRequestStatus { repository { pullRequest { headRefOid } } }",
    }),
  });
  assert.equal(statusRes.status, 200);
  const statusPayload: unknown = await statusRes.json();
  assert.ok(isRecord(statusPayload));
  const statusData = isRecord(statusPayload["data"]) ? statusPayload["data"] : {};
  const statusRepo = isRecord(statusData["repository"]) ? statusData["repository"] : {};
  const statusPr = isRecord(statusRepo["pullRequest"]) ? statusRepo["pullRequest"] : {};

  const statusAssignees = isRecord(statusPr["assignees"]) ? statusPr["assignees"] : {};
  assert.deepEqual(statusAssignees["nodes"], [{ id: "U_mona", login: "mona", name: "" }]);
  const statusReviewRequests = isRecord(statusPr["reviewRequests"])
    ? statusPr["reviewRequests"]
    : {};
  assert.deepEqual(statusReviewRequests["nodes"], [
    { requestedReviewer: { __typename: "User", login: "hubot", name: "" } },
  ]);
});

void test("smoke fake fetch: mentionableUsers returns 4 fixed candidates for PersonPicker", async (t) => {
  const dir = tmpDir(t, "smoke-fake-fetch-");
  const fakeFetch = createFakeFetch(dir);
  const query =
    "query($owner:String!,$name:String!,$q:String){repository(owner:$owner,name:$name){mentionableUsers(first:100,query:$q){nodes{login name avatarUrl}}}}";
  const res = await fakeFetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: "Bearer smoke_token_octocat" },
    body: JSON.stringify({ query }),
  });
  assert.equal(res.status, 200);
  const payload: unknown = await res.json();
  assert.ok(isRecord(payload));
  const data = isRecord(payload["data"]) ? payload["data"] : {};
  const repo = isRecord(data["repository"]) ? data["repository"] : {};
  const mentionable = isRecord(repo["mentionableUsers"]) ? repo["mentionableUsers"] : {};
  const nodes = Array.isArray(mentionable["nodes"]) ? mentionable["nodes"] : [];
  const logins = nodes.map((node) =>
    isRecord(node) && typeof node["login"] === "string" ? node["login"] : "",
  );
  assert.equal(logins.length, 4);
  assert.ok(logins.includes("mona"));
  assert.ok(logins.includes("hubot"));
  assert.ok(logins.includes("octocat"));
  assert.ok(logins.includes("heidi"));
});

void test("smoke fake fetch: user(login:) returns hovercard profile for known logins and null otherwise", async (t) => {
  const dir = tmpDir(t, "smoke-fake-fetch-");
  const fakeFetch = createFakeFetch(dir);
  const query =
    "query($login:String!){user(login:$login){login name bio company location avatarUrl}}";

  // Known login: octocat
  const octoRes = await fakeFetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: "Bearer smoke_token_octocat" },
    body: JSON.stringify({ query, variables: { login: "octocat" } }),
  });
  assert.equal(octoRes.status, 200);
  const octoPayload: unknown = await octoRes.json();
  assert.ok(isRecord(octoPayload));
  const octoData = isRecord(octoPayload["data"]) ? octoPayload["data"] : {};
  const octoUser = isRecord(octoData["user"]) ? octoData["user"] : {};
  assert.equal(octoUser["login"], "octocat");
  assert.equal(octoUser["name"], "The Octocat");

  // Known login: mona
  const monaRes = await fakeFetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: "Bearer smoke_token_octocat" },
    body: JSON.stringify({ query, variables: { login: "mona" } }),
  });
  assert.equal(monaRes.status, 200);
  const monaPayload: unknown = await monaRes.json();
  assert.ok(isRecord(monaPayload));
  const monaData = isRecord(monaPayload["data"]) ? monaPayload["data"] : {};
  const monaUser = isRecord(monaData["user"]) ? monaData["user"] : {};
  assert.equal(monaUser["login"], "mona");

  // Unknown login: returns user: null
  const unknownRes = await fakeFetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: "Bearer smoke_token_octocat" },
    body: JSON.stringify({ query, variables: { login: "nonexistent_user" } }),
  });
  assert.equal(unknownRes.status, 200);
  const unknownPayload: unknown = await unknownRes.json();
  assert.ok(isRecord(unknownPayload));
  const unknownData = isRecord(unknownPayload["data"]) ? unknownPayload["data"] : {};
  assert.equal(unknownData["user"], null);
});

void test("smoke fake fetch: rejects non-GitHub destination and unauthorized token with 599", async (t) => {
  const dir = tmpDir(t, "smoke-fake-fetch-");
  const fakeFetch = createFakeFetch(dir);

  const badOrigin = await fakeFetch("https://evil.com/graphql", {
    method: "POST",
    headers: { authorization: "Bearer smoke_token_octocat" },
    body: "{}",
  });
  assert.equal(badOrigin.status, 599);

  const badToken = await fakeFetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: "Bearer bad_token" },
    body: "{}",
  });
  assert.equal(badToken.status, 599);
});

void test("smoke fake fetch: routing reads answer octocat requested and READ; a hidden PR is no such PR", async (t) => {
  const dir = tmpDir(t, "smoke-fake-fetch-");
  writeFileSync(join(dir, "state.json"), JSON.stringify({ hiddenFrom: ["octocat"], hiddenPr: 77 }));
  const fakeFetch = createFakeFetch(dir);
  const ask = async (query: string, variables: Record<string, unknown>): Promise<unknown> => {
    const res = await fakeFetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { authorization: "Bearer smoke_token_octocat" },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  const routing = await ask(PR_ROUTING_QUERY, { owner: "octo", repo: "smoke", number: 42 });
  assert.ok(isRecord(routing) && isRecord(routing["data"]));
  const repo = routing["data"]["repository"];
  assert.ok(isRecord(repo) && isRecord(repo["pullRequest"]));
  assert.equal(repo["viewerPermission"], "READ");
  assert.deepEqual(repo["pullRequest"]["reviewRequests"], {
    nodes: [{ requestedReviewer: { __typename: "User", login: "octocat" } }],
  });

  assert.deepEqual(await ask(REPO_PERMISSION_QUERY, { owner: "octo", repo: "smoke" }), {
    data: { repository: { viewerPermission: "READ" } },
  });

  const hidden = await ask(PR_ROUTING_QUERY, { owner: "octo", repo: "smoke", number: 77 });
  assert.ok(isRecord(hidden) && isRecord(hidden["data"]));
  assert.deepEqual(hidden["data"]["repository"], { pullRequest: null });
  assert.ok(Array.isArray(hidden["errors"]));
  assert.deepEqual(
    hidden["errors"].map((e: unknown) => isRecord(e) && e["path"]),
    [["repository", "pullRequest"]],
  );
});

void test("smoke fake fetch: lists, searches and the identity read answer each PR's own base", async (t) => {
  const dir = tmpDir(t, "smoke-fake-fetch-");
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      identityBatch: true,
      prs: { 42: { baseRefName: "release" } },
      extraPrs: { 101: { baseRefName: "nested" }, 102: {} },
    }),
  );
  const fakeFetch = createFakeFetch(dir);
  const basesIn = async (query: string, variables: Record<string, unknown> = {}) => {
    const res = await fakeFetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { authorization: "Bearer smoke_token_octocat" },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    return [...(await res.text()).matchAll(/"baseRefName":"([^"]*)"/g)].map(([, base]) => base);
  };

  assert.deepEqual(await basesIn("query PurrPullRequestList { repository { id } }"), ["release"]);
  assert.deepEqual(
    await basesIn("query($q: String!) { search(query: $q, type:ISSUE, first: 50) { nodes } }", {
      q: "repo:octo/smoke is:pr",
    }),
    ["release", "nested", "main"],
  );
  const aliases = [42, 101, 102].map(
    (number, i) =>
      `p${i}: repository(owner:"octo",name:"smoke"){ pullRequest(number:${number}) { title } }`,
  );
  assert.deepEqual(await basesIn(`query { ${aliases.join(" ")} }`), ["release", "nested", "main"]);
});
