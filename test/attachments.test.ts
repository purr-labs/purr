// Comment attachments (src/attachments.ts + `github.uploadUserAttachmentAsync`):
// the request validator's size/type/base64 caps, and the HTTP uploads transport.
//
// The transport is the first-party `user-attachments` upload endpoint
// (POST /user-attachments/assets) over HTTP with a Uint8Array body and
// Content-Type: application/octet-stream; no temp files or child processes.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";

import {
  ALLOWED_CONTENT_TYPES,
  AttachmentError,
  MAX_ATTACHMENT_BYTES,
  sanitizeAttachmentName,
  validateAttachment,
} from "../src/attachments.ts";
import {
  asAttachmentFileBody,
  currentLeaseAuthorizer,
  isAllowedAssetRedirect,
  walkAssetRedirects,
} from "../src/engine.ts";
import { OFFLINE_MESSAGE } from "../src/errorAnswers.ts";
import { startServer } from "../src/server.ts";
import { isKnownAttachmentRepo } from "../src/sessions.ts";
import { assetEntry } from "@purr/github-refs";
import { AccountChangedError, createAccount, type Lease } from "../src/account/account.ts";
import { hostProfile } from "../src/account/hostProfile.ts";
import * as store from "../src/state.ts";
import {
  createConnectivity,
  defaultConnectivity,
  isOnline,
  reportGitHubFailure,
  resetForTests as resetConnectivity,
} from "../src/connectivity.ts";
import { GitHubNetworkError } from "../src/githubErrors.ts";
import { createGitHub } from "../src/github.ts";
import { createDisposerScope } from "../src/cache.ts";
import { fakeGitHub, type FakeGitHub } from "./helpers/fakeGitHub.ts";
import {
  createFakeGitHubEngine,
  type FakeAnswer,
  type FakeRecordedRequest,
} from "./helpers/fakeGitHubEngine.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import {
  BINDING_INCARNATION_HEADER,
  prApiPath,
  type AssetUrlDisposition,
  type AssetUrlsPayload,
} from "@purr/api-types";
import type { Account } from "../src/account/account.ts";
import { commitFile, initRepo, startPrServer } from "./helpers/prServer.ts";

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

void test("asAttachmentFileBody requires every field of the file", () => {
  const good = { name: "a.png", contentType: "image/png", data: "AAA=" };
  assert.deepEqual(asAttachmentFileBody(good), good);
  assert.throws(() => asAttachmentFileBody("nope"), /expected an object body/);
  assert.throws(() => asAttachmentFileBody({ ...good, name: 1 }), /name must be a string/);
  assert.throws(() => asAttachmentFileBody({ ...good, contentType: null }), /contentType must be/);
  assert.throws(() => asAttachmentFileBody({ ...good, data: undefined }), /data must be a string/);
});

// The upload's repo is the PR's own, from its path: a repo segment PR paths refuse (`..`, a
// leading `-`) never reaches gh argv, and there is no global upload route to name another repo.
void test("an attachment goes to its PR's path; the global upload route is gone", async (t) => {
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  t.after(resetConnectivity);
  resetConnectivity();
  withSavedSession(t);
  const server = await startServer({
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const callsBefore = gh.requests().length;
  const global = await fetch(`http://127.0.0.1:${String(address.port)}/api/attachments`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
    body: JSON.stringify({
      repo: "octo/widgets",
      name: "shot.png",
      contentType: "image/png",
      data: PNG.toString("base64"),
    }),
  });
  assert.equal(global.status, 404);
  const dotted = await fetch(
    `http://127.0.0.1:${String(address.port)}${prApiPath({ locator: `github:${gh.account.host().host}:octo/-rf#7` })}/attachments`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({ name: "a.png", contentType: "image/png", data: "AAA=" }),
    },
  );
  assert.notEqual(dotted.status, 200);
  assert.equal(gh.requests().length, callsBefore);
});

void test("uploadUserAttachmentAsync posts the bytes over HTTP uploads and returns the asset URL", async (t) => {
  const gh = fakeGitHub(t);
  // Sequential calls (repo-id lookup, then the upload), so FIFO is deterministic.
  gh.respond(
    JSON.stringify({ id: 4242 }),
    JSON.stringify({ url: "https://example.test/assets/u-1" }),
  );

  const privateTmp = tmpDir(t, "purr-attach-tmp-");
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = privateTmp;
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });

  const url = await gh.github.uploadUserAttachmentAsync({
    repo: "octo/argv-probe",
    name: "shot.png",
    contentType: "image/png",
    bytes: PNG,
  });
  assert.equal(url, "https://example.test/assets/u-1");
  assert.deepEqual(
    readdirSync(privateTmp),
    [],
    "private tmpdir remains empty — no temp files created",
  );

  const reqs = gh.requests();
  assert.equal(reqs.length, 2);

  const [repoLookup, upload] = reqs;
  assert.equal(repoLookup?.endpoint, "rest");
  assert.equal(repoLookup?.method, "GET");
  assert.equal(repoLookup?.path, "/repos/octo/argv-probe");

  assert.equal(upload?.endpoint, "uploads");
  assert.equal(upload?.method, "POST");
  assert.equal(upload?.path, "/user-attachments/assets");
  assert.deepEqual(upload?.query, {
    name: "shot.png",
    content_type: "image/png",
    repository_id: "4242",
  });
  assert.ok(upload?.body instanceof Uint8Array);
  assert.ok(Buffer.from(upload.body).equals(PNG));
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
  store.save("octo/widgets", 7, { collapsed: [], notes: [], marks: [], acks: [] }, "github.com");
};

