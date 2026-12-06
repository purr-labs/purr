import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canonicalWebOrigin,
  isOnOrigin,
  isUrlShaped,
  parsePrRef,
  urlInput,
  webUrl,
  writtenAuthority,
} from "@purr/github-refs";

void test("canonicalWebOrigin: https only, lowercase host, default port dropped, no path", () => {
  const table: [string, string | null][] = [
    ["https://github.com", "https://github.com"],
    ["https://GHE.Example/o/r/pull/1?x=1#y", "https://ghe.example"],
    ["https://ghe.example:443", "https://ghe.example"],
    ["https://ghe.example:8443/", "https://ghe.example:8443"],
    ["http://ghe.example", null],
    ["https://user@ghe.example", null],
    ["https://user:pass@ghe.example", null],
    ["ftp://ghe.example", null],
    ["javascript:alert(1)", null],
    ["ghe.example", null],
    ["https://ghe.example:99999", null],
    ["", null],
  ];
  for (const [input, expected] of table) {
    assert.equal(canonicalWebOrigin(input), expected, input);
  }
});

void test("isOnOrigin: :443 equals no port, :8443 only itself, userinfo and http rejected", () => {
  const table: [string, string, boolean][] = [
    ["https://ghe.example:443/o/r/pull/1", "https://ghe.example", true],
    ["https://ghe.example/o/r/pull/1", "https://ghe.example:443", true],
    ["https://GHE.EXAMPLE/o/r", "https://ghe.example", true],
    ["https://ghe.example:8443/o/r", "https://ghe.example:8443", true],
    ["https://ghe.example:8443/o/r", "https://ghe.example", false],
    ["https://ghe.example/o/r", "https://ghe.example:8443", false],
    ["https://user@ghe.example/o/r", "https://ghe.example", false],
    ["http://ghe.example/o/r", "https://ghe.example", false],
    ["https://ghe.example/o/r", "http://ghe.example", false],
    ["https://www.github.com/o/r", "https://github.com", false],
    ["https://github.com.evil.test/o/r", "https://github.com", false],
    ["https://github.com@evil.test/o/r", "https://github.com", false],
    ["/o/r/pull/1", "https://github.com", false],
  ];
  for (const [href, origin, expected] of table) {
    assert.equal(isOnOrigin(href, origin), expected, `${href} on ${origin}`);
  }
});

void test("webUrl joins an origin and an absolute path with exactly one slash", () => {
  assert.equal(
    webUrl("https://ghe.example:8443", "/o/r/pull/1"),
    "https://ghe.example:8443/o/r/pull/1",
  );
  assert.equal(webUrl("https://github.com/", "o/r"), "https://github.com/o/r");
  assert.equal(webUrl("https://github.com", "/apps/x#L1"), "https://github.com/apps/x#L1");
});

// A trailing-slash regex (`/\/+$/`) backtracks over every run of slashes that
// does not end the string: quadratic, ~4 s for this input. Trimming is linear.
void test("webUrl trims an origin in linear time, however many slashes it holds", () => {
  const origin = `https://h${"/".repeat(50_000)}x`;
  const started = performance.now();
  assert.equal(webUrl(`${origin}//`, "//p"), `${origin}/p`);
  assert.ok(performance.now() - started < 100, "webUrl took over 100 ms");
});

const kind = (text: string): string => urlInput(text).kind;

void test("urlInput: one rule for what input is a link, and whether it is usable", () => {
  for (const text of [
    "is:open",
    "author:x",
    "repo:a/b",
    "review-requested:@me",
    "label:bug",
    "fork-owner:feature",
    "fork-git:feature",
    "notmailto:team",
    "// TODO fix",
    "a // b",
    "//",
    "fork-owner:feature..x",
    "std::vector",
    "http::StatusCode",
    "git: fix checkout",
    "git:",
    "TypeError:",
    "Note: see the docs.",
    "foo:bar?x",
    "fix the bug",
    "is:open author:x repo:a/b",
    "o/r#1",
    "42",
  ]) {
    assert.equal(kind(text), "text", text);
    assert.equal(isUrlShaped(text), false, text);
  }
  for (const text of [
    "https://ghe.example/o/r",
    "HTTPS://x.example",
    "http://github.com/o/r",
    "https://github.com/o/r/pull/4",
    "https://github.com/o/r/blob/main/app/(auth)/login/page.tsx",
  ]) {
    assert.equal(kind(text), "web", text);
  }
  for (const text of [
    "https://u:secret@host.test/private report",
    "fix https://evil.example/o/r/pull/1",
    "https://ghe.example/o/r/pull/1 please",
    "tel:5550100",
    "tel:+1-555-0100",
    "sip:alice@example.test",
    "//cdn.example.test/report?signature=x",
    "see //cdn.example.test/x",
    "\\\\cdn.example.test/x",
    "+https://files.example/report?signature=x",
    "-https://x.example/y",
    ">https://x.example/y",
    "**https://files.example/report?signature=x**",
    "“https://files.example/report?signature=x”",
    "〔https://files.example/report〕",
    "<https://files.example/report?signature=x>",
    "[Report](https://files.example/report?signature=x)",
    "(https://x.example/y)",
    '"https://x.example/y".',
    "<https://github.com/o/r/pull/1>",
    "https://files.example/report?signature=x.",
    "see <https://files.example/report?signature=x>,",
    "https:private.example/o/r/pull/4",
    "repo://host/path",
    "repo:\\\\host/path",
    "repo:/\\host/path",
    "https://\\github.com/o/r/pull/4",
    "https:\\\\github.com/o/r/pull/4",
    "https:///github.com/o/r/pull/4",
    "magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a",
    "mailto:a@b.c",
    "mailto:team@example.test?subject=private",
    "data:text/html,<b>x</b>",
    "javascript:alert(1)",
    "https://alice@example.test:secret@host.test/o/r",
    "https:/x",
    "https://u:p@github.com/o/r",
    "https://ghe.example:99999/o/r",
    "https://",
    "ftp://ghe.example/o/r",
    "ssh://git@ghe.example/o/r",
  ]) {
    assert.equal(kind(text), "unusable", text);
    assert.equal(isUrlShaped(text), true, text);
  }
});

void test("parsePrRef reads a PR only from a usable URL on the origin", () => {
  const origin = { origin: "https://github.com" };
  assert.deepEqual(parsePrRef("HTTPS://GitHub.com/o/r/pull/4", origin), {
    owner: "o",
    repo: "r",
    number: 4,
  });
  assert.equal(parsePrRef("https:/github.com/o/r/pull/4", origin), null);
});

void test("writtenAuthority keeps the authority as written, the default port included", () => {
  assert.equal(writtenAuthority("https://ACME.ghe.com:443/o/r/pull/4"), "acme.ghe.com:443");
  assert.equal(writtenAuthority("https://acme.ghe.com/o/r/pull/4"), "acme.ghe.com");
  assert.equal(writtenAuthority("https:///acme.ghe.com/o/r"), null);
  assert.equal(writtenAuthority("o/r#4"), null);
});
