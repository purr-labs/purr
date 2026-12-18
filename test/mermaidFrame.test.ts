// The Mermaid render frame (spec §6, rev 6): every diagram renders in one sandboxed, no-network
// document purr serves itself; its one inline script is allowed by its own hash and nothing else.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  MERMAID_FRAME_PATH,
  mermaidFrameCsp,
  mermaidFrameDocument,
  mermaidFrameHeaders,
} from "@purr/mermaid-frame";
import { PERMISSIONS_POLICY } from "../src/artifacts/frame.ts";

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
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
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
