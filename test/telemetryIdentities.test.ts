// The identity list a report carries (PR 6): how one entry is built, how the
// list is formed from the stored identities, what counts as news, how an old
// usage.json converts, and the multi-identity heartbeat timing.

import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_REPORT_IDENTITIES, usageReportSchema, type UsageIdentity } from "@purr/usage-wire";

import { createAccount, type Account, type AccountState } from "../src/account/account.ts";
import { fingerprint } from "../src/account/fingerprints.ts";
import { hostProfile } from "../src/account/hostProfile.ts";
import {
  createInMemorySettingsStore,
  fileSettingsStore,
  type StoredIdentity,
} from "../src/account/settings.ts";
import {
  DISCLOSURE_VERSION,
  accountIdentities,
  disarmHeartbeat,
  heartbeat,
  isNewIdentity,
  readUsage,
  reportIdentities,
  sameIdentities,
  usageIdentity,
  type HeartbeatDeps,
  type UsageFile,
} from "../src/usage.ts";
import { VERSION } from "../src/version.ts";
import {
  createInMemoryFingerprintStore,
  createInMemorySecretStore,
} from "./helpers/accountFakes.ts";
import { processTmpDir } from "./helpers/tmp.ts";

const entry = (
  host: string,
  handle: string | null,
  company: string | null = null,
): UsageIdentity => ({
  provider: "github",
  host,
  handle,
  company,
});
const gh = (handle: string | null) => entry("github.com", handle);

const stored = (login: string, userId: string): StoredIdentity => ({
  userId,
  login,
  source: "token",
  confirmed: true,
  addedAt: "2026-10-01T00:00:00.000Z",
  color: "purple",
});
const principalOf = (login: string, userId: string, host = "github.com") => ({
  host,
  userId,
  login,
});

void describe("usageIdentity", () => {
  void test("a public handle is named on github.com", () => {
    assert.deepEqual(usageIdentity("github.com", "octocat"), gh("octocat"));
  });

  void test("an Enterprise Managed User sends the shortcode, never the handle", () => {
    assert.deepEqual(usageIdentity("github.com", "jane_acme"), entry("github.com", null, "acme"));
    assert.deepEqual(
      usageIdentity("github.com", "jane_doe_acme"),
      entry("github.com", null, "acme"),
    );
    assert.deepEqual(usageIdentity("github.com", "jane_ACME"), entry("github.com", null, "acme"));
  });

  void test("a shortcode that is too short or too long sends neither handle nor company", () => {
    assert.deepEqual(usageIdentity("github.com", "jane_x"), gh(null));
    assert.deepEqual(usageIdentity("github.com", "jane_toolongcode"), gh(null));
  });

  void test("other hosts send the classified host only", () => {
    assert.deepEqual(usageIdentity("ghe.acme.com", "alice"), entry("ghe.acme.com", null));
    assert.deepEqual(usageIdentity("acme.ghe.com", "alice"), entry("acme.ghe.com", null));
    assert.deepEqual(usageIdentity("10.0.0.5", "alice"), entry("IP_ADDRESS", null));
    assert.deepEqual(usageIdentity("ghe.internal", "alice"), entry("INTERNAL_HOST", null));
  });

  void test("naming needs the raw host to be exactly github.com", () => {
    assert.deepEqual(usageIdentity("api.github.com", "octocat"), gh(null));
    assert.deepEqual(usageIdentity("api.github.com", "jane_acme"), gh(null));
  });

  void test("a login that is not a GitHub handle is not sent", () => {
    assert.deepEqual(usageIdentity("github.com", "-bad-"), gh(null));
    assert.deepEqual(usageIdentity("github.com", "a b"), gh(null));
  });
});