/** The saved session's PR's upload path on `host` (`withSavedSession`). */
const prUpload = (host: string): string =>
  `${prApiPath({ locator: builtLocator(host, { owner: "octo", repo: "widgets", number: 7 }) })}/attachments`;

void test("the attachments route refuses to upload while offline, before calling gh", async (t) => {
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  t.after(resetConnectivity);
  resetConnectivity();
  withSavedSession(t);
  reportGitHubFailure(new GitHubNetworkError("dial tcp: lookup api.github.com: no such host"));
  assert.equal(isOnline(), false);

  const server = await startServer({
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const callsBefore = gh.requests().length;

  const response = await fetch(
    `http://127.0.0.1:${String(address.port)}${prUpload(gh.account.host().host)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({
        name: "shot.png",
        contentType: "image/png",
        data: PNG.toString("base64"),
      }),
    },
  );
  assert.equal(response.status, 503);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const body = (await response.json()) as { offline?: boolean; error?: string };
  assert.equal(body.offline, true);
  assert.equal(body.error, OFFLINE_MESSAGE);
  assert.equal(gh.requests().length, callsBefore, "no gh call should have been attempted");

  // 400 BEFORE 503: an over-cap or wrong-type file is invalid whether or not
  // the network is up, and answering "you're offline" sends the user chasing
  // the wrong problem. Still offline for both of these.
  const oversize = await fetch(
    `http://127.0.0.1:${String(address.port)}${prUpload(gh.account.host().host)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({
        name: "big.png",
        contentType: "image/png",
        data: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x41).toString("base64"),
      }),
    },
  );
  assert.equal(oversize.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const oversizeBody = (await oversize.json()) as { error?: string };
  assert.match(oversizeBody.error ?? "", /too large/);

  const badType = await fetch(
    `http://127.0.0.1:${String(address.port)}${prUpload(gh.account.host().host)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({
        name: "x.html",
        contentType: "text/html",
        data: PNG.toString("base64"),
      }),
    },
  );
  assert.equal(badType.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const badTypeBody = (await badType.json()) as { error?: string };
  assert.match(badTypeBody.error ?? "", /unsupported attachment type/);
});

// Every upload used to re-learn the repo's numeric id with its own `gh api
// repos/...` call, so a multi-file drop cost two child processes per file.
void test("the repository id is looked up once and reused across uploads", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(
    JSON.stringify({ id: 4242 }),
    JSON.stringify({ url: "https://example.test/a" }),
    JSON.stringify({ url: "https://example.test/b" }),
  );
  const upload = { repo: "octo/cached", name: "a.png", contentType: "image/png", bytes: PNG };
  assert.equal(await gh.github.uploadUserAttachmentAsync(upload), "https://example.test/a");
  assert.equal(await gh.github.uploadUserAttachmentAsync(upload), "https://example.test/b");

  const repoLookups = gh
    .requests()
    .filter((r) => r.endpoint === "rest" && r.path === "/repos/octo/cached");
  assert.equal(repoLookups.length, 1, "the repo id should be cached after the first lookup");
});

void test("uploadUserAttachmentAsync: repository lookup in-flight does not cross account generations (A-denied / B-allowed)", async (t) => {
  const gh = fakeGitHub(t);
  await gh.account.ready;

  const gate = gh.respondWhenGated("GET /repos/octo/widgets", {
    status: 404,
    body: { message: "Not Found" },
  });
  const upload = {
    repo: "octo/widgets",
    name: "a.png",
    contentType: "image/png",
    bytes: Buffer.from("fake"),
  };

  const leaseA = await gh.account.lease();
  const reqA = gh.github
    .withLease(leaseA)
    .uploadUserAttachmentAsync(upload)
    .catch((e: unknown) => ({
      name: e instanceof Error ? e.name : "Error",
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      status: (e as any)?.status,
    }));
  await gate.reached();

  await gh.account.switchUser("fake-B", { id: "U_B", login: "B" });
  gh.account.advance(60001);
  const leaseB = await gh.account.lease();
  const bClient = gh.github.withLease(leaseB);

  gh.respondWhen("GET /repos/octo/widgets", { status: 200, body: { id: 123 } });
  gh.respondWhen("POST /user-attachments/assets", {
    status: 200,
    body: { url: "https://github.com/user-attachments/assets/fake" },
  });

  const reqB = bClient.uploadUserAttachmentAsync(upload);
  await new Promise((r) => setTimeout(r, 15));
  gate.release();

  const [resA, resB] = await Promise.all([reqA, reqB]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  assert.equal((resA as any).status, 404, "A should fail with 404");
  assert.equal(
    resB,
    "https://github.com/user-attachments/assets/fake",
    "B should succeed with its own lookup and upload",
  );

  const repoLookups = gh
    .requests()
    .filter((r) => r.endpoint === "rest" && r.path === "/repos/octo/widgets");
  assert.equal(repoLookups.length, 2, "B must perform its own repository lookup at generation 2");
  assert.equal(repoLookups[0]?.generation, 1);
  assert.equal(repoLookups[1]?.generation, 2);
});

void test("uploadUserAttachmentAsync errors when no URL comes back, leaving temp dir unchanged", async (t) => {
  const gh = fakeGitHub(t);
  gh.respond(JSON.stringify({ id: 1 }), JSON.stringify({}));

  const privateTmp = tmpDir(t, "purr-attach-tmp-");
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = privateTmp;
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });

  await assert.rejects(
    gh.github.uploadUserAttachmentAsync({
      repo: "octo/no-url",
      name: "shot.png",
      contentType: "image/png",
      bytes: PNG,
    }),
    /no asset URL/,
  );
  assert.deepEqual(readdirSync(privateTmp), [], "private tmpdir remains empty on failure");
});

