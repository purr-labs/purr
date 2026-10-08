// Comment attachments (src/attachments.ts + `github.uploadUserAttachmentAsync`):
// the request validator's size/type/base64 caps, and the gh transport's argv.
//
// The transport is the undocumented-but-first-party `user-attachments` upload
// endpoint that `gh --attach` itself uses; see the research note at the top of
// src/attachments.ts. These tests pin the argv we send it (and the fact that
// the byte payload rides a temp FILE, not stdin — the endpoint rejects a
// chunked request with "Bad Content-Length").

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";

import {
  ALLOWED_CONTENT_TYPES,
  AttachmentError,
  MAX_ATTACHMENT_BYTES,
  sanitizeAttachmentName,
  validateAttachment,
} from "../src/attachments.ts";
import {
  asAttachmentBody,
  isAllowedAssetRedirect,
  OFFLINE_MESSAGE,
  setAssetProxyTimeoutForTests,
  startServer,
} from "../src/server.ts";
import { isKnownAttachmentRepo } from "../src/sessions.ts";
import { assetProxyEntry } from "@purr/github-refs";
import * as store from "../src/state.ts";
import {
  isOnline,
  reportGhFailure,
  resetForTests as resetConnectivity,
} from "../src/connectivity.ts";
import { uploadUserAttachmentAsync } from "../src/github.ts";
import { installFakeGh } from "./helpers/fakeGh.ts";
import { tmpDir } from "./helpers/tmp.ts";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001",
  "hex",
);

void test("validateAttachment accepts an allowed image and decodes its bytes", () => {
  const result = validateAttachment({
    name: "shot.png",
    contentType: "image/png",
    data: PNG.toString("base64"),
  });
  assert.equal(result.contentType, "image/png");
  assert.equal(result.name, "shot.png");
  assert.deepEqual(result.bytes, PNG);
});

void test("validateAttachment normalizes content-type case and whitespace", () => {
  const result = validateAttachment({
    name: "a.png",
    contentType: " IMAGE/PNG ",
    data: PNG.toString("base64"),
  });
  assert.equal(result.contentType, "image/png");
});

void test("validateAttachment rejects a disallowed type", () => {
  assert.throws(
    () =>
      validateAttachment({
        name: "evil.html",
        contentType: "text/html",
        data: PNG.toString("base64"),
      }),
    (error: unknown) =>
      error instanceof AttachmentError && /unsupported attachment type/.test(error.message),
  );
});

void test("validateAttachment rejects non-base64 data", () => {
  assert.throws(
    () => validateAttachment({ name: "a.png", contentType: "image/png", data: "not base64!!" }),
    (error: unknown) => error instanceof AttachmentError && /must be base64/.test(error.message),
  );
});

void test("validateAttachment rejects an empty attachment", () => {
  assert.throws(
    () => validateAttachment({ name: "a.png", contentType: "image/png", data: "" }),
    (error: unknown) => error instanceof AttachmentError && /empty/.test(error.message),
  );
});

// The cap is enforced on DECODED bytes: base64 inflates by 4/3, so a
// payload-length check would let ~13MB of encoded data through.
void test("validateAttachment enforces the 10MB cap on decoded bytes", () => {
  const tooBig = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x41).toString("base64");
  assert.throws(
    () => validateAttachment({ name: "big.png", contentType: "image/png", data: tooBig }),
    (error: unknown) => error instanceof AttachmentError && /too large/.test(error.message),
  );
  const atCap = Buffer.alloc(MAX_ATTACHMENT_BYTES, 0x41).toString("base64");
  assert.equal(
    validateAttachment({ name: "big.png", contentType: "image/png", data: atCap }).bytes.byteLength,
    MAX_ATTACHMENT_BYTES,
  );
});

void test("sanitizeAttachmentName defuses paths, dashes and control characters", () => {
  assert.equal(sanitizeAttachmentName("../../etc/passwd"), "etc_passwd");
  assert.equal(sanitizeAttachmentName("-rf.png"), "rf.png");
  assert.equal(sanitizeAttachmentName("a b\tc.png"), "a_b_c.png");
  assert.equal(sanitizeAttachmentName("..."), "attachment");
  assert.equal(sanitizeAttachmentName(""), "attachment");
  assert.equal(sanitizeAttachmentName("x".repeat(400)).length, 128);
});

