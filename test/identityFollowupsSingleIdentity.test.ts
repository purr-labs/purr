// One identity sees no keychain or rename follow-up change (PR 4c-2a, Task A1; spec §12).
// Recorded on the base (`feat/reach`, `3b1489a4`) before the follow-ups exist, and run
// unchanged by every later task:
//   - a differing viewer login (a review read, `GET /api/boot`) writes neither `settings.json`
//     nor `fingerprints.json`, publishes no `pr-acting`, and leaves the auth login alone;
//   - `GET …/acting` answers exactly `identityKey, login, label, color, revision, notice,
//     choices, scopes`;
//   - a keychain refusal answers today's signed-out payloads, and a tab naming the default
//     identity reads no further credential;
//   - the same holds with a second stored identity that needs sign-in.
// Extended for PR 4c-2b (Task B1): presence carrying `acting` is inert, and a signed-out tab
// strip batch answers its saved fallbacks without a GraphQL call.

import { test } from "node:test";
import assert from "node:assert/strict";
import { openEvents } from "./helpers/sseClient.ts";
import { sessionIdentitiesOf } from "../src/server.ts";
import {
  APP_TOKEN_TTL_MS,
  asHubot,
  hubot,
  startSingleIdentity,
  type SingleIdentity,
} from "./helpers/multiAccountServer.ts";

/** The identities as the wire names them: by their identity keys. */
const OCTOCAT_KEY = "github:github.com:U_octocat";
const HUBOT_KEY = "github:github.com:U_hubot";

/** Counts the writes the account makes to its settings and fingerprint stores. */
const watchWrites = (s: SingleIdentity) => {
  const writes = { settings: 0, fingerprints: 0 };
  const { settings, fingerprints } = s.gh.account;
  const setSettings = settings.set.bind(settings);
  settings.set = (data) => {
    writes.settings++;
    setSettings(data);
  };
  const setFingerprint = fingerprints.set.bind(fingerprints);
  fingerprints.set = (fp, principal) => {
    writes.fingerprints++;
    setFingerprint(fp, principal);
  };
  return writes;
};

const asRecord = (text: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? { ...value } : {};
  } catch {
    return {};
  }
};

const getJson = async (
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(url, { headers });
  return { status: res.status, body: asRecord(await res.text()) };
};

/** GitHub answers `viewer { login }` as this, which differs from the stored login `octocat`. */
const ANSWERED_LOGIN = "author";

const assertQuiet = async (
  s: SingleIdentity,
  writes: { settings: number; fingerprints: number },
  events: { events: { name: string }[] },
): Promise<void> => {
  await s.gh.idle();
  assert.equal(writes.settings, 0, "settings.json was written");
  assert.equal(writes.fingerprints, 0, "fingerprints.json was written");
  assert.deepEqual(
    events.events.filter((event) => event.name === "pr-acting"),
    [],
    "a pr-acting event was published",
  );
  const auth = await getJson(`${new URL(s.pr).origin}/api/auth`);
  assert.equal(auth.body.login, "octocat", "the auth login changed");
  const stored = s.gh.account.settings.get().identities ?? [];
  assert.deepEqual(
    stored.map((identity) => identity.login),
    ["octocat"],
    "the stored login changed",
  );
};