void test("uploadUserAttachmentAsync rejects on GHES profile where uploads are not supported", async () => {
  const engine = createFakeGitHubEngine();
  const account = engine.fakeAccount({ host: "git.corp.example" });
  const client = createGitHub({
    http: engine.httpTransport({ account }),
    account,
    connectivity: createConnectivity(),
    scope: createDisposerScope(),
  });
  engine.respond(JSON.stringify({ id: 1 }));

  await assert.rejects(
    client.uploadUserAttachmentAsync({
      repo: "octo/ghes",
      name: "shot.png",
      contentType: "image/png",
      bytes: PNG,
    }),
    /attachments are not supported on this host/,
  );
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
  const gh = fakeGitHub(t, { connectivity: defaultConnectivity });
  t.after(resetConnectivity);
  resetConnectivity();
  withSavedSession(t);
  const server = await startServer({
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => void server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const callsBefore = gh.requests().length;

  const response = await fetch(
    `http://127.0.0.1:${String(address.port)}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "someone", repo: "else", number: 7 }) })}/attachments`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-purr-account": gh.account.revision() },
      body: JSON.stringify({
        name: "shot.png",
        contentType: "image/png",
        data: PNG.toString("base64"),
      }),
    },
  );
  assert.equal(response.status, 400);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON response
  const payload = (await response.json()) as { error?: string };
  assert.match(payload.error ?? "", /not one of the reviewed pull requests/);
  // Nothing was uploaded: the refusal happens before any gh invocation.
  assert.equal(gh.requests().length, callsBefore);
});

/**
 * A PR server with PR 1 open as `account` (the fake's own by default), so its binding stands. An
 * image in the PR's content is read through a URL minted for that binding (`POST …/asset-urls`),
 * then redeemed (`GET …/asset/<token>`) as the binding's account.
 */
const startAssetReads = async (
  t: TestContext,
  opts: { gh?: FakeGitHub; account?: Account; assetTimeoutMs?: number } = {},
) => {
  const root = initRepo(t, "purr-asset-reads-");
  const baseCommit = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: baseCommit.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    ...(opts.gh ? { gh: opts.gh } : {}),
    ...(opts.assetTimeoutMs !== undefined ? { assetTimeoutMs: opts.assetTimeoutMs } : {}),
    // Another host's PR clones from the same fixture origin (`initRepo` keeps it beside the clone).
    ...(opts.account
      ? {
          account: opts.account,
          cloneRemoteUrl: () => join(root, "..", "github.com", "octo", "smoke.git"),
        }
      : {}),
  });
  const session = await fetch(`${started.pr}/session`);
  assert.equal(session.status, 200, await session.clone().text());
  const incarnation = session.headers.get(BINDING_INCARNATION_HEADER);
  assert.ok(incarnation, "the session names its binding incarnation");
  /** How the PR's binding answers each of `urls`, for content from `source` (sent as given). */
  const dispositions = async (urls: string[], source?: unknown): Promise<AssetUrlDisposition[]> => {
    const res = await fetch(`${started.pr}/asset-urls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ incarnation, urls, ...(source !== undefined ? { source } : {}) }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
    return ((await res.json()) as AssetUrlsPayload).urls;
  };
  /** The URL `url` is read through, minted for the PR's binding. */
  const minted = async (url: string): Promise<string> => {
    const [entry] = await dispositions([url]);
    assert.equal(entry?.kind, "minted", url);
    return `${started.base}${entry.url}`;
  };
  return { base: started.base, server: started.server, gh: started.gh, dispositions, minted };
};

const HMAC = "f".repeat(40);
const camoOf = (href: string): string =>
  `https://camo.githubusercontent.com/${HMAC}/${Buffer.from(href, "utf8").toString("hex")}`;

/** GitHub's `POST /markdown`: each `![](<href>)` paragraph as its camo image. */
const renderCamo = (request: FakeRecordedRequest): FakeAnswer => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own request body
  const { text } = request.body as { text: string };
  const html = [...text.matchAll(/!\[\]\(<([^>]*)>\)/g)]
    .map(([, href]) => `<p><img src="${camoOf(href!.replaceAll("&amp;", "&"))}" alt=""></p>`)
    .join("\n");
  return { status: 200, body: html, headers: { "content-type": "text/html" } };
};

/** The `/markdown` calls `gh` was asked. */
const markdownCalls = (gh: FakeGitHub) => gh.requests().filter((r) => r.path === "/markdown");

void test("published third-party images mint through camo, read with no token", async (t) => {
  const s = await startAssetReads(t);
  s.gh.respondAlways("markdown", renderCamo);
  const [got] = await s.dispositions(["https://tracker.example/p.gif#top"], "published");
  assert.equal(got?.kind, "minted");
  const [request] = markdownCalls(s.gh);
  assert.equal(request?.method, "POST");
  assert.equal(request?.endpoint, "rest");

  const calls: { url: string; headers: Headers }[] = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(s.base)) return originalFetch(input, init);
    calls.push({ url, headers: new Headers(init?.headers) });
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  });
  const res = await fetch(`${s.base}${got?.kind === "minted" ? got.url : ""}`);
  assert.equal(res.status, 200);
  // purr reads camo, never the image's own host, and sends camo no token.
  assert.deepEqual(
    calls.map((c) => c.url),
    [camoOf("https://tracker.example/p.gif")],
  );
  assert.equal(calls[0]?.headers.get("authorization"), null);
});

