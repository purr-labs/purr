import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GITHUB_ACCESS_TOKEN_URL,
  GITHUB_DEVICE_CODE_URL,
  GITHUB_DEVICE_VERIFICATION_URL,
  PURR_OAUTH_CLIENT_ID,
} from "@purr/constants";
import { createDeviceFlow } from "../src/account/deviceFlow.ts";
import { PURR_OAUTH_SCOPES, isAppAvailable } from "../src/account/oauthApp.ts";
import { createAccount, type Lease, type Principal } from "../src/account/account.ts";
import { fingerprint, type FingerprintStore } from "../src/account/fingerprints.ts";
import { inProcessRefreshing } from "../src/account/credentialLock.ts";
import { SecretStoreError, type SecretStore } from "../src/account/secrets.ts";
import { createInMemorySettingsStore } from "../src/account/settings.ts";
import { BadRequest } from "../src/scope.ts";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { ghIdentity, identityHarness } from "./helpers/accountFakes.ts";
import { authOf } from "./helpers/serverReads.ts";

function createInMemoryFingerprintStore(): FingerprintStore {
  const store = new Map<string, Principal>();
  return {
    get(fp: string): Principal | null {
      return store.get(fp) ?? null;
    },
    set(fp: string, p: Principal): void {
      store.set(fp, p);
    },
  };
}

const requestUrlOf = (input: RequestInfo | URL): string => {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
};

const requestBodyOf = (init?: RequestInit): string => {
  if (typeof init?.body === "string") return init.body;
  return "";
};