void describe("reportIdentities", () => {
  void test("stored order, the signed-in principal first", () => {
    const list = reportIdentities(
      "github.com",
      [stored("alice", "1"), stored("bob", "2"), stored("carol", "3")],
      principalOf("bob", "2"),
    );
    assert.deepEqual(list, [gh("bob"), gh("alice"), gh("carol")]);
  });

  void test("with no principal, stored order is kept", () => {
    const list = reportIdentities("github.com", [stored("alice", "1"), stored("bob", "2")], null);
    assert.deepEqual(list, [gh("alice"), gh("bob")]);
  });

  void test("a legacy principal that is not stored is added first", () => {
    const list = reportIdentities(
      "github.com",
      [stored("alice", "1")],
      principalOf("octocat", "9"),
    );
    assert.deepEqual(list, [gh("octocat"), gh("alice")]);
  });

  void test("nothing stored and nobody signed in reports the host alone", () => {
    assert.deepEqual(reportIdentities("github.com", [], null), [gh(null)]);
    assert.deepEqual(reportIdentities("ghe.acme.com", [], null), [entry("ghe.acme.com", null)]);
  });

  void test("two GHE identities are one entry", () => {
    const list = reportIdentities("ghe.acme.com", [stored("alice", "1"), stored("bob", "2")], null);
    assert.deepEqual(list, [entry("ghe.acme.com", null)]);
  });

  void test("nine stored identities report the first eight", () => {
    const nine = Array.from({ length: 9 }, (_, i) => stored(`user${i + 1}`, String(i + 1)));
    const list = reportIdentities("github.com", nine, null);
    assert.equal(list.length, MAX_REPORT_IDENTITIES);
    assert.deepEqual(
      list,
      nine.slice(0, 8).map((s) => gh(s.login)),
    );
  });

  void test("with nine stored the active one is always reported, first", () => {
    const nine = Array.from({ length: 9 }, (_, i) => stored(`user${i + 1}`, String(i + 1)));
    const list = reportIdentities("github.com", nine, principalOf("user9", "9"));
    assert.deepEqual(list, ["user9", ...nine.slice(0, 7).map((s) => s.login)].map(gh));
  });

  void test("the principal's current login wins over a stale stored one", () => {
    const list = reportIdentities(
      "github.com",
      [stored("old-name", "1")],
      principalOf("new-name", "1"),
    );
    assert.deepEqual(list, [gh("new-name")]);
  });

  void test("handles differing only by case are deduplicated", () => {
    const list = reportIdentities(
      "github.com",
      [stored("Octocat", "1"), stored("octocat", "2")],
      null,
    );
    assert.deepEqual(list, [gh("Octocat")]);

    const withPrincipal = reportIdentities(
      "github.com",
      [stored("Octocat", "1"), stored("hubot", "3")],
      principalOf("octocat", "2"),
    );
    assert.deepEqual(withPrincipal, [gh("octocat"), gh("hubot")]);
  });
});

void describe("accountIdentities", () => {
  void test("a legacy install whose identity entry is not written yet names its signed-in user", async () => {
    const settings = createInMemorySettingsStore({
      mode: { source: "token" },
      activeUserId: "U_alice",
    });
    settings.set = () => {
      throw new Error("settings are read-only");
    };
    const secrets = createInMemorySecretStore();
    secrets.data.set("github.com:U_alice", "tok_alice");
    const fingerprints = createInMemoryFingerprintStore();
    fingerprints.set(fingerprint("tok_alice"), principalOf("alice", "U_alice"));
    const account = createAccount({
      host: "github.com",
      readGhToken: async () => null,
      fetchViewer: async () => {
        throw new Error("no GitHub in this test");
      },
      fingerprints,
      settings,
      secrets,
      now: () => 1_000_000,
    });
    await account.ready;
    assert.deepEqual(account.identities(), []);
    assert.equal(account.legacyUnrecorded(), true);
    assert.deepEqual(accountIdentities(account), [gh("alice")]);
  });
});

void describe("isNewIdentity", () => {
  void test("nothing reported yet is never news", () => {
    assert.equal(isNewIdentity([gh("octocat")], null), false);
  });
  void test("a new handle is news", () => {
    assert.equal(isNewIdentity([gh("hubot")], [gh("octocat")]), true);
    assert.equal(isNewIdentity([gh("octocat"), gh("hubot")], [gh("octocat")]), true);
  });
  void test("a new host is news", () => {
    assert.equal(isNewIdentity([entry("ghe.acme.com", null)], [gh("octocat")]), true);
    assert.equal(isNewIdentity([entry("ghe.acme.com", null)], [gh(null)]), true);
  });
  void test("an anonymous entry on a reported host is not news", () => {
    assert.equal(isNewIdentity([gh(null)], [gh("octocat")]), false);
    assert.equal(
      isNewIdentity([entry("ghe.acme.com", null)], [entry("ghe.acme.com", null)]),
      false,
    );
  });
  void test("a removed entry is not news", () => {
    assert.equal(isNewIdentity([gh("octocat")], [gh("octocat"), gh("hubot")]), false);
  });
  void test("a case-only difference is not news", () => {
    assert.equal(isNewIdentity([gh("OctoCat")], [gh("octocat")]), false);
  });
  void test("a different company is news", () => {
    assert.equal(
      isNewIdentity([entry("github.com", null, "beta")], [entry("github.com", null, "acme")]),
      true,
    );
    assert.equal(isNewIdentity([entry("github.com", null, "acme")], [gh(null)]), true);
  });
});

