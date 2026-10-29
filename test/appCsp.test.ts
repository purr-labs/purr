import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
// @ts-expect-error — jsdom is a dev dependency without separate @types/jsdom
import { JSDOM } from "jsdom";

import { inlineScriptHashes, startServer, type StartServerOptions } from "../src/server.ts";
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
  t.after(() => void server.close());
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  return `http://127.0.0.1:${address.port}`;
};

const oracleInlineScriptHashes = (html: string): string[] => {
  const dom = new JSDOM(html);
  const inlineScripts = [...dom.window.document.querySelectorAll("script")].filter(
    (script) => !script.hasAttribute("src"),
  );
  assert.ok(inlineScripts.length > 0, "served HTML should contain at least one inline script");
  return inlineScripts.map(
    (script) =>
      `'sha256-${createHash("sha256")
        .update(script.textContent ?? "", "utf8")
        .digest("base64")}'`,
  );
};

void test("GET / serves Content-Security-Policy and Referrer-Policy headers", async (t) => {
  for (const options of [{}, { shell: "desktop" } as const]) {
    const url = await startTestServer(t, options);
    const res = await fetch(`${url}/`);
    assert.equal(res.status, 200);

    const html = await res.text();
    if (options.shell === "desktop") {
      assert.match(html, /<html data-shell="desktop"/);
    }

    const expectedHashes = oracleInlineScriptHashes(html);
    const csp = res.headers.get("content-security-policy");
    assert.ok(csp, "response should have content-security-policy header");
    assert.ok(
      csp.includes(`script-src 'self' ${expectedHashes.join(" ")}`),
      `csp script-src should match inline script hashes: ${csp}`,
    );
    assert.ok(csp.includes("object-src 'none'"), "csp should contain object-src 'none'");
    assert.ok(csp.includes("frame-ancestors 'none'"), "csp should contain frame-ancestors 'none'");
    assert.ok(csp.includes("connect-src 'self'"), "csp should contain connect-src 'self'");

    const referrerPolicy = res.headers.get("referrer-policy");
    assert.equal(referrerPolicy, "no-referrer");
  }
});

void test("inlineScriptHashes normalizes CRLF and matches jsdom textContent for trailing whitespace close tag", () => {
  const html =
    "<!DOCTYPE html><html><head><script>const a = 1;\r\nconst b = 2;\rconsole.log(a, b);\r\n</script ></head></html>";
  const dom = new JSDOM(html);
  const inlineScripts = [...dom.window.document.querySelectorAll("script")].filter(
    (script) => !script.hasAttribute("src"),
  );
  assert.equal(inlineScripts.length, 1);
  const expectedHash = `'sha256-${createHash("sha256")
    .update(inlineScripts[0]?.textContent ?? "", "utf8")
    .digest("base64")}'`;

  assert.deepEqual(inlineScriptHashes(html), [expectedHash]);
});