void test("the allowlist covers the inline-rendering image types", () => {
  for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
    assert.ok(ALLOWED_CONTENT_TYPES.includes(type), type);
  }
  assert.ok(!ALLOWED_CONTENT_TYPES.includes("text/html"));
  assert.ok(!ALLOWED_CONTENT_TYPES.includes("application/x-sh"));
});

// SVG is deliberately narrower than GitHub's own allowlist: it is the one
// script-capable format, and an upload mints a permanent, user-attributed URL
// that no API can delete. See the rationale in src/attachments.ts.
void test("SVG is refused, script-capable and undeletable being the point", () => {
  assert.ok(!ALLOWED_CONTENT_TYPES.includes("image/svg+xml"));
  assert.throws(
    () =>
      validateAttachment({
        name: "logo.svg",
        contentType: "image/svg+xml",
        data: Buffer.from('<svg onload="alert(1)"/>').toString("base64"),
      }),
    (error: unknown) =>
      error instanceof AttachmentError && /unsupported attachment type/.test(error.message),
  );
});

/**
 * The client writes the sanitized name into the markdown; the server uploads
 * under it. If the two implementations drift, the link text stops describing
 * the asset — so this exact table is asserted on BOTH sides (the same cases
 * appear in web/src/lib/attachments.test.ts). It can't be a shared import: the
 * web module pulls in DOM types this tsconfig doesn't have.
 */
void test("sanitizeAttachmentName matches the contract the client mirrors", () => {
  const expected: [string, string][] = [
    ["../../etc/passwd", "etc_passwd"],
    ["-rf.png", "rf.png"],
    ["a b\tc.png", "a_b_c.png"],
    ["...", "attachment"],
    ["", "attachment"],
    ["Screen [1] (final).png", "Screen__1___final_.png"],
    ["shot-2.png", "shot-2.png"],
  ];
  for (const [input, want] of expected) {
    assert.equal(sanitizeAttachmentName(input), want, input);
  }
  assert.equal(sanitizeAttachmentName("x".repeat(400)).length, 128);
});

void test("asAttachmentBody requires every field and an owner/name repo", () => {
  const good = { repo: "octo/widgets", name: "a.png", contentType: "image/png", data: "AAA=" };
  assert.deepEqual(asAttachmentBody(good), good);
  assert.throws(() => asAttachmentBody("nope"), /expected an object body/);
  assert.throws(() => asAttachmentBody({ ...good, repo: 7 }), /repo must be a string/);
  assert.throws(() => asAttachmentBody({ ...good, repo: "widgets" }), /repo must be owner\/name/);
  assert.throws(() => asAttachmentBody({ ...good, repo: "a/b/c" }), /repo must be owner\/name/);
  // Segment rules match PR paths: `..` and leading-`-` must never reach gh argv.
  assert.throws(() => asAttachmentBody({ ...good, repo: "../x" }), /repo must be owner\/name/);
  assert.throws(() => asAttachmentBody({ ...good, repo: "octo/-rf" }), /repo must be owner\/name/);
  assert.throws(() => asAttachmentBody({ ...good, name: 1 }), /name must be a string/);
  assert.throws(() => asAttachmentBody({ ...good, contentType: null }), /contentType must be/);
  assert.throws(() => asAttachmentBody({ ...good, data: undefined }), /data must be a string/);
});

