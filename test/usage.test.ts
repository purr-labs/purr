/* oxlint-disable typescript/no-unsafe-type-assertion */

import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processTmpDir } from "./helpers/tmp.ts";

import {
  INTERNAL_HOST,
  IP_ADDRESS,
  isWireHost,
  usageReportSchema,
  type UsageIdentity,
  type UsageReport,
} from "@purr/usage-wire";
import { USAGE_ENDPOINT, USAGE_PATH } from "@purr/constants";
import { VERSION } from "../src/version.ts";
import { hostProfile, isValidHost, validateHost } from "../src/account/hostProfile.ts";
import type { Account, AccountState } from "../src/account/account.ts";
import type { StoredIdentity } from "../src/account/settings.ts";

import {
  DISCLOSURE_VERSION,
  NOTICE,
  TERMINAL_NOTICE,
  heartbeat,
  readUsage,
  loadUsage,
  updateUsage,
  setOptOut,
  usagePayload,
  formatTelemetryStatus,
  recordDisclosure,
  scheduleHeartbeat,
  reportOnAccountChange,
  disarmHeartbeat,
  classifyHost,
  accountIdentities,
  usageIdentity,
  UNRESOLVED_HOST,
  optedOut,
  type HeartbeatDeps,
  type UsageFile,
  CLI_ENABLE_HINT,
  markNoticeShown,
} from "../src/usage.ts";

interface HarnessOptions {
  env?: Record<string, string | undefined>;
  initialFile?: Partial<UsageFile>;
  login?: string | null | (() => string | null);
  host?: string | (() => string);
  identities?: () => UsageIdentity[];
  fetchStatus?: number;
  fetchHandler?: (url: string, init?: RequestInit) => Promise<Response>;
  endpoint?: string;
  isTTY?: boolean;
  now?: Date;
}

interface HarnessCall {
  url: string;
  init?: RequestInit;
  body: UsageReport;
}

const TEST_UUID = "8f1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";
const BASE_TIME = new Date("2026-10-15T12:00:00.000Z");

