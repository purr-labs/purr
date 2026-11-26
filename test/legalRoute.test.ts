// End-to-end and unit coverage for legal file resolving and routes (/legal/*).

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { resolveLegalFile, startServer } from "../src/server.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";

void describe("resolveLegalFile (resolver)", () => {
  void test("bundled layout found", async (t) => {
    const tempDir = tmpDir(t, "purr-legal-");
    const base = pathToFileURL(join(tempDir, "src", "server.ts")).href;
    const legalDir = join(tempDir, "legal");
    await mkdir(legalDir, { recursive: true });
    await writeFile(join(legalDir, "EULA.md"), "bundled eula");
    await writeFile(join(legalDir, "PRIVACY.md"), "bundled privacy");
    await writeFile(join(legalDir, "THIRD_PARTY_NOTICES.md"), "bundled notices");

    const eula = await resolveLegalFile("EULA.md", base);
    assert.equal(eula?.toString("utf8"), "bundled eula");

    const privacy = await resolveLegalFile("PRIVACY.md", base);
    assert.equal(privacy?.toString("utf8"), "bundled privacy");

    const notices = await resolveLegalFile("THIRD_PARTY_NOTICES.md", base);
    assert.equal(notices?.toString("utf8"), "bundled notices");
  });

  void test("source layout found (EULA, PRIVACY, and notices)", async (t) => {
    const tempDir = tmpDir(t, "purr-legal-");
    const base = pathToFileURL(join(tempDir, "src", "server.ts")).href;
    await writeFile(join(tempDir, "EULA.md"), "source eula");
    await writeFile(join(tempDir, "PRIVACY.md"), "source privacy");

    const noticesDir = join(tempDir, "dist", "notices");
    await mkdir(noticesDir, { recursive: true });
    await writeFile(join(noticesDir, "THIRD_PARTY_NOTICES.md"), "source notices");

    const eula = await resolveLegalFile("EULA.md", base);
    assert.equal(eula?.toString("utf8"), "source eula");

    const privacy = await resolveLegalFile("PRIVACY.md", base);
    assert.equal(privacy?.toString("utf8"), "source privacy");

    const notices = await resolveLegalFile("THIRD_PARTY_NOTICES.md", base);
    assert.equal(notices?.toString("utf8"), "source notices");
  });

  void test("neither -> not found", async (t) => {
    const tempDir = tmpDir(t, "purr-legal-");
    const base = pathToFileURL(join(tempDir, "src", "server.ts")).href;

    assert.equal(await resolveLegalFile("EULA.md", base), null);
    assert.equal(await resolveLegalFile("THIRD_PARTY_NOTICES.md", base), null);
    assert.equal(await resolveLegalFile("PRIVACY.md", base), null);
    assert.equal(await resolveLegalFile("UNKNOWN.md", base), null);
    for (const inherited of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      assert.equal(await resolveLegalFile(inherited, base), null, inherited);
    }
  });
});

void describe("legal routes (/legal/*)", () => {
  let server: Server | null = null;
  let gh: FakeGitHub | null = null;
  let base = "";

  const boot = async (legalBase?: string): Promise<void> => {
    gh = fakeGitHub();
    await gh.account.signOut();
    server = await startServer({
      initial: null,
      port: 0,
      open: false,
      legalBase,
      github: gh.github,
      connectivity: gh.connectivity,
      account: gh.account,
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("server.address() did not return an AddressInfo");
    }
    base = `http://127.0.0.1:${address.port}`;
  };

  beforeEach(async () => {
    await boot();
  });

  afterEach(() => {
    server?.close();
    server = null;
    gh?.scope.dispose();
    gh?.engine.dispose();
    gh = null;
  });

  void test("GET /legal/EULA.md returns 200 text/plain with nosniff and no-cache", async () => {
    const res = await fetch(`${base}/legal/EULA.md`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-cache");
    const text = await res.text();
    assert.ok(text.length > 0);
  });

  void test("HEAD /legal/EULA.md returns 200 with headers and empty body", async () => {
    const res = await fetch(`${base}/legal/EULA.md`, { method: "HEAD" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-cache");
    assert.ok(Number(res.headers.get("content-length")) > 0);
    assert.equal(await res.text(), "");
  });

  void test("GET /legal/PRIVACY.md serves the bundled/local privacy notice offline", async () => {
    const res = await fetch(`${base}/legal/PRIVACY.md`, { redirect: "manual" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-cache");
    const text = await res.text();
    assert.match(text, /Usage data in purr/);
  });

  void test("GET /legal/THIRD_PARTY_NOTICES.md returns 200 when present and 404 hint when unbuilt", async (t) => {
    server?.close();
    server = null;
    gh?.scope.dispose();
    gh?.engine.dispose();
    gh = null;

    // 1. Unbuilt layout -> 404 with build hint and nosniff
    const emptyDir = tmpDir(t, "purr-legal-unbuilt-");
    await boot(pathToFileURL(join(emptyDir, "src", "server.ts")).href);
    const missingRes = await fetch(`${base}/legal/THIRD_PARTY_NOTICES.md`);
    assert.equal(missingRes.status, 404);
    assert.equal(missingRes.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(missingRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(await missingRes.text(), /bun run build:web && bun run build:desktop:server/);

    // 2. Built layout -> 200 with notices body
    const noticesDir = join(emptyDir, "dist", "notices");
    await mkdir(noticesDir, { recursive: true });
    await writeFile(join(noticesDir, "THIRD_PARTY_NOTICES.md"), "# Third-party notices\n");
    const okRes = await fetch(`${base}/legal/THIRD_PARTY_NOTICES.md`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(okRes.headers.get("cache-control"), "no-cache");
    assert.equal(await okRes.text(), "# Third-party notices\n");
  });

  void test("GET /legal/ with unknown name returns 404 with nosniff", async () => {
    const res = await fetch(`${base}/legal/nope.md`);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await res.text(), "not found");
  });

  void test("POST /legal/EULA.md returns 405 Method Not Allowed", async () => {
    const res = await fetch(`${base}/legal/EULA.md`, { method: "POST" });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET, HEAD");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  });
});