interface FakeTimerController {
  now: () => number;
  advance: (ms: number) => Promise<void>;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function createFakeTimerController(initialTime = 1_000_000): FakeTimerController {
  let currentTime = initialTime;
  const waiters: {
    until: number;
    resolve: () => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
  }[] = [];

  const now = (): number => currentTime;

  const advance = async (ms: number): Promise<void> => {
    currentTime += ms;
    const ready = waiters.filter((w) => w.until <= currentTime);
    for (const w of ready) {
      const idx = waiters.indexOf(w);
      if (idx !== -1) waiters.splice(idx, 1);
      w.resolve();
    }
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
  };

  const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    return new Promise((resolve, reject) => {
      const entry = { until: currentTime + ms, resolve, reject, signal };
      waiters.push(entry);
      signal?.addEventListener(
        "abort",
        () => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
  };

  return { now, advance, sleep };
}

void test("oauthApp: exports purr's client ID, scopes, and isAppAvailable predicate", () => {
  assert.equal(PURR_OAUTH_CLIENT_ID, "Ov23liPZBJyhpjVaQzJd");
  assert.equal(PURR_OAUTH_SCOPES, "repo read:org offline_access");
  assert.equal(isAppAvailable("github.com"), true);
  assert.equal(isAppAvailable("ghe.mycorp.com"), false);
  assert.equal(isAppAvailable("github.com", ""), false);
  assert.equal(isAppAvailable("github.com", "my_client_id"), true);
  assert.equal(isAppAvailable("ghe.mycorp.com", "my_client_id"), false);
});

void test("deviceFlow: start POSTs client_id and scope to exactly https://github.com/login/device/code with no Authorization", async () => {
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "user1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000,
  });
  await account.ready;

  let requestUrl = "";
  let requestMethod = "";
  const requestHeaders: Record<string, string> = {};
  let requestBody = "";

  const customFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    requestUrl = requestUrlOf(input);
    requestMethod = init?.method ?? "GET";
    if (init?.headers && typeof init.headers === "object") {
      for (const [k, v] of Object.entries(init.headers)) {
        requestHeaders[k.toLowerCase()] = String(v);
      }
    }
    requestBody = requestBodyOf(init);

    return new Response(
      JSON.stringify({
        device_code: "dev_code_12345",
        user_code: "WDJB-MJHT",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const timer = createFakeTimerController();
  const df = createDeviceFlow({
    account,
    clientId: "test_client_id_42",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  const res = await df.start();

  assert.equal(requestUrl, GITHUB_DEVICE_CODE_URL);
  assert.equal(requestMethod, "POST");
  assert.equal(requestHeaders["authorization"], undefined);
  assert.equal(requestHeaders["Authorization"], undefined);

  const params = new URLSearchParams(requestBody);
  assert.equal(params.get("client_id"), "test_client_id_42");
  assert.equal(params.get("scope"), "repo read:org offline_access");

  assert.ok(res.flowId && typeof res.flowId === "string");
  assert.equal(res.userCode, "WDJB-MJHT");
  assert.equal(res.verificationUri, GITHUB_DEVICE_VERIFICATION_URL);
  assert.equal(res.expiresIn, 900);

  // device_code must NOT be in the returned payload
  assert.equal("device_code" in res, false);
  df.dispose();
});

void test("deviceFlow: device_code and access_token never appear in responses, logs, or auth snapshots", async (t) => {
  const secretDeviceCode = "SUPER_SECRET_DEVICE_CODE_NEVER_LEAK";
  const secretAccessToken = "SUPER_SECRET_ACCESS_TOKEN_NEVER_LEAK";

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: secretDeviceCode,
          user_code: "WDJB-MJHT",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      return new Response(
        JSON.stringify({
          access_token: secretAccessToken,
          token_type: "bearer",
          scope: "repo,read:org",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const timer = createFakeTimerController();
  const gh = fakeGitHub(t);
  const df = createDeviceFlow({
    account: gh.account,
    clientId: "my_purr_app",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  const capturedLogs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(" "));
    origLog(...args);
  };
  console.error = (...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(" "));
    origErr(...args);
  };
  t.after(() => {
    console.log = origLog;
    console.error = origErr;
  });

  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    deviceFlow: df,
  });
  t.after(() => {
    df.dispose();
    void server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. POST /api/hosts/<host>/auth/device
  const postRes = await fetch(`${base}/api/hosts/github.com/auth/device`, { method: "POST" });
  assert.equal(postRes.status, 200);
  const postBody = await postRes.text();
  assert.ok(!postBody.includes(secretDeviceCode), "POST response body must not leak device_code");
  assert.ok(!postBody.includes(secretAccessToken), "POST response body must not leak access_token");

  // Advance time to trigger poll
  await timer.advance(5_000);

  // 2. GET /api/hosts/<host>
  const authBody = JSON.stringify(await authOf(base));
  assert.ok(
    !authBody.includes(secretDeviceCode),
    "GET /api/hosts/<host> body must not leak device_code",
  );
  assert.ok(
    !authBody.includes(secretAccessToken),
    "GET /api/hosts/<host> body must not leak access_token",
  );

  // 3. Scan all console/log output
  const fullLogText = capturedLogs.join("\n");
  assert.ok(!fullLogText.includes(secretDeviceCode), "logs must not contain device_code");
  assert.ok(!fullLogText.includes(secretAccessToken), "logs must not contain access_token");
});

void test("deviceFlow: polling authorization_pending, slow_down, and successful activation", async () => {
  const timer = createFakeTimerController();
  const pollUrls: string[] = [];
  const pollBodies: string[] = [];
  let pollCount = 0;

  const customFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_123",
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      pollCount++;
      pollUrls.push(url);
      pollBodies.push(requestBodyOf(init));

      if (pollCount === 1) {
        return new Response(JSON.stringify({ error: "authorization_pending" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (pollCount === 2) {
        // slow_down with interval: 10 -> interval should become 15s
        return new Response(JSON.stringify({ error: "slow_down", interval: 10 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          access_token: "gho_device_app_token_999",
          token_type: "bearer",
          scope: "repo read:org",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const settings = createInMemorySettingsStore({ mode: "auto" });
  const account = createAccount({
    settings,
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_app_user", login: "app_user" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "test_client",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // Advance by initial interval (5s) -> poll 1 (authorization_pending)
  await timer.advance(5_000);
  assert.equal(pollCount, 1);
  assert.equal(df.snapshot()?.state, "pending");

  // Advance by 5s -> poll 2 (slow_down, interval=10 -> next interval is 15s)
  await timer.advance(5_000);
  assert.equal(pollCount, 2);
  assert.equal(df.snapshot()?.state, "pending");

  // Advance by 10s -> should NOT poll yet because interval was increased by slow_down to 15s
  await timer.advance(10_000);
  assert.equal(pollCount, 2, "must not poll before slow_down interval has elapsed");

  // Advance by another 5s (total 15s) -> poll 3 (success)
  await timer.advance(5_000);
  assert.equal(pollCount, 3);

  // Poll request verified
  const pollParams = new URLSearchParams(pollBodies[0]);
  assert.equal(pollParams.get("client_id"), "test_client");
  assert.equal(pollParams.get("device_code"), "dev_123");
  assert.equal(pollParams.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");

  // Success -> account activated as app source
  assert.equal(df.snapshot()?.state, "done");
  assert.deepEqual(account.state(), {
    kind: "signed-in",
    source: "app",
    principal: { host: "github.com", userId: "U_app_user", login: "app_user" },
  });
  assert.deepEqual(settings.get().mode, { source: "app" });

  df.dispose();
});

void test("deviceFlow: expired_token and access_denied end the flow", async () => {
  const timer = createFakeTimerController();
  let returnError = "expired_token";

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_exp",
          user_code: "EXPD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: returnError }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "u1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  // 1. expired_token -> state expired
  await df.start();
  assert.equal(df.snapshot()?.state, "pending");
  await timer.advance(5_000);
  assert.equal(df.snapshot()?.state, "expired");

  // 2. access_denied -> state denied
  returnError = "access_denied";
  await df.start();
  assert.equal(df.snapshot()?.state, "pending");
  await timer.advance(5_000);
  assert.equal(df.snapshot()?.state, "denied");

  df.dispose();
});

void test("deviceFlow: expires_in bounds the flow even if GitHub keeps saying authorization_pending", async () => {
  const timer = createFakeTimerController(1_000_000);
  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_bound",
          user_code: "BNDD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 10, // 10 seconds expiry
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "authorization_pending" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "u1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // Advance by 5s -> poll 1
  await timer.advance(5_000);
  assert.equal(df.snapshot()?.state, "pending");

  // Advance by 6s (total 11s, past 10s expires_in) -> flow must be expired
  await timer.advance(6_000);
  assert.equal(df.snapshot()?.state, "expired");

  df.dispose();
});

void test("deviceFlow: a newer flow supersedes the older (older completion discarded)", async () => {
  const timer = createFakeTimerController();
  let flowCount = 0;

  const customFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      flowCount++;
      return new Response(
        JSON.stringify({
          device_code: `dev_code_${flowCount}`,
          user_code: flowCount === 1 ? "USER-1111" : "USER-2222",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    const bodyStr = requestBodyOf(init);
    if (bodyStr.includes("dev_code_1")) {
      return new Response(JSON.stringify({ access_token: "tok_flow_1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (bodyStr.includes("dev_code_2")) {
      return new Response(JSON.stringify({ access_token: "tok_flow_2" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error("unexpected request");
  };

  let flow1Activated = false;
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async (lease: Lease) => {
      const auth = lease.authorize("https://api.github.com/graphql");
      if (auth === "tok_flow_1") {
        flow1Activated = true;
        return { id: "U_1", login: "user1" };
      }
      if (auth === "tok_flow_2") return { id: "U_2", login: "user2" };
      throw new Error("unknown token: " + (auth ?? "null"));
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  // Start flow 1
  const flow1 = await df.start();
  assert.equal(df.snapshot()?.flowId, flow1.flowId);

  // Immediately start flow 2 -> supersedes flow 1
  const flow2 = await df.start();
  assert.equal(df.snapshot()?.flowId, flow2.flowId);
  assert.notEqual(flow1.flowId, flow2.flowId);

  // Advance timer -> only flow 2 should activate
  await timer.advance(5_000);

  assert.equal(df.snapshot()?.state, "done");
  assert.equal(df.snapshot()?.flowId, flow2.flowId);
  assert.equal(flow1Activated, false, "older flow must be discarded and never activate");
  const st2 = account.state();
  assert.equal(st2.kind, "signed-in");
  assert.equal(st2.principal.login, "user2");

  df.dispose();
});

void test("deviceFlow: completion after signOut() is discarded and never calls activate", async () => {
  const timer = createFakeTimerController();
  let activateCalled = false;

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_code_late",
          user_code: "LATE-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ access_token: "tok_late" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => {
      activateCalled = true;
      return { id: "U_late", login: "late_user" };
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // signOut() is called while poller is waiting for interval
  await account.signOut();
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "user" });

  // Advance time so poll would run
  await timer.advance(5_000);

  // activate was NEVER called
  assert.equal(activateCalled, false, "activate must never be called after signOut");
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "user" });
  assert.equal(df.snapshot(), null);

  df.dispose();
});

void test("deviceFlow: DELETE /api/hosts/<host>/auth/device cancels active flow", async (t) => {
  const timer = createFakeTimerController();
  const gh = fakeGitHub(t);
  const df = createDeviceFlow({
    account: gh.account,
    clientId: "cid",
    fetch: async () =>
      new Response(
        JSON.stringify({
          device_code: "dev_del",
          user_code: "DELL-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    now: timer.now,
    sleep: timer.sleep,
  });

  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    deviceFlow: df,
  });
  t.after(() => {
    df.dispose();
    void server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // Start flow
  const startRes = await fetch(`${base}/api/hosts/github.com/auth/device`, { method: "POST" });
  assert.equal(startRes.status, 200);
  assert.equal(df.snapshot()?.state, "pending");

  // Cancel flow
  const delRes = await fetch(`${base}/api/hosts/github.com/auth/device`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const delBody = (await delRes.json()) as Record<string, unknown>;
  assert.equal(delBody.ok, true);

  // Flow is now null
  assert.equal(df.snapshot(), null);
});

void test("deviceFlow: appAvailable false when clientId empty or host not github.com", async (t) => {
  // 1. Client ID empty -> appAvailable false, POST /api/hosts/<host>/auth/device returns 400
  const gh1 = fakeGitHub(t);
  const df1 = createDeviceFlow({
    account: gh1.account,
    clientId: "",
  });
  assert.equal(df1.appAvailable(), false);

  const server1 = await startServer({
    initial: null,
    port: 0,
    github: gh1.github,
    connectivity: gh1.connectivity,
    deviceFlow: df1,
  });
  t.after(() => {
    df1.dispose();
    void server1.close();
  });
  const addr1 = server1.address();
  assert.ok(addr1 && typeof addr1 !== "string");

  const res1 = await fetch(`http://127.0.0.1:${addr1.port}/api/hosts/github.com/auth/device`, {
    method: "POST",
  });
  assert.equal(res1.status, 400);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const err1 = (await res1.json()) as Record<string, unknown>;
  assert.equal(err1.code, "app-unavailable");

  // 2. Non-github.com host -> appAvailable false, POST /api/hosts/<host>/auth/device returns 400
  const gh2 = fakeGitHub(t, { host: "ghe.mycorp.com" });
  const df2 = createDeviceFlow({
    account: gh2.account,
    clientId: "valid_client_id",
  });
  assert.equal(df2.appAvailable(), false);

  const server2 = await startServer({
    initial: null,
    port: 0,
    github: gh2.github,
    connectivity: gh2.connectivity,
    deviceFlow: df2,
  });
  t.after(() => {
    df2.dispose();
    void server2.close();
  });
  const addr2 = server2.address();
  assert.ok(addr2 && typeof addr2 !== "string");

  const res2 = await fetch(`http://127.0.0.1:${addr2.port}/api/hosts/ghe.mycorp.com/auth/device`, {
    method: "POST",
  });
  assert.equal(res2.status, 400);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const err2 = (await res2.json()) as Record<string, unknown>;
  assert.equal(err2.code, "app-unavailable");
});

void test("deviceFlow: network errors retry at interval without ending flow until expiry", async () => {
  const timer = createFakeTimerController();
  let pollAttempts = 0;

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_net",
          user_code: "NETW-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      pollAttempts++;
      if (pollAttempts <= 2) {
        throw new TypeError("Failed to fetch: DNS or network failure");
      }
      return new Response(
        JSON.stringify({
          access_token: "tok_recovered_after_net_err",
          token_type: "bearer",
          scope: "repo read:org",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error("unexpected URL: " + url);
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_net", login: "net_user" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // Advance by 5s -> poll 1 throws network error -> continues pending
  await timer.advance(5_000);
  assert.equal(pollAttempts, 1);
  assert.equal(df.snapshot()?.state, "pending");

  // Advance by 5s -> poll 2 throws network error -> continues pending
  await timer.advance(5_000);
  assert.equal(pollAttempts, 2);
  assert.equal(df.snapshot()?.state, "pending");

  // Advance by 5s -> poll 3 succeeds -> state becomes done
  await timer.advance(5_000);
  assert.equal(pollAttempts, 3);
  assert.equal(df.snapshot()?.state, "done");
  const stNet = account.state();
  assert.equal(stNet.kind, "signed-in");
  assert.equal(stNet.principal.login, "net_user");

  df.dispose();
});

void test("deviceFlow: if activate throws AccountChangedError, flow state is not done (cleared per spec)", async () => {
  const timer = createFakeTimerController();
  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_race",
          user_code: "RACE-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        access_token: "tok_race",
        token_type: "bearer",
        scope: "repo read:org",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => {
      // While candidate viewer is being fetched, advance account generation
      // by signing out or activating another token so activate() throws AccountChangedError
      await account.signOut();
      return { id: "U_race", login: "race_user" };
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // Advance timer -> poll runs, gets token, calls activate -> activate throws AccountChangedError
  await timer.advance(5_000);
  // The sign-out writes settings under the credential lock: let it settle.
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));

  // Flow state must NOT be "done", flow is discarded (snapshot is null)
  assert.notEqual(df.snapshot()?.state, "done");
  assert.equal(df.snapshot(), null);
  assert.deepEqual(account.state(), { kind: "signed-out", reason: "user" });

  df.dispose();
});

void test("deviceFlow: X-Purr-Account mutation checks on POST and DELETE /api/hosts/<host>/auth/device", async (t) => {
  const gh = fakeGitHub(t);
  const df = createDeviceFlow({
    account: gh.account,
    clientId: "test_client",
    fetch: async () =>
      new Response(
        JSON.stringify({
          device_code: "dev_head",
          user_code: "HEAD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });

  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    deviceFlow: df,
  });
  t.after(() => {
    df.dispose();
    void server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. POST with mismatched X-Purr-Account -> 409 AccountChangedError
  const badPost = await fetch(`${base}/api/hosts/github.com/auth/device`, {
    method: "POST",
    headers: { "X-Purr-Account": "stale.revision.999" },
  });
  assert.equal(badPost.status, 409);

  // 2. POST with matching X-Purr-Account -> 200 OK
  const goodPost = await fetch(`${base}/api/hosts/github.com/auth/device`, {
    method: "POST",
    headers: { "X-Purr-Account": gh.account.revision() },
  });
  assert.equal(goodPost.status, 200);

  // 3. DELETE with mismatched X-Purr-Account -> 409 AccountChangedError
  const badDel = await fetch(`${base}/api/hosts/github.com/auth/device`, {
    method: "DELETE",
    headers: { "X-Purr-Account": "stale.revision.999" },
  });
  assert.equal(badDel.status, 409);

  // 4. DELETE with matching X-Purr-Account -> 200 OK
  const goodDel = await fetch(`${base}/api/hosts/github.com/auth/device`, {
    method: "DELETE",
    headers: { "X-Purr-Account": gh.account.revision() },
  });
  assert.equal(goodDel.status, 200);
});

void test("deviceFlow I1: interval clamped to [5, 60]s and invalid expires_in rejected", async () => {
  const timer = createFakeTimerController();
  let returnedInterval: unknown = 0.001;
  let returnedExpiresIn: unknown = 900;
  let pollCount = 0;

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_i1",
          user_code: "CODE-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: returnedExpiresIn,
          interval: returnedInterval,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    pollCount++;
    return new Response(JSON.stringify({ error: "authorization_pending" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "u1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  // interval 0.001 -> clamped to 5s (must not poll at 1ms)
  await df.start();
  await timer.advance(1);
  assert.equal(pollCount, 0, "interval 0.001 must not fire at 1ms");
  await timer.advance(4_999);
  assert.equal(pollCount, 1, "poll must fire at clamped 5s");
  df.cancel();

  // interval 2147484 -> clamped to 60s
  returnedInterval = 2147484;
  pollCount = 0;
  await df.start();
  await timer.advance(59_999);
  assert.equal(pollCount, 0, "huge interval must not fire before 60s");
  await timer.advance(1);
  assert.equal(pollCount, 1, "huge interval clamped to 60s");
  df.cancel();

  // interval Infinity/NaN/string -> falls back to 5s
  for (const badInt of [Infinity, NaN, "5" as unknown]) {
    returnedInterval = badInt;
    pollCount = 0;
    await df.start();
    await timer.advance(4_999);
    assert.equal(pollCount, 0);
    await timer.advance(1);
    assert.equal(pollCount, 1, `bad interval ${String(badInt)} must fall back to 5s`);
    df.cancel();
  }

  // expires_in: 0, negative, 1e300, 3601 -> start rejects with device-flow-failed
  for (const badExp of [0, -10, 1e300, 3601, Infinity, NaN]) {
    returnedExpiresIn = badExp;
    await assert.rejects(
      async () => {
        await df.start();
      },
      (err: unknown) => err instanceof BadRequest && err.code === "device-flow-failed",
    );
  }

  df.dispose();
});

void test("deviceFlow I2: verification_uri and user_code validation", async () => {
  let returnedUri = "https://github.com/login/device";
  let returnedCode = "ABCD-1234";

  const customFetch = async (): Promise<Response> => {
    return new Response(
      JSON.stringify({
        device_code: "dev_i2",
        user_code: returnedCode,
        verification_uri: returnedUri,
        expires_in: 900,
        interval: 5,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "u1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
  });

  // Valid URI and user_code works
  const validRes = await df.start();
  assert.equal(validRes.verificationUri, "https://github.com/login/device");
  assert.equal(validRes.userCode, "ABCD-1234");
  df.cancel();

  // Invalid verification_uri cases
  const badUris = [
    "http://github.com/login/device", // not https
    "https://evil.com/login/device", // wrong host
    "https://github.com:8080/login/device", // port present
    "https://user:pass@github.com/login/device", // credentials present
    "https://github.com/other/path", // wrong path
    "https://github.com/login/device?next=https://evil.example", // query string
    "https://github.com/login/device#frag", // fragment
    "not a valid url",
  ];
  for (const uri of badUris) {
    returnedUri = uri;
    await assert.rejects(
      async () => {
        await df.start();
      },
      (err: unknown) => err instanceof BadRequest && err.code === "device-flow-failed",
    );
  }

  // Restore valid URI, test invalid user_code cases
  returnedUri = "https://github.com/login/device";
  const badCodes = [
    "abcd-1234", // lowercase
    "ABCD1234", // missing hyphen
    "ABC-12345", // wrong length
    "ABCD-12345", // too long
    "ABC!-1234", // non-alphanumeric
    "",
  ];
  for (const code of badCodes) {
    returnedCode = code;
    await assert.rejects(
      async () => {
        await df.start();
      },
      (err: unknown) => err instanceof BadRequest && err.code === "device-flow-failed",
    );
  }

  df.dispose();
});

void test("deviceFlow M1: activate failure other than AccountChangedError marks flow failed and logs without token", async (t) => {
  const timer = createFakeTimerController();
  const secretToken = "SECRET_TOKEN_DO_NOT_LOG_M1";

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_m1",
          user_code: "FAIL-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        access_token: secretToken,
        token_type: "bearer",
        scope: "repo read:org",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  let failingChain: Promise<void> = Promise.resolve();
  const failingSecrets: SecretStore = {
    kind: "keychain",
    allowAgain(): void {},
    refreshing: inProcessRefreshing(),
    async get() {
      return null;
    },
    async set() {
      throw new SecretStoreError("keychain is locked");
    },
    async delete() {},
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const next = failingChain.then(fn, fn);
      failingChain = next.then(
        () => {},
        () => {},
      );
      return next;
    },
  };

  const capturedErrLogs: string[] = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => {
    capturedErrLogs.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = origErr;
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_m1", login: "m1_user" }),
    fingerprints: createInMemoryFingerprintStore(),
    secrets: failingSecrets,
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // Advance time to trigger poll and failed activation
  await timer.advance(5_000);

  // Flow state must be "failed"
  assert.equal(df.snapshot()?.state, "failed");

  // Console.error logged the error class
  const logOutput = capturedErrLogs.join("\n");
  assert.ok(logOutput.includes("SecretStoreError"));
  assert.ok(!logOutput.includes(secretToken), "error log must never contain the token");

  df.dispose();
});

void test("deviceFlow M2: start response 3xx fails with 400 device-flow-failed", async () => {
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "u1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: async () =>
      new Response(null, { status: 302, headers: { Location: "https://evil.com" } }),
  });

  await assert.rejects(
    async () => {
      await df.start();
    },
    (err: unknown) => err instanceof BadRequest && err.code === "device-flow-failed",
  );
  df.dispose();
});

void test("deviceFlow M2: poll 3xx, non-JSON, and 5xx keep polling until success", async () => {
  const timer = createFakeTimerController();
  let pollCount = 0;

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_retry",
          user_code: "RETR-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    pollCount++;
    if (pollCount === 1) {
      return new Response(null, { status: 302, headers: { Location: "https://evil.com" } });
    }
    if (pollCount === 2) {
      return new Response("<html>not json</html>", { status: 200 });
    }
    if (pollCount === 3) {
      return new Response("Internal Server Error", { status: 500 });
    }
    return new Response(
      JSON.stringify({
        access_token: "tok_poll_retry_ok",
        token_type: "bearer",
        scope: "repo read:org",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_r", login: "r_user" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // Poll 1 (302), Poll 2 (non-JSON), Poll 3 (500)
  await timer.advance(5_000);
  assert.equal(pollCount, 1);
  assert.equal(df.snapshot()?.state, "pending");

  await timer.advance(5_000);
  assert.equal(pollCount, 2);
  assert.equal(df.snapshot()?.state, "pending");

  await timer.advance(5_000);
  assert.equal(pollCount, 3);
  assert.equal(df.snapshot()?.state, "pending");

  // Poll 4 (success)
  await timer.advance(5_000);
  assert.equal(pollCount, 4);
  assert.equal(df.snapshot()?.state, "done");
  const stR = account.state();
  assert.equal(stR.kind, "signed-in");
  assert.equal(stR.principal.login, "r_user");

  df.dispose();
});

void test("deviceFlow M2: slow_down without returned interval adds 5s to current interval", async () => {
  const timer = createFakeTimerController();
  let pollCount = 0;

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_sd",
          user_code: "SLOW-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    pollCount++;
    if (pollCount === 1) {
      // slow_down with NO interval field -> must add 5s to current 5s = 10s
      return new Response(JSON.stringify({ error: "slow_down" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        access_token: "tok_sd",
        token_type: "bearer",
        scope: "repo read:org",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_sd", login: "sd_user" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  await timer.advance(5_000);
  assert.equal(pollCount, 1);

  // Must not poll at 5s after slow_down
  await timer.advance(5_000);
  assert.equal(pollCount, 1, "must wait 10s after slow_down without interval");

  // At 10s total, poll 2 runs
  await timer.advance(5_000);
  assert.equal(pollCount, 2);
  assert.equal(df.snapshot()?.state, "done");

  df.dispose();
});

void test("deviceFlow M2: useGh() during a pending flow discards completion", async () => {
  const timer = createFakeTimerController();
  let ghToken = "gh_token_orig";
  let activateAppCalled = false;

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_usegh",
          user_code: "UGHH-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ access_token: "tok_app_discarded" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const fingerprints = createInMemoryFingerprintStore();
  fingerprints.set(fingerprint("gh_token_orig"), {
    host: "github.com",
    userId: "U_gh",
    login: "gh_orig",
  });
  fingerprints.set(fingerprint("gh_token_new"), {
    host: "github.com",
    userId: "U_gh2",
    login: "gh_new",
  });

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => ghToken,
    fetchViewer: async (lease: Lease) => {
      const auth = lease.authorize("https://api.github.com/graphql");
      if (auth === "tok_app_discarded") {
        activateAppCalled = true;
        return { id: "U_app", login: "app_user" };
      }
      if (auth === "gh_token_new") {
        return { id: "U_gh2", login: "gh_new" };
      }
      return { id: "U_gh", login: "gh_orig" };
    },
    fingerprints,
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // useGh() called while device flow is pending
  ghToken = "gh_token_new";
  await account.useGh(null);
  const stNew = account.state();
  assert.equal(stNew.kind, "signed-in");
  assert.equal(stNew.principal.login, "gh_new");

  // Advance time so device flow poll wakes up
  await timer.advance(5_000);

  // App activation must have been discarded
  assert.equal(activateAppCalled, false, "app token activation must be discarded after useGh");
  const stFinal = account.state();
  assert.equal(stFinal.kind, "signed-in");
  assert.equal(stFinal.principal.login, "gh_new");
  assert.equal(df.snapshot(), null);

  df.dispose();
});

void test("deviceFlow M2: dispose stops the poller with no further fetches", async () => {
  const timer = createFakeTimerController();
  let pollFetches = 0;

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_disp",
          user_code: "DISP-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    pollFetches++;
    return new Response(JSON.stringify({ error: "authorization_pending" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "u1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // Dispose
  df.dispose();
  assert.equal(df.snapshot(), null);

  // Advance time past several intervals
  await timer.advance(20_000);
  assert.equal(pollFetches, 0, "no poll fetches must occur after dispose");
});

void test("deviceFlow M2: absent interval defaults to 5s, and request carries Accept and redirect manual", async () => {
  const timer = createFakeTimerController();
  let startInit: RequestInit | undefined;
  let pollInit: RequestInit | undefined;
  let pollCount = 0;

  const customFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      startInit = init;
      return new Response(
        JSON.stringify({
          device_code: "dev_def",
          user_code: "DEFL-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          // interval omitted
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    pollInit = init;
    pollCount++;
    return new Response(JSON.stringify({ error: "authorization_pending" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "u1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(startInit?.redirect, "manual");
  const startHeaders = new Headers(startInit?.headers);
  assert.equal(startHeaders.get("Accept"), "application/json");

  // Advance by 4.999s -> poll must not have run yet
  await timer.advance(4_999);
  assert.equal(pollCount, 0);

  // At 5s, poll runs
  await timer.advance(1);
  assert.equal(pollCount, 1);
  assert.equal(pollInit?.redirect, "manual");
  const pollHeaders = new Headers(pollInit?.headers);
  assert.equal(pollHeaders.get("Accept"), "application/json");

  df.dispose();
});

void test("deviceFlow M4: done flow is cleared on later account change (signOut)", async () => {
  const timer = createFakeTimerController();
  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_m4",
          user_code: "MFOR-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        access_token: "tok_m4",
        token_type: "bearer",
        scope: "repo read:org",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_m4", login: "m4_user" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  await timer.advance(5_000);
  assert.equal(df.snapshot()?.state, "done");

  // Later, user signs out -> snapshot must become null
  await account.signOut();
  assert.equal(df.snapshot(), null);

  df.dispose();
});

void test("deviceFlow M5: permanent errors end flow as failed", async () => {
  const permanentCodes = [
    "incorrect_client_credentials",
    "incorrect_device_code",
    "unsupported_grant_type",
    "device_flow_disabled",
  ];

  for (const errCode of permanentCodes) {
    const timer = createFakeTimerController();
    const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = requestUrlOf(input);
      if (url === GITHUB_DEVICE_CODE_URL) {
        return new Response(
          JSON.stringify({
            device_code: "dev_perm",
            user_code: "PERM-1234",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 5,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: errCode }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const account = createAccount({
      host: "github.com",
      hasPriorState: () => true,
      readGhToken: async () => null,
      fetchViewer: async () => ({ id: "U_p", login: "p_user" }),
      fingerprints: createInMemoryFingerprintStore(),
      now: timer.now,
    });
    await account.ready;

    const df = createDeviceFlow({
      account,
      clientId: "cid",
      fetch: customFetch,
      now: timer.now,
      sleep: timer.sleep,
    });

    await df.start();
    await timer.advance(5_000);
    assert.equal(df.snapshot()?.state, "failed", `error ${errCode} must end flow as failed`);

    df.dispose();
  }
});

void test("deviceFlow M6: non-JSON 2xx at start throws 400 device-flow-failed", async () => {
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "u1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: () => 1_000,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: async () =>
      new Response("<html>Not JSON</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
  });

  await assert.rejects(
    async () => {
      await df.start();
    },
    (err: unknown) => err instanceof BadRequest && err.code === "device-flow-failed",
  );

  df.dispose();
});

void test("deviceFlow: generation change during a pending poll aborts it via onChange", async () => {
  const timer = createFakeTimerController();
  let pollCount = 0;
  let activateCalled = false;
  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_code_gen_test",
          user_code: "WDJB-MJHT",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    pollCount++;
    return new Response(JSON.stringify({ error: "authorization_pending" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => {
      activateCalled = true;
      return { id: "U_user", login: "user" };
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // While poller is sleeping, account generation changes (e.g. signOut)
  await account.signOut();

  // Snapshot should now be null (aborted and cleared by onChange)
  assert.equal(df.snapshot(), null);

  // Advance the fake timer well past several intervals
  await timer.advance(30_000);

  // Assert access_token endpoint is not polled again and activate is never called
  assert.equal(pollCount, 0, "access_token endpoint must not be polled after abort");
  assert.equal(activateCalled, false, "activate must never be called");

  df.dispose();
});

void test("deviceFlow: gh token appearing while signed out discards pending device flow completion", async () => {
  const timer = createFakeTimerController();
  const storedSecrets = new Map<string, string>();
  let secretChain: Promise<void> = Promise.resolve();
  const secretStore: SecretStore = {
    kind: "file",
    allowAgain(): void {},
    refreshing: inProcessRefreshing(),
    get: async (k) => storedSecrets.get(k) ?? null,
    set: async (k, v) => {
      storedSecrets.set(k, v);
    },
    delete: async (k) => {
      storedSecrets.delete(k);
    },
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const next = secretChain.then(fn, fn);
      secretChain = next.then(
        () => {},
        () => {},
      );
      return next;
    },
  };

  let currentGhToken: string | null = null;
  let ghVerificationResolve: ((v: { id: string; login: string }) => void) | null = null;

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => currentGhToken,
    fetchViewer: async (lease) => {
      const tok = lease.authorize("https://api.github.com/user");
      if (tok === "tok_gh_token") {
        return new Promise<{ id: string; login: string }>((resolve) => {
          ghVerificationResolve = resolve;
        });
      }
      return { id: "U_app", login: "app_user" };
    },
    fingerprints: createInMemoryFingerprintStore(),
    secrets: secretStore,
    now: timer.now,
    ttlMs: 1_000,
  });
  await account.ready;

  assert.equal(account.state().kind, "signed-out");
  assert.equal(account.generation(), 1);

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_code_stale_test",
          user_code: "STAL-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ access_token: "tok_app_token" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });

  const flow = await df.start();
  assert.equal(df.snapshot()?.flowId, flow.flowId);

  // Advance time partway through device flow sleep (interval is 5s) but past account ttlMs (1s)
  currentGhToken = "tok_gh_token";
  await timer.advance(2_000);

  // Trigger TTL check by attempting lease
  const leasePromise = account.lease();
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }

  // Account is now unverified at generation 2, but onChange did NOT fire (unverified from null emits nothing)
  assert.equal(account.state().kind, "unverified");
  assert.equal(account.generation(), 2);

  // Device flow poller completes its sleep and polls access token
  await timer.advance(3_000);

  // Completion must be discarded:
  // - account not switched to app
  assert.notEqual(account.state().kind, "signed-in");
  assert.equal(account.state().kind, "unverified");
  // - snapshot is cleared (discarded)
  assert.equal(df.snapshot(), null);
  // - no secret stored
  assert.equal(storedSecrets.size, 0);

  const settleGhVerification = ghVerificationResolve as
    | ((v: { id: string; login: string }) => void)
    | null;
  settleGhVerification?.({ id: "U_gh", login: "gh_user" });
  try {
    await leasePromise;
  } catch {}
  df.dispose();
});

void test("deviceFlow: cancel during viewer validation leaves account not signed in, stores no secret, and clears snapshot", async () => {
  const resolveViewer = { current: null as ((v: { id: string; login: string }) => void) | null };
  const enteredValidation = Promise.withResolvers<void>();
  const storedSecrets: string[] = [];

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => {
      enteredValidation.resolve();
      return new Promise<{ id: string; login: string }>((resolve) => {
        resolveViewer.current = resolve;
      });
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
    secrets: (() => {
      let chain: Promise<void> = Promise.resolve();
      return {
        kind: "file" as const,
        allowAgain() {},
        refreshing: inProcessRefreshing(),
        get: async () => null,
        set: async (key: string) => {
          storedSecrets.push(key);
        },
        delete: async () => {},
        exclusive<T>(fn: () => Promise<T>): Promise<T> {
          const next = chain.then(fn, fn);
          chain = next.then(
            () => {},
            () => {},
          );
          return next;
        },
      };
    })(),
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "test",
    sleep: async () => {},
    fetch: async (url) =>
      new Response(
        JSON.stringify(
          requestUrlOf(url) === GITHUB_DEVICE_CODE_URL
            ? {
                device_code: "dummy",
                user_code: "ABCD-1234",
                verification_uri: "https://github.com/login/device",
                expires_in: 900,
                interval: 5,
              }
            : { access_token: "fake-only" },
        ),
      ),
  });

  await df.start();
  await enteredValidation.promise;
  df.cancel();
  resolveViewer.current?.({ id: "U_cancelled", login: "cancelled" });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(account.state().kind, "signed-out");
  assert.equal(storedSecrets.length, 0);
  assert.equal(df.snapshot(), null);
  df.dispose();
});

void test("deviceFlow: start() superseding during validation causes old flow to store nothing and new flow completes", async () => {
  const resolveViewer1 = { current: null as ((v: { id: string; login: string }) => void) | null };
  const enteredValidation1 = Promise.withResolvers<void>();
  const storedSecrets: string[] = [];

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async (lease) => {
      if (lease.authorize("https://api.github.com") === "token-flow-1") {
        enteredValidation1.resolve();
        return new Promise<{ id: string; login: string }>((resolve) => {
          resolveViewer1.current = resolve;
        });
      }
      return { id: "U_flow2", login: "flow2_user" };
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
    secrets: (() => {
      let chain: Promise<void> = Promise.resolve();
      return {
        kind: "file" as const,
        allowAgain() {},
        refreshing: inProcessRefreshing(),
        get: async () => null,
        set: async (key: string) => {
          storedSecrets.push(key);
        },
        delete: async () => {},
        exclusive<T>(fn: () => Promise<T>): Promise<T> {
          const next = chain.then(fn, fn);
          chain = next.then(
            () => {},
            () => {},
          );
          return next;
        },
      };
    })(),
  });
  await account.ready;

  let currentToken = "token-flow-1";
  const df = createDeviceFlow({
    account,
    clientId: "test",
    sleep: async () => {},
    fetch: async (url) =>
      new Response(
        JSON.stringify(
          requestUrlOf(url) === GITHUB_DEVICE_CODE_URL
            ? {
                device_code: "dummy",
                user_code: "ABCD-1234",
                verification_uri: "https://github.com/login/device",
                expires_in: 900,
                interval: 5,
              }
            : { access_token: currentToken },
        ),
      ),
  });

  await df.start();
  await enteredValidation1.promise;

  // Start superseding flow while flow 1 is awaiting validation
  currentToken = "token-flow-2";
  const flow2 = await df.start();

  // Resolve old flow 1
  resolveViewer1.current?.({ id: "U_flow1", login: "flow1_user" });
  await new Promise((r) => setTimeout(r, 20));

  // Old flow must NOT have stored secret or activated
  assert.equal(storedSecrets.includes("github.com:U_flow1"), false);
  assert.equal(account.state().kind, "signed-in");
  const curState = account.state();
  assert.equal(curState.kind === "signed-in" ? curState.principal.userId : null, "U_flow2");
  assert.deepEqual(storedSecrets, ["github.com:U_flow2"]);
  assert.equal(df.snapshot()?.flowId, flow2.flowId);
  assert.equal(df.snapshot()?.state, "done");
  df.dispose();
});

void test("deviceFlow: cancel during the device-code request ensures late response installs nothing", async () => {
  const pendingDeviceRequests: { resolve: (res: Response) => void }[] = [];
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "test",
    sleep: async () => new Promise(() => {}),
    fetch: async () => {
      const d = Promise.withResolvers<Response>();
      pendingDeviceRequests.push(d);
      return d.promise;
    },
  });

  const p = df.start();
  await new Promise((r) => setTimeout(r, 0));
  df.cancel();

  pendingDeviceRequests[0]!.resolve(
    new Response(
      JSON.stringify({
        device_code: "dummy",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      }),
    ),
  );

  await p.catch(() => {});
  assert.equal(df.snapshot(), null);
  df.dispose();
});

void test("deviceFlow: two overlapping starts whose responses arrive out of order installs only the later start's flow", async () => {
  const pendingDeviceRequests: { resolve: (res: Response) => void }[] = [];
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "test",
    sleep: async () => new Promise(() => {}),
    fetch: async () => {
      const d = Promise.withResolvers<Response>();
      pendingDeviceRequests.push(d);
      return d.promise;
    },
  });

  const p1 = df.start();
  await new Promise((r) => setTimeout(r, 0));

  const p2 = df.start();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(pendingDeviceRequests.length, 2);

  // Response for start 2 arrives FIRST
  pendingDeviceRequests[1]!.resolve(
    new Response(
      JSON.stringify({
        device_code: "dummy2",
        user_code: "ABCD-2222",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      }),
    ),
  );
  const flow2 = await p2;
  assert.equal(df.snapshot()?.flowId, flow2.flowId);

  // Response for start 1 arrives LATE (after start 2 already completed start)
  pendingDeviceRequests[0]!.resolve(
    new Response(
      JSON.stringify({
        device_code: "dummy1",
        user_code: "ABCD-1111",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      }),
    ),
  );
  await p1.catch(() => {});

  // The late response from start 1 must NOT overwrite or install over start 2
  assert.equal(df.snapshot()?.flowId, flow2.flowId);
  assert.equal(df.snapshot()?.state, "pending");
  df.dispose();
});

void test("deviceFlow: cancel during secret persistence leaves account not signed in, commits nothing, and preserves pre-existing credential", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const secretsMap = new Map<string, string>([["github.com:U_cancelled", "old_credential"]]);

  const settings = createInMemorySettingsStore({ mode: "auto" });
  const account = createAccount({
    settings,
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_cancelled", login: "cancelled" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
    secrets: (() => {
      let chain: Promise<void> = Promise.resolve();
      return {
        kind: "keychain" as const,
        allowAgain() {},
        refreshing: inProcessRefreshing(),
        get: async (k: string) => secretsMap.get(k) ?? null,
        set: async (k: string, v: string) => {
          entered.resolve();
          await finish.promise;
          secretsMap.set(k, v);
        },
        delete: async (k: string) => {
          secretsMap.delete(k);
        },
        exclusive<T>(fn: () => Promise<T>): Promise<T> {
          const next = chain.then(fn, fn);
          chain = next.then(
            () => {},
            () => {},
          );
          return next;
        },
      };
    })(),
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "test",
    sleep: async () => {},
    fetch: async (url) =>
      new Response(
        JSON.stringify(
          requestUrlOf(url) === GITHUB_DEVICE_CODE_URL
            ? {
                device_code: "dummy",
                user_code: "ABCD-1234",
                verification_uri: "https://github.com/login/device",
                expires_in: 900,
                interval: 5,
              }
            : { access_token: "new_credential" },
        ),
      ),
  });

  await df.start();
  await entered.promise;
  df.cancel();
  finish.resolve();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(account.state().kind, "signed-out");
  assert.equal(settings.get().mode, "auto");
  assert.equal(secretsMap.get("github.com:U_cancelled"), "old_credential");
  assert.equal(df.snapshot(), null);
  df.dispose();
});

void test("deviceFlow: start() superseding during secret persistence leaves old flow uncommitted and replacement succeeds", async () => {
  const entered1 = Promise.withResolvers<void>();
  const finish1 = Promise.withResolvers<void>();
  const secretsMap = new Map<string, string>();

  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async (lease) => {
      const token = lease.authorize("https://api.github.com");
      if (token === "token_flow1") {
        return { id: "U_flow1", login: "flow1_user" };
      }
      return { id: "U_flow2", login: "flow2_user" };
    },
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
    secrets: (() => {
      let chain: Promise<void> = Promise.resolve();
      return {
        kind: "keychain" as const,
        allowAgain() {},
        refreshing: inProcessRefreshing(),
        get: async (k: string) => secretsMap.get(k) ?? null,
        set: async (k: string, v: string) => {
          if (v === "token_flow1") {
            entered1.resolve();
            await finish1.promise;
          }
          secretsMap.set(k, v);
        },
        delete: async (k: string) => {
          secretsMap.delete(k);
        },
        exclusive<T>(fn: () => Promise<T>): Promise<T> {
          const next = chain.then(fn, fn);
          chain = next.then(
            () => {},
            () => {},
          );
          return next;
        },
      };
    })(),
  });
  await account.ready;

  let currentToken = "token_flow1";
  const df = createDeviceFlow({
    account,
    clientId: "test",
    sleep: async () => {},
    fetch: async (url) =>
      new Response(
        JSON.stringify(
          requestUrlOf(url) === GITHUB_DEVICE_CODE_URL
            ? {
                device_code: "dummy",
                user_code: "ABCD-1234",
                verification_uri: "https://github.com/login/device",
                expires_in: 900,
                interval: 5,
              }
            : { access_token: currentToken },
        ),
      ),
  });

  await df.start();
  await entered1.promise;

  // Start superseding flow while flow 1 is awaiting secretStore.set
  currentToken = "token_flow2";
  const flow2 = await df.start();

  // Release flow 1's secretStore.set
  finish1.resolve();
  await new Promise((r) => setTimeout(r, 20));

  // Old flow must NOT have committed settings or state
  assert.equal(secretsMap.get("github.com:U_flow1"), undefined);
  assert.equal(account.state().kind, "signed-in");
  const curState = account.state();
  assert.equal(curState.kind === "signed-in" ? curState.principal.userId : null, "U_flow2");
  assert.equal(secretsMap.get("github.com:U_flow2"), "token_flow2");
  assert.equal(df.snapshot()?.flowId, flow2.flowId);
  assert.equal(df.snapshot()?.state, "done");
  df.dispose();
});

void test("deviceFlow: failed start with network error leaves no pending flow", async () => {
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "test",
    fetch: async () => {
      throw new Error("network down");
    },
  });

  await assert.rejects(df.start(), /Failed to start device flow/);
  assert.equal(df.snapshot(), null);
  df.dispose();
});

void test("deviceFlow: failed start with non-2xx leaves no pending flow", async () => {
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "test",
    fetch: async () => new Response("Service Unavailable", { status: 503 }),
  });

  await assert.rejects(df.start(), /Device code request failed with status 503/);
  assert.equal(df.snapshot(), null);
  df.dispose();
});

void test("deviceFlow: failed start with invalid JSON leaves no pending flow", async () => {
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "test",
    fetch: async () =>
      new Response("not json", { status: 200, headers: { "Content-Type": "application/json" } }),
  });

  await assert.rejects(df.start(), /Invalid response from device code endpoint/);
  assert.equal(df.snapshot(), null);
  df.dispose();
});

void test("deviceFlow: failed start with validation failure leaves no pending flow", async () => {
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "test",
    fetch: async () =>
      new Response(
        JSON.stringify({
          device_code: "dummy",
          user_code: "INVALID_FORMAT",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });

  await assert.rejects(df.start(), /Invalid user_code format/);
  assert.equal(df.snapshot(), null);
  df.dispose();
});

void test("deviceFlow: older start failing after newer start registered does not clear newer flow", async () => {
  const pendingRequests: { resolve: (res: Response) => void; reject: (err: Error) => void }[] = [];
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U", login: "u" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: Date.now,
  });
  await account.ready;

  const df = createDeviceFlow({
    account,
    clientId: "test",
    fetch: async () => {
      const d = Promise.withResolvers<Response>();
      pendingRequests.push(d);
      return d.promise;
    },
  });

  const p1 = df.start();
  await new Promise((r) => setTimeout(r, 0));

  const p2 = df.start();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(pendingRequests.length, 2);

  // Newer start (p2) receives valid device code response and installs
  pendingRequests[1]!.resolve(
    new Response(
      JSON.stringify({
        device_code: "dummy2",
        user_code: "ABCD-2222",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );
  const flow2 = await p2;
  assert.equal(df.snapshot()?.flowId, flow2.flowId);

  // Older start (p1) fails with 503
  pendingRequests[0]!.resolve(new Response("Service Unavailable", { status: 503 }));
  await p1.catch(() => {});

  // The failure of start 1 must NOT clear start 2's registration
  assert.equal(df.snapshot()?.flowId, flow2.flowId);
  assert.equal(df.snapshot()?.state, "pending");
  df.dispose();
});

void test("a hung poll times out and the flow keeps polling until it expires", async () => {
  const timer = createFakeTimerController(1_000_000);
  const account = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => ({ id: "U_1", login: "u1" }),
    fingerprints: createInMemoryFingerprintStore(),
    now: timer.now,
  });
  await account.ready;

  let pollCount = 0;
  let poll1Aborted = false;
  const poll1Done = Promise.withResolvers<void>();

  const customFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_hung",
          user_code: "HUNG-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 12,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url === GITHUB_ACCESS_TOKEN_URL) {
      pollCount++;
      if (pollCount === 1) {
        return new Promise<Response>((_, reject) => {
          const fallback = setTimeout(() => {
            poll1Done.resolve();
            reject(new Error("fallback without signal abort"));
          }, 250);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(fallback);
              poll1Aborted = true;
              poll1Done.resolve();
              reject(init.signal?.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        });
      }
      return new Response(JSON.stringify({ error: "authorization_pending" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error("unexpected URL: " + url);
  };

  const df = createDeviceFlow({
    account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
    timeoutMs: 50,
  });

  await df.start();
  assert.equal(df.snapshot()?.state, "pending");

  // Trigger poll 1 (which hangs until its signal aborts)
  await timer.advance(5_000);
  await poll1Done.promise;
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }

  assert.equal(pollCount, 1);
  assert.equal(poll1Aborted, true, "hung poll must abort via timeout signal");
  assert.equal(df.snapshot()?.state, "pending", "flow must stay pending after timed-out poll");

  // Advance by 5s -> poll 2 runs (proving the flow kept polling)
  await timer.advance(5_000);
  assert.equal(pollCount, 2);
  assert.equal(df.snapshot()?.state, "pending");

  // Advance past expires_in (12s total) -> flow expires
  await timer.advance(5_000);
  assert.equal(df.snapshot()?.state, "expired");

  df.dispose();
});

void test("a rotation does not abort a pending flow", async () => {
  const timer = createFakeTimerController();
  const h = identityHarness({
    settings: {
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat")],
    },
    ttlMs: 1_000,
    seed: (f) => {
      f.gh.set("octocat", "tok_gh_1");
      f.know("tok_gh_1", "octocat");
      f.viewers.set("tok_gh_2", { id: "U_octocat", login: "octocat" });
      f.viewers.set("tok_app", { id: "U_bob", login: "bob" });
    },
  });
  await h.account.ready;

  const customFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input);
    if (url === GITHUB_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_code_rotation",
          user_code: "ROTA-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ access_token: "tok_app" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const df = createDeviceFlow({
    account: h.account,
    clientId: "cid",
    fetch: customFetch,
    now: timer.now,
    sleep: timer.sleep,
  });
  const flow = await df.start();

  // gh rotates octocat's token while the flow waits: same user, no new generation.
  h.gh.set("octocat", "tok_gh_2");
  h.advance(2_000);
  const lease = await h.account.lease();
  assert.equal(lease.authorize("https://api.github.com/graphql"), "tok_gh_2");
  assert.equal(h.account.generation(), 1);
  assert.equal(df.snapshot()?.flowId, flow.flowId, "the pending flow survives the rotation");

  // The flow completes and signs in as bob.
  await timer.advance(5_000);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(df.snapshot()?.state, "done");
  const state = h.account.state();
  assert.equal(state.kind === "signed-in" && state.principal.login, "bob");
});

void test("a device sign-in for a user already signed in through another source says which source it replaced", async () => {
  const timer = createFakeTimerController();
  const h = identityHarness({
    settings: {
      mode: { source: "gh" },
      activeUserId: "U_octocat",
      identities: [ghIdentity("octocat")],
    },
    seed: (f) => {
      f.gh.set("octocat", "tok_gh");
      f.know("tok_gh", "octocat");
      f.viewers.set("tok_app", { id: "U_octocat", login: "octocat" });
    },
  });
  await h.account.ready;
  const df = createDeviceFlow({
    account: h.account,
    clientId: "cid",
    now: timer.now,
    sleep: timer.sleep,
    fetch: async (input) =>
      new Response(
        JSON.stringify(
          requestUrlOf(input) === GITHUB_DEVICE_CODE_URL
            ? {
                device_code: "dev_code_replace",
                user_code: "REPL-1234",
                verification_uri: "https://github.com/login/device",
                expires_in: 900,
                interval: 5,
              }
            : { access_token: "tok_app" },
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  const flow = await df.start();
  assert.equal(df.snapshot()?.replaced, undefined, "nothing replaced while pending");

  await timer.advance(5_000);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

  assert.deepEqual(df.snapshot(), {
    flowId: flow.flowId,
    state: "done",
    replaced: { source: "gh" },
  });
  df.dispose();
});
