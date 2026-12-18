import { test } from "node:test";
import assert from "node:assert/strict";

import { createDisposerScope, type CacheAccount } from "../src/cache.ts";
import {
  CAMO_HOST,
  MAX_CAMO_BODY_BYTES,
  MAX_CAMO_SOURCE_BYTES,
  camoEligibleHref,
  camoMatches,
  camoRequestDocs,
  createCamoResolver,
} from "../src/camo.ts";
import { RateLimitedError } from "../src/github.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";

const hex = (href: string): string => Buffer.from(href, "utf8").toString("hex");
const HMAC = "a".repeat(40);
const camoOf = (href: string, hmac = HMAC): string => `https://${CAMO_HOST}/${hmac}/${hex(href)}`;
const img = (src: string): string => `<p><img src="${src}" alt="" style="max-width: 100%;"></p>`;

/** An href of exactly `bytes` UTF-8 bytes. */
const hrefOfBytes = (bytes: number): string => {
  const head = "https://a.example/";
  return head + "x".repeat(bytes - head.length);
};

void test("eligible: the fragment-free href, nothing with userinfo, a backslash or over 2 KB", () => {
  assert.equal(camoEligibleHref(new URL("https://a.example/x.png#f")), "https://a.example/x.png");
  assert.equal(camoEligibleHref(new URL("https://u:p@a.example/x.png")), null);
  assert.equal(camoEligibleHref(new URL("ftp://a.example/x.png")), null);
  // WHATWG keeps a backslash in the query as written.
  assert.equal(camoEligibleHref(new URL("https://a.example/x.png?q=a\\b")), null);
  assert.equal(camoEligibleHref(new URL(hrefOfBytes(MAX_CAMO_SOURCE_BYTES))), hrefOfBytes(2048));
  assert.equal(camoEligibleHref(new URL(hrefOfBytes(MAX_CAMO_SOURCE_BYTES + 1))), null);
  // Measured as sent: a non-ASCII character counts as its percent-encoding.
  assert.equal(camoEligibleHref(new URL(`${hrefOfBytes(MAX_CAMO_SOURCE_BYTES - 2)}é`)), null);
});

void test("the request writes each href as an image, escaping only &", () => {
  const [doc] = camoRequestDocs([
    "https://a.example/i.png?x=1&y=2",
    "https://a.example/i.png?a=&copy;=2",
    "https://a.example/i%26.png",
  ]);
  assert.equal(
    doc,
    "![](<https://a.example/i.png?x=1&amp;y=2>)\n\n" +
      "![](<https://a.example/i.png?a=&amp;copy;=2>)\n\n" +
      "![](<https://a.example/i%26.png>)",
  );
});

void test("the request splits at 100 hrefs and at the body cap", () => {
  const many = Array.from({ length: 101 }, (_, i) => `https://a.example/${i}.png`);
  assert.equal(camoRequestDocs(many).length, 2);
  const big = Array.from({ length: 200 }, (_, i) => `${hrefOfBytes(2000)}${i}`);
  const docs = camoRequestDocs(big);
  assert.ok(docs.length > 1);
  // The cap holds for the request body as sent, JSON and all: here JSON doubles each quote.
  const quoted = Array.from({ length: 100 }, (_, i) => `https://a.example/${'"'.repeat(2500)}${i}`);
  for (const doc of [...docs, ...camoRequestDocs(quoted)]) {
    assert.ok(Buffer.byteLength(JSON.stringify({ text: doc, mode: "gfm" })) <= MAX_CAMO_BODY_BYTES);
  }
  assert.equal(docs.join("\n\n").split("![](").length - 1, 200);
});

void test("a camo URL is accepted only in its exact shape, for an asked href", () => {
  const href = "https://a.example/x.png";
  const asked = new Set([href]);
  const match = (src: string) => camoMatches(img(src), asked).get(href);
  assert.equal(match(camoOf(href)), camoOf(href));
  assert.equal(match(camoOf(href, "b".repeat(64))), camoOf(href, "b".repeat(64)));
  for (const bad of [
    camoOf(href).replace(CAMO_HOST, "camo.evil.example"),
    camoOf(href).replace("https:", "http:"),
    `${camoOf(href)}?x=1`,
    `${camoOf(href)}#f`,
    `${camoOf(href)}0`,
    camoOf(href, "a".repeat(39)),
    camoOf(href, "a".repeat(65)),
    `https://${CAMO_HOST}/${HMAC}/ff`,
    camoOf("https://a.example/other.png"),
    // Bytes the asked href doesn't have, which a decoder would drop: a leading BOM.
    `https://${CAMO_HOST}/${HMAC}/efbbbf${hex(href)}`,
    // A path `new URL` would normalize to camo's shape.
    `https://${CAMO_HOST}/x/../${HMAC}/${hex(href)}`,
    `https://${CAMO_HOST}/${HMAC}/./${hex(href)}`,
    `https://${CAMO_HOST.toUpperCase()}/${HMAC}/${hex(href)}`,
    `https://${CAMO_HOST}:443/${HMAC}/${hex(href)}`,
    // Look-alike hosts: every character of the host is literal.
    `https://camoXgithubusercontent.com/${HMAC}/${hex(href)}`,
    `https://camo.githubusercontentXcom/${HMAC}/${hex(href)}`,
  ]) {
    assert.equal(match(bad), undefined, bad);
  }
});