void test("uploadUserAttachmentAsync posts the bytes as a file and returns the asset URL", async (t) => {
  const gh = installFakeGh(t);
  // Sequential calls (repo-id lookup, then the upload), so FIFO is deterministic.
  gh.respond(
    JSON.stringify({ id: 4242 }),
    JSON.stringify({ url: "https://example.test/assets/u-1" }),
  );

  const url = await uploadUserAttachmentAsync({
    repo: "octo/argv-probe",
    name: "shot.png",
    contentType: "image/png",
    bytes: PNG,
  });
  assert.equal(url, "https://example.test/assets/u-1");

  const upload = gh.calls().find((args) => args.some((a) => a.includes("user-attachments")));
  assert.ok(upload, "expected a user-attachments upload call");
  assert.deepEqual(upload.slice(0, 3), ["api", "--method", "POST"]);
  const target = new URL(upload[3] ?? "");
  assert.equal(target.host, "uploads.github.com");
  assert.equal(target.pathname, "/user-attachments/assets");
  assert.equal(target.searchParams.get("name"), "shot.png");
  assert.equal(target.searchParams.get("content_type"), "image/png");
  // The repo id comes from the preceding `gh api repos/...` lookup.
  assert.equal(target.searchParams.get("repository_id"), "4242");
  assert.ok(upload.includes("Content-Type: application/octet-stream"));

  // `--input <path>`, never `--input -`: the endpoint needs a Content-Length,
  // which gh cannot declare for a stream.
  const inputAt = upload.indexOf("--input");
  assert.ok(inputAt > 0, "expected an --input flag");
  const inputPath = upload[inputAt + 1];
  assert.ok(inputPath && inputPath !== "-", `expected a file path, got ${String(inputPath)}`);
});

// Attachments are deliberately NOT outboxed: an upload is a blob transfer with
// no local-replay story (the markdown must reference a URL only the server can
// mint), so the route fails fast with the standard offline 503 and never
// touches gh. See the note at the top of src/attachments.ts.
/**
 * Points the state dir at a throwaway directory holding one saved session, so
 * `octo/widgets` counts as a repo purr is reviewing — the route now refuses an
 * attachment for any other repo (`isKnownAttachmentRepo`), and an offline test
 * must still exercise the OFFLINE path rather than that 400.
 */
const withSavedSession = (t: TestContext): void => {
  const dir = tmpDir(t, "purr-attach-state-");
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    process.env.PURR_STATE_DIR = previous;
  });
  store.save("octo/widgets", 7, { collapsed: [], notes: [], marks: [], acks: [] });
};

