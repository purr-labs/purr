// The Mermaid render frame (spec §6, rev 6): every diagram renders in one sandboxed, no-network
// document purr serves itself; its one inline script is allowed by its own hash and nothing else.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import {
  MERMAID_FRAME_PATH,
  mermaidFrameCsp,
  mermaidFrameDocument,
  mermaidFrameHeaders,
} from "@purr/mermaid-frame";
import { PERMISSIONS_POLICY } from "../src/artifacts/frame.ts";
import { appCsp, startServer } from "../src/server.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";

void test("the frame lives at a fixed API path", () => {
  assert.equal(MERMAID_FRAME_PATH, "/api/mermaid-frame");
});

void test("the CSP allows only the script's own hash, no network, sandboxed", () => {
  assert.equal(
    mermaidFrameCsp("abc"),
    "default-src 'none'; script-src 'sha256-abc'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts",
  );
});

void test("the document's one inline script is the bundle, and the CSP names its sha256", async () => {
  const script = "console.log(1);\r\nconsole.log(2);\r";
  const { html, csp } = await mermaidFrameDocument(script);
  // Every script element, however written: the bundle must be the only one, with no attributes.
  assert.equal([...html.matchAll(/<script\b/gi)].length, 1);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script\s*>/gi)];
  assert.equal(scripts.length, 1);
  const inline = scripts[0]![1]!;
  // The browser hashes the script as parsed: line endings normalized to LF.
  assert.equal(inline, "console.log(1);\nconsole.log(2);\n");
  const digest = createHash("sha256").update(inline, "utf8").digest("base64");
  assert.equal(csp, mermaidFrameCsp(digest));
  assert.match(html, /^<!doctype html><html><head><meta charset="utf-8"><style>/);
});

void test("the frame's base text is the app's measurement environment", async () => {
  const { html } = await mermaidFrameDocument("");
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
  assert.match(style, /box-sizing:\s*border-box/);
  assert.match(style, /font-size:\s*13px/);
  assert.match(style, /line-height:\s*1\.5/);
  assert.match(style, /margin:\s*0/);
});

void test("a script that could close its own tag is refused", async () => {
  await assert.rejects(() => mermaidFrameDocument("a('</SCRIPT >')"));
  await assert.rejects(() => mermaidFrameDocument("a('</script')"));
});

void test("the headers are the artifact frame's, with this CSP", () => {
  assert.deepEqual(mermaidFrameHeaders("CSP", PERMISSIONS_POLICY), {
    "Content-Security-Policy": "CSP",
    "Permissions-Policy": PERMISSIONS_POLICY,
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
});

void test("the app's image and frame directives are the ones the browser test copies", () => {
  const directives = appCsp("").split("; ");
  assert.ok(directives.includes("img-src 'self' data: blob: https: http:"));
  assert.ok(directives.includes("frame-src 'self'"));
});

/** A server whose frame script is read through `read`; its base URL. */
const serve = async (t: TestContext, read: () => Promise<string | null>): Promise<string> => {
  const gh = fakeGitHub();
  await gh.account.signOut();
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    mermaidFrameScript: read,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => {
    server.close();
    gh.scope.dispose();
    gh.engine.dispose();
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
};

void test("the frame document is served under its own policy, and its script hash matches", async (t) => {
  const base = await serve(t, async () => "window.rendered = true;");
  const res = await fetch(`${base}${MERMAID_FRAME_PATH}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  const html = await res.text();
  const expected = await mermaidFrameDocument("window.rendered = true;");
  assert.equal(html, expected.html);
  for (const [name, value] of Object.entries(
    mermaidFrameHeaders(expected.csp, PERMISSIONS_POLICY),
  )) {
    assert.equal(res.headers.get(name), value, name);
  }
});

void test("a missing renderer answers 503 and says how to build it", async (t) => {
  const base = await serve(t, async () => null);
  const res = await fetch(`${base}${MERMAID_FRAME_PATH}`);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("content-security-policy"), null);
  assert.match(await res.text(), /bun run build:web/);
});

void test("the frame script is read once, and a missing one is asked for again", async (t) => {
  let reads = 0;
  let built = false;
  const base = await serve(t, async () => {
    reads += 1;
    return built ? "1;" : null;
  });
  assert.equal((await fetch(`${base}${MERMAID_FRAME_PATH}`)).status, 503);
  built = true;
  assert.equal((await fetch(`${base}${MERMAID_FRAME_PATH}`)).status, 200);
  assert.equal((await fetch(`${base}${MERMAID_FRAME_PATH}`)).status, 200);
  assert.equal(reads, 2);
});

void test("requests arriving together share one read of the frame script", async (t) => {
  let reads = 0;
  const base = await serve(t, async () => {
    reads += 1;
    await new Promise((resolve) => setTimeout(resolve, 50));
    return "1;";
  });
  const answers = await Promise.all(
    [1, 2, 3].map(async () => (await fetch(`${base}${MERMAID_FRAME_PATH}`)).status),
  );
  assert.deepEqual(answers, [200, 200, 200]);
  assert.equal(reads, 1);
});

void test("only GET is served the document", async (t) => {
  const base = await serve(t, async () => "1;");
  const res = await fetch(`${base}${MERMAID_FRAME_PATH}`, { method: "POST" });
  assert.notEqual(res.status, 200);
  assert.equal(res.headers.get("content-security-policy"), null);
});