void describe("sameIdentities", () => {
  void test("equal as sets, case-insensitive, order-free", () => {
    assert.equal(sameIdentities([gh("a1"), gh("b2")], [gh("B2"), gh("A1")]), true);
    assert.equal(sameIdentities([gh("a1")], [gh("a1"), gh("b2")]), false);
    assert.equal(sameIdentities(null, [gh("a1")]), false);
  });
});

const envelope = (identities: UsageIdentity[]) => ({
  installId: randomUUID(),
  version: VERSION,
  os: "darwin",
  arch: "arm64",
  identities,
});

void describe("wire contract", () => {
  void test("every list the client builds passes the endpoint's schema", () => {
    const lists = [
      [usageIdentity("github.com", "octocat")],
      [usageIdentity("github.com", "jane_acme")],
      [usageIdentity("github.com", "jane_x")],
      [usageIdentity("ghe.acme.com", "alice")],
      [usageIdentity("10.0.0.5", null)],
      reportIdentities("github.com", [stored("a", "1"), stored("jane_acme", "2")], null),
    ];
    for (const list of lists) {
      assert.ok(usageReportSchema.safeParse(envelope(list)).success, JSON.stringify(list));
    }
  });

  void test("the largest report is under the 2 KB cap and accepted", () => {
    const long = "a".repeat(39);
    const many = Array.from({ length: 9 }, (_, i) => stored(`${long.slice(1)}${i}`, String(i)));
    const body = {
      ...envelope(reportIdentities("github.com", many, null)),
      version: `0.2.1-${"x".repeat(50)}`,
    };
    assert.equal(body.identities.length, 8);
    assert.ok(JSON.stringify(body).length < 2048);
    assert.ok(usageReportSchema.safeParse(body).success);
  });
});

type FakeAccount = Pick<
  Account,
  "onChange" | "state" | "host" | "identities" | "legacyUnrecorded"
> & {
  set(next: { stored?: StoredIdentity[]; state?: AccountState }): void;
};
const fakeAccount = (initial: {
  host: string;
  stored: StoredIdentity[];
  state: AccountState;
}): FakeAccount => {
  let { stored: list, state } = initial;
  return {
    onChange: () => () => {},
    state: () => state,
    host: () => hostProfile(initial.host),
    identities: () => list,
    legacyUnrecorded: () => false,
    set: (next) => {
      list = next.stored ?? list;
      state = next.state ?? state;
    },
  };
};
const signedIn = (login: string, userId: string): AccountState => ({
  kind: "signed-in",
  source: "token",
  principal: principalOf(login, userId),
});

const BASE_TIME = new Date("2026-10-15T12:00:00.000Z");
const HOUR = 3_600_000;

