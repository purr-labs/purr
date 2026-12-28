// Single-identity telemetry timing guards (PR 6). These record when one
// identity's report is sent and when it is not, as outcomes and call counts
// only, never the body: the body's shape changes by design in this PR, its
// timing does not (the one ruled exception, a refused credential whose last
// report was anonymous or named another handle, is pinned where it changes).
// Every scenario passes on the base and fails when the change named in its
// title's comment is made. The two scenarios of several hosts' accounts came later, and name
// what is reported too.

import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INTERNAL_HOST, MAX_REPORT_IDENTITIES, type UsageIdentity } from "@purr/usage-wire";
import { processTmpDir } from "./helpers/tmp.ts";

import type { Account, AccountState } from "../src/account/account.ts";
import { hostProfile } from "../src/account/hostProfile.ts";
import type { StoredIdentity } from "../src/account/settings.ts";
import {
  DISCLOSURE_VERSION,
  accountIdentities,
  disarmHeartbeat,
  heartbeat,
  joinReported,
  readUsage,
  reportOnAccountChange,
  scheduleHeartbeat,
  type HeartbeatDeps,
  type UsageFile,
} from "../src/usage.ts";

type FakeAccount = Pick<
  Account,
  "onChange" | "state" | "host" | "identities" | "legacyUnrecorded"
> & {
  /** Updates what the account reports, then emits a change as a transition would. */
  set(next: { host?: string; stored?: StoredIdentity[]; state?: AccountState }): void;
};

const fakeAccount = (initial: {
  host: string;
  stored: StoredIdentity[];
  state: AccountState;
}): FakeAccount => {
  let host = initial.host;
  let stored = initial.stored;
  let state = initial.state;
  const listeners = new Set<() => void>();
  return {
    onChange: (listener) => {
      const wrapped = () => listener({ previous: null, next: null, generation: 0 });
      listeners.add(wrapped);
      return () => listeners.delete(wrapped);
    },
    state: () => state,
    host: () => hostProfile(host),
    identities: () => stored,
    // Nothing stored while signed in: a legacy install whose entry is not written yet.
    legacyUnrecorded: () => stored.length === 0,
    set: (next) => {
      host = next.host ?? host;
      stored = next.stored ?? stored;
      state = next.state ?? state;
      for (const listener of listeners) listener();
    },
  };
};

const reportVia = (account: FakeAccount) => ({ identities: () => accountIdentities(account) });

const BASE_TIME = new Date("2026-10-15T12:00:00.000Z");
const HOUR = 3_600_000;
const reported = (host: string, handle: string | null): UsageIdentity[] => [
  { provider: "github", host, handle, company: null },
];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const stored = (login: string, userId: string): StoredIdentity => ({
  userId,
  login,
  source: "token",
  confirmed: true,
  addedAt: "2026-10-01T00:00:00.000Z",
  color: "purple",
});

const signedIn = (host: string, login: string, userId: string): AccountState => ({
  kind: "signed-in",
  source: "token",
  principal: { host, userId, login },
});

const SIGNED_OUT: AccountState = { kind: "signed-out", reason: "none" };
const REFUSED: AccountState = { kind: "signed-out", reason: "keychain" };

const octocat = () =>
  fakeAccount({
    host: "github.com",
    stored: [stored("octocat", "1")],
    state: signedIn("github.com", "octocat", "1"),
  });

