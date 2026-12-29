// The paths a page from before purr knew several servers asked. None says which server it is of,
// so each is answered 409 `client-outdated`, which has that page say to reload it: whatever is
// asked of it, whatever protocol the page speaks and however the servers are, with nothing read
// and nothing done.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import http from "node:http";

import { CLIENT_OUTDATED, CLIENT_PROTOCOL, CLIENT_PROTOCOL_HEADER } from "@purr/api-types";

import { makeIdleSlot } from "./helpers/bareSlot.ts";
import { fetchWithoutClient } from "./helpers/currentClient.ts";
import { HOSTS, startTwoEngines } from "./helpers/twoEngines.ts";

const [DOTCOM, GHE] = HOSTS;
const ACCOUNT = "x-purr-account";
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;

/** Every request such a page makes, as `<method> <path>`, with a body that would do something. */
const OLD_REQUESTS: Readonly<Record<string, unknown>> = {
  "GET /api/boot": null,
  "GET /api/auth": null,
  "POST /api/auth/keychain-retry": {},
  "POST /api/auth/device": {},
  "DELETE /api/auth/device": null,
  "GET /api/auth/gh-accounts": null,
  "POST /api/auth/gh": { login: "octocat" },
  "POST /api/auth/token": { token: "ghp_pasted" },
  "POST /api/auth/identities/activate": { userId: "U_octocat" },
  "POST /api/auth/identities/remove": { userId: "U_octocat" },
  "POST /api/auth/identities/reach-refresh": {},
  "POST /api/auth/identities/load": { userId: "U_octocat" },
  "POST /api/auth/identities/profile": { userId: "U_octocat" },
  "POST /api/auth/confirm": { userId: "U_octocat" },
  "POST /api/auth/sign-out": {},
  "GET /api/connectivity": null,
  "GET /api/user/octocat": null,
  "GET /api/repos/octo/smoke/readme": null,
  "GET /api/repos/octo/smoke/file?ref=HEAD&path=a.ts": null,
  "POST /api/repos/octo/smoke/asset-urls": { urls: [] },
  "GET /api/repos/octo/smoke/clone": null,
  "POST /api/repos/octo/smoke/clone/deepen": {},
  "POST /api/repos/octo/smoke/clone/cancel": {},
  "GET /api/storage/clone/octo/smoke": null,
  "POST /api/storage/clone/octo/smoke/deepen": {},
  "POST /api/storage/clone/octo/smoke/cancel": {},
  "GET /api/prs/browse?scope=all&view=all": null,
  "GET /api/prs/search?q=smoke": null,
  "GET /api/prs/recent": null,
  "GET /api/prs/identity?prs=github%3Agithub.com%3Aocto%2Fsmoke%231": null,
  "GET /api/activity?prs=github%3Agithub.com%3Aocto%2Fsmoke%231": null,
  "POST /api/storage/gc": { dryRun: false, all: true },
};

/** The protocols a page may say it speaks: none, those before this one, and this one. */
const PROTOCOLS = [undefined, "1", "2", CLIENT_PROTOCOL];

