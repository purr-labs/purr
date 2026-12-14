// Who counts as "you" on a row, before its change's session opens: the auth answer's `subjects`
// (per provider) and each ref's `subjectsKey` say it from the payloads alone. GitHub's subjects
// are every stored identity's login and their teams; a local provider's, the viewer it declares.
// Who a tab acts as says nothing of it.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { AuthPayload, PrRefPayload, PrResolveResult } from "@purr/api-types";
import type { LocalProviderRegistration } from "../src/providers/dispatch.ts";
import { fileIdentityReach, IDENTITY_REACH_FILE } from "../src/reach.ts";
import { hubot, startWith } from "./helpers/multiAccountServer.ts";
import { LOCAL_TEST_COLUMN, TEST_PROVIDER } from "./helpers/localProvider.ts";

const LOCAL_LOCATOR = `${TEST_PROVIDER}:local:sandbox#1`;

/** A local provider holding `sandbox#1`, never opened, declaring `viewer` when given. */
const registration = (viewer?: string): LocalProviderRegistration => ({
  needsAccount: false,
  capabilities: LOCAL_TEST_COLUMN,
  ...(viewer === undefined ? {} : { viewer }),
  lookup: async (name, number) =>
    name === "sandbox" && number === 1
      ? {
          display: { owner: "local", repo: "sandbox" },
          open: () => assert.fail("classifying a row opened its change"),
        }
      : null,
});

const start = (t: TestContext, prefix: string, others: (typeof hubot)[], viewer?: string) =>
  startWith(
    t,
    prefix,
    { others },
    { local: { providers: new Map([[TEST_PROVIDER, registration(viewer)]]) } },
  );

const getJson = async <T>(url: string): Promise<T> => {
  const res = await fetch(url);
  assert.equal(res.status, 200, url);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return (await res.json()) as T;
};

/** The ref `text` resolves to, as a row carries it. */
const resolveRef = async (origin: string, text: string): Promise<PrRefPayload> => {
  const res = await fetch(`${origin}/api/prs/resolve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  assert.equal(res.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const answer = (await res.json()) as PrResolveResult;
  assert.ok("ref" in answer && answer.ref, text);
  return answer.ref;
};

/** Whether `subject` (a login or `team:<org>/<slug>`) is "you" on `ref`, from the payloads alone. */
const isYou = (auth: AuthPayload, ref: PrRefPayload, subject: string): boolean => {
  assert.ok(auth.subjects && ref.subjectsKey, "both payloads carry their half");
  return auth.subjects[ref.subjectsKey]?.includes(subject) ?? false;
};

void test("two GitHub identities, a requested team and a local row sharing a login classify from payloads alone", async (t) => {
  const s = await start(t, "purr-subjects-two-", [hubot], "octocat");
  const origin = new URL(s.pr).origin;
  const storedHubot = s.identities.default.account
    .identities()
    .find((entry) => entry.userId === hubot.userId);
  const now = Date.now();
  fileIdentityReach(join(s.stateDirectory, IDENTITY_REACH_FILE)).setRefreshed(
    hubot.userId,
    {
      refreshedAt: new Date(now).toISOString(),
      credentialAt: storedHubot?.credentialAt ?? null,
      complete: { orgs: true, repos: true, teams: true },
      orgs: ["acme"],
      repos: ["acme/api"],
      privateRepos: [],
      teams: ["acme/backend"],
      needsAuthorising: [],
    },
    now,
  );

  const auth = await getJson<AuthPayload>(`${origin}/api/auth`);
  assert.deepEqual(auth.subjects, {
    github: ["octocat", "hubot", "team:acme/backend"],
    [TEST_PROVIDER]: ["octocat"],
  });
  const github = await resolveRef(origin, "octo/smoke#1");
  const local = await resolveRef(origin, LOCAL_LOCATOR);
  assert.equal(github.subjectsKey, "github");
  assert.equal(local.subjectsKey, TEST_PROVIDER);
  assert.equal(github.webLinks, true);
  assert.equal(local.webLinks, false);

  // GitHub's row: either identity, or a team one of them is in.
  for (const subject of ["octocat", "hubot", "team:acme/backend"]) {
    assert.ok(isYou(auth, github, subject), subject);
  }
  assert.ok(!isYou(auth, github, "monalisa"));
  // The local row: only its provider's viewer, though GitHub's hubot shares nothing with it.
  assert.ok(isYou(auth, local, "octocat"));
  assert.ok(!isYou(auth, local, "hubot"), "a GitHub identity counted on a local row");
  assert.ok(!isYou(auth, local, "team:acme/backend"), "a GitHub team counted on a local row");
});

void test("a tab acting as one identity still counts a reviewer request for the other", async (t) => {
  const s = await start(t, "purr-subjects-acting-", [hubot]);
  const origin = new URL(s.pr).origin;
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  const acting = await getJson<{ login: string }>(`${s.pr}/acting`);
  assert.equal(acting.login, "octocat", "the tab acts as octocat");
  const auth = await getJson<AuthPayload>(`${origin}/api/auth`);
  const github = await resolveRef(origin, "octo/smoke#1");
  assert.ok(isYou(auth, github, "hubot"), "hubot's review request is yours in octocat's tab");
});

void test("a local provider declaring no viewer has no subjects; one identity keeps its login", async (t) => {
  const s = await start(t, "purr-subjects-none-", []);
  const origin = new URL(s.pr).origin;
  const auth = await getJson<AuthPayload>(`${origin}/api/auth`);
  assert.ok(!("you" in auth), "one identity stored: no you set");
  assert.deepEqual(auth.subjects, { github: ["octocat"], [TEST_PROVIDER]: [] });
  const local = await resolveRef(origin, LOCAL_LOCATOR);
  assert.ok(!isYou(auth, local, "octocat"), "the GitHub login counted on a viewerless local row");
});