void test("the attachments route refuses to upload while offline, before calling gh", async (t) => {
  const gh = installFakeGh(t);
  t.after(resetConnectivity);
  resetConnectivity();
  withSavedSession(t);
  reportGhFailure({ stderr: "dial tcp: lookup api.github.com: no such host" });
  assert.equal(isOnline(), false);

  const server = await startServer({ port: 0, open: false });
  t.after(() => void server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const callsBefore = gh.calls().length;

  const response = await fetch(`http://127.0.0.1:${String(address.port)}/api/attachments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      repo: "octo/widgets",
      name: "shot.png",
      contentType: "image/png",
      data: PNG.toString("base64"),
    }),
  });
  assert.equal(response.status, 503);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await response.json()) as { offline?: boolean; error?: string };
  assert.equal(body.offline, true);
  assert.equal(body.error, OFFLINE_MESSAGE);
  assert.equal(gh.calls().length, callsBefore, "no gh call should have been attempted");

  // 400 BEFORE 503: an over-cap or wrong-type file is invalid whether or not
  // the network is up, and answering "you're offline" sends the user chasing
  // the wrong problem. Still offline for both of these.
  const oversize = await fetch(`http://127.0.0.1:${String(address.port)}/api/attachments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      repo: "octo/widgets",
      name: "big.png",
      contentType: "image/png",
      data: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x41).toString("base64"),
    }),
  });
  assert.equal(oversize.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const oversizeBody = (await oversize.json()) as { error?: string };
  assert.match(oversizeBody.error ?? "", /too large/);

  const badType = await fetch(`http://127.0.0.1:${String(address.port)}/api/attachments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      repo: "octo/widgets",
      name: "x.html",
      contentType: "text/html",
      data: PNG.toString("base64"),
    }),
  });
  assert.equal(badType.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const badTypeBody = (await badType.json()) as { error?: string };
  assert.match(badTypeBody.error ?? "", /unsupported attachment type/);
});

// Every upload used to re-learn the repo's numeric id with its own `gh api
// repos/...` call, so a multi-file drop cost two child processes per file.
void test("the repository id is looked up once and reused across uploads", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(
    JSON.stringify({ id: 4242 }),
    JSON.stringify({ url: "https://example.test/a" }),
    JSON.stringify({ url: "https://example.test/b" }),
  );
  const upload = { repo: "octo/cached", name: "a.png", contentType: "image/png", bytes: PNG };
  assert.equal(await uploadUserAttachmentAsync(upload), "https://example.test/a");
  assert.equal(await uploadUserAttachmentAsync(upload), "https://example.test/b");

  const repoLookups = gh
    .calls()
    .filter((args) => args.some((arg) => arg.startsWith("repos/octo/cached")));
  assert.equal(repoLookups.length, 1, "the repo id should be cached after the first lookup");
});

void test("uploadUserAttachmentAsync removes its temp file, and errors when no URL comes back", async (t) => {
  const gh = installFakeGh(t);
  gh.respond(JSON.stringify({ id: 1 }), JSON.stringify({}));

  await assert.rejects(
    uploadUserAttachmentAsync({
      repo: "octo/no-url",
      name: "shot.png",
      contentType: "image/png",
      bytes: PNG,
    }),
    /no asset URL/,
  );

  // The spooled temp file is cleaned up even on the failure path.
  const upload = gh.calls().find((args) => args.some((a) => a.includes("user-attachments")));
  const inputPath = upload?.[(upload?.indexOf("--input") ?? -1) + 1];
  assert.ok(inputPath);
  assert.throws(() => readFileSync(inputPath), /ENOENT/);
});

void test("isKnownAttachmentRepo accepts an open session's repo, case-insensitively", () => {
  const open = [{ owner: "Octo", repo: "Widgets", number: 7 }];
  assert.equal(isKnownAttachmentRepo("octo/widgets", open, []), true);
  assert.equal(isKnownAttachmentRepo("OCTO/WIDGETS", open, []), true);
});

void test("isKnownAttachmentRepo accepts a saved session's repo, so a server restart is survivable", () => {
  assert.equal(isKnownAttachmentRepo("octo/widgets", [], [{ repo: "octo/widgets" }]), true);
});

void test("isKnownAttachmentRepo rejects a repo purr is not reviewing", () => {
  assert.equal(
    isKnownAttachmentRepo(
      "someone/else",
      [{ owner: "octo", repo: "widgets", number: 7 }],
      [{ repo: "octo/other" }],
    ),
    false,
  );
});

void test("the attachments route 400s for a repo purr is not reviewing, before calling gh", async (t) => {
  const gh = installFakeGh(t);
  t.after(resetConnectivity);
  resetConnectivity();
  withSavedSession(t);
  const server = await startServer({ port: 0, open: false });
  t.after(() => void server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const callsBefore = gh.calls().length;

  const response = await fetch(`http://127.0.0.1:${String(address.port)}/api/attachments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      repo: "someone/else",
      name: "shot.png",
      contentType: "image/png",
      data: PNG.toString("base64"),
    }),
  });
  assert.equal(response.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const payload = (await response.json()) as { error?: string };
  assert.match(payload.error ?? "", /not one of the reviewed pull requests/);
  // Nothing was uploaded: the refusal happens before any gh invocation.
  assert.equal(gh.calls().length, callsBefore);
});

void test("the asset-proxy route validates URL parameters and hosts", async (t) => {
  const server = await startServer({ port: 0, open: false });
  t.after(() => void server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  // Missing url
  const missing = await fetch(`${base}/api/asset-proxy`);
  assert.equal(missing.status, 400);

  // Invalid url
  const invalid = await fetch(`${base}/api/asset-proxy?url=not-a-url`);
  assert.equal(invalid.status, 400);

  // Disallowed host
  const disallowed = await fetch(
    `${base}/api/asset-proxy?url=https%3A%2F%2Fevil.example%2Fmalware.png`,
  );
  assert.equal(disallowed.status, 400);

  // A lookalike that merely ENDS in an allowed domain: it passed a suffix
  // test, and the GitHub token went with the request. Rejected before any fetch.
  for (const lookalike of ["attacker-github.com", "evilgithubusercontent.com"]) {
    const response = await fetch(
      `${base}/api/asset-proxy?url=${encodeURIComponent(`https://${lookalike}/collect`)}`,
    );
    assert.equal(response.status, 400, lookalike);
  }

  for (const disallowedUrl of [
    "https://api.github.com/user",
    "https://bkt.s3.amazonaws.com/x.html",
  ]) {
    const response = await fetch(
      `${base}/api/asset-proxy?url=${encodeURIComponent(disallowedUrl)}`,
    );
    assert.equal(response.status, 400, disallowedUrl);
  }
});

void test("asset proxy entry and redirect validation", () => {
  // entry → { sendToken: true }
  assert.deepEqual(assetProxyEntry(new URL("https://github.com/user-attachments/assets/abc")), {
    sendToken: true,
  });

  // entry → { sendToken: false }
  for (const url of [
    "https://avatars.githubusercontent.com/u/1",
    "https://private-user-images.githubusercontent.com/1/x.png?jwt=y",
    "https://user-images.githubusercontent.com/1/x.png",
  ]) {
    assert.deepEqual(assetProxyEntry(new URL(url)), { sendToken: false }, url);
  }

  // entry → null
  for (const url of [
    "https://api.github.com/user/repos",
    "https://github.com/settings/tokens",
    "https://github.com/user-attachments/files/1/x.zip",
    "https://uploads.github.com/user-attachments/assets",
    "https://bkt.s3.amazonaws.com/x.html",
    "https://github-production-user-asset-6210df.s3.amazonaws.com/x.png",
    "http://github.com/user-attachments/assets/abc",
    "https://github.com:444/user-attachments/assets/abc",
    "https://u:p@github.com/user-attachments/assets/abc",
    "https://attacker-github.com/user-attachments/assets/abc",
    "https://evilgithubusercontent.com/x",
    "https://githubusercontent.com.evil.example/x",
  ]) {
    assert.equal(assetProxyEntry(new URL(url)), null, url);
  }

  // redirect allowed
  for (const url of [
    "https://private-user-images.githubusercontent.com/x",
    "https://github-production-user-asset-6210df.s3.amazonaws.com/x",
  ]) {
    assert.equal(isAllowedAssetRedirect(new URL(url)), true, url);
  }

  // redirect refused
  for (const url of [
    "https://github-attacker.s3.amazonaws.com/x",
    "https://bkt.s3.amazonaws.com/x",
    "https://github.com/user-attachments/assets/abc",
    "https://api.github.com/user",
    "https://127.0.0.1/x",
    "http://private-user-images.githubusercontent.com/x",
  ]) {
    assert.equal(isAllowedAssetRedirect(new URL(url)), false, url);
  }
});

void test("the asset-proxy route redirects and response policy", async (t) => {
  const server = await startServer({ port: 0, open: false });
  t.after(() => void server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const recordedCalls: { url: string; headers: Headers }[] = [];
  const originalFetch = globalThis.fetch;

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlString.startsWith(base)) {
      return originalFetch(input, init);
    }
    const headers = new Headers(init?.headers);
    recordedCalls.push({ url: urlString, headers });

    if (urlString === "https://avatars.githubusercontent.com/a.html") {
      return new Response("<script>1</script>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (urlString === "https://avatars.githubusercontent.com/a.png") {
      return new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    if (urlString === "https://avatars.githubusercontent.com/r") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.s3.amazonaws.com/x.html" },
      });
    }
    if (urlString === "https://avatars.githubusercontent.com/r2") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://private-user-images.githubusercontent.com/ok.png" },
      });
    }
    if (urlString === "https://private-user-images.githubusercontent.com/ok.png") {
      return new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  // Case a
  const resA = await fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/a.html")}`,
  );
  assert.equal(resA.status, 200);
  assert.equal(resA.headers.get("content-type"), "application/octet-stream");
  assert.equal(resA.headers.get("content-disposition"), "attachment; filename*=UTF-8''a.html");
  assert.match(resA.headers.get("content-security-policy") ?? "", /sandbox/);

  // Case b
  const resB = await fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/a.png")}`,
  );
  assert.equal(resB.status, 200);
  assert.equal(resB.headers.get("content-type"), "image/png");
  assert.match(resB.headers.get("content-security-policy") ?? "", /sandbox/);
  const bytesB = Buffer.from(await resB.arrayBuffer());
  assert.deepEqual(bytesB, PNG);

  // Case c
  const recordedCountBeforeC = recordedCalls.length;
  const resC = await fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/r")}`,
  );
  assert.equal(resC.status, 502);
  const callsSinceC = recordedCalls.slice(recordedCountBeforeC);
  assert.ok(
    !callsSinceC.some((call) => call.url.includes("evil.s3.amazonaws.com")),
    "recorded upstream calls do not include evil.s3.amazonaws.com",
  );

  // Case d
  const recordedCountBeforeD = recordedCalls.length;
  const resD = await fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/r2")}`,
  );
  assert.equal(resD.status, 200);
  assert.equal(resD.headers.get("content-type"), "image/png");
  const callsSinceD = recordedCalls.slice(recordedCountBeforeD);
  assert.equal(callsSinceD.length, 2);
  assert.equal(callsSinceD[0]?.url, "https://avatars.githubusercontent.com/r2");
  assert.equal(callsSinceD[1]?.url, "https://private-user-images.githubusercontent.com/ok.png");
});

