// End-to-end coverage for the usage telemetry routes (GET /api/usage,
// PUT /api/usage, POST /api/usage/notice) against the real HTTP server
// (startServer). Verifies wire shapes, disclosure semantics, opt-out
// handling, and that consent rules are strictly preserved.

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";

import { processTmpDir } from "./helpers/tmp.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { startServer } from "../src/server.ts";
import { DISCLOSURE_VERSION, UNASSIGNED_INSTALL_ID, type UsageFile } from "../src/usage.ts";
import type { UsagePayload } from "@purr/api-types";

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test trust boundary
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

/** A second server whose account is signed in, for the username tests. */
const signedInServer = async (options: {
  login: string;
  host?: string;
  others?: { login: string; userId: string }[];
}): Promise<{ url: string; close: () => void }> => {
  const signedIn = fakeGitHub(undefined, options);
  await signedIn.account.ready;
  const other = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: signedIn.github,
    connectivity: signedIn.connectivity,
    account: signedIn.account,
  });
  const address = other.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      other.close();
      signedIn.scope.dispose();
      signedIn.engine.dispose();
    },
  };
};

void describe("usage routes (/api/usage)", () => {
  let server: Server | null = null;
  let gh: FakeGitHub | null = null;
  let base = "";
  let scratchDir = "";
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    scratchDir = processTmpDir("purr-usage-route-test-");

    // Clean baseline: explicit env so runner's CI or developer settings do not interfere
    delete process.env.CI;
    delete process.env.DO_NOT_TRACK;
    delete process.env.PURR_TELEMETRY;
    process.env.PURR_USAGE_ENDPOINT = "";
    process.env.PURR_STATE_DIR = scratchDir;

    gh = fakeGitHub();
    await gh.account.signOut();
    server = await startServer({
      initial: null,
      port: 0,
      open: false,
      github: gh.github,
      connectivity: gh.connectivity,
      account: gh.account,
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("server.address() did not return an AddressInfo");
    }
    base = `http://127.0.0.1:${address.port}`;
  });

  afterEach(() => {
    server?.close();
    server = null;
    gh?.scope.dispose();
    gh?.engine.dispose();
    gh = null;
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  void describe("the prospective payload's username", () => {
    void test("is the signed-in github.com account's", async () => {
      const other = await signedInServer({ login: "octocat" });
      try {
        const payload = await json<UsagePayload>(await fetch(`${other.url}/api/usage`));
        assert.deepEqual(payload.payload.identities, [
          { provider: "github", host: "github.com", handle: "octocat", company: null },
        ]);
      } finally {
        other.close();
      }
    });

    void test("is null for a GitHub Enterprise account", async () => {
      const other = await signedInServer({ login: "employee", host: "github.example.com" });
      try {
        const payload = await json<UsagePayload>(await fetch(`${other.url}/api/usage`));
        assert.deepEqual(payload.payload.identities, [
          { provider: "github", host: "github.example.com", handle: null, company: null },
        ]);
      } finally {
        other.close();
      }
    });

    void test("lists every stored identity, the active one first", async () => {
      const other = await signedInServer({
        login: "octocat",
        others: [{ login: "hubot", userId: "42" }],
      });
      try {
        const payload = await json<UsagePayload>(await fetch(`${other.url}/api/usage`));
        assert.deepEqual(
          payload.payload.identities.map((entry) => entry.handle),
          ["octocat", "hubot"],
        );
      } finally {
        other.close();
      }
    });
  });

  void describe("noticeDue", () => {
    void test("is true on a clean install with an endpoint, while nothing is sent yet", async () => {
      process.env.PURR_USAGE_ENDPOINT = "https://usage.example/ping";
      const payload = await json<UsagePayload>(await fetch(`${base}/api/usage`));
      assert.equal(payload.effective.off, true);
      assert.equal(payload.noticeDue, true);
    });

    void test("is false once accepted, when opted out, or with no endpoint", async () => {
      assert.equal((await json<UsagePayload>(await fetch(`${base}/api/usage`))).noticeDue, false);

      process.env.PURR_USAGE_ENDPOINT = "https://usage.example/ping";
      process.env.DO_NOT_TRACK = "1";
      assert.equal((await json<UsagePayload>(await fetch(`${base}/api/usage`))).noticeDue, false);
      delete process.env.DO_NOT_TRACK;

      const accepted = await fetch(`${base}/api/usage/notice`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: "{}",
      });
      assert.equal(accepted.status, 200);
      assert.equal((await json<UsagePayload>(accepted)).noticeDue, false);
    });
  });

  void describe("GET /api/usage", () => {
    void test("returns default wire shape and creates NO file on disk when clean", async () => {
      const res = await fetch(`${base}/api/usage`);
      assert.equal(res.status, 200);

      const payload = await json<UsagePayload>(res);
      assert.equal(payload.optOut, false);
      // Not opted out, but not sending either: the disclosure gate is the
      // reason, and the wire shape reports what will actually happen.
      assert.equal(payload.effective.off, true);
      assert.ok(payload.effective.reason?.includes("nobody has accepted the notice"));
      assert.equal(payload.installId, null);
      assert.equal(payload.endpoint, "");
      assert.equal(payload.lastAttemptAt, null);
      assert.equal(payload.noticeVersion, 0);
      assert.equal(payload.disclosureVersion, DISCLOSURE_VERSION);

      // Prospective payload
      assert.equal(payload.payload.installId, UNASSIGNED_INSTALL_ID);
      assert.deepEqual(payload.payload.identities, [
        { provider: "github", host: "github.com", handle: null, company: null },
      ]);
      assert.equal(typeof payload.payload.version, "string");
      assert.equal(typeof payload.payload.os, "string");
      assert.equal(typeof payload.payload.arch, "string");

      // Core invariant: no state file created on GET
      assert.equal(existsSync(join(scratchDir, "usage.json")), false);
    });

    void test("reflects suppressing environment variables in effective reason", async () => {
      // 1. DO_NOT_TRACK
      process.env.DO_NOT_TRACK = "1";
      const dntRes = await fetch(`${base}/api/usage`);
      assert.equal(dntRes.status, 200);
      const dntPayload = await json<UsagePayload>(dntRes);
      assert.deepEqual(dntPayload.effective, {
        off: true,
        reason: "off because DO_NOT_TRACK is set",
      });
      delete process.env.DO_NOT_TRACK;

      // 2. PURR_TELEMETRY=0
      process.env.PURR_TELEMETRY = "0";
      const ptRes = await fetch(`${base}/api/usage`);
      assert.equal(ptRes.status, 200);
      const ptPayload = await json<UsagePayload>(ptRes);
      assert.deepEqual(ptPayload.effective, {
        off: true,
        reason: "off because PURR_TELEMETRY=0 is set",
      });
      delete process.env.PURR_TELEMETRY;

      // 3. CI present (including empty string)
      process.env.CI = "";
      const ciRes = await fetch(`${base}/api/usage`);
      assert.equal(ciRes.status, 200);
      const ciPayload = await json<UsagePayload>(ciRes);
      assert.deepEqual(ciPayload.effective, {
        off: true,
        reason: "off because CI is set",
      });
      delete process.env.CI;

      // Invariant: no file created
      assert.equal(existsSync(join(scratchDir, "usage.json")), false);
    });

    void test("reads existing state file accurately", async () => {
      const installId = randomUUID();
      const lastAttemptAt = "2026-10-15T12:00:00.000Z";
      const initial: UsageFile = {
        version: 1,
        installId,
        optOut: false,
        noticeVersion: DISCLOSURE_VERSION,
        noticeShownAt: null,
        lastAttemptAt,
        reported: null,
      };
      writeFileSync(join(scratchDir, "usage.json"), JSON.stringify(initial));

      const res = await fetch(`${base}/api/usage`);
      assert.equal(res.status, 200);
      const payload = await json<UsagePayload>(res);

      assert.equal(payload.optOut, false);
      assert.deepEqual(payload.effective, { off: false, reason: null });
      assert.equal(payload.installId, installId);
      assert.equal(payload.lastAttemptAt, lastAttemptAt);
      assert.equal(payload.noticeVersion, DISCLOSURE_VERSION);
      assert.equal(payload.payload.installId, installId);
      assert.equal(payload.payload.identities[0]?.host, "github.com");
    });
  });

  void describe("PUT /api/usage", () => {
    void test("rejects invalid request bodies", async () => {
      // Non-object body
      const strRes = await fetch(`${base}/api/usage`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify("not-an-object"),
      });
      assert.equal(strRes.status, 400);

      // Array body
      const arrRes = await fetch(`${base}/api/usage`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([]),
      });
      assert.equal(arrRes.status, 400);

      // Missing optOut field
      const emptyRes = await fetch(`${base}/api/usage`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(emptyRes.status, 400);

      // Non-boolean optOut field
      const nonBoolRes = await fetch(`${base}/api/usage`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ optOut: "true" }),
      });
      assert.equal(nonBoolRes.status, 400);
    });

    void test("optOut: true sets optOut without recording disclosure (noticeVersion remains 0)", async () => {
      const res = await fetch(`${base}/api/usage`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ optOut: true }),
      });
      assert.equal(res.status, 200);

      const payload = await json<UsagePayload>(res);
      assert.equal(payload.optOut, true);
      assert.deepEqual(payload.effective, {
        off: true,
        reason: "off because you turned it off",
      });
      // CRITICAL: noticeVersion remains 0! Settings is reachable without ever seeing the notice
      assert.equal(payload.noticeVersion, 0);
      // And no install id either: turning telemetry OFF must not be the
      // thing that first plants an identifier on the machine.
      assert.equal(payload.installId, null);

      // Verify on-disk file
      const raw = readFileSync(join(scratchDir, "usage.json"), "utf8");
      const saved: UsageFile = JSON.parse(raw);
      assert.equal(saved.optOut, true);
      assert.equal(saved.noticeVersion, 0);
    });

    void test("optOut: false clears the opt-out but does NOT make it sendable", async () => {
      // Seed with optOut: true, noticeVersion: 0
      const installId = randomUUID();
      writeFileSync(
        join(scratchDir, "usage.json"),
        JSON.stringify({
          version: 1,
          installId,
          optOut: true,
          noticeVersion: 0,
          noticeShownAt: null,
          lastAttemptAt: null,
          reported: null,
        }),
      );

      const res = await fetch(`${base}/api/usage`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ optOut: false }),
      });
      assert.equal(res.status, 200);

      const payload = await json<UsagePayload>(res);
      assert.equal(payload.optOut, false);
      // Clearing the opt-out is not acceptance: noticeVersion is untouched,
      // so the disclosure gate still holds and nothing will be sent.
      assert.equal(payload.effective.off, true);
      assert.ok(payload.effective.reason?.includes("nobody has accepted the notice"));
      // Invariant: noticeVersion remains 0 so notice is still required before first send
      assert.equal(payload.noticeVersion, 0);

      const raw = readFileSync(join(scratchDir, "usage.json"), "utf8");
      const saved: UsageFile = JSON.parse(raw);
      assert.equal(saved.optOut, false);
      assert.equal(saved.noticeVersion, 0);
    });
  });

  void describe("POST /api/usage/notice", () => {
    void test("rejects invalid request bodies", async () => {
      const nonObjRes = await fetch(`${base}/api/usage/notice`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify("hello"),
      });
      assert.equal(nonObjRes.status, 400);

      const badOptRes = await fetch(`${base}/api/usage/notice`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ optOut: "no" }),
      });
      assert.equal(badOptRes.status, 400);
    });

    void test("dialog OK button (empty body or {}) records disclosure and leaves optOut: false", async () => {
      const res = await fetch(`${base}/api/usage/notice`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 200);

      const payload = await json<UsagePayload>(res);
      assert.equal(payload.noticeVersion, DISCLOSURE_VERSION);
      assert.equal(payload.optOut, false);
      assert.deepEqual(payload.effective, { off: false, reason: null });

      const raw = readFileSync(join(scratchDir, "usage.json"), "utf8");
      const saved: UsageFile = JSON.parse(raw);
      assert.equal(saved.noticeVersion, DISCLOSURE_VERSION);
      assert.equal(saved.optOut, false);
    });

    void test("dialog 'Don't send' button ({ optOut: true }) records disclosure AND opts out in one call", async () => {
      const res = await fetch(`${base}/api/usage/notice`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ optOut: true }),
      });
      assert.equal(res.status, 200);

      const payload = await json<UsagePayload>(res);
      // CRITICAL: both recorded in one call so the dialog never returns
      assert.equal(payload.noticeVersion, DISCLOSURE_VERSION);
      assert.equal(payload.optOut, true);
      assert.deepEqual(payload.effective, {
        off: true,
        reason: "off because you turned it off",
      });

      const raw = readFileSync(join(scratchDir, "usage.json"), "utf8");
      const saved: UsageFile = JSON.parse(raw);
      assert.equal(saved.noticeVersion, DISCLOSURE_VERSION);
      assert.equal(saved.optOut, true);
    });
  });

  void describe("cross-origin protection", () => {
    void test("rejects cross-origin requests with 403", async () => {
      const res = await fetch(`${base}/api/usage`, {
        headers: { origin: "https://evil.example.com" },
      });
      assert.equal(res.status, 403);
    });
  });
});