void test("unpublished content, or a source that isn't exactly published, never calls /markdown", async (t) => {
  const s = await startAssetReads(t);
  s.gh.respondAlways("markdown", renderCamo);
  for (const source of ["unpublished", undefined, "x", 1, "PUBLISHED"]) {
    const [got] = await s.dispositions(["https://tracker.example/p.gif"], source);
    assert.deepEqual(got, { kind: "held", host: "tracker.example" }, String(source));
  }
  assert.equal(markdownCalls(s.gh).length, 0);
});

void test("an account on another GitHub host never calls /markdown: camo is github.com's", async (t) => {
  // Hosts of its own: the clone cache is shared, per host, across this file's servers.
  for (const host of ["camo-ghes.example", "camo.ghe.com"]) {
    const gh = fakeGitHub(t);
    gh.respondAlways("markdown", renderCamo);
    const s = await startAssetReads(t, { gh, account: gh.fakeAccount({ host }) });
    const [got] = await s.dispositions(["https://tracker.example/p.gif"], "published");
    assert.deepEqual(got, { kind: "held", host: "tracker.example" }, host);
    assert.equal(markdownCalls(gh).length, 0, host);
  }
});

void test("a /markdown failure answers held, and the next ask tries again", async (t) => {
  const s = await startAssetReads(t);
  s.gh.respondWhen("markdown", { status: 500, body: { message: "boom" } });
  const [first] = await s.dispositions(["https://tracker.example/p.gif"], "published");
  assert.deepEqual(first, { kind: "held", host: "tracker.example" });
  s.gh.respondAlways("markdown", renderCamo);
  const [second] = await s.dispositions(["https://tracker.example/p.gif"], "published");
  assert.equal(second?.kind, "minted");
  // Resolved once, then cached: a third ask calls nothing.
  await s.dispositions(["https://tracker.example/p.gif"], "published");
  assert.equal(markdownCalls(s.gh).length, 2);
});

void test("an image camo can't take stays held: a backslash, or over 2 KB", async (t) => {
  const s = await startAssetReads(t);
  s.gh.respondAlways("markdown", renderCamo);
  const long = `https://tracker.example/${"x".repeat(2100)}`;
  const got = await s.dispositions(["https://tracker.example/a?b=c\\d", long], "published");
  assert.deepEqual(got, [
    { kind: "held", host: "tracker.example" },
    { kind: "held", host: "tracker.example" },
  ]);
  assert.equal(markdownCalls(s.gh).length, 0);
});

void test("a maximum-size source mints a path the server accepts", async (t) => {
  const s = await startAssetReads(t);
  s.gh.respondAlways("markdown", renderCamo);
  const head = "https://tracker.example/";
  const href = head + "x".repeat(2048 - head.length);
  const [got] = await s.dispositions([href], "published");
  assert.equal(got?.kind, "minted");
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(s.base)) return originalFetch(input, init);
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  });
  const res = await fetch(`${s.base}${got?.kind === "minted" ? got.url : ""}`);
  assert.equal(res.status, 200);
});