void describe("identity-list heartbeats", () => {
  const dirs: string[] = [];
  afterEach(() => {
    disarmHeartbeat();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const setup = (
    file: Partial<UsageFile> = {},
    status = 204,
    onDir: (dir: string) => void = () => {},
  ) => {
    const dir = processTmpDir("purr-telemetry-ids-");
    dirs.push(dir);
    onDir(dir);
    let hook: (() => void) | null = null;
    const env: NodeJS.ProcessEnv = { ...process.env, PURR_STATE_DIR: dir };
    delete env.CI;
    delete env.DO_NOT_TRACK;
    delete env.PURR_TELEMETRY;
    const full: UsageFile = {
      version: 1,
      installId: "8f1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d",
      optOut: false,
      noticeVersion: DISCLOSURE_VERSION,
      noticeShownAt: null,
      lastAttemptAt: null,
      reported: null,
      ...file,
    };
    writeFileSync(join(dir, "usage.json"), JSON.stringify(full));
    const bodies: { identities: UsageIdentity[] }[] = [];
    let now = new Date(BASE_TIME);
    const deps: Omit<HeartbeatDeps, "identities"> = {
      env,
      endpoint: "https://usage.purr.test/ping",
      now: () => new Date(now),
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "null"));
        hook?.();
        return new Response(null, { status });
      },
      showNotice: () => false,
      isTTY: false,
      version: VERSION,
      os: "linux",
      arch: "x64",
    };
    return {
      bodies,
      deps,
      beforeResponse: (fn: () => void) => {
        hook = fn;
      },
      advance: (ms: number) => {
        now = new Date(now.getTime() + ms);
      },
      send: (account: FakeAccount) =>
        heartbeat({ ...deps, identities: () => accountIdentities(account) }),
      file: () => {
        const read = readUsage(env);
        assert.ok(read !== null && read !== "unreadable");
        return read;
      },
    };
  };

  const two = () =>
    fakeAccount({
      host: "github.com",
      stored: [stored("octocat", "1")],
      state: signedIn("octocat", "1"),
    });

  void test("a refused stored identity after an anonymous report or another handle sends at once, naming the stored login", async () => {
    // The ruled single-identity exception: a stored identity that is not
    // signed in is named whenever the last report was anonymous or named a
    // different handle (previously nothing was sent until sign-in).
    const afterAnonymous = setup({
      lastAttemptAt: new Date(BASE_TIME.getTime() - HOUR).toISOString(),
      reported: [gh(null)],
    });
    const refusedOctocat = fakeAccount({
      host: "github.com",
      stored: [stored("octocat", "1")],
      state: { kind: "signed-out", reason: "keychain" },
    });
    assert.equal(await afterAnonymous.send(refusedOctocat), "sent");
    assert.deepEqual(afterAnonymous.bodies[0]!.identities, [gh("octocat")]);

    const afterOtherHandle = setup({
      lastAttemptAt: new Date(BASE_TIME.getTime() - HOUR).toISOString(),
      reported: [gh("octocat")],
    });
    const refusedHubot = fakeAccount({
      host: "github.com",
      stored: [stored("hubot", "2")],
      state: { kind: "signed-out", reason: "keychain" },
    });
    assert.equal(await afterOtherHandle.send(refusedHubot), "sent");
    assert.deepEqual(afterOtherHandle.bodies[0]!.identities, [gh("hubot")]);
  });

  void test("adding a second identity sends at once with both", async () => {
    const t = setup();
    const account = two();
    assert.equal(await t.send(account), "sent");
    account.set({
      stored: [stored("octocat", "1"), stored("hubot", "2")],
      state: signedIn("hubot", "2"),
    });
    t.advance(HOUR);
    assert.equal(await t.send(account), "sent");
    assert.deepEqual(t.bodies[1]!.identities, [gh("hubot"), gh("octocat")]);
  });

  void test("activating an already-reported identity sends nothing", async () => {
    const t = setup();
    const account = fakeAccount({
      host: "github.com",
      stored: [stored("octocat", "1"), stored("hubot", "2")],
      state: signedIn("octocat", "1"),
    });
    assert.equal(await t.send(account), "sent");
    account.set({ state: signedIn("hubot", "2") });
    t.advance(HOUR);
    assert.equal(await t.send(account), "debounced");
    assert.equal(t.bodies.length, 1);
  });

  void test("removing a non-active identity sends nothing; the next daily body omits it", async () => {
    const t = setup();
    const account = fakeAccount({
      host: "github.com",
      stored: [stored("octocat", "1"), stored("hubot", "2")],
      state: signedIn("octocat", "1"),
    });
    assert.equal(await t.send(account), "sent");
    account.set({ stored: [stored("octocat", "1")] });
    t.advance(HOUR);
    assert.equal(await t.send(account), "debounced");
    t.advance(25 * HOUR);
    assert.equal(await t.send(account), "sent");
    assert.deepEqual(t.bodies[1]!.identities, [gh("octocat")]);
  });

  void test("an identity removed while the heartbeat waits for the usage file is not sent, nor recorded as delivered", async () => {
    const t = setup();
    const account = fakeAccount({
      host: "github.com",
      stored: [stored("octocat", "1"), stored("hubot", "2")],
      state: signedIn("octocat", "1"),
    });
    let reads = 0;
    const outcome = await heartbeat({
      ...t.deps,
      // The first read is the one the claim decides on; the removal lands before dispatch.
      identities: () => {
        reads++;
        if (reads > 1) account.set({ stored: [stored("octocat", "1")] });
        return accountIdentities(account);
      },
    });
    assert.equal(outcome, "sent");
    assert.deepEqual(t.bodies[0]!.identities, [gh("octocat")]);
    assert.deepEqual(t.file().reported, [gh("octocat")]);
  });

  void test("an identity removed in another running instance is not named by this instance's next report", async () => {
    const t = setup();
    const dir = processTmpDir("purr-telemetry-removed-");
    dirs.push(dir);
    const path = join(dir, "settings.json");
    writeFileSync(
      path,
      JSON.stringify({
        mode: { source: "token" },
        activeUserId: "U_alice",
        identities: [{ ...stored("alice", "U_alice"), credentialAt: "first" }],
      }),
    );
    const secrets = createInMemorySecretStore();
    secrets.data.set("github.com:U_alice", "tok_alice");
    const fingerprints = createInMemoryFingerprintStore();
    fingerprints.set(fingerprint("tok_alice"), principalOf("alice", "U_alice"));
    const viewerCalls: string[] = [];
    // Each instance has its own handle on the one settings file.
    const instance = () =>
      createAccount({
        host: "github.com",
        readGhToken: async () => null,
        fetchViewer: async (lease) => {
          viewerCalls.push(lease.authorize("https://api.github.com/graphql") ?? "none");
          throw new Error("no GitHub in this test");
        },
        fingerprints,
        settings: fileSettingsStore(path),
        secrets,
        now: () => 1_000_000,
      });
    const first = instance();
    const second = instance();
    await Promise.all([first.ready, second.ready]);
    assert.deepEqual(accountIdentities(second), [gh("alice")]);

    await first.removeIdentity("U_alice");
    assert.equal(second.state().kind, "signed-in", "the idle instance still holds the sign-in");
    const reads: string[] = [];
    const get = secrets.get.bind(secrets);
    secrets.get = async (name) => {
      reads.push(name);
      return await get(name);
    };

    t.advance(25 * HOUR);
    assert.equal(
      await heartbeat({ ...t.deps, identities: () => accountIdentities(second) }),
      "sent",
    );
    assert.deepEqual(t.bodies.at(-1)!.identities, [gh(null)]);
    assert.deepEqual(reads, [], "building the report reads no credential");
    assert.deepEqual(viewerCalls, [], "and asks GitHub nothing");
  });

  void test("a renamed stored login is carried by the next daily body", async () => {
    const t = setup();
    const account = two();
    assert.equal(await t.send(account), "sent");
    account.set({
      stored: [stored("octocat-renamed", "1")],
      state: signedIn("octocat-renamed", "1"),
    });
    t.advance(25 * HOUR);
    assert.equal(await t.send(account), "sent");
    assert.deepEqual(t.bodies[1]!.identities, [gh("octocat-renamed")]);
  });

  void test("a failed send leaves a report another process wrote meanwhile", async () => {
    const dir = { path: "" };
    const t = setup(
      {
        reported: [gh("octocat")],
        lastAttemptAt: new Date(BASE_TIME.getTime() - HOUR).toISOString(),
      },
      500,
      (path) => {
        dir.path = path;
      },
    );
    const account = fakeAccount({
      host: "github.com",
      stored: [stored("octocat", "1"), stored("hubot", "2")],
      state: signedIn("hubot", "2"),
    });
    t.beforeResponse(() => {
      // Same first entry, a different set: not the report this send claimed.
      writeFileSync(
        join(dir.path, "usage.json"),
        JSON.stringify({ ...t.file(), reported: [gh("hubot"), gh("carol")] }),
      );
    });
    assert.equal(await t.send(account), "send-failed");
    assert.deepEqual(t.file().reported, [gh("hubot"), gh("carol")]);
  });

  void test("a failed send restores the previous report, so the new identity is news again", async () => {
    const t = setup(
      {
        reported: [gh("octocat")],
        lastAttemptAt: new Date(BASE_TIME.getTime() - HOUR).toISOString(),
      },
      500,
    );
    const account = fakeAccount({
      host: "github.com",
      stored: [stored("octocat", "1"), stored("hubot", "2")],
      state: signedIn("hubot", "2"),
    });
    assert.equal(await t.send(account), "send-failed");
    assert.deepEqual(t.file().reported, [gh("octocat")]);
  });
});