void describe("single-identity telemetry timing", () => {
  const dirs: string[] = [];

  const setup = (
    options: {
      file?: Partial<UsageFile>;
      env?: Record<string, string>;
      endpoint?: string;
      status?: () => number;
    } = {},
  ) => {
    const dir = processTmpDir("purr-telemetry-single-");
    dirs.push(dir);
    const env: NodeJS.ProcessEnv = { ...process.env, PURR_STATE_DIR: dir, ...options.env };
    delete env.CI;
    delete env.DO_NOT_TRACK;
    delete env.PURR_TELEMETRY;
    Object.assign(env, options.env);
    if (options.file) {
      const file: UsageFile = {
        version: 1,
        installId: "8f1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d",
        optOut: false,
        noticeVersion: DISCLOSURE_VERSION,
        noticeShownAt: null,
        lastAttemptAt: null,
        reported: null,
        ...options.file,
      };
      writeFileSync(join(dir, "usage.json"), JSON.stringify(file));
    }
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    let now = new Date(BASE_TIME);
    const deps: Omit<HeartbeatDeps, "identities"> = {
      env,
      endpoint: options.endpoint ?? "https://usage.purr.test/ping",
      now: () => new Date(now),
      fetch: async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        calls.push({ url, init });
        return new Response(null, { status: options.status?.() ?? 204 });
      },
      showNotice: () => false,
      isTTY: false,
      version: "0.2.1",
      os: "linux",
      arch: "x64",
    };
    return {
      dir,
      deps,
      calls,
      advance: (ms: number) => {
        now = new Date(now.getTime() + ms);
      },
      send: (account: FakeAccount) => heartbeat({ ...deps, ...reportVia(account) }),
      readFile: (): UsageFile => {
        const file = readUsage(env);
        assert.ok(file !== null && file !== "unreadable");
        return file;
      },
      /** Polls for a detached heartbeat's call; a send takes the file lock first. */
      untilCalls: async (count: number) => {
        for (let i = 0; i < 100 && calls.length < count; i++) await wait(20);
      },
    };
  };

  afterEach(() => {
    disarmHeartbeat();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  void test("first consented run sends once", async () => {
    const t = setup({ file: {} });
    assert.equal(await t.send(octocat()), "sent");
    assert.equal(t.calls.length, 1);
  });

  void test("same identity within 24 h is debounced", async () => {
    // Fails when the debounce is removed.
    const t = setup({ file: {} });
    const account = octocat();
    assert.equal(await t.send(account), "sent");
    t.advance(HOUR);
    assert.equal(await t.send(account), "debounced");
    assert.equal(t.calls.length, 1);
  });

  void test("consent while signed out, then sign in: sends at once", async () => {
    // Fails when the news rule ignores a new handle.
    const t = setup({ file: {} });
    const account = fakeAccount({ host: "github.com", stored: [], state: SIGNED_OUT });
    assert.equal(await t.send(account), "sent");
    account.set({
      stored: [stored("octocat", "1")],
      state: signedIn("github.com", "octocat", "1"),
    });
    t.advance(HOUR);
    assert.equal(await t.send(account), "sent");
    assert.equal(t.calls.length, 2);
  });

  void test("removing the only identity within 24 h sends nothing", async () => {
    // Fails when an anonymous entry counts as news.
    const t = setup({ file: {} });
    const account = octocat();
    assert.equal(await t.send(account), "sent");
    account.set({ stored: [], state: SIGNED_OUT });
    t.advance(HOUR);
    assert.equal(await t.send(account), "debounced");
    assert.equal(t.calls.length, 1);
  });

  void test("a refused credential, last reported by name, sends nothing", async () => {
    // The last report named octocat; the stored entry is kept and the state is
    // signed out. Fails when an anonymous entry counts as news. The variant
    // whose last report was anonymous is the ruled exception, pinned in Task 4.
    const named = setup({
      file: {
        lastAttemptAt: new Date(BASE_TIME.getTime() - HOUR).toISOString(),
        reported: reported("github.com", "octocat"),
      },
    });
    const refused = fakeAccount({
      host: "github.com",
      stored: [stored("octocat", "1")],
      state: REFUSED,
    });
    assert.equal(await named.send(refused), "debounced");
    assert.equal(named.calls.length, 0);
  });

  void test("switching host within 24 h sends at once", async () => {
    // Fails when the news rule ignores the host.
    const t = setup({ file: {} });
    const account = octocat();
    assert.equal(await t.send(account), "sent");
    account.set({ host: "ghe.example.com", stored: [], state: SIGNED_OUT });
    t.advance(HOUR);
    assert.equal(await t.send(account), "sent");
    assert.equal(t.calls.length, 2);
  });

  void test("switching GHE accounts on one host sends nothing", async () => {
    // Fails when GHE entries are not reduced to one per host.
    const t = setup({ file: {} });
    const account = fakeAccount({
      host: "ghe.example.com",
      stored: [stored("alice", "1")],
      state: signedIn("ghe.example.com", "alice", "1"),
    });
    assert.equal(await t.send(account), "sent");
    account.set({
      stored: [stored("bob", "2")],
      state: signedIn("ghe.example.com", "bob", "2"),
    });
    t.advance(HOUR);
    assert.equal(await t.send(account), "debounced");
    assert.equal(t.calls.length, 1);
  });

  void test("25 h later the same identity sends", async () => {
    const t = setup({ file: {} });
    const account = octocat();
    assert.equal(await t.send(account), "sent");
    t.advance(25 * HOUR);
    assert.equal(await t.send(account), "sent");
    assert.equal(t.calls.length, 2);
  });

  void test("a failed send of a new identity is retried at the next account change, not by the timer", async () => {
    // Fails when the restore of the previous report is removed.
    let failures = 1;
    const t = setup({
      file: {
        lastAttemptAt: new Date(BASE_TIME.getTime() - HOUR).toISOString(),
        reported: reported("github.com", "octocat"),
      },
      status: () => (failures-- > 0 ? 500 : 204),
    });
    const account = fakeAccount({
      host: "github.com",
      stored: [stored("hubot", "2")],
      state: signedIn("github.com", "hubot", "2"),
    });
    assert.equal(await t.send(account), "send-failed");
    assert.equal(t.calls.length, 1);

    // The timer's own re-arm never resends; it is not due for a day.
    scheduleHeartbeat({ ...t.deps, ...reportVia(account) }, { immediate: false });
    await wait(300);
    assert.equal(t.calls.length, 1);

    const stop = reportOnAccountChange([account], t.deps);
    account.set({});
    await t.untilCalls(2);
    stop();
    assert.equal(t.calls.length, 2);
    assert.equal(t.readFile().reported?.[0]?.handle, "hubot");
  });

  void test("a change of any host's account reports every host's, and stops with the rest", async () => {
    const t = setup({ file: {} });
    const dotcom = octocat();
    const ghe = fakeAccount({
      host: "ghe.mycompany.com",
      stored: [stored("mona", "7")],
      state: signedIn("ghe.mycompany.com", "mona", "7"),
    });
    const stop = reportOnAccountChange([dotcom, ghe], t.deps);
    ghe.set({});
    await t.untilCalls(1);
    const both = [...reported("github.com", "octocat"), ...reported("ghe.mycompany.com", null)];
    assert.deepEqual(t.readFile().reported, both);

    // The other's change is heard as well: it names someone new.
    dotcom.set({ stored: [stored("octocat", "1"), stored("hubot", "2")] });
    await t.untilCalls(2);
    assert.equal(t.calls.length, 2);

    stop();
    ghe.set({ host: "ghe.elsewhere.example" });
    dotcom.set({ stored: [stored("third", "3")], state: signedIn("github.com", "third", "3") });
    await wait(200);
    assert.equal(t.calls.length, 2);
  });

  /** `account`, whose identities can't be read the next `fail` times they are asked for. */
  const flaky = (account: FakeAccount) => {
    let failures = 0;
    return {
      ...account,
      identities: () => {
        if (failures === 0) return account.identities();
        failures -= 1;
        throw new Error("settings unreadable");
      },
      fail: (times: number) => {
        failures = times;
      },
    };
  };
  const mona = () =>
    fakeAccount({
      host: "ghe.mycompany.com",
      stored: [stored("mona", "7")],
      state: signedIn("ghe.mycompany.com", "mona", "7"),
    });
  const DOTCOM_ONLY = reported("github.com", "octocat");
  const BOTH = [...DOTCOM_ONLY, ...reported("ghe.mycompany.com", null)];
  /** The identity lists of the reports sent, in order. */
  const sentBy = (calls: readonly { init: RequestInit | undefined }[]): unknown[] =>
    calls.map(({ init }) => {
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      assert.ok(typeof body === "object" && body !== null && "identities" in body);
      return body.identities;
    });

  void test("an account that throws once is left out of that read, and sends no report more", async (ctx) => {
    const logged = ctx.mock.method(console, "error", () => {});
    const t = setup({ file: {} });
    const [dotcom, ghe] = [octocat(), flaky(mona())];
    const stop = reportOnAccountChange([dotcom, ghe], t.deps);
    dotcom.set({});
    await t.untilCalls(1);
    ghe.fail(1);
    dotcom.set({});
    await wait(200);
    dotcom.set({});
    await wait(200);
    stop();
    assert.deepEqual(sentBy(t.calls), [BOTH]);
    assert.deepEqual(t.readFile().reported, BOTH);
    assert.deepEqual(
      logged.mock.calls.map(({ arguments: [, host] }) => host),
      ["ghe.mycompany.com"],
    );
  });

  void test("an account that throws through a due report is missing from it, and in the next", async (ctx) => {
    ctx.mock.method(console, "error", () => {});
    const t = setup({ file: {} });
    const [dotcom, ghe] = [octocat(), flaky(mona())];
    const stop = reportOnAccountChange([dotcom, ghe], t.deps);
    ghe.fail(2);
    dotcom.set({});
    await t.untilCalls(1);
    await wait(200);
    dotcom.set({});
    await t.untilCalls(2);
    dotcom.set({});
    await wait(200);
    stop();
    assert.deepEqual(sentBy(t.calls), [DOTCOM_ONLY, BOTH]);
  });

  void test("when no account of several answers, one entry stands for them, as for one account", async (ctx) => {
    ctx.mock.method(console, "error", () => {});
    for (const accounts of [[flaky(octocat())], [flaky(octocat()), flaky(mona())]]) {
      const t = setup({ file: {} });
      const stop = reportOnAccountChange(accounts, t.deps);
      for (const account of accounts) account.fail(2);
      accounts[0]!.set({});
      await t.untilCalls(1);
      stop();
      assert.deepEqual(sentBy(t.calls), [reported(INTERNAL_HOST, null)]);
    }
  });

  void test("an account whose host can't be read either is left out all the same", async (ctx) => {
    const logged = ctx.mock.method(console, "error", () => {});
    const t = setup({ file: {} });
    const dotcom = octocat();
    const broken = {
      ...mona(),
      host: () => {
        throw new Error("no host");
      },
    };
    const stop = reportOnAccountChange([broken, dotcom], t.deps);
    dotcom.set({});
    await t.untilCalls(1);
    stop();
    assert.deepEqual(sentBy(t.calls), [DOTCOM_ONLY]);
    assert.ok(logged.mock.callCount() > 0);
  });

  void test("an account that can't be let go of keeps none of the others listened to", async (ctx) => {
    const logged = ctx.mock.method(console, "error", () => {});
    const t = setup({ file: {} });
    const [dotcom, ghe] = [octocat(), mona()];
    const stuck = {
      ...ghe,
      onChange: () => () => {
        throw new Error("still listening");
      },
    };
    const stop = reportOnAccountChange([stuck, dotcom], t.deps);
    stop();
    dotcom.set({});
    await wait(200);
    assert.equal(t.calls.length, 0);
    assert.equal(logged.mock.calls[0]?.arguments[1], "ghe.mycompany.com");
  });

  void test("several hosts' entries are one report's: each once, and no more than it may carry", () => {
    const many = Array.from({ length: MAX_REPORT_IDENTITIES }, (_, at) =>
      reported("github.com", `user-${at}`),
    ).flat();
    const [first] = many;
    assert.ok(first);
    assert.deepEqual(joinReported([[first], [first], reported("ghe.mycompany.com", null)]), [
      first,
      ...reported("ghe.mycompany.com", null),
    ]);
    assert.deepEqual(joinReported([many]), many, "one list keeps its order");
    // Every host is named before any host is named twice.
    const others = [...reported("ghe.mycompany.com", null), ...reported("ghe.other.com", null)];
    assert.deepEqual(joinReported([many, [others[0]!], [others[1]!]]), [
      first,
      ...others,
      ...many.slice(1, -2),
    ]);
  });

  void test("410 retires", async () => {
    const t = setup({ file: {}, status: () => 410 });
    assert.equal(await t.send(octocat()), "retired");
    assert.equal(t.readFile().optOut, true);
  });

  void test("request properties", async () => {
    const t = setup({ file: {} });
    assert.equal(await t.send(octocat()), "sent");
    const init = t.calls[0]!.init!;
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    assert.deepEqual(init.headers, { "content-type": "application/json" });

    const http = setup({ file: {}, endpoint: "http://usage.purr.test/ping" });
    assert.equal(await http.send(octocat()), "send-failed");
    assert.equal(http.calls.length, 0);
  });

  void describe("opted out", () => {
    const cases: [string, { file?: Partial<UsageFile>; env?: Record<string, string> }][] = [
      ["file", { file: { optOut: true } }],
      ["PURR_TELEMETRY=0", { file: {}, env: { PURR_TELEMETRY: "0" } }],
      ["DO_NOT_TRACK=1", { file: {}, env: { DO_NOT_TRACK: "1" } }],
      ["CI", { file: {}, env: { CI: "true" } }],
    ];
    for (const [name, options] of cases) {
      void test(`${name}: 0 calls`, async () => {
        const t = setup(options);
        assert.equal(await t.send(octocat()), "opted-out");
        assert.equal(t.calls.length, 0);
      });
    }

    void test("env opt-out creates no usage.json", async () => {
      const t = setup({ env: { PURR_TELEMETRY: "0" } });
      assert.equal(await t.send(octocat()), "opted-out");
      assert.equal(existsSync(join(t.dir, "usage.json")), false);
    });
  });

  void describe("launch path (scheduleHeartbeat's immediate check)", () => {
    void test("at launch, the same identity within 24 h makes no call", async () => {
      // Fails when the immediate check sends regardless.
      const t = setup({
        file: {
          lastAttemptAt: new Date(BASE_TIME.getTime() - HOUR).toISOString(),
          reported: reported("github.com", "octocat"),
        },
      });
      scheduleHeartbeat({ ...t.deps, ...reportVia(octocat()) });
      await wait(300);
      assert.equal(t.calls.length, 0);
    });

    void test("at launch, a host or handle changed while purr was closed makes one call", async () => {
      // Fails when the isNewIdentity term leaves the immediate condition.
      const lastAttemptAt = new Date(BASE_TIME.getTime() - HOUR).toISOString();
      const handle = setup({
        file: { lastAttemptAt, reported: reported("github.com", "hubot") },
      });
      scheduleHeartbeat({ ...handle.deps, ...reportVia(octocat()) });
      await handle.untilCalls(1);
      await wait(100);
      assert.equal(handle.calls.length, 1);
      disarmHeartbeat();

      const host = setup({
        file: { lastAttemptAt, reported: reported("ghe.example.com", null) },
      });
      scheduleHeartbeat({ ...host.deps, ...reportVia(octocat()) });
      await host.untilCalls(1);
      await wait(100);
      assert.equal(host.calls.length, 1);
    });
  });
});
