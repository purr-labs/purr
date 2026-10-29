// The GitHub-connectivity classifier and tracker: network-unreachable GitHub
// failures (offline) vs normal API errors (still online), transitions, and
// the reconnect listener the outbox replay hangs off.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyGitHubError,
  isNetworkError,
  isOnline,
  onTransition,
  reportGitHubFailure,
  reportGitHubSuccess,
  resetForTests,
  snapshot,
} from "../src/connectivity.ts";
import { GitHubApiError, GitHubNetworkError } from "../src/githubErrors.ts";

void test("classifyGitHubError marks GitHubNetworkError as network failure", () => {
  const netError = new GitHubNetworkError("network failure connecting to github");
  assert.equal(classifyGitHubError(netError), "network");
  assert.equal(isNetworkError(netError), true);

  const netLikeObj = { name: "GitHubNetworkError", message: "proxyconnect failed" };
  assert.equal(classifyGitHubError(netLikeObj), "network");
  assert.equal(isNetworkError(netLikeObj), true);
});

void test("classifyGitHubError leaves GitHubApiError (GitHub answered) as api failure", () => {
  const apiError = new GitHubApiError("Not Found", {
    status: 404,
    headers: new Headers(),
    body: { message: "Not Found" },
  });
  assert.equal(classifyGitHubError(apiError), "api");
  assert.equal(isNetworkError(apiError), false);
});

void test("classifyGitHubError leaves other errors as api failures", () => {
  assert.equal(classifyGitHubError(new Error("connect: connection refused")), "api");
  assert.equal(classifyGitHubError(new Error("syntax error")), "api");
  assert.equal(classifyGitHubError("not even an Error"), "api");
  assert.equal(classifyGitHubError(null), "api");
});

void test("network failures flip offline, any success flips back online", () => {
  resetForTests();
  assert.equal(isOnline(), true);

  // An API failure never flips the state — GitHub answered.
  const apiError = new GitHubApiError("Not Found", {
    status: 404,
    headers: new Headers(),
    body: {},
  });
  assert.equal(reportGitHubFailure(apiError), "api");
  assert.equal(isOnline(), true);

  assert.equal(reportGitHubFailure(new GitHubNetworkError("net")), "network");
  assert.equal(isOnline(), false);
  assert.equal(snapshot().online, false);

  reportGitHubSuccess();
  assert.equal(isOnline(), true);
  assert.equal(snapshot().online, true);
});

void test("since only moves on actual transitions", () => {
  resetForTests();
  const initial = snapshot().since;
  reportGitHubSuccess(); // online → online: no transition
  assert.equal(snapshot().since, initial);
  reportGitHubFailure(new GitHubNetworkError("net 1"));
  const offlineSince = snapshot().since;
  reportGitHubFailure(new GitHubNetworkError("net 2")); // offline → offline: no transition
  assert.equal(snapshot().since, offlineSince);
});

void test("onTransition fires once per edge, with the new state", () => {
  resetForTests();
  const seen: boolean[] = [];
  const unsubscribe = onTransition((online) => seen.push(online));

  reportGitHubFailure(new GitHubNetworkError("net 1"));
  reportGitHubFailure(new GitHubNetworkError("net 2")); // still offline — no second event
  reportGitHubSuccess();
  reportGitHubSuccess(); // still online — no second event
  assert.deepEqual(seen, [false, true]);

  unsubscribe();
  reportGitHubFailure(new GitHubNetworkError("net 3"));
  assert.deepEqual(seen, [false, true]);
  resetForTests();
});