const setupHarness = (options: HarnessOptions = {}) => {
  const dir = processTmpDir("purr-usage-test-");
  const cleanEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PURR_STATE_DIR: dir,
  };

  // The test runner or machine environment may set CI, DO_NOT_TRACK or PURR_TELEMETRY.
  // Tests get a clean baseline unless explicitly passed in options.env.
  delete cleanEnv.CI;
  delete cleanEnv.DO_NOT_TRACK;
  delete cleanEnv.PURR_TELEMETRY;

  if (options.env) {
    for (const [key, val] of Object.entries(options.env)) {
      if (val === undefined) {
        delete cleanEnv[key];
      } else {
        cleanEnv[key] = val;
      }
    }
  }

  if (options.initialFile) {
    const file: UsageFile = {
      version: 1,
      installId: TEST_UUID,
      optOut: false,
      noticeVersion: DISCLOSURE_VERSION,
      noticeShownAt: null,
      lastAttemptAt: null,
      reported: null,
      ...options.initialFile,
    };
    writeFileSync(join(dir, "usage.json"), JSON.stringify(file, null, 2));
  }

  const calls: HarnessCall[] = [];
  let currentTime = options.now ? new Date(options.now) : new Date(BASE_TIME);

  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let body: any = null;
    if (init?.body) {
      body = JSON.parse(init.body as string);
    }
    calls.push({ url, init, body });

    if (options.fetchHandler) {
      return options.fetchHandler(url, init);
    }

    const status = options.fetchStatus ?? 204;
    return new Response(null, { status });
  };

  const isTTY = options.isTTY ?? true;
  let noticeShownCount = 0;

  const showNotice = (): boolean => {
    if (!isTTY) return false;
    noticeShownCount++;
    return true;
  };

  let identitiesFn: () => UsageIdentity[];
  if (options.identities) {
    identitiesFn = options.identities;
  } else {
    let loginFn: () => string | null;
    if (typeof options.login === "function") {
      loginFn = options.login;
    } else {
      const staticLogin = options.login !== undefined ? options.login : "octocat";
      loginFn = () => staticLogin;
    }
    let hostFn: () => string;
    if (typeof options.host === "function") {
      hostFn = options.host;
    } else {
      const staticHost = options.host !== undefined ? options.host : "github.com";
      hostFn = () => staticHost;
    }
    identitiesFn = () => [usageIdentity(hostFn(), loginFn())];
  }

  const deps: HeartbeatDeps = {
    env: cleanEnv,
    endpoint: options.endpoint ?? "https://usage.purr.test/ping",
    now: () => new Date(currentTime),
    fetch: mockFetch,
    identities: identitiesFn,
    showNotice,
    isTTY,
    version: VERSION,
    os: "darwin",
    arch: "arm64",
  };

  return {
    dir,
    cleanEnv,
    calls,
    deps,
    getNoticeShownCount: () => noticeShownCount,
    advanceTime: (ms: number) => {
      currentTime = new Date(currentTime.getTime() + ms);
    },
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

const principal = (host: string) => ({ host, userId: "1", login: "octocat" });
// A re-armed heartbeat runs detached; give it time to take the lock and send.
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

void describe("src/usage.ts", () => {
  let harnesses: ReturnType<typeof setupHarness>[] = [];

  const harness = (options: HarnessOptions = {}) => {
    const h = setupHarness(options);
    harnesses.push(h);
    return h;
  };

  afterEach(() => {
    disarmHeartbeat();
    for (const h of harnesses) {
      h.cleanup();
    }
    harnesses = [];
  });

  void describe("constants and types", () => {
    void test("DISCLOSURE_VERSION is 1", () => {
      assert.equal(DISCLOSURE_VERSION, 1);
    });

    void test("USAGE_ENDPOINT is an https URL on the path the endpoint answers", () => {
      const url = new URL(USAGE_ENDPOINT);
      assert.equal(url.protocol, "https:");
      assert.equal(url.pathname, USAGE_PATH);
    });

    void test("NOTICE states what is collected, and leaves the call to action out", () => {
      assert.ok(NOTICE.includes("usernames of the github.com accounts"));
      assert.ok(/install\s+ID/.test(NOTICE));
      assert.ok(NOTICE.includes("version"));
      assert.ok(NOTICE.includes("OS"));
      // The switches belong to the surface, not the body: the dialog has
      // buttons and the terminal has a command, and the shared text must
      // not tell a GUI user to run something.
      assert.ok(!NOTICE.includes("PURR_TELEMETRY=0"));
      assert.ok(!NOTICE.includes("DO_NOT_TRACK=1"));
      assert.ok(!NOTICE.includes("purr telemetry off"));
      // The link is the surface's to add: a button in the dialog, a URL in the terminal.
      assert.ok(!NOTICE.includes("PRIVACY.md"));
      assert.ok(TERMINAL_NOTICE.startsWith(NOTICE));
      assert.ok(TERMINAL_NOTICE.endsWith("PRIVACY.md"));
      assert.ok(!NOTICE.includes("anonymous"));
      // The EULA allows use at work; the notice must never suggest otherwise.
      assert.ok(NOTICE.includes("free to use, including at work"));
      assert.ok(!NOTICE.includes("non-commercial"));
      // The terminal's call to action lives separately, and says plainly
      // that nothing is sent until the user acts.
      assert.ok(CLI_ENABLE_HINT.includes("purr telemetry on"));
      assert.ok(CLI_ENABLE_HINT.includes("Nothing is sent from the terminal"));
    });

    void test('NOTICE mentions usernames of github.com accounts and never the old "your GitHub username"', () => {
      assert.ok(NOTICE.includes("usernames of the github.com accounts"));
      assert.ok(!NOTICE.includes("your GitHub username"));
    });

    void test("NOTICE says an account is reported from when it is added until it is removed", () => {
      assert.ok(/from when you add one until you remove it/.test(NOTICE));
      assert.ok(/even while its sign-in\s+has expired/.test(NOTICE));
    });

    void test("NOTICE states the Enterprise company-only rule and the add/switch-server triggers", () => {
      assert.ok(/only which company they\s+belong to/.test(NOTICE));
      assert.ok(NOTICE.includes("never the username"));
      assert.ok(NOTICE.includes("when you add an account or switch servers"));
      assert.ok(!NOTICE.includes("sign in or switch"));
    });
  });

  void describe("optOut logic", () => {
    void test("optedOut returns true when state.optOut is true", () => {
      assert.equal(
        optedOut(
          {
            version: 1,
            installId: TEST_UUID,
            optOut: true,
            noticeVersion: DISCLOSURE_VERSION,
            noticeShownAt: null,
            lastAttemptAt: null,
            reported: null,
          },
          {},
        ),
        true,
      );
    });

    void test("optedOut returns true when PURR_TELEMETRY=0", () => {
      assert.equal(optedOut(null, { PURR_TELEMETRY: "0" }), true);
    });

    void test("optedOut returns false when PURR_TELEMETRY=1", () => {
      assert.equal(optedOut(null, { PURR_TELEMETRY: "1" }), false);
    });

    void test("optedOut returns true when DO_NOT_TRACK=1", () => {
      assert.equal(optedOut(null, { DO_NOT_TRACK: "1" }), true);
    });

    void test("optedOut returns false when DO_NOT_TRACK=0", () => {
      assert.equal(optedOut(null, { DO_NOT_TRACK: "0" }), false);
    });

    void test("optedOut returns true when CI is present, including empty string", () => {
      assert.equal(optedOut(null, { CI: "" }), true);
      assert.equal(optedOut(null, { CI: "true" }), true);
      assert.equal(optedOut(null, { CI: "1" }), true);
    });

    void test("optedOut returns false when state is null and no env switches are set", () => {
      assert.equal(optedOut(null, {}), false);
    });
  });

  void describe("readUsage()", () => {
    void test("reads the last reported identity, and tolerates its absence", () => {
      const { dir, cleanEnv } = harness();
      const base = { version: 1, installId: TEST_UUID, optOut: false, noticeVersion: 1 };
      const read = (extra: object) => {
        writeFileSync(join(dir, "usage.json"), JSON.stringify({ ...base, ...extra }));
        const state = readUsage(cleanEnv);
        return state !== null && state !== "unreadable" ? state.reported : "unreadable";
      };
      // A file written before identities were recorded.
      assert.equal(read({}), null);
      assert.equal(read({ reported: { host: 7 } }), null);
      // An array with any invalid entry (for example an unknown provider from a
      // newer build) reads as null, never [] — [] would make the current
      // identity count as news and resend at launch.
      assert.equal(
        read({
          reported: [{ provider: "azure", host: "github.com", handle: null, company: null }],
        }),
        null,
      );
      assert.equal(read({ reported: [7] }), null);
      assert.equal(read({ reported: [] }), null);
      const valid = [
        { provider: "github", host: "github.com", handle: "octocat", company: null },
        { provider: "github", host: "github.com", handle: null, company: "acme" },
      ];
      assert.deepEqual(read({ reported: valid }), valid);
      assert.deepEqual(read({ reported: { login: null, host: "github.com" } }), [
        usageIdentity("github.com", null),
      ]);
    });

    void test("never creates the state file when absent and returns null", () => {
      const { dir, cleanEnv } = harness();
      assert.equal(readUsage(cleanEnv), null);
      assert.equal(existsSync(join(dir, "usage.json")), false);
    });

    void test("reads a valid usage.json file", () => {
      const { cleanEnv } = harness({
        initialFile: { optOut: false, noticeVersion: DISCLOSURE_VERSION },
      });
      const state = readUsage(cleanEnv);
      assert.notEqual(state, null);
      assert.notEqual(state, "unreadable");
      if (typeof state === "object" && state !== null) {
        assert.equal(state.optOut, false);
        assert.equal(state.noticeVersion, DISCLOSURE_VERSION);
        assert.equal(state.installId, TEST_UUID);
      }
    });

    void test("returns 'unreadable' on corrupt JSON and never replaces it", () => {
      const { dir, cleanEnv } = harness();
      writeFileSync(join(dir, "usage.json"), "NOT VALID JSON {{{{");
      assert.equal(readUsage(cleanEnv), "unreadable");
      assert.equal(readFileSync(join(dir, "usage.json"), "utf8"), "NOT VALID JSON {{{{");
    });
  });

  void describe("four off switches matrix in heartbeat", () => {
    void test("DO_NOT_TRACK creates no state file at all", async () => {
      const { dir, calls, deps } = harness({ env: { DO_NOT_TRACK: "1" } });
      assert.equal(await heartbeat(deps), "opted-out");
      assert.equal(calls.length, 0);
      assert.equal(existsSync(join(dir, "usage.json")), false);
    });

    void test("PURR_TELEMETRY=0 creates no state file at all", async () => {
      const { dir, calls, deps } = harness({ env: { PURR_TELEMETRY: "0" } });
      assert.equal(await heartbeat(deps), "opted-out");
      assert.equal(calls.length, 0);
      assert.equal(existsSync(join(dir, "usage.json")), false);
    });

    void test("CI='' (present but empty) creates no state file at all", async () => {
      const { dir, calls, deps } = harness({ env: { CI: "" } });
      assert.equal(await heartbeat(deps), "opted-out");
      assert.equal(calls.length, 0);
      assert.equal(existsSync(join(dir, "usage.json")), false);
    });

    void test("state with optOut: true sends nothing and does not modify file", async () => {
      const { calls, deps, cleanEnv } = harness({
        initialFile: { optOut: true, noticeVersion: DISCLOSURE_VERSION },
      });
      assert.equal(await heartbeat(deps), "opted-out");
      assert.equal(calls.length, 0);
      const state = readUsage(cleanEnv);
      assert.equal(typeof state, "object");
      if (typeof state === "object" && state !== null) {
        assert.equal(state.optOut, true);
        assert.equal(state.lastAttemptAt, null);
      }
    });
  });

  void describe("disclosure gate", () => {
    void test("first run with no noticeVersion shows notice and returns without sending", async () => {
      const { calls, deps, getNoticeShownCount } = harness();
      const outcome = await heartbeat(deps);
      assert.equal(outcome, "notice-shown");
      assert.equal(getNoticeShownCount(), 1);
      assert.equal(calls.length, 0);
    });

    void test("state with no noticeVersion re-shows the notice", async () => {
      // Missing noticeVersion must read as 0, not undefined. undefined < DISCLOSURE_VERSION is false in JS!
      const { dir, calls, deps, getNoticeShownCount } = harness();
      writeFileSync(
        join(dir, "usage.json"),
        JSON.stringify({
          version: 1,
          installId: TEST_UUID,
          optOut: false,
          lastAttemptAt: null,
        }),
      );
      const outcome = await heartbeat(deps);
      assert.equal(outcome, "notice-shown");
      assert.equal(getNoticeShownCount(), 1);
      assert.equal(calls.length, 0);
    });

    // Same state as the 0 case while the constant is 1; it guards every later bump.
    void test("a notice older than the current one re-shows and does not send", async () => {
      const { calls, deps, getNoticeShownCount } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION - 1 },
      });
      const outcome = await heartbeat(deps);
      assert.equal(outcome, "notice-shown");
      assert.equal(getNoticeShownCount(), 1);
      assert.equal(calls.length, 0);
    });

    void test("CLI run with stderr piped to a file (non-TTY) ten times: never recorded, never sent", async () => {
      const { calls, deps, cleanEnv, getNoticeShownCount } = harness({
        isTTY: false,
      });

      for (let i = 0; i < 10; i++) {
        const outcome = await heartbeat(deps);
        assert.equal(outcome, "notice-not-shown");
        assert.equal(calls.length, 0);
        assert.equal(getNoticeShownCount(), 0);
      }

      const state = readUsage(cleanEnv);
      if (typeof state === "object" && state !== null) {
        assert.equal(state.noticeVersion ?? 0, 0);
      }
    });

    void test("--no-telemetry at install writes optOut: true and leaves noticeVersion at 0", async () => {
      const { dir, cleanEnv } = harness();
      // Simulating install time:
      writeFileSync(
        join(dir, "usage.json"),
        JSON.stringify({
          version: 1,
          installId: TEST_UUID,
          optOut: true,
          noticeVersion: 0,
          noticeShownAt: null,
          lastAttemptAt: null,
          reported: null,
        }),
      );

      // Re-enabling via setOptOut(false)
      await setOptOut(false, cleanEnv);

      // Subsequent heartbeat must show notice BEFORE any send
      const { calls, deps, getNoticeShownCount } = harness({
        initialFile: { optOut: false, noticeVersion: 0 },
      });
      const outcome = await heartbeat(deps);
      assert.equal(outcome, "notice-shown");
      assert.equal(getNoticeShownCount(), 1);
      assert.equal(calls.length, 0);
    });
  });

  void describe("a new identity is reported at once", () => {
    // The first-run flow: OK is pressed before signing in, then the user
    // signs in. Waiting for tomorrow's report would leave them unnamed.
    const who = { login: null as string | null, host: "github.com" };
    const identities = () => [usageIdentity(who.host, who.login)];

    void test("first run: OK while signed out, then sign in, sends the username now", async () => {
      who.login = null;
      who.host = "github.com";
      const { calls, deps, advanceTime } = harness({ initialFile: {}, identities });

      assert.equal(await heartbeat(deps), "sent");
      assert.equal(calls[0]!.body.identities[0]!.handle, null);

      advanceTime(60_000);
      who.login = "octocat";
      assert.equal(await heartbeat(deps), "sent");
      assert.equal(calls.length, 2);
      assert.equal(calls[1]!.body.identities[0]!.handle, "octocat");
      assert.equal(calls[1]!.body.installId, calls[0]!.body.installId);
    });

    void test("switching accounts sends the new username now", async () => {
      who.login = "octocat";
      who.host = "github.com";
      const { calls, deps, advanceTime } = harness({ initialFile: {}, identities });
      assert.equal(await heartbeat(deps), "sent");

      advanceTime(60_000);
      who.login = "hubot";
      assert.equal(await heartbeat(deps), "sent");
      assert.equal(calls[1]!.body.identities[0]!.handle, "hubot");
    });

    void test("moving to an Enterprise host sends the new host now", async () => {
      who.login = "octocat";
      who.host = "github.com";
      const { calls, deps, advanceTime } = harness({ initialFile: {}, identities });
      assert.equal(await heartbeat(deps), "sent");

      advanceTime(60_000);
      who.login = null;
      who.host = "github.acme.com";
      assert.equal(await heartbeat(deps), "sent");
      assert.deepEqual(
        [calls[1]!.body.identities[0]!.handle, calls[1]!.body.identities[0]!.host],
        [null, "github.acme.com"],
      );
    });

    void test("signing out, or the same identity again, waits for the day", async () => {
      who.login = "octocat";
      who.host = "github.com";
      const { calls, deps, advanceTime } = harness({ initialFile: {}, identities });
      assert.equal(await heartbeat(deps), "sent");

      advanceTime(60_000);
      assert.equal(await heartbeat(deps), "debounced");
      who.login = null;
      assert.equal(await heartbeat(deps), "debounced");
      who.login = "OctoCat"; // logins are case-insensitive
      assert.equal(await heartbeat(deps), "debounced");
      assert.equal(calls.length, 1);
    });

    void test("without consent nothing is sent, whoever is signed in", async () => {
      who.login = "octocat";
      who.host = "github.com";
      const { calls, deps } = harness({
        initialFile: { noticeVersion: 0 },
        identities,
        isTTY: false,
      });
      assert.notEqual(await heartbeat(deps), "sent");
      assert.equal(calls.length, 0);
    });

    void test("a new identity seen at startup is reported at once", async () => {
      // OK pressed signed out, purr quit, `gh auth login`, purr relaunched:
      // no account change happens in-process, so startup must notice.
      who.login = "octocat";
      who.host = "github.com";
      const { calls, deps } = harness({
        initialFile: {
          lastAttemptAt: new Date(BASE_TIME.getTime() - 60 * 60_000).toISOString(),
          reported: [usageIdentity("github.com", null)],
        },
        identities,
      });
      scheduleHeartbeat(deps);
      await settle();
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.body.identities[0]!.handle, "octocat");
    });

    void test("startup with the identity already reported waits for the day", async () => {
      who.login = "octocat";
      who.host = "github.com";
      const { calls, deps } = harness({
        initialFile: {
          lastAttemptAt: new Date(BASE_TIME.getTime() - 60 * 60_000).toISOString(),
          reported: [usageIdentity("github.com", "octocat")],
        },
        identities,
      });
      scheduleHeartbeat(deps);
      await settle();
      assert.equal(calls.length, 0);
    });

    void test("a failed new-identity report at startup is not retried in a loop", async () => {
      // Offline, or behind a proxy that blocks the endpoint: one attempt,
      // then the next real event (account change, restart, the daily timer).
      who.login = "octocat";
      who.host = "github.com";
      const { calls, deps } = harness({
        initialFile: {
          lastAttemptAt: new Date(BASE_TIME.getTime() - 60 * 60_000).toISOString(),
          reported: [usageIdentity("github.com", null)],
        },
        identities,
        fetchStatus: 429,
      });
      scheduleHeartbeat(deps);
      await settle();
      assert.equal(calls.length, 1);
    });

    void test("an old usage.json reported object does not resend the same identity at once", async () => {
      // Written by the build before the identity list: { login, host } with the
      // host already classified. Both wire sentinels stay as stored.
      const rows: {
        reported: { login: string | null; host: string };
        host: string;
        login: string | null;
      }[] = [
        {
          reported: { login: "octocat", host: "github.com" },
          host: "github.com",
          login: "octocat",
        },
        { reported: { login: null, host: IP_ADDRESS }, host: "10.0.0.5", login: null },
        { reported: { login: null, host: INTERNAL_HOST }, host: "ghe.internal", login: null },
        {
          reported: { login: "jane_acme", host: "github.com" },
          host: "github.com",
          login: "jane_acme",
        },
      ];
      for (const row of rows) {
        const initialFile = {
          lastAttemptAt: new Date(BASE_TIME.getTime() - 60 * 60_000).toISOString(),
          reported: row.reported as unknown as UsageFile["reported"],
        };
        const viaHeartbeat = harness({ initialFile, host: row.host, login: row.login });
        assert.equal(await heartbeat(viaHeartbeat.deps), "debounced", JSON.stringify(row));
        assert.equal(viaHeartbeat.calls.length, 0);

        const atLaunch = harness({ initialFile, host: row.host, login: row.login });
        scheduleHeartbeat(atLaunch.deps);
        await settle();
        disarmHeartbeat();
        assert.equal(atLaunch.calls.length, 0, JSON.stringify(row));
      }
    });

    void test("a report that failed is sent again at the next chance", async () => {
      who.login = "octocat";
      who.host = "github.com";
      let status = 204;
      const { calls, deps, advanceTime } = harness({
        initialFile: {},
        identities,
        fetchHandler: async () => new Response(null, { status }),
      });
      assert.equal(await heartbeat(deps), "sent");

      advanceTime(60_000);
      who.login = "hubot";
      status = 429; // the rate limit, during quick switching
      assert.equal(await heartbeat(deps), "send-failed");

      advanceTime(60_000);
      status = 204;
      assert.equal(await heartbeat(deps), "sent");
      assert.deepEqual(
        calls.map((c) => c.body.identities[0]!.handle),
        ["octocat", "hubot", "hubot"],
      );
    });

    void test("an account change triggers the report", async () => {
      who.login = null;
      who.host = "github.com";
      const { calls, deps, advanceTime } = harness({ initialFile: {}, identities });
      assert.equal(await heartbeat(deps), "sent");
      advanceTime(60_000);

      let listener: Parameters<Account["onChange"]>[0] | null = null;
      const account: Pick<
        Account,
        "onChange" | "state" | "host" | "identities" | "legacyUnrecorded"
      > = {
        onChange: (l) => {
          listener = l;
          return () => {
            listener = null;
          };
        },
        state: () => ({ kind: "signed-in", source: "app", principal: principal("github.com") }),
        host: () => hostProfile("github.com"),
        identities: () => [],
        // A legacy install: its signed-in user has no entry yet.
        legacyUnrecorded: () => true,
      };
      const stop = reportOnAccountChange([account], deps);
      listener!({ previous: null, next: principal("github.com"), generation: 2 });
      await settle();
      stop();

      assert.equal(calls.length, 2);
      assert.equal(calls[1]!.body.identities[0]!.handle, "octocat");
      assert.equal(listener, null);
    });
  });

  void describe("debounce", () => {
    void test("under 24h since lastAttemptAt returns debounced without sending", async () => {
      const attemptTime = new Date("2026-10-15T00:00:00.000Z");
      const checkTime = new Date("2026-10-15T23:00:00.000Z"); // 23h later
      const { calls, deps } = harness({
        initialFile: {
          lastAttemptAt: attemptTime.toISOString(),
          noticeVersion: DISCLOSURE_VERSION,
          noticeShownAt: null,
        },
        now: checkTime,
      });

      assert.equal(await heartbeat(deps), "debounced");
      assert.equal(calls.length, 0);
    });

    void test("at or over 24h since lastAttemptAt claims window and sends", async () => {
      const attemptTime = new Date("2026-10-15T00:00:00.000Z");
      const checkTime = new Date("2026-10-16T01:00:00.000Z"); // 25h later
      const { calls, deps, cleanEnv } = harness({
        initialFile: {
          lastAttemptAt: attemptTime.toISOString(),
          noticeVersion: DISCLOSURE_VERSION,
          noticeShownAt: null,
        },
        now: checkTime,
      });

      assert.equal(await heartbeat(deps), "sent");
      assert.equal(calls.length, 1);
      const state = readUsage(cleanEnv);
      if (typeof state === "object" && state !== null) {
        assert.equal(state.lastAttemptAt, checkTime.toISOString());
      }
    });
  });

  void describe("payload and endpoint constraints", () => {
    void test("payload has exactly installId, version, os, arch and identities", async () => {
      const { calls, deps } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION },
        login: "octocat",
      });

      assert.equal(await heartbeat(deps), "sent");
      assert.equal(calls.length, 1);
      const payload = calls[0]!.body;
      assert.deepEqual(Object.keys(payload).toSorted(), [
        "arch",
        "identities",
        "installId",
        "os",
        "version",
      ]);
      for (const entry of payload.identities) {
        assert.deepEqual(Object.keys(entry).toSorted(), ["company", "handle", "host", "provider"]);
      }
      assert.deepEqual(payload, {
        installId: TEST_UUID,
        version: VERSION,
        os: "darwin",
        arch: "arm64",
        identities: [{ provider: "github", host: "github.com", handle: "octocat", company: null }],
      });
      const body = JSON.stringify(payload);
      for (const word of ["token", "userId", "email", "@"]) {
        assert.ok(!body.includes(word), word);
      }
    });

    void test("no signed-in github.com account sends an anonymous entry", async () => {
      const { calls, deps } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION },
        login: null,
      });

      assert.equal(await heartbeat(deps), "sent");
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.body.identities[0]!.handle, null);
    });

    void test("a throwing username source still sends an anonymous entry", async () => {
      const { calls, deps } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION },
        login: () => {
          throw new Error("account torn down");
        },
      });

      assert.equal(await heartbeat(deps), "sent");
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.body.identities[0]!.handle, null);
    });

    void test("non-https endpoint is refused without calling fetch", async () => {
      const { calls, deps } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION },
        endpoint: "http://insecure.purr.test/ping",
      });

      assert.equal(await heartbeat(deps), "send-failed");
      assert.equal(calls.length, 0);
    });

    void test("fetch is called with redirect: 'error'", async () => {
      const { calls, deps } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION },
      });

      assert.equal(await heartbeat(deps), "sent");
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.init?.redirect, "error");
    });

    void test("empty endpoint returns 'no-endpoint'", async () => {
      const { calls, deps } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION },
        endpoint: "",
      });

      assert.equal(await heartbeat(deps), "no-endpoint");
      assert.equal(calls.length, 0);
    });

    void test("410 Gone kill switch returns retired and permanently opts out", async () => {
      const { calls, deps, cleanEnv } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION },
        fetchStatus: 410,
      });

      assert.equal(await heartbeat(deps), "retired");
      assert.equal(calls.length, 1);
      const state = readUsage(cleanEnv);
      if (typeof state === "object" && state !== null) {
        assert.equal(state.optOut, true);
      }
    });
  });

  void describe("concurrency and the lock protocol", () => {
    void test("two processes start together: exactly one claims and sends", async () => {
      const { calls, deps } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION, lastAttemptAt: null },
      });

      const [resA, resB] = await Promise.all([heartbeat(deps), heartbeat(deps)]);

      const outcomes = [resA, resB].toSorted();
      assert.deepEqual(outcomes, ["debounced", "sent"]);
      assert.equal(calls.length, 1);
    });

    void test("breaks a stale lock older than 5s with token verification", async () => {
      const { dir, deps } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION, lastAttemptAt: null },
      });

      // Write a stale lock (> 5s old)
      const staleToken = "old-stale-token-123";
      const sixSecondsAgo = new Date(Date.now() - 6000).toISOString();
      writeFileSync(
        join(dir, "usage.lock"),
        JSON.stringify({ token: staleToken, startedAt: sixSecondsAgo }),
      );

      const outcome = await heartbeat(deps);
      assert.equal(outcome, "sent");
      assert.equal(existsSync(join(dir, "usage.lock")), false);
    });

    void test("returns 'locked' when active lock cannot be acquired within budget", async () => {
      const { dir, deps } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION, lastAttemptAt: null },
      });

      // Write an active lock (< 5s old)
      const freshLock = new Date().toISOString();
      writeFileSync(
        join(dir, "usage.lock"),
        JSON.stringify({ token: "active-lock-token", startedAt: freshLock }),
      );

      const outcome = await heartbeat(deps);
      assert.equal(outcome, "locked");
    });
  });

  void describe("failure fail-closed semantics", () => {
    void test("corrupt state suspends sending instead of regenerating opted-in", async () => {
      const { dir, calls, deps } = harness();
      writeFileSync(join(dir, "usage.json"), "corrupted JSON {");

      assert.equal(await heartbeat(deps), "state-unreadable");
      assert.equal(calls.length, 0);
      assert.equal(readFileSync(join(dir, "usage.json"), "utf8"), "corrupted JSON {");
    });
  });

  void describe("formatTelemetryStatus()", () => {
    void test("reports effective state, install ID, prospective payload, and lastAttemptAt", () => {
      const { cleanEnv } = harness({
        initialFile: {
          installId: TEST_UUID,
          noticeVersion: DISCLOSURE_VERSION,
          noticeShownAt: null,
          optOut: false,
          lastAttemptAt: "2026-10-15T08:00:00.000Z",
        },
      });

      const status = formatTelemetryStatus(cleanEnv);
      assert.ok(status.includes(TEST_UUID));
      assert.ok(status.includes("last attempted"));
      assert.ok(!status.includes("last sent"));
      assert.ok(status.includes(VERSION));
      assert.ok(!status.includes("anonymous"));
    });

    void test("reports reason when off via DO_NOT_TRACK", () => {
      const { dir, cleanEnv } = harness({
        env: { DO_NOT_TRACK: "1" },
      });

      const status = formatTelemetryStatus(cleanEnv);
      assert.ok(status.toLowerCase().includes("do_not_track"));
      assert.equal(existsSync(join(dir, "usage.json")), false);
    });

    void test("reports reason when off via CI", () => {
      const { dir, cleanEnv } = harness({
        env: { CI: "1" },
      });

      const status = formatTelemetryStatus(cleanEnv);
      assert.ok(status.toLowerCase().includes("ci"));
      assert.equal(existsSync(join(dir, "usage.json")), false);
    });

    void test("reports reason when off via PURR_TELEMETRY=0", () => {
      const { dir, cleanEnv } = harness({
        env: { PURR_TELEMETRY: "0" },
      });

      const status = formatTelemetryStatus(cleanEnv);
      assert.ok(status.toLowerCase().includes("purr_telemetry"));
      assert.equal(existsSync(join(dir, "usage.json")), false);
    });

    void test("reports reason when off via user optOut", () => {
      const { cleanEnv } = harness({
        initialFile: { optOut: true, noticeVersion: DISCLOSURE_VERSION },
      });

      const status = formatTelemetryStatus(cleanEnv);
      assert.ok(status.toLowerCase().includes("turned it off"));
    });
  });

  void describe("scheduleHeartbeat()", () => {
    void test("does not arm timer when opted out", () => {
      const { deps } = harness({
        env: { DO_NOT_TRACK: "1" },
      });
      const timer = scheduleHeartbeat(deps);
      assert.equal(timer, null);
    });

    void test("does not arm timer when undisclosed", () => {
      const { deps } = harness({
        initialFile: { noticeVersion: 0 },
      });
      const timer = scheduleHeartbeat(deps);
      assert.equal(timer, null);
    });

    void test("does not arm timer when endpoint is empty", () => {
      const { deps } = harness({
        initialFile: { noticeVersion: DISCLOSURE_VERSION },
        endpoint: "",
      });
      const timer = scheduleHeartbeat(deps);
      assert.equal(timer, null);
    });

    void test("arms timer with a 60s floor on delay", () => {
      const { deps } = harness({
        initialFile: {
          noticeVersion: DISCLOSURE_VERSION,
          noticeShownAt: null,
          lastAttemptAt: "2026-10-15T12:00:00.000Z",
          reported: null,
        },
        now: new Date("2026-10-16T15:00:00.000Z"), // Overdue!
      });

      const handle = scheduleHeartbeat(deps);
      assert.notEqual(handle, null);
      // Second call replaces existing timer (one scheduler per process)
      const handle2 = scheduleHeartbeat(deps);
      assert.notEqual(handle2, null);
    });
  });

  void describe("re-arming on consent changes", () => {
    void test("dismissing the notice re-arms the timer a surface armed, with its username", async () => {
      const { calls, deps, cleanEnv } = harness({
        initialFile: { noticeVersion: 0, lastAttemptAt: null },
      });
      assert.equal(scheduleHeartbeat(deps), null); // undisclosed: armed, not running

      await recordDisclosure("gui", cleanEnv);
      await settle();

      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.body.identities[0]!.handle, "octocat");
    });

    void test("a process that never armed the timer sends nothing on a consent change", async () => {
      const { calls, cleanEnv } = harness({ initialFile: { noticeVersion: 0 } });

      await recordDisclosure("gui", cleanEnv);
      await settle();

      assert.equal(calls.length, 0);
    });
  });

  void describe("setOptOut()", () => {
    void test("setOptOut toggles optOut in usage.json", async () => {
      const { cleanEnv } = harness({
        initialFile: { optOut: false, noticeVersion: DISCLOSURE_VERSION },
      });

      await setOptOut(true, cleanEnv);
      const s1 = readUsage(cleanEnv);
      assert.equal(typeof s1, "object");
      if (typeof s1 === "object" && s1 !== null) {
        assert.equal(s1.optOut, true);
      }

      await setOptOut(false, cleanEnv);
      const s2 = readUsage(cleanEnv);
      assert.equal(typeof s2, "object");
      if (typeof s2 === "object" && s2 !== null) {
        assert.equal(s2.optOut, false);
      }
    });
  });

  void describe("lifecycle functions: loadUsage, updateUsage, usagePayload, recordDisclosure", () => {
    void test("loadUsage creates the state file when called explicitly", () => {
      const { dir, cleanEnv } = harness();
      assert.equal(existsSync(join(dir, "usage.json")), false);
      const created = loadUsage(cleanEnv);
      assert.equal(created.version, 1);
      // Null until the first send mints one: storing an identifier before
      // the user has agreed to be identified is the thing to avoid.
      assert.equal(created.installId, null);
      assert.equal(created.optOut, false);
      assert.equal(created.noticeVersion, 0);
      assert.equal(existsSync(join(dir, "usage.json")), true);

      const reloaded = loadUsage(cleanEnv);
      assert.equal(reloaded.installId, created.installId);
    });

    void test("updateUsage runs mutator under exclusive lock and updates state", async () => {
      const { cleanEnv } = harness();
      const res = await updateUsage(
        (state) => ({
          verdict: "updated" as const,
          next: { ...state, noticeVersion: DISCLOSURE_VERSION },
        }),
        cleanEnv,
      );

      assert.equal(res.verdict, "updated");
      if (res.verdict === "updated") {
        assert.equal(res.state.noticeVersion, DISCLOSURE_VERSION);
      }
    });

    void test("usagePayload returns the identity-list shape without writing state", () => {
      const { dir, cleanEnv } = harness();
      const payload = usagePayload(cleanEnv, [usageIdentity("github.com", "testuser")]);
      assert.deepEqual(Object.keys(payload).toSorted(), [
        "arch",
        "identities",
        "installId",
        "os",
        "version",
      ]);
      assert.equal(payload.identities[0]!.handle, "testuser");
      assert.equal(payload.identities[0]!.host, "github.com");
      assert.equal(payload.version, VERSION);
      assert.equal(existsSync(join(dir, "usage.json")), false);
    });

    void test("recordDisclosure records disclosure for GUI and TTY CLI, but not non-TTY CLI", async () => {
      const { cleanEnv } = harness();
      // Non-TTY CLI:
      const cliNonTty = await recordDisclosure("cli", cleanEnv, false);
      assert.equal(cliNonTty, false);
      assert.equal(readUsage(cleanEnv), null);

      // GUI:
      const gui = await recordDisclosure("gui", cleanEnv);
      assert.equal(gui, true);
      const afterGui = readUsage(cleanEnv);
      assert.equal(typeof afterGui, "object");
      if (typeof afterGui === "object" && afterGui !== null) {
        assert.equal(afterGui.noticeVersion, DISCLOSURE_VERSION);
      }
    });
  });
});