void test("third-party images are held with their host, and a URL carrying userinfo is blocked", async (t) => {
  const s = await startAssetReads(t);
  const got = await s.dispositions([
    "https://tracker.example/p.gif",
    "http://tracker.example:8080/a.png",
    "https://user:pw@tracker.example/p.gif",
    "https://user@tracker.example/p.gif",
    "https://github.com/user-attachments/assets/abc",
  ]);
  assert.deepEqual(got[0], { kind: "held", host: "tracker.example" });
  assert.deepEqual(got[1], { kind: "held", host: "tracker.example" });
  assert.deepEqual(got[2], { kind: "blocked" });
  assert.deepEqual(got[3], { kind: "blocked" });
  assert.equal(got[4]?.kind, "minted");
});

void test("a URL that is no asset is never minted, and an unknown token reads nothing", async (t) => {
  const s = await startAssetReads(t);
  const base = s.base;

  // A lookalike that merely ENDS in an allowed domain passed a suffix test, and the GitHub
  // token went with the request. Neither it, nor any other URL that is no asset, is minted:
  // another origin's URL is held for the reader's own Load (it is never loaded unasked), and a
  // malformed one is not loaded.
  assert.deepEqual(
    await s.dispositions([
      "not-a-url",
      "https://evil.example/malware.png",
      "https://attacker-github.com/collect",
      "https://evilgithubusercontent.com/collect",
      "https://api.github.com/user",
      "https://bkt.s3.amazonaws.com/x.html",
    ]),
    [
      { kind: "blocked" },
      { kind: "held", host: "evil.example" },
      { kind: "held", host: "attacker-github.com" },
      { kind: "held", host: "evilgithubusercontent.com" },
      { kind: "held", host: "api.github.com" },
      { kind: "held", host: "bkt.s3.amazonaws.com" },
    ],
  );

  // A token the server never minted names no asset.
  const minted = new URL(await s.minted("https://avatars.githubusercontent.com/u/1"));
  const unknown = await fetch(`${base}${minted.pathname.replace(/[^/]+$/, "unknown")}`);
  assert.equal(unknown.status, 404);
});

void test("asset entry and redirect validation", () => {
  // account: github.com
  // entry → { sendToken: true }
  assert.deepEqual(
    assetEntry(new URL("https://github.com/user-attachments/assets/abc"), "github.com"),
    { sendToken: true },
  );

  // entry → { sendToken: false }
  for (const url of [
    "https://avatars.githubusercontent.com/u/1",
    "https://private-user-images.githubusercontent.com/1/x.png?jwt=y",
    "https://user-images.githubusercontent.com/1/x.png",
  ]) {
    assert.deepEqual(assetEntry(new URL(url), "github.com"), { sendToken: false }, url);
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
    "https://acme.ghe.com/user-attachments/assets/abc",
  ]) {
    assert.equal(assetEntry(new URL(url), "github.com"), null, url);
  }

  // account: acme.ghe.com (tenant)
  assert.deepEqual(
    assetEntry(new URL("https://acme.ghe.com/user-attachments/assets/abc"), "acme.ghe.com"),
    { sendToken: true },
  );
  assert.deepEqual(
    assetEntry(new URL("https://acme.ghe.com/user-attachments/assets/abc"), "ACME.ghe.com"),
    { sendToken: true },
  );
  assert.deepEqual(
    assetEntry(new URL("https://github.com/user-attachments/assets/abc"), "acme.ghe.com"),
    { sendToken: false },
  );
  for (const nullUrl of [
    "https://other.ghe.com/user-attachments/assets/abc",
    "https://x.acme.ghe.com/user-attachments/assets/x",
    "https://acme.ghe.com.evil.example/user-attachments/assets/x",
    "https://acme.ghe.com./user-attachments/assets/x",
    "https://api.acme.ghe.com/user-attachments/assets/x",
  ]) {
    assert.equal(assetEntry(new URL(nullUrl), "acme.ghe.com"), null, nullUrl);
  }
  assert.deepEqual(
    assetEntry(new URL("https://avatars.githubusercontent.com/u/1"), "acme.ghe.com"),
    { sendToken: false },
  );

  // account: git.corp.example (GHES)
  assert.deepEqual(
    assetEntry(new URL("https://github.com/user-attachments/assets/abc"), "git.corp.example"),
    { sendToken: false },
  );
  assert.equal(
    assetEntry(new URL("https://git.corp.example/user-attachments/assets/abc"), "git.corp.example"),
    null,
  );
  assert.deepEqual(
    assetEntry(new URL("https://avatars.githubusercontent.com/u/1"), "git.corp.example"),
    { sendToken: false },
  );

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

// AGENTS.md section 6: a stale lease never dispatches, not even without its token.
void test("the asset proxy dispatches nothing once its lease is no longer current", async (t) => {
  let current = false;
  const lease: Lease = {
    kind: "current",
    generation: 1,
    profile: hostProfile("github.com"),
    principal: null,
    writable: false,
    accountKey: "github.com",
    authorize: () => "token_octocat",
  };
  const authorize = currentLeaseAuthorizer({ isCurrent: () => current }, lease);
  const calls: { url: string; authorization: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  });
  const start = new URL("https://github.com/user-attachments/assets/x");

  await assert.rejects(
    walkAssetRedirects(start, authorize, new AbortController().signal),
    AccountChangedError,
  );
  assert.deepEqual(calls, []);

  current = true;
  const response = await walkAssetRedirects(start, authorize, new AbortController().signal);
  assert.ok(response instanceof Response);
  assert.deepEqual(calls, [{ url: start.toString(), authorization: "Bearer token_octocat" }]);
});