void test("the asset-proxy route rejects upstream responses exceeding content-length without reading body", async (t) => {
  const server = await startServer({ port: 0, open: false });
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const originalFetch = globalThis.fetch;
  let bodyRead = false;
  let cancelCalled = false;

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlString.startsWith(base)) {
      return originalFetch(input, init);
    }
    if (urlString === "https://avatars.githubusercontent.com/oversized.png") {
      const stream = new ReadableStream(
        {
          pull(controller) {
            bodyRead = true;
            controller.enqueue(new Uint8Array(1024));
          },
          cancel() {
            cancelCalled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": "30000000",
        },
      });
    }
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  const res = await fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/oversized.png")}`,
  );
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.deepEqual(body, { error: "upstream asset too large" });
  assert.equal(bodyRead, false, "expected body not to be read");
  assert.equal(cancelCalled, true, "expected upstream body to be cancelled");
});

void test("the asset-proxy route sends token only on first hop and only for github.com attachments", async (t) => {
  const gh = installFakeGh(t);
  gh.respondAlways("auth token", "fake-gh-token\n");

  const server = await startServer({ port: 0, open: false });
  t.after(() => void server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const recordedCalls: { url: string; headers: Headers }[] = [];
  const originalFetch = globalThis.fetch;

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlString.startsWith(base)) {
      return originalFetch(input, init);
    }
    const headers = new Headers(init?.headers);
    recordedCalls.push({ url: urlString, headers });

    if (urlString === "https://github.com/user-attachments/assets/x") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://private-user-images.githubusercontent.com/x.png" },
      });
    }
    if (urlString === "https://private-user-images.githubusercontent.com/x.png") {
      return new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    if (urlString === "https://avatars.githubusercontent.com/u/1") {
      return new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  const res1 = await fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://github.com/user-attachments/assets/x")}`,
  );
  assert.equal(res1.status, 200);
  assert.equal(recordedCalls.length, 2);
  assert.equal(recordedCalls[0]?.url, "https://github.com/user-attachments/assets/x");
  assert.equal(recordedCalls[0]?.headers.get("authorization"), "Bearer fake-gh-token");
  assert.equal(recordedCalls[1]?.url, "https://private-user-images.githubusercontent.com/x.png");
  assert.equal(recordedCalls[1]?.headers.get("authorization"), null);

  const recordedCountBefore = recordedCalls.length;
  const res2 = await fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/u/1")}`,
  );
  assert.equal(res2.status, 200);
  const callsSince = recordedCalls.slice(recordedCountBefore);
  assert.equal(callsSince.length, 1);
  assert.equal(callsSince[0]?.url, "https://avatars.githubusercontent.com/u/1");
  assert.equal(callsSince[0]?.headers.get("authorization"), null);
});