const eprivacyDirs: string[] = [];
const scratchEnv = (): NodeJS.ProcessEnv => {
  const dir = processTmpDir("purr-usage-eprivacy-");
  eprivacyDirs.push(dir);
  return { PURR_STATE_DIR: dir };
};

void describe("a printed notice is not consent (ePrivacy Art 5(3))", () => {
  afterEach(() => {
    for (const dir of eprivacyDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Printing text to a terminal is not an affirmative act: nobody agreed to
  // anything by having scrollback go past. So the CLI path may display the
  // disclosure, but it may not make the install sendable, and it may not
  // plant an identifier on the machine. Terminal-only use is therefore
  // opt-in; the GUI can take a real answer through its buttons and stays
  // default-on.
  void test("marking the notice shown grants no consent and mints no id", async () => {
    const env = scratchEnv();
    await markNoticeShown(env);
    const state = readUsage(env);
    assert.notEqual(state, "unreadable");
    assert.notEqual(state, null);
    if (state === null || state === "unreadable") return;
    assert.notEqual(state.noticeShownAt, null);
    // The two things that must NOT have happened.
    assert.equal(state.noticeVersion, 0);
    assert.equal(state.installId, null);
  });

  void test("a shown-but-unaccepted notice still blocks sending", async () => {
    const env = scratchEnv();
    await markNoticeShown(env);
    const calls: string[] = [];
    const outcome = await heartbeat({
      env,
      endpoint: "https://usage.example.invalid/ping",
      now: () => new Date("2026-10-17T12:00:00.000Z"),
      showNotice: () => false, // already displayed once
      identities: () => [usageIdentity("github.com", null)],
      fetch: async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        calls.push(url);
        return new Response(null, { status: 204 });
      },
    });
    assert.equal(outcome, "notice-not-shown");
    assert.equal(calls.length, 0);
  });

  void test("recording the disclosure -- an affirmative act -- unblocks it", async () => {
    const env = scratchEnv();
    await markNoticeShown(env);
    await recordDisclosure("gui", env);
    const calls: string[] = [];
    const outcome = await heartbeat({
      env,
      endpoint: "https://usage.example.invalid/ping",
      now: () => new Date("2026-10-17T12:00:00.000Z"),
      showNotice: () => true,
      identities: () => [usageIdentity("github.com", null)],
      fetch: async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        calls.push(url);
        return new Response(null, { status: 204 });
      },
    });
    assert.equal(outcome, "sent");
    assert.equal(calls.length, 1);
    // And only now does an identifier exist.
    const state = readUsage(env);
    if (state === null || state === "unreadable") throw new Error("state missing");
    assert.match(state.installId ?? "", /^[0-9a-f-]{36}$/i);
  });
});

void describe("classifyHost()", () => {
  void test("removes port suffix and trailing dot", () => {
    assert.equal(classifyHost("github.com:443"), "github.com");
    assert.equal(classifyHost("github.com."), "github.com");
    assert.equal(classifyHost("github.com.:443"), "github.com");
    assert.equal(classifyHost("github.com:443."), "github.com");
    assert.equal(classifyHost("ghe.mycompany.com:8443"), "ghe.mycompany.com");
    assert.equal(classifyHost("ghe.mycompany.com."), "ghe.mycompany.com");
  });

  void test("folds *.github.com to github.com", () => {
    assert.equal(classifyHost("api.github.com:443"), "github.com");
    assert.equal(classifyHost("sub.domain.github.com"), "github.com");
    assert.equal(classifyHost("github.com"), "github.com");
  });

  void test("maps all-digit label hosts to IP_ADDRESS", () => {
    assert.equal(classifyHost("10.0.0.5"), IP_ADDRESS);
    assert.equal(classifyHost("999.1.1.1"), IP_ADDRESS);
    assert.equal(classifyHost("1.2.3"), IP_ADDRESS);
    assert.equal(classifyHost("127.0.0.1:8080"), IP_ADDRESS);
    assert.equal(classifyHost("127.0.0.1."), IP_ADDRESS);
  });

  void test("maps single label or non-delegated TLD / arpa to INTERNAL_HOST", () => {
    assert.equal(classifyHost("localhost"), INTERNAL_HOST);
    assert.equal(classifyHost("ghe"), INTERNAL_HOST);
    assert.equal(classifyHost("ghe.acme"), INTERNAL_HOST);
    assert.equal(classifyHost("git.k8s"), INTERNAL_HOST);
    assert.equal(classifyHost("ghe.internal"), INTERNAL_HOST);
    assert.equal(classifyHost("git.corp.local"), INTERNAL_HOST);
    assert.equal(classifyHost("server.arpa"), INTERNAL_HOST);
  });

  void test("maps hosts that fail wire grammar to INTERNAL_HOST", () => {
    assert.equal(classifyHost("-bad.com"), INTERNAL_HOST);
    assert.equal(classifyHost("bad-.com"), INTERNAL_HOST);
    assert.equal(classifyHost("a..b.com"), INTERNAL_HOST);
    assert.equal(classifyHost(`${"a".repeat(64)}.com`), INTERNAL_HOST);
  });

  void test("preserves public Enterprise hostnames, tenants, and IDNs", () => {
    assert.equal(classifyHost("acme.ghe.com"), "acme.ghe.com");
    assert.equal(classifyHost("ghe.mycompany.com"), "ghe.mycompany.com");
    assert.equal(classifyHost("git.corp.acme.com"), "git.corp.acme.com");
    assert.equal(classifyHost("xn--bcher-kva.example.com"), "xn--bcher-kva.example.com");
  });

  void test("classifyHost totality property: every string accepted by validateHost passes usageReportSchema", () => {
    const handPicked = [
      "github.com",
      "ghe.acme.com.",
      "ghe.acme.com.:443",
      ".a.com",
      "...",
      "a.",
      "api.github.com:443",
      "sub.domain.github.com",
      "10.0.0.1",
      "192.168.1.1:8080",
      "localhost",
      "localhost:3000",
      "ghe.internal",
      "git.corp.local",
      "ghe.acme",
      "mycompany.ghe.com",
      "mycompany.ghe.com:443",
      "enterprise.mycompany.com",
      "enterprise.mycompany.com:8443",
      "xn--bcher-kva.example.com",
      "a.b.c.d.e.com",
      "-bad.com",
      "foo-.com:80",
      "a..b.com",
      "1.2.3.4.5.6",
      "999.999.999.999",
      "some-host.arpa",
      `${"a".repeat(64)}.com`,
      `${"a".repeat(30)}.${"b".repeat(30)}.${"c".repeat(30)}.org`,
    ];

    const generated: string[] = [];
    const tldList = ["com", "org", "net", "internal", "local", "invalid", "123"];
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789-";

    for (let i = 0; i < 100; i++) {
      const numLabels = 1 + (i % 5);
      const labels: string[] = [];
      for (let j = 0; j < numLabels; j++) {
        const len = 1 + ((i * 7 + j * 13) % 20);
        let lbl = "";
        for (let k = 0; k < len; k++) {
          lbl += chars[(i * 3 + j * 5 + k * 11) % chars.length];
        }
        labels.push(lbl);
      }
      if (i % 3 === 0) {
        labels[labels.length - 1] = tldList[i % tldList.length]!;
      }
      let host = labels.join(".");
      if (i % 4 === 0) {
        host += `:${1000 + ((i * 37) % 60000)}`;
      }
      if (isValidHost(host)) {
        generated.push(host);
      }
    }

    const allHosts = [...handPicked, ...generated];
    for (const host of allHosts) {
      const valid = validateHost(host);
      const classified = classifyHost(valid);
      assert.ok(
        isWireHost(classified),
        `classified host "${classified}" from "${host}" must be a valid wire host`,
      );
      const sampleReport = {
        installId: TEST_UUID,
        version: VERSION,
        os: "darwin",
        arch: "arm64",
        identities: [usageIdentity(valid, null)],
      };
      assert.ok(
        usageReportSchema.safeParse(sampleReport).success,
        `sample report with host "${classified}" must pass usageReportSchema`,
      );
    }
  });
});

const fakeAccountFor = (state: AccountState, host: string, stored: StoredIdentity[] = []) => ({
  state: () => state,
  host: () => hostProfile(host),
  identities: () => stored,
  // Nothing stored while signed in: a legacy install whose entry is not written yet.
  legacyUnrecorded: () => stored.length === 0,
});

void describe("accountIdentities()", () => {
  void test("names the signed-in github.com account", () => {
    const signedIn: AccountState = {
      kind: "signed-in",
      source: "app",
      principal: principal("github.com"),
    };
    assert.deepEqual(accountIdentities(fakeAccountFor(signedIn, "github.com")), [
      { provider: "github", host: "github.com", handle: "octocat", company: null },
    ]);
  });

  void test("reports only the host for an Enterprise account", () => {
    const signedIn: AccountState = {
      kind: "signed-in",
      source: "gh",
      principal: principal("ghe.mycompany.com"),
    };
    assert.deepEqual(accountIdentities(fakeAccountFor(signedIn, "ghe.mycompany.com")), [
      { provider: "github", host: "ghe.mycompany.com", handle: null, company: null },
    ]);
  });

  void test("reports the host alone when signed out with nothing stored", () => {
    assert.deepEqual(
      accountIdentities(fakeAccountFor({ kind: "signed-out", reason: "user" }, "github.com")),
      [{ provider: "github", host: "github.com", handle: null, company: null }],
    );
  });
});

void describe("prospective host in formatTelemetryStatus", () => {
  void test("shows configured GH_HOST classified", () => {
    const status = formatTelemetryStatus({
      PURR_STATE_DIR: scratchEnv().PURR_STATE_DIR,
      GH_HOST: "ghe.mycompany.com",
    });
    assert.ok(status.includes('"host": "ghe.mycompany.com"'));
  });

  void test("shows UNRESOLVED_HOST placeholder when host selection errors", () => {
    const status = formatTelemetryStatus({
      PURR_STATE_DIR: scratchEnv().PURR_STATE_DIR,
      GH_HOST: "invalid/hostname",
    });
    assert.ok(status.includes(`"host": "${UNRESOLVED_HOST}"`));
  });
});