// The lease is asked about exactly the URL each hop fetches, in order, and its token
// goes on the first hop only.
void test("the asset proxy asks its lease about each hop's own URL before fetching it", async (t) => {
  const asked: string[] = [];
  const lease: Lease = {
    kind: "current",
    generation: 1,
    profile: hostProfile("github.com"),
    principal: null,
    writable: false,
    accountKey: "github.com",
    authorize: (url) => {
      asked.push(url);
      return url.startsWith("https://github.com/") ? "token_octocat" : null;
    },
  };
  const authorize = currentLeaseAuthorizer({ isCurrent: () => true }, lease);
  const hops: { url: string; asked: number; authorization: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    hops.push({
      url,
      asked: asked.length,
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return hops.length === 1
      ? new Response(null, {
          status: 302,
          headers: { location: "https://private-user-images.githubusercontent.com/x.png" },
        })
      : new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  });

  const response = await walkAssetRedirects(
    new URL("https://github.com/user-attachments/assets/x"),
    authorize,
    new AbortController().signal,
  );
  assert.ok(response instanceof Response);
  assert.deepEqual(asked, [
    "https://github.com/user-attachments/assets/x",
    "https://private-user-images.githubusercontent.com/x.png",
  ]);
  assert.deepEqual(hops, [
    { url: asked[0], asked: 1, authorization: "Bearer token_octocat" },
    { url: asked[1], asked: 2, authorization: null },
  ]);
});

// The account may change while a hop is in flight: the redirect it answers
// with is not followed, not even without the token.
void test("the asset proxy follows no redirect once its lease goes stale mid-walk", async (t) => {
  let current = true;
  const lease: Lease = {
    kind: "current",
    generation: 1,
    profile: hostProfile("github.com"),
    principal: null,
    writable: false,
    accountKey: "github.com",
    authorize: () => "token_octocat",
  };
  const authorize = currentLeaseAuthorizer({ isCurrent: () => current }, lease);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    urls.push(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
    );
    current = false; // the account changes while the first hop is answered
    return new Response(null, {
      status: 302,
      headers: { location: "https://private-user-images.githubusercontent.com/x.png" },
    });
  });

  await assert.rejects(
    walkAssetRedirects(
      new URL("https://github.com/user-attachments/assets/x"),
      authorize,
      new AbortController().signal,
    ),
    AccountChangedError,
  );
  assert.deepEqual(urls, ["https://github.com/user-attachments/assets/x"]);
});

void test("a minted asset read follows redirects and the response policy", async (t) => {
  const s = await startAssetReads(t);
  const base = s.base;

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
  const resA = await fetch(await s.minted("https://avatars.githubusercontent.com/a.html"));
  assert.equal(resA.status, 200);
  assert.equal(resA.headers.get("content-type"), "application/octet-stream");
  assert.equal(resA.headers.get("content-disposition"), "attachment; filename*=UTF-8''a.html");
  assert.match(resA.headers.get("content-security-policy") ?? "", /sandbox/);

  // Case b
  const resB = await fetch(await s.minted("https://avatars.githubusercontent.com/a.png"));
  assert.equal(resB.status, 200);
  assert.equal(resB.headers.get("content-type"), "image/png");
  assert.match(resB.headers.get("content-security-policy") ?? "", /sandbox/);
  const bytesB = Buffer.from(await resB.arrayBuffer());
  assert.deepEqual(bytesB, PNG);

  // Case c
  const recordedCountBeforeC = recordedCalls.length;
  const resC = await fetch(await s.minted("https://avatars.githubusercontent.com/r"));
  assert.equal(resC.status, 502);
  const callsSinceC = recordedCalls.slice(recordedCountBeforeC);
  assert.ok(
    !callsSinceC.some((call) => call.url.includes("evil.s3.amazonaws.com")),
    "recorded upstream calls do not include evil.s3.amazonaws.com",
  );

  // Case d
  const recordedCountBeforeD = recordedCalls.length;
  const resD = await fetch(await s.minted("https://avatars.githubusercontent.com/r2"));
  assert.equal(resD.status, 200);
  assert.equal(resD.headers.get("content-type"), "image/png");
  const callsSinceD = recordedCalls.slice(recordedCountBeforeD);
  assert.equal(callsSinceD.length, 2);
  assert.equal(callsSinceD[0]?.url, "https://avatars.githubusercontent.com/r2");
  assert.equal(callsSinceD[1]?.url, "https://private-user-images.githubusercontent.com/ok.png");
});