void test("the asset-proxy route enforces redirect cap", async (t) => {
  const server = await startServer({ port: 0, open: false });
  t.after(() => void server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const recordedCalls: { url: string; headers: Headers }[] = [];
  const originalFetch = globalThis.fetch;

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlString.startsWith(base)) {
      return originalFetch(input, init);
    }
    const headers = new Headers(init?.headers);
    recordedCalls.push({ url: urlString, headers });
    if (recordedCalls.length > 20) {
      throw new Error("redirect cap not enforced");
    }

    if (urlString === "https://avatars.githubusercontent.com/loop") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://avatars.githubusercontent.com/loop" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  const res = await fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/loop")}`,
  );
  const body = await res.json();
  assert.deepEqual(body, { error: "too many upstream redirects" });
  assert.equal(res.status, 502);
  assert.equal(recordedCalls.length, 6);
});

void test("the asset-proxy route cancels upstream body on non-OK response", async (t) => {
  const server = await startServer({ port: 0, open: false });
  t.after(() => void server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const originalFetch = globalThis.fetch;
  let cancelCalled = false;

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlString.startsWith(base)) {
      return originalFetch(input, init);
    }
    if (urlString === "https://avatars.githubusercontent.com/missing.png") {
      const stream = new ReadableStream({
        cancel() {
          cancelCalled = true;
        },
      });
      return new Response(stream, {
        status: 404,
        headers: { "content-type": "text/plain" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  const res = await fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/missing.png")}`,
  );
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.deepEqual(body, { error: "upstream returned 404" });
  assert.equal(cancelCalled, true, "expected cancel to be called on upstream body");
});

void test("the asset-proxy route cancels and rejects upstream streaming body exceeding MAX_ASSET_BYTES", async (t) => {
  const server = await startServer({ port: 0, open: false });
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const originalFetch = globalThis.fetch;
  const oneMibChunk = new Uint8Array(1024 * 1024);
  let cancelCalled = false;
  let chunksSent = 0;

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlString.startsWith(base)) {
      return originalFetch(input, init);
    }
    if (urlString === "https://avatars.githubusercontent.com/stream.png") {
      const stream = new ReadableStream({
        pull(controller) {
          chunksSent++;
          if (chunksSent > 40) {
            controller.error(new Error("stream exceeded limit without cap"));
            return;
          }
          controller.enqueue(oneMibChunk);
        },
        cancel() {
          cancelCalled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  const res = await fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/stream.png")}`,
  );
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.deepEqual(body, { error: "upstream asset too large" });
  assert.equal(cancelCalled, true, "expected cancel to be called on upstream stream");
});

void test("the asset-proxy route returns 504 when upstream fetch times out", async (t) => {
  setAssetProxyTimeoutForTests(50);
  t.after(() => {
    setAssetProxyTimeoutForTests();
  });

  const server = await startServer({ port: 0, open: false });
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;

  const originalFetch = globalThis.fetch;

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlString.startsWith(base)) {
      return originalFetch(input, init);
    }
    if (urlString === "https://avatars.githubusercontent.com/slow.png") {
      return new Promise<Response>((_, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason);
          return;
        }
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason);
        });
      });
    }
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  const timeoutPromise = new Promise<{ kind: "timeout" }>((resolve) =>
    setTimeout(() => resolve({ kind: "timeout" }), 1000),
  );
  const requestPromise = fetch(
    `${base}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/slow.png")}`,
  ).then(async (res) => ({ kind: "response" as const, res }));

  const winner = await Promise.race([requestPromise, timeoutPromise]);
  assert.equal(winner.kind, "response", "expected proxy to respond before timer");
  assert.equal(winner.res.status, 504);
  const body = await winner.res.json();
  assert.deepEqual(body, { error: "upstream asset timed out" });
});

