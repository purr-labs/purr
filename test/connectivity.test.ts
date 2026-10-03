// The GitHub-connectivity classifier and tracker: network-unreachable gh
// failures (offline) vs normal API errors (still online), transitions, and
// the reconnect listener the outbox replay hangs off.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyGhError,
  isNetworkError,
  isNetworkErrorText,
  isOnline,
  onTransition,
  reportGhFailure,
  reportGhSuccess,
  resetForTests,
  snapshot,
} from "../src/connectivity.ts";

/** An `execFile`-shaped failure: an Error carrying the child's stderr. */
const ghError = (stderr: string, message = "Command failed: gh"): Error =>
  Object.assign(new Error(message), { stderr });

// Real stderr captured from `gh` runs against a dead network (see the
// pattern-list comment in src/connectivity.ts).
const NETWORK_FIXTURES = [
  'Post "https://api.github.com/graphql": proxyconnect tcp: dial tcp 127.0.0.1:1: connect: connection refused',
  "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com",
  "dial tcp: lookup api.github.com: no such host",
  'Post "https://api.github.com/graphql": context deadline exceeded (Client.Timeout exceeded while awaiting headers)',
  "net/http: TLS handshake timeout",
  "read tcp 10.0.0.5:44312->140.82.112.6:443: i/o timeout",
];

// Real stderr from gh when GitHub ANSWERED with an error — proof of being online.
const API_FIXTURES = [
  "GraphQL: Could not resolve to a PullRequest with the number of 999999. (repository.pullRequest)",
  "gh: Not Found (HTTP 404)",
  "gh: Field 'nope' doesn't exist on type 'Query'",
  "GraphQL: was submitted too quickly (addComment)",
];

void test("classifyGhError marks real offline stderr shapes as network failures", () => {
  for (const stderr of NETWORK_FIXTURES) {
    assert.equal(classifyGhError(ghError(stderr)), "network", stderr);
    assert.equal(isNetworkError(ghError(stderr)), true, stderr);
  }
});

void test("classifyGhError leaves API errors (GitHub answered) as api failures", () => {
  for (const stderr of API_FIXTURES) {
    assert.equal(classifyGhError(ghError(stderr)), "api", stderr);
  }
});

void test("classifyGhError reads Buffer stderr and falls back to the message", () => {
  assert.equal(classifyGhError(ghError("")), "api");
  assert.equal(
    classifyGhError(Object.assign(new Error("x"), { stderr: Buffer.from("no such host") })),
    "network",
  );
  // No stderr at all: the Error message itself is classified (execFile
  // sometimes folds the child's stderr into it).
  assert.equal(classifyGhError(new Error("connect: connection refused")), "network");
  // gh missing from PATH is a local misconfiguration, not an offline signal.
  assert.equal(classifyGhError(Object.assign(new Error("spawn gh ENOENT"))), "api");
  assert.equal(classifyGhError("not even an Error"), "api");
});

void test("isNetworkErrorText reads git's could-not-reach shapes, and not its answers", () => {
  for (const text of [
    "fatal: unable to access 'https://github.com/o/r.git/': Failed to connect to 127.0.0.1 port 9 after 0 ms: Couldn't connect to server",
    "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com",
    "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve proxy: proxy.example",
    "fatal: unable to access 'https://github.com/o/r.git/': Resolving timed out after 10000 milliseconds",
    "fatal: unable to access 'https://github.com/o/r.git/': Operation timed out after 300000 milliseconds with 0 out of 0 bytes received",
  ]) {
    assert.equal(isNetworkErrorText(text), true, text);
  }
  for (const text of [
    "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
    "fatal: remote error: upload-pack: not our ref ffffffffffffffffffffffffffffffffffffffff",
    "fatal: 'origin' does not appear to be a git repository",
  ]) {
    assert.equal(isNetworkErrorText(text), false, text);
  }
});

void test("network failures flip offline, any success flips back online", () => {
  resetForTests();
  assert.equal(isOnline(), true);

  // An API failure never flips the state — GitHub answered.
  assert.equal(reportGhFailure(ghError(API_FIXTURES[0]!)), "api");
  assert.equal(isOnline(), true);

  assert.equal(reportGhFailure(ghError(NETWORK_FIXTURES[0]!)), "network");
  assert.equal(isOnline(), false);
  assert.equal(snapshot().online, false);

  reportGhSuccess();
  assert.equal(isOnline(), true);
  assert.equal(snapshot().online, true);
});

void test("since only moves on actual transitions", () => {
  resetForTests();
  const initial = snapshot().since;
  reportGhSuccess(); // online → online: no transition
  assert.equal(snapshot().since, initial);
  reportGhFailure(ghError(NETWORK_FIXTURES[1]!));
  const offlineSince = snapshot().since;
  reportGhFailure(ghError(NETWORK_FIXTURES[2]!)); // offline → offline: no transition
  assert.equal(snapshot().since, offlineSince);
});

void test("onTransition fires once per edge, with the new state", () => {
  resetForTests();
  const seen: boolean[] = [];
  const unsubscribe = onTransition((online) => seen.push(online));

  reportGhFailure(ghError(NETWORK_FIXTURES[0]!));
  reportGhFailure(ghError(NETWORK_FIXTURES[1]!)); // still offline — no second event
  reportGhSuccess();
  reportGhSuccess(); // still online — no second event
  assert.deepEqual(seen, [false, true]);

  unsubscribe();
  reportGhFailure(ghError(NETWORK_FIXTURES[0]!));
  assert.deepEqual(seen, [false, true]);
  resetForTests();
});