void test("a minted asset read rejects upstream responses exceeding content-length without reading body", async (t) => {
  const s = await startAssetReads(t);
  const base = s.base;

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

  const res = await fetch(await s.minted("https://avatars.githubusercontent.com/oversized.png"));
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.deepEqual(body, { error: "upstream asset too large" });
  assert.equal(bodyRead, false, "expected body not to be read");
  assert.equal(cancelCalled, true, "expected upstream body to be cancelled");
});

void test("a minted asset read sends token only on first hop and only for github.com attachments", async (t) => {
  const gh = fakeGitHub(t);

  const s = await startAssetReads(t, { gh });
  const base = s.base;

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

  const res1 = await fetch(await s.minted("https://github.com/user-attachments/assets/x"));
  assert.equal(res1.status, 200);
  assert.equal(recordedCalls.length, 2);
  assert.equal(recordedCalls[0]?.url, "https://github.com/user-attachments/assets/x");
  assert.equal(recordedCalls[0]?.headers.get("authorization"), "Bearer token_octocat");
  assert.equal(recordedCalls[1]?.url, "https://private-user-images.githubusercontent.com/x.png");
  assert.equal(recordedCalls[1]?.headers.get("authorization"), null);

  const recordedCountBefore = recordedCalls.length;
  const res2 = await fetch(await s.minted("https://avatars.githubusercontent.com/u/1"));
  assert.equal(res2.status, 200);
  const callsSince = recordedCalls.slice(recordedCountBefore);
  assert.equal(callsSince.length, 1);
  assert.equal(callsSince[0]?.url, "https://avatars.githubusercontent.com/u/1");
  assert.equal(callsSince[0]?.headers.get("authorization"), null);
});

// AGENTS.md section 6, through the route: once the account changes while a hop is in flight,
// the redirect it answers with is not followed, not even without the token.
void test("a minted asset read follows no redirect once the account changes mid-read", async (t) => {
  const gh = fakeGitHub(t);
  const s = await startAssetReads(t, { gh });
  const asset = await s.minted("https://github.com/user-attachments/assets/x");
  const upstream: string[] = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(s.base)) return originalFetch(input, init);
    upstream.push(url);
    // Another user signs in while GitHub answers the first hop.
    await gh.account.switchUser("token_other", { id: "U_other", login: "other" });
    return new Response(null, {
      status: 302,
      headers: { location: "https://private-user-images.githubusercontent.com/x.png" },
    });
  });

  const res = await fetch(asset);
  assert.notEqual(res.status, 200);
  assert.deepEqual(upstream, ["https://github.com/user-attachments/assets/x"]);
});

void test("a minted asset read as a GHES account reads github.com attachments without Authorization", async (t) => {
  const gh = fakeGitHub(t);
  const ghesAccount = gh.fakeAccount({ host: "git.corp.example", token: "fake-ghes-token" });

  const s = await startAssetReads(t, { gh, account: ghesAccount });
  const base = s.base;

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
      return new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  const res = await fetch(await s.minted("https://github.com/user-attachments/assets/x"));
  assert.equal(res.status, 200);
  assert.equal(recordedCalls.length, 1);
  assert.equal(recordedCalls[0]?.url, "https://github.com/user-attachments/assets/x");
  assert.equal(recordedCalls[0]?.headers.get("authorization"), null);
});

void test("a signed-out window holds no binding: no image is minted for it, and nothing is fetched", async (t) => {
  const gh = fakeGitHub(t);
  const signedOutAccount = createAccount({
    host: "github.com",
    hasPriorState: () => true,
    readGhToken: async () => null,
    fetchViewer: async () => {
      throw new Error("should not be called");
    },
    fingerprints: {
      get: () => null,
      set: () => {},
    },
    now: () => Date.now(),
  });
  await signedOutAccount.ready;

  const root = initRepo(t, "purr-asset-signed-out-");
  const baseCommit = commitFile(root, "file.txt", "line1\n", "base");
  const head = commitFile(root, "file.txt", "line1\nline2\n", "head");
  const started = await startPrServer(t, {
    repoDir: root,
    baseOid: baseCommit.oid,
    headOid: head.oid,
    commits: [{ oid: head.oid, headline: "head" }],
    gh,
    account: signedOutAccount,
  });

  const fetched: string[] = [];
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (urlString.startsWith(started.base)) return originalFetch(input, init);
    fetched.push(urlString);
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  const session = await fetch(`${started.pr}/session`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  assert.equal(((await session.json()) as { code?: string }).code, "signed-out");
  const res = await fetch(`${started.pr}/asset-urls`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      incarnation: "",
      urls: ["https://github.com/user-attachments/assets/x"],
    }),
  });
  assert.equal(res.status, 409, await res.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  assert.equal(((await res.json()) as { code?: string }).code, "binding-gone");
  assert.deepEqual(fetched, [], "no image is fetched for a window with no binding");
});

