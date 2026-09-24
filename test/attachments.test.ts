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

import {
  ALLOWED_CONTENT_TYPES,
  AttachmentError,
  MAX_ATTACHMENT_BYTES,
  sanitizeAttachmentName,
  validateAttachment,
} from "../src/attachments.ts";
import {
  asAttachmentBody,
  isAllowedAssetHost,
  isGithubHost,
  isKnownAttachmentRepo,
  OFFLINE_MESSAGE,
  startServer,
} from "../src/server.ts";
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
  store.save("octo/widgets", 7, { approved: {}, collapsed: [], notes: [], marks: [] });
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
});

void test("asset hosts match by domain, never by suffix; only GitHub's own hosts get the token", () => {
  for (const host of ["github.com", "uploads.github.com", "avatars.githubusercontent.com"]) {
    assert.equal(isAllowedAssetHost(host), true, host);
  }
  for (const host of ["attacker-github.com", "github.com.evil.example", "xgithubusercontent.com"]) {
    assert.equal(isAllowedAssetHost(host), false, host);
  }
  assert.equal(isGithubHost("github.com"), true);
  assert.equal(isGithubHost("api.github.com"), true);
  assert.equal(isGithubHost("attacker-github.com"), false);
  assert.equal(isGithubHost("avatars.githubusercontent.com"), false);
});
