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

void test("GET / without shell option omits data-shell attribute", async (t) => {
  const url = await startTestServer(t);
  const res = await fetch(`${url}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.doesNotMatch(html, /data-shell/);
  assert.match(html, /<html/);
});