void test("matching ignores order and extra images, and drops a conflict", () => {
  const a = "https://a.example/a.png";
  const b = "https://a.example/b.png";
  const asked = new Set([a, b]);
  const swapped = camoMatches(
    img(camoOf(b)) + img(camoOf("https://x.example/n.png")) + img(camoOf(a)),
    asked,
  );
  assert.equal(swapped.get(a), camoOf(a));
  assert.equal(swapped.get(b), camoOf(b));
  assert.equal(swapped.size, 2);
  const conflict = camoMatches(img(camoOf(a)) + img(camoOf(a, "c".repeat(40))), asked);
  assert.equal(conflict.has(a), false);
});

const fakeAccount = () => {
  let generation = 1;
  const account: CacheAccount = { generation: () => generation, registerScoped: () => () => {} };
  return { account, bump: () => void (generation += 1) };
};

/** A session pinned to `account`'s generation now, rendering with `render`. */
const sessionOf =
  (account: CacheAccount, render: (text: string) => Promise<string>) => async () => {
    const pinned = account.generation();
    return { render, current: () => account.generation() === pinned };
  };

void test("the resolver asks once per href, and caches only what it matched", async () => {
  const href = "https://a.example/x.png";
  let calls = 0;
  const { account } = fakeAccount();
  const camo = createCamoResolver({
    session: sessionOf(account, async () => {
      calls += 1;
      return img(camoOf(href));
    }),
    account,
    scope: createDisposerScope(),
    host: () => "github.com",
  });
  assert.equal((await camo.resolve([href])).get(href), camoOf(href));
  assert.equal((await camo.resolve([href])).get(href), camoOf(href));
  assert.equal(calls, 1);
});

void test("a failed render resolves nothing and caches nothing", async () => {
  const href = "https://a.example/x.png";
  let calls = 0;
  const { account } = fakeAccount();
  const camo = createCamoResolver({
    session: sessionOf(account, async () => {
      calls += 1;
      throw new Error("offline");
    }),
    account,
    scope: createDisposerScope(),
    host: () => "github.com",
  });
  assert.equal((await camo.resolve([href])).size, 0);
  assert.equal((await camo.resolve([href])).size, 0);
  assert.equal(calls, 2);
});

void test("an account change during the render caches nothing", async () => {
  const href = "https://a.example/x.png";
  let calls = 0;
  const { account, bump } = fakeAccount();
  const camo = createCamoResolver({
    session: sessionOf(account, async () => {
      calls += 1;
      bump();
      return img(camoOf(href));
    }),
    account,
    scope: createDisposerScope(),
    host: () => "github.com",
  });
  await camo.resolve([href]);
  await camo.resolve([href]);
  assert.equal(calls, 2);
});

void test("an account change stops a multi-batch resolution, even after a failed batch", async () => {
  const hrefs = Array.from({ length: 150 }, (_, i) => `https://a.example/${i}.png`);
  let calls = 0;
  const { account, bump } = fakeAccount();
  const camo = createCamoResolver({
    session: sessionOf(account, async (doc) => {
      calls += 1;
      if (calls === 1) {
        bump();
        throw new Error("offline");
      }
      return hrefs
        .filter((h) => doc.includes(`<${h}>`))
        .map((h) => img(camoOf(h)))
        .join("");
    }),
    account,
    scope: createDisposerScope(),
    host: () => "github.com",
  });
  assert.equal((await camo.resolve(hrefs)).size, 0);
  assert.equal(calls, 1);
});

void test("renderMarkdownHtml posts to /markdown as a read with a timeout, and answers its HTML", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen("markdown", { status: 200, body: "<p>hi</p>" });
  assert.equal(await gh.github.renderMarkdownHtml("hi"), "<p>hi</p>");
  const [request] = gh.requests();
  assert.equal(request!.method, "POST");
  assert.equal(request!.path, "/markdown");
  assert.equal(request!.timeoutMs, 5000);
  assert.deepEqual(request!.body, { text: "hi", mode: "gfm" });
});

void test("renderMarkdownHtml spends from the budget, and asks nothing once it is spent", async (t) => {
  const gh = fakeGitHub(t);
  gh.github.budget.recordHeaders(
    "core",
    new Headers({
      "x-ratelimit-resource": "core",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "4102444800",
    }),
    gh.account.generation(),
  );
  await assert.rejects(() => gh.github.renderMarkdownHtml("hi"), RateLimitedError);
  assert.equal(gh.requests().length, 0);
});