void test("one identity: a review read whose viewer login differs writes neither settings.json nor fingerprints.json, publishes no pr-acting, and leaves the auth login unchanged", async (t) => {
  const s = await startSingleIdentity(t, "purr-followups-single-review-");
  const origin = new URL(s.pr).origin;
  const events = await openEvents(origin);
  t.after(() => events.close());
  const writes = watchWrites(s);
  assert.equal((await getJson(`${s.pr}/session`)).status, 200);
  assert.equal((await getJson(`${s.pr}/review`)).status, 200);
  assert.equal((await getJson(`${s.pr}/review?refresh=1`)).status, 200);
  await s.gh.idle();
  const read = s.gh
    .requests()
    .some((request) => /viewer\s*\{\s*login/.test(JSON.stringify(request.body ?? "")));
  assert.ok(read, "the review read asked for the viewer login");

  await assertQuiet(s, writes, events);
});

void test("one identity: GET /api/boot whose viewer login differs (getViewerLogin) writes nothing and publishes nothing", async (t) => {
  const s = await startSingleIdentity(t, "purr-followups-single-boot-");
  const origin = new URL(s.pr).origin;
  const events = await openEvents(origin);
  t.after(() => events.close());
  const writes = watchWrites(s);
  const boot = await getJson(`${origin}/api/boot`);
  assert.equal(boot.status, 200);
  assert.equal(boot.body.viewer, ANSWERED_LOGIN, "boot reports the login GitHub answered");
  await assertQuiet(s, writes, events);
});

void test("one identity: GET acting has exactly the keys identityKey, login, label, color, revision, notice, choices, scopes", async (t) => {
  const s = await startSingleIdentity(t, "purr-followups-single-keys-");
  const keys = [
    "choices",
    "color",
    "identityKey",
    "label",
    "login",
    "notice",
    "revision",
    "scopes",
  ];
  const plain = await getJson(`${s.pr}/acting`);
  assert.equal(plain.status, 200);
  assert.deepEqual(Object.keys(plain.body).toSorted(), keys);
  assert.equal(plain.body.identityKey, OCTOCAT_KEY);
  assert.deepEqual(plain.body.choices, []);
  const named = await getJson(`${s.pr}/acting`, { "x-purr-identity": OCTOCAT_KEY });
  assert.equal(named.status, 200);
  assert.deepEqual(Object.keys(named.body).toSorted(), keys);
  const via = await getJson(`${s.pr}/acting?via=${encodeURIComponent(OCTOCAT_KEY)}`);
  assert.equal(via.status, 200);
  assert.deepEqual(Object.keys(via.body).toSorted(), keys);
});

/** Stores hubot through purr's app with no keychain entry, and loads it: it needs sign-in. */
const addHubotNeedingSignIn = async (s: SingleIdentity): Promise<void> => {
  const saved = s.gh.account.settings.get();
  s.gh.account.settings.set({
    ...saved,
    identities: [
      ...(saved.identities ?? []),
      {
        userId: hubot.userId,
        login: hubot.login,
        source: "app",
        confirmed: true,
        addedAt: new Date(0).toISOString(),
        color: "teal",
      },
    ],
  });
  const hubotCtx = s.identities.contextFor(asHubot);
  await hubotCtx.account.ready;
  assert.equal(hubotCtx.account.state().kind, "signed-out");
};

/** The token expires and the keychain refuses to hand over the refresh token. */
const refuseKeychain = async (s: SingleIdentity): Promise<void> => {
  s.gh.account.advance(APP_TOKEN_TTL_MS + 1);
  s.keychain.refusing = true;
  const refused = await getJson(`${s.pr}/review?refresh=1`);
  assert.equal(refused.status, 401);
  assert.equal(refused.body.code, "signed-out");
};

/** Everything a keychain-refused server answers, as the routes a restored tab reads. */
const keychainRefusedAnswers = async (s: SingleIdentity): Promise<string[]> => {
  const origin = new URL(s.pr).origin;
  const seen: string[] = [];
  const reads = (): number => s.gh.account.secretReads()["github.com:U_octocat"] ?? 0;
  const answer = async (label: string, url: string, headers: Record<string, string> = {}) => {
    const before = reads();
    const { status, body } = await getJson(url, headers);
    const { revision: _revision, ...rest } = body;
    seen.push(`${label} → ${status} ${JSON.stringify(rest)} keychainReads=${reads() - before}`);
  };
  await answer("GET auth", `${origin}/api/auth`);
  await answer("GET acting", `${s.pr}/acting`);
  await answer("GET acting named", `${s.pr}/acting`, { "x-purr-identity": OCTOCAT_KEY });
  await answer("GET acting via", `${s.pr}/acting?via=${encodeURIComponent(OCTOCAT_KEY)}`);
  await answer("GET session", `${s.pr}/session`, { "x-purr-identity": OCTOCAT_KEY });
  await answer("GET review", `${s.pr}/review`, { "x-purr-identity": OCTOCAT_KEY });
  return seen;
};

const KEYCHAIN_MESSAGE =
  "The system keychain didn't let purr open your saved GitHub sign-in. Unlock it and choose Try again, or use GitHub CLI below, which doesn't need the keychain.";
const authRefused = (identities: string, you?: readonly string[]): string =>
  `GET auth → 200 {"state":"signed-out","reason":"keychain","error":${JSON.stringify(KEYCHAIN_MESSAGE)},"keychainRetry":true,"source":null,"host":"github.com","webOrigin":"https://github.com","login":null,"credentialStorage":null,"device":null,"appAvailable":true,"capabilities":{"reviewedFiles":true,"merge":true,"batchedReview":true,"mergeQueue":true,"autoMerge":true,"nativeStacks":true,"ciAnnotations":true,"reactions":true,"updateFromBase":true,"draftState":true,"draftEdits":true,"closeReopen":true,"attachments":true,"reviewRequests":true,"assignees":true,"reviewEdits":true,"commitChecks":true,"people":true,"artifacts":true},"confirmed":true${you ? `,"anyCanAct":false` : ""}${you ? `,"you":${JSON.stringify(you)},"subjects":${JSON.stringify({ github: you })}` : ""},"identities":[${identities}]} keychainReads=0`;
const OCTOCAT_NEEDS_SIGN_IN =
  '{"login":"octocat","source":"app","status":"needs-sign-in","confirmed":true,"color":"purple","label":null,"identityKey":"github:github.com:U_octocat"}';
/** hubot's context was built and settled signed out: it needs sign-in. */
const HUBOT_NEEDS_SIGN_IN =
  '{"login":"hubot","source":"app","status":"needs-sign-in","confirmed":true,"color":"teal","label":null,"identityKey":"github:github.com:U_hubot"}';
const ACTING_OCTOCAT =
  '{"login":"octocat","label":null,"color":"purple","scopes":{"repo":{"key":"octo/smoke","label":"octo/smoke"},"owner":{"key":"octo","label":"octo"}},"identityKey":"github:github.com:U_octocat","notice":null,"choices":[]} keychainReads=0';
const SIGNED_OUT_401 =
  '401 {"error":"signed out","message":"signed out","code":"signed-out"} keychainReads=0';
const keychainRefusedExpected = (identities: string, you?: readonly string[]): string[] => [
  authRefused(identities, you),
  `GET acting → 200 ${ACTING_OCTOCAT}`,
  `GET acting named → 200 ${ACTING_OCTOCAT}`,
  `GET acting via → 200 ${ACTING_OCTOCAT}`,
  `GET session → ${SIGNED_OUT_401}`,
  `GET review → ${SIGNED_OUT_401}`,
];

void test("one identity, keychain refused at launch: today's signed-out keychain auth payload; PR routes answer 401 signed-out, never identity-signed-out; a restored tab naming the default user binds to it with no extra keychain read", async (t) => {
  const s = await startSingleIdentity(t, "purr-followups-single-keychain-");
  await refuseKeychain(s);
  const seen = await keychainRefusedAnswers(s);
  assert.deepEqual(seen, keychainRefusedExpected(OCTOCAT_NEEDS_SIGN_IN));
  assert.ok(
    seen.every(
      (line) => !line.includes("identity-signed-out") && !line.includes("keychainRefused"),
    ),
  );
});

void test("a second identity that needs sign-in: the same hold", async (t) => {
  const keys = [
    "choices",
    "color",
    "identityKey",
    "label",
    "login",
    "notice",
    "revision",
    "scopes",
  ];
  // Signed in as octocat, with a differing viewer login: nothing is written or published.
  const quiet = await startSingleIdentity(t, "purr-followups-single-hubot-quiet-");
  await addHubotNeedingSignIn(quiet);
  const acting = await getJson(`${quiet.pr}/acting`);
  assert.deepEqual(Object.keys(acting.body).toSorted(), keys);
  const origin = new URL(quiet.pr).origin;
  const events = await openEvents(origin);
  t.after(() => events.close());
  const writes = watchWrites(quiet);
  await getJson(`${quiet.pr}/session`);
  await getJson(`${quiet.pr}/review`);
  await getJson(`${origin}/api/boot`);
  await quiet.gh.idle();
  assert.deepEqual(writes, { settings: 0, fingerprints: 0 });
  assert.deepEqual(
    events.events.filter((event) => event.name === "pr-acting"),
    [],
  );
  // The keychain refuses the default's credential: the same answers as with one identity.
  const refused = await startSingleIdentity(t, "purr-followups-single-hubot-refused-");
  await addHubotNeedingSignIn(refused);
  await refuseKeychain(refused);
  assert.deepEqual(
    await keychainRefusedAnswers(refused),
    keychainRefusedExpected(`${OCTOCAT_NEEDS_SIGN_IN},${HUBOT_NEEDS_SIGN_IN}`, [
      "octocat",
      "hubot",
    ]),
  );
});

const TAB = { owner: "octo", repo: "smoke", number: 1 };
/** The tab's PR as the wire names it: by its locator. */
const TAB_KEY = "github:github.com:octo/smoke#1";

const putPresence = (origin: string, body: unknown): Promise<Response> =>
  fetch(`${origin}/api/presence`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const totalSecretReads = (s: SingleIdentity): number =>
  Object.values(s.gh.account.secretReads()).reduce((sum, count) => sum + count, 0);

/** Opens a window's event stream (a lease needs one) and returns what closes it. */
const openWindow = async (origin: string, window: string): Promise<() => Promise<void>> => {
  const abort = new AbortController();
  const res = await fetch(`${origin}/api/events?window=${window}`, { signal: abort.signal });
  assert.equal(res.status, 200);
  return async () => {
    abort.abort();
    await res.body?.cancel().catch(() => {});
  };
};

void test("one identity: PUT /api/presence carrying acting changes no binding, builds no context and reads no credential", async (t) => {
  const s = await startSingleIdentity(t, "purr-followups-single-presence-");
  const origin = new URL(s.pr).origin;
  const closeWindow = await openWindow(origin, "w1");
  t.after(closeWindow);
  const bindings = sessionIdentitiesOf(s.server);
  assert.ok(bindings, "the server registers its session bindings");
  await s.gh.idle();
  const before = {
    bound: bindings.identityOf(TAB),
    served: bindings.servedBy(TAB),
    reads: totalSecretReads(s),
    requests: s.gh.requests().length,
    live: s.identities.liveFor(asHubot),
  };
  assert.equal(before.live, null);
  // Valid shape, naming a user this server never stored and the default itself.
  for (const [seq, acting] of [
    [1, { [TAB_KEY]: HUBOT_KEY }],
    [2, { [TAB_KEY]: OCTOCAT_KEY }],
  ] as const) {
    const res = await putPresence(origin, { window: "w1", seq, prs: [TAB_KEY], acting });
    assert.equal(res.status, 200);
  }
  await s.gh.idle();
  assert.equal(bindings.identityOf(TAB), before.bound, "a binding was made or changed");
  assert.equal(bindings.servedBy(TAB), before.served, "the serving context changed");
  assert.equal(s.identities.liveFor(asHubot), null, "a context was built for the hinted user");
  assert.equal(totalSecretReads(s), before.reads, "a credential was read");
  assert.equal(s.gh.requests().length, before.requests, "a GitHub request was sent");
  const acting = await getJson(`${s.pr}/acting`);
  assert.equal(acting.body.identityKey, OCTOCAT_KEY);
  assert.deepEqual(acting.body.choices, []);
});

const identityBatch = (s: SingleIdentity) =>
  fetch(`${new URL(s.pr).origin}/api/prs/identity?prs=${encodeURIComponent(TAB_KEY)}`);

/** The signed-out tab strip batch: saved fallbacks, remote status "error", no retry time, no GraphQL. */
const assertHeldBatch = async (s: SingleIdentity): Promise<void> => {
  const graphql = (): number => s.gh.requests().filter((r) => r.endpoint === "graphql").length;
  const before = graphql();
  const res = await identityBatch(s);
  assert.equal(res.status, 200);
  const body = asRecord(await res.text());
  assert.deepEqual(Object.keys(body).toSorted(), ["identities", "nextAttemptAt", "remote"]);
  assert.equal(body.nextAttemptAt, null);
  assert.equal(asRecord(JSON.stringify(body.remote)).status, "error");
  const identities = asRecord(JSON.stringify(body.identities));
  assert.ok(
    Object.keys(identities).every((key) => key === TAB_KEY),
    "only the asked tab is answered",
  );
  await s.gh.idle();
  assert.equal(graphql() - before, 0, "a GraphQL call was sent");
};

void test("one identity signed out: GET /api/prs/identity answers saved fallbacks, remote.status error, nextAttemptAt null, and sends no GraphQL", async (t) => {
  const s = await startSingleIdentity(t, "purr-followups-single-batch-");
  await refuseKeychain(s);
  await assertHeldBatch(s);
});

void test("a second identity that needs sign-in: the tab strip batch is held the same way", async (t) => {
  const s = await startSingleIdentity(t, "purr-followups-single-batch-hubot-");
  await addHubotNeedingSignIn(s);
  await refuseKeychain(s);
  await assertHeldBatch(s);
});
