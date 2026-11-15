import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";

import { startServer, type StartServerOptions } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";

const startTestServer = async (
  t: TestContext,
  options: Partial<StartServerOptions> = {},
): Promise<string> => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
    ...options,
  });
  t.after(() => server.close());
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return `http://127.0.0.1:${address.port}`;
};

void test("GET / with shell: 'desktop' stamps data-shell='desktop' onto the <html> tag", async (t) => {
  const url = await startTestServer(t, { shell: "desktop" });
  const res = await fetch(`${url}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<html data-shell="desktop"/);
  assert.doesNotMatch(html, /<html(?!\s+data-shell="desktop")/);
});

void test("GET / with shell: 'desktop' on macOS stamps data-platform='macos' too", async (t) => {
  const macUrl = await startTestServer(t, { shell: "desktop", shellPlatform: "darwin" });
  const macRes = await fetch(`${macUrl}/`);
  assert.equal(macRes.status, 200);
  const macHtml = await macRes.text();
  assert.match(macHtml, /<html data-shell="desktop" data-platform="macos"/);

  const linuxUrl = await startTestServer(t, { shell: "desktop", shellPlatform: "linux" });
  const linuxRes = await fetch(`${linuxUrl}/`);
  assert.equal(linuxRes.status, 200);
  const linuxHtml = await linuxRes.text();
  assert.match(linuxHtml, /<html data-shell="desktop"/);
  assert.doesNotMatch(linuxHtml, /data-platform/);
});

void test("GET / without shell option omits data-shell attribute", async (t) => {
  const url = await startTestServer(t);
  const res = await fetch(`${url}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.doesNotMatch(html, /data-shell/);
  assert.doesNotMatch(html, /data-platform/);
  assert.match(html, /<html/);
});

void test("PUT /api/ui-state/global notifies onThemeChange only when theme is patched", async (t) => {
  const seen: string[] = [];
  const url = await startTestServer(t, {
    shell: "desktop",
    onThemeChange: (theme) => seen.push(theme),
  });
  const headers = {
    "content-type": "application/json",
    origin: url,
  };

  const wrapRes = await fetch(`${url}/api/ui-state/global`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ wrap: false }),
  });
  assert.equal(wrapRes.status, 200);
  assert.deepEqual(seen, []);

  const darkRes = await fetch(`${url}/api/ui-state/global`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ theme: "dark" }),
  });
  assert.equal(darkRes.status, 200);
  assert.deepEqual(seen, ["dark"]);

  const sysRes = await fetch(`${url}/api/ui-state/global`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ theme: "system" }),
  });
  assert.equal(sysRes.status, 200);
  assert.deepEqual(seen, ["dark", "system"]);

  const bogusRes = await fetch(`${url}/api/ui-state/global`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ theme: "invalid" }),
  });
  assert.equal(bogusRes.status, 200);
  assert.deepEqual(seen, ["dark", "system"]);

  await fetch(`${url}/api/ui-state/global`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ theme: "dark", darkTheme: "nord" }),
  });
  const htmlRes = await fetch(`${url}/`);
  const html = await htmlRes.text();
  assert.match(html, /data-stored-theme="dark"/);
  assert.match(html, /data-stored-dark-theme="nord"/);
});