const ask = async (
  base: string,
  method: string,
  path: string,
  { body = null, protocol }: { body?: unknown; protocol?: string } = {},
): Promise<Response> =>
  await fetchWithoutClient(base + path, {
    method,
    signal: AbortSignal.timeout(10_000),
    headers: {
      ...(protocol === undefined ? {} : { [CLIENT_PROTOCOL_HEADER]: protocol }),
      ...(body === null ? {} : { "content-type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });

/** Asks every old request every way, and checks that each is refused alike. */
const allRefused = async (base: string): Promise<void> => {
  const refused = async (method: string, path: string, protocol?: string, body: unknown = null) => {
    const res = await ask(base, method, path, { body, protocol });
    const what = `${method} ${path} of ${protocol ?? "no protocol"}`;
    const text = await res.text();
    assert.deepEqual([res.status, res.headers.get(ACCOUNT)], [409, null], `${what}: ${text}`);
    if (method === "HEAD") return;
    assert.deepEqual(
      JSON.parse(text),
      { error: "this page is older than purr: reload it", code: CLIENT_OUTDATED },
      what,
    );
  };
  for (const [request, body] of Object.entries(OLD_REQUESTS)) {
    const [method = "", path = ""] = request.split(" ");
    for (const protocol of PROTOCOLS) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time
      await refused(method, path, protocol, body);
    }
    for (const other of METHODS) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time
      await refused(other, path, CLIENT_PROTOCOL);
    }
  }
};

for (const hosts of [[DOTCOM], [DOTCOM, GHE]]) {
  void test(`every old path is out of date and does nothing, of ${hosts.length} server(s)`, async (t) => {
    const two = await startTwoEngines(t, { hosts });
    // Each has its PR open, and a clone that is there to be cleaned up.
    await two.open(...hosts);
    const clones = hosts.map(makeIdleSlot);
    const before = await Promise.all(hosts.map((host) => two.record(host)));
    const accounts = () =>
      hosts.map((host) => {
        const { account } = two.gh[host];
        return [account.state().kind, account.revision()];
      });
    const signedIn = accounts();

    await allRefused(two.base);

    for (const each of before) await two.untouched(each);
    assert.deepEqual(accounts(), signedIn);
    for (const clone of clones) assert.ok(existsSync(clone), clone);
    await two.close();
  });
}

void test("an old path waits for no server", async (t) => {
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const two = await startTwoEngines(t, {
    hosts: [DOTCOM],
    source: (_host, given) => ({
      ...given,
      make: async (signal, shared) => {
        await gate.promise;
        return await given.make(signal, shared);
      },
    }),
  });
  await allRefused(two.base);
  gate.resolve();
  await two.opened;
  await two.close();
});

void test("an old path's body is not waited for", async (t) => {
  const two = await startTwoEngines(t, { hosts: [DOTCOM] });
  const { promise, resolve, reject } = Promise.withResolvers<number | undefined>();
  const req = http.request(
    `${two.base}/api/auth/token`,
    { method: "POST", headers: { "content-type": "application/json", "content-length": 100 } },
    (res) => {
      res.resume();
      resolve(res.statusCode);
    },
  );
  req.on("error", reject);
  req.setTimeout(10_000, () => req.destroy(new Error("no answer")));
  req.write("{");
  assert.equal(await promise, 409);
  req.on("error", () => {});
  req.destroy();
  await two.close();
});

void test("a path that never was a route is still none", async (t) => {
  const two = await startTwoEngines(t, { hosts: [DOTCOM] });
  for (const path of [
    "/api/nonsense",
    "/api/boot/",
    "/api/boot/x",
    "/api/auth/",
    "/api/auth/nonsense",
    "/api/user",
    "/api/user/octocat/x",
    "/api/repos/octo/smoke",
    "/api/storage/clone/octo",
    "/api/storage/clone/octo/smoke/nonsense",
    "/api/prs/nonsense",
    "/api/activity/x",
    "/API/boot",
  ]) {
    for (const method of ["GET", "POST"]) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time
      const res = await ask(two.base, method, path, { protocol: CLIENT_PROTOCOL });
      assert.equal(res.status, 404, `${method} ${path}`);
    }
  }
  await two.close();
});

void test("another origin is refused an old path as it is any other", async (t) => {
  const two = await startTwoEngines(t, { hosts: [DOTCOM] });
  for (const headers of [
    { origin: "https://evil.example" },
    { "sec-fetch-site": "cross-site" },
  ] as Record<string, string>[]) {
    for (const [method, path] of [
      ["GET", "/api/boot"],
      ["POST", "/api/auth/sign-out"],
      ["POST", "/api/storage/gc"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time
      const res = await fetchWithoutClient(two.base + path, { method, headers });
      assert.deepEqual([res.status, res.headers.get(ACCOUNT)], [403, null], `${method} ${path}`);
    }
  }
  await two.close();
});