void test("the asset-proxy route silently handles client hang-up mid-fetch", async (t) => {
  const server = await startServer({ port: 0, open: false });
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  let responseAttempted = false;
  server.on("request", (_req, res) => {
    t.mock.method(res, "writeHead", () => {
      responseAttempted = true;
    });
  });

  let upstreamStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    upstreamStarted = resolve;
  });
  let upstreamAborted = false;

  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlString.startsWith("http://127.0.0.1")) {
      return originalFetch(input, init);
    }
    if (urlString === "https://avatars.githubusercontent.com/hangup.png") {
      upstreamStarted();
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          upstreamAborted = true;
          reject(init.signal?.reason);
        });
      });
    }
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  const req = http.get(
    `http://127.0.0.1:${String(address.port)}/api/asset-proxy?url=${encodeURIComponent("https://avatars.githubusercontent.com/hangup.png")}`,
  );
  req.on("error", () => {});

  await started;
  req.destroy();

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for upstream abort")), 1000);
    const check = () => {
      if (upstreamAborted) {
        clearTimeout(timer);
        resolve();
      } else {
        setTimeout(check, 5);
      }
    };
    check();
  });

  assert.equal(upstreamAborted, true);
  assert.equal(responseAttempted, false, "expected server not to write response after hang-up");
});
