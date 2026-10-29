import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";

void test("Sec-Fetch-Site rejects cross-site API fetches and allows same-origin and direct navigation", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  // 1. Sec-Fetch-Site: cross-site -> 403
  const crossSite = await fetch(`${base}/api/connectivity`, {
    headers: { "Sec-Fetch-Site": "cross-site" },
  });
  assert.equal(crossSite.status, 403);
  assert.deepEqual(await crossSite.json(), { error: "cross-origin request rejected" });

  // 2. Sec-Fetch-Site: same-site -> 403
  const sameSite = await fetch(`${base}/api/connectivity`, {
    headers: { "Sec-Fetch-Site": "same-site" },
  });
  assert.equal(sameSite.status, 403);
  assert.deepEqual(await sameSite.json(), { error: "cross-origin request rejected" });

  // 3. Sec-Fetch-Site: same-origin -> 200
  const sameOrigin = await fetch(`${base}/api/connectivity`, {
    headers: { "Sec-Fetch-Site": "same-origin" },
  });
  assert.equal(sameOrigin.status, 200);

  // 4. Sec-Fetch-Site: none -> 200
  const none = await fetch(`${base}/api/connectivity`, {
    headers: { "Sec-Fetch-Site": "none" },
  });
  assert.equal(none.status, 200);

  // 5. No Sec-Fetch-Site header -> 200
  const noHeader = await fetch(`${base}/api/connectivity`);
  assert.equal(noHeader.status, 200);

  // 6. Non-api path (static assets) with cross-site is not blocked by api guard
  const staticRes = await fetch(`${base}/`, {
    headers: { "Sec-Fetch-Site": "cross-site" },
  });
  assert.notEqual(staticRes.status, 403);
});

void test("malformed request line returns 400 bad request url and keeps server alive", async (t) => {
  const gh = fakeGitHub(t, { defaultDeny: true });
  const server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  // Send malformed URL over raw net socket
  const sendRaw = async (data: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const socket = net.createConnection({ port: address.port, host: "127.0.0.1" }, () => {
        socket.write(data);
      });
      let response = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        response += chunk;
      });
      socket.on("end", () => resolve(response));
      socket.on("error", reject);
    });

  const response = await sendRaw(
    "GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
  );
  assert.match(response, /^HTTP\/1\.1 400/);
  assert.match(response, /"bad request url"/);

  // Server keeps serving following requests
  const following = await fetch(`http://127.0.0.1:${String(address.port)}/api/connectivity`);
  assert.equal(following.status, 200);
});