void test("a minted asset read as a tenant account sends its token to its own attachments and mints no other tenant's", async (t) => {
  const gh = fakeGitHub(t);
  const tenantAccount = gh.fakeAccount({ host: "acme.ghe.com", token: "fake-ghe-token" });

  const s = await startAssetReads(t, { gh, account: tenantAccount });
  const base = s.base;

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

    if (urlString === "https://acme.ghe.com/user-attachments/assets/x") {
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
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  });

  // Allowed tenant attachment carries the token on hop 0, stripped on redirect
  const res1 = await fetch(await s.minted("https://acme.ghe.com/user-attachments/assets/x"));
  assert.equal(res1.status, 200);
  assert.equal(recordedCalls.length, 2);
  assert.equal(recordedCalls[0]?.url, "https://acme.ghe.com/user-attachments/assets/x");
  assert.equal(recordedCalls[0]?.headers.get("authorization"), "Bearer fake-ghe-token");
  assert.equal(recordedCalls[1]?.url, "https://private-user-images.githubusercontent.com/x.png");
  assert.equal(recordedCalls[1]?.headers.get("authorization"), null);

  // Another tenant's attachment is never minted: it is held for the reader's Load, with no token.
  assert.deepEqual(await s.dispositions(["https://other.ghe.com/user-attachments/assets/x"]), [
    { kind: "held", host: "other.ghe.com" },
  ]);
});

void test("a minted asset read enforces redirect cap", async (t) => {
  const s = await startAssetReads(t);
  const base = s.base;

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

  const res = await fetch(await s.minted("https://avatars.githubusercontent.com/loop"));
  const body = await res.json();
  assert.deepEqual(body, { error: "too many upstream redirects" });
  assert.equal(res.status, 502);
  assert.equal(recordedCalls.length, 6);
});

void test("a minted asset read cancels upstream body on non-OK response", async (t) => {
  const s = await startAssetReads(t);
  const base = s.base;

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

  const res = await fetch(await s.minted("https://avatars.githubusercontent.com/missing.png"));
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.deepEqual(body, { error: "upstream returned 404" });
  assert.equal(cancelCalled, true, "expected cancel to be called on upstream body");
});

void test("a minted asset read cancels and rejects upstream streaming body exceeding MAX_ASSET_BYTES", async (t) => {
  const s = await startAssetReads(t);
  const base = s.base;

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

  const res = await fetch(await s.minted("https://avatars.githubusercontent.com/stream.png"));
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.deepEqual(body, { error: "upstream asset too large" });
  assert.equal(cancelCalled, true, "expected cancel to be called on upstream stream");
});

void test("a minted asset read returns 504 when upstream fetch times out", async (t) => {
  const s = await startAssetReads(t, { assetTimeoutMs: 50 });
  const base = s.base;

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
    await s.minted("https://avatars.githubusercontent.com/slow.png"),
  ).then(async (res) => ({ kind: "response" as const, res }));

  const winner = await Promise.race([requestPromise, timeoutPromise]);
  assert.equal(winner.kind, "response", "expected the read to answer before the timer");
  assert.equal(winner.res.status, 504);
  const body = await winner.res.json();
  assert.deepEqual(body, { error: "upstream asset timed out" });
});

void test("a minted asset read silently handles client hang-up mid-fetch", async (t) => {
  const s = await startAssetReads(t);
  const path = await s.minted("https://avatars.githubusercontent.com/hangup.png");

  let responseAttempted = false;
  s.server.on("request", (_req, res) => {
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

  const req = http.get(path);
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

void test("repositoryIds survives an account change and a sign-out", async (t) => {
  // Spec §5: a repository's numeric id is the same for every viewer. The upload
  // takes a lease first, so only the account switch is observable through it.
  const gh = fakeGitHub(t);
  await gh.account.ready;
  gh.respond(
    JSON.stringify({ id: 4242 }),
    JSON.stringify({ url: "https://example.test/a" }),
    JSON.stringify({ url: "https://example.test/b" }),
  );
  const upload = { repo: "octo/shared", name: "a.png", contentType: "image/png", bytes: PNG };
  await gh.github.uploadUserAttachmentAsync(upload);

  await gh.account.switchUser("token_other", { id: "U_other", login: "other" });
  gh.account.advance(60_000);
  await gh.account.lease();
  await gh.github.uploadUserAttachmentAsync(upload);

  const lookups = gh
    .requests()
    .filter((r) => r.endpoint === "rest" && r.path === "/repos/octo/shared");
  assert.equal(lookups.length, 1, "the loader ran once");
});
