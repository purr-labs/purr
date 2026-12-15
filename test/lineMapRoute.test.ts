// The line map's honesty against git configuration that would otherwise make
// blob-to-blob diffs lie (F2), and the GET .../linemap route's validation
// (F7) — through the real server against a scratch origin/clone, same shape
// as blameRoute.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { lineMap, lineMapFromDiff } from "../src/git.ts";
import { blobLinesFor } from "../src/review.ts";
import type { Session } from "../src/review.ts";
import { createDisposerScope } from "../src/cache.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import type { BlobLinesPayload, LineMapPayload } from "@purr/api-types";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { prApiPath } from "@purr/api-types";

// The LIVE implementation the GET .../lines route calls (`review.blobLinesFor`):
// there is no second copy of the split/clip rule any more — `git.blobLineArray`
// is the shared split it slices.
void test("blobLinesFor: a 1-based inclusive slice, clipped at the file's end, empty past it or for a missing file", async (t) => {
  const dir = tmpDir(t, "purr-bloblines-");
  execFileSync("git", ["init", "-q", dir]);
  git(dir, "config", "user.email", "s@s");
  git(dir, "config", "user.name", "smoke");
  writeFileSync(join(dir, "f.txt"), "one\ntwo\nthree\n");
  git(dir, "add", "f.txt");
  git(dir, "commit", "-qm", "one");
  const rev = git(dir, "rev-parse", "HEAD");
  // Only `.dir` (plus the object's identity, for the per-session blob cache) is
  // read here.
  const scope = createDisposerScope();
  const account = fakeAccount();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
  const session = {
    dir,
    head: rev,
    base: rev,
    owner: { scope, account },
    account,
    deps: { scope },
  } as unknown as Session;
  const slice = (path: string, from: number, to: number): Promise<BlobLinesPayload> =>
    blobLinesFor(session, { rev, path, from, to });
  assert.deepEqual(await slice("f.txt", 2, 3), {
    rev,
    path: "f.txt",
    from: 2,
    to: 3,
    lines: ["two", "three"],
  });
  // `to` past the last line clips — the file's trailing newline is not a line.
  assert.deepEqual(await slice("f.txt", 2, 10), {
    rev,
    path: "f.txt",
    from: 2,
    to: 3,
    lines: ["two", "three"],
  });
  // Wholly past the end: no lines, and `to` reports "before your from".
  assert.deepEqual(await slice("f.txt", 4, 6), { rev, path: "f.txt", from: 4, to: 3, lines: [] });
  assert.deepEqual(await slice("nope.txt", 1, 2), {
    rev,
    path: "nope.txt",
    from: 1,
    to: 0,
    lines: [],
  });
  // A second range of the same blob is served from the per-session cache.
  assert.deepEqual((await slice("f.txt", 1, 1)).lines, ["one"]);
});

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/* ------------------------------------------------------------------- F2 */

void test("lineMapFromDiff fails CLOSED: differing blobs with no hunks are `absent`, never identity", () => {
  assert.deepEqual(lineMapFromDiff(""), { status: "absent", hunks: [] });
  assert.deepEqual(lineMapFromDiff("Binary files a/x and b/x differ\n"), {
    status: "absent",
    hunks: [],
  });
  assert.equal(lineMapFromDiff("@@ -1 +1 @@\n-a\n+b\n").status, "mapped");
});

void test("lineMap: a text file with a NUL byte (a `diff` attribute makes the pane's diff textual) still yields real hunks", async (t) => {
  const dir = tmpDir(t, "purr-linemap-nul-");
  execFileSync("git", ["init", "-q", dir]);
  git(dir, "config", "user.email", "s@s");
  git(dir, "config", "user.name", "smoke");
  writeFileSync(join(dir, ".gitattributes"), "*.dat diff\n");
  writeFileSync(join(dir, "data.dat"), "one\ntwo\0nul\nthree\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "one");
  const one = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "data.dat"), "one\ntwo\0nul\nTHREE changed\n");
  git(dir, "commit", "-aqm", "two");
  const two = git(dir, "rev-parse", "HEAD");
  // Without `--text` git prints "Binary files … differ" for the two blobs (no
  // hunks) — which used to read as "no changes", an identity map: line 3 of
  // `one` would have been drawn as line 3 of `two`, a different line.
  assert.deepEqual(await lineMap(one, "data.dat", two, "data.dat", dir), {
    status: "mapped",
    hunks: [{ fromStart: 3, fromCount: 1, toStart: 3, toCount: 1 }],
  });
});

void test("lineMap: a `diff.external` driver in git config is bypassed, not trusted", async (t) => {
  const dir = tmpDir(t, "purr-linemap-ext-");
  execFileSync("git", ["init", "-q", dir]);
  git(dir, "config", "user.email", "s@s");
  git(dir, "config", "user.name", "smoke");
  // An external driver that prints nothing at all — what `diff.external`
  // pointing at a GUI tool or a broken script looks like to a parser.
  const driver = join(dir, "silent-diff.sh");
  writeFileSync(driver, "#!/bin/sh\nexit 0\n");
  chmodSync(driver, 0o755);
  git(dir, "config", "diff.external", driver);
  writeFileSync(join(dir, "a.txt"), "1\n2\n3\n");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-qm", "one");
  const one = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "1\n3\n");
  git(dir, "commit", "-aqm", "two");
  const two = git(dir, "rev-parse", "HEAD");
  // Sanity: the driver really is in effect for a plain diff.
  assert.equal(git(dir, "diff", one, two, "--", "a.txt"), "");
  assert.deepEqual(await lineMap(one, "a.txt", two, "a.txt", dir), {
    status: "mapped",
    hunks: [{ fromStart: 2, fromCount: 1, toStart: 1, toCount: 0 }],
  });
});

/**
 * A PNG-shaped blob: the PNG signature, then bytes that include plenty of
 * 0x0A (what a forced byte diff would split "lines" on) and NULs. `seed`
 * varies the payload so two of them differ.
 */
const pngLike = (seed: number): Buffer => {
  const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 600; i++) bytes.push((i * 37 + seed * 11) % 256);
  return Buffer.from(bytes);
};

void test("lineMap: a genuinely binary pair (no `diff` attribute) is `absent`, never byte-diff garbage hunks", async (t) => {
  const dir = tmpDir(t, "purr-linemap-bin-");
  execFileSync("git", ["init", "-q", dir]);
  git(dir, "config", "user.email", "s@s");
  git(dir, "config", "user.name", "smoke");
  writeFileSync(join(dir, "img.png"), pngLike(1));
  git(dir, "add", "img.png");
  git(dir, "commit", "-qm", "one");
  const one = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "img.png"), pngLike(2));
  git(dir, "commit", "-aqm", "two");
  const two = git(dir, "rev-parse", "HEAD");
  // Sanity: git itself calls the pair binary, and a forced byte diff WOULD
  // produce hunks — the very output this must never pass through.
  assert.match(git(dir, "diff", "--numstat", one, two, "--", "img.png"), /^-\t-\t/);
  assert.ok(git(dir, "diff", "-U0", "--text", `${one}:img.png`, `${two}:img.png`).includes("@@"));
  assert.deepEqual(await lineMap(one, "img.png", two, "img.png", dir), {
    status: "absent",
    hunks: [],
  });
});

/* ------------------------------------------------------------------- F7 */

const makeScratchRepos = (
  root: string,
): { cloneDir: string; baseOid: string; midOid: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "mapsmoke.git");
  mkdirSync(originDir, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", originDir]);
  const cloneDir = join(root, "clone");
  execFileSync("git", ["clone", "-q", originDir, cloneDir], {
    stdio: ["ignore", "ignore", "ignore"],
  });
  git(cloneDir, "config", "user.email", "s@s");
  git(cloneDir, "config", "user.name", "smoke");
  writeFileSync(join(cloneDir, "README.md"), "base\n");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "base");
  const baseOid = git(cloneDir, "rev-parse", "HEAD");
  mkdirSync(join(cloneDir, "src"));
  writeFileSync(join(cloneDir, "src/app.ts"), "line one\nline two\nline three\n");
  // A genuinely binary file (PNG-shaped, no `diff` attribute), changed in
  // the second commit: its blob pair must map to NOTHING, never to garbage
  // hunks split on embedded 0x0A bytes.
  writeFileSync(join(cloneDir, "img.png"), pngLike(1));
  writeFileSync(join(cloneDir, "page.html"), "<script>alert(1)</script>");
  writeFileSync(
    join(cloneDir, "pic.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );
  writeFileSync(join(cloneDir, "it's (1).html"), "<script>alert(1)</script>");
  writeFileSync(join(cloneDir, "hello!world.html"), "<script>alert(1)</script>");
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "add app.ts");
  const midOid = git(cloneDir, "rev-parse", "HEAD");
  writeFileSync(join(cloneDir, "src/app.ts"), "line one\nINSERTED\nline two\nline three\n");
  writeFileSync(join(cloneDir, "img.png"), pngLike(2));
  git(cloneDir, "commit", "-aqm", "insert a line");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, baseOid, midOid, headOid };
};

const prJson = (midOid: string, headOid: string): string =>
  rawPrResponse({
    id: "PR_mapsmoke1",
    number: 1,
    title: "Line map smoke PR",
    body: "",
    url: "https://github.com/octo/mapsmoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 4,
    deletions: 0,
    changedFiles: 1,
    commits: [
      {
        oid: midOid,
        messageHeadline: "add app.ts",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
      {
        oid: headOid,
        messageHeadline: "insert a line",
        messageBody: "",
        authoredDate: "2026-09-01T00:01:00Z",
        committedDate: "2026-09-01T00:01:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [
      { path: "src/app.ts", additions: 4, deletions: 0 },
      { path: "img.png", additions: 0, deletions: 0 },
    ],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:01:00Z",
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

void test("GET .../linemap: maps between PR blobs; rejects unknown revs/paths (400) and a foreign Origin (403)", async (t) => {
  const root = tmpDir(t, "purr-linemap-route-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, midOid, headOid } = makeScratchRepos(root);
  writeStateFile(stateDir, "octo/mapsmoke", 1, {
    collapsed: [],
    notes: [],
    repoPath: cloneDir,
  });

  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    open: false,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({ locator: builtLocator("github.com", { owner: "octo", repo: "mapsmoke", number: 1 }) })}`;

  gh.respond(prJson(midOid, headOid));
  const opened = await fetch(`${pr}/session`);
  assert.equal(opened.status, 200, await opened.clone().text());

  const query = (from: string, fromPath: string, to: string, toPath: string): string =>
    `${pr}/linemap?${new URLSearchParams({ from, fromPath, to, toPath }).toString()}`;

  // head → mid: head inserted a line at 2, so head 3 is mid 2.
  const ok = await fetch(query("head", "src/app.ts", midOid, "src/app.ts"));
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.deepEqual(await json<LineMapPayload>(ok), {
    status: "mapped",
    hunks: [{ fromStart: 2, fromCount: 1, toStart: 1, toCount: 0 }],
  });
  // The `<oid>^` parent form (a commit scope's LEFT side) is accepted.
  const parent = await fetch(query(`${headOid}^`, "src/app.ts", midOid, "src/app.ts"));
  assert.equal(parent.status, 200, await parent.clone().text());
  assert.deepEqual(await json<LineMapPayload>(parent), { status: "same", hunks: [] });

  // GET .../lines: a slice of a blob, clipped at its end; validated like blame.
  const lines = await fetch(`${pr}/lines?path=src%2Fapp.ts&rev=head&from=2&to=9`);
  assert.equal(lines.status, 200, await lines.clone().text());
  assert.deepEqual(await json<BlobLinesPayload>(lines), {
    rev: headOid,
    path: "src/app.ts",
    from: 2,
    to: 4,
    lines: ["INSERTED", "line two", "line three"],
  });
  const atMid = await fetch(`${pr}/lines?path=src%2Fapp.ts&rev=${midOid}&from=2&to=2`);
  assert.deepEqual((await json<BlobLinesPayload>(atMid)).lines, ["line two"]);
  const pastEnd = await fetch(`${pr}/lines?path=src%2Fapp.ts&rev=head&from=50&to=60`);
  assert.deepEqual(await json<BlobLinesPayload>(pastEnd), {
    rev: headOid,
    path: "src/app.ts",
    from: 50,
    to: 49,
    lines: [],
  });
  assert.equal((await fetch(`${pr}/lines?path=README.md&rev=head&from=1&to=1`)).status, 400);
  assert.equal((await fetch(`${pr}/lines?path=src%2Fapp.ts&rev=deadbeef&from=1&to=1`)).status, 400);
  assert.equal((await fetch(`${pr}/lines?path=src%2Fapp.ts&rev=head&from=3&to=1`)).status, 400);

  // A binary pair through the route: `absent`, not a passthrough of byte-diff hunks.
  const binary = await fetch(query("head", "img.png", midOid, "img.png"));
  assert.equal(binary.status, 200, await binary.clone().text());
  assert.deepEqual(await json<LineMapPayload>(binary), { status: "absent", hunks: [] });

  // GET .../raw: serves raw binary blob bytes
  const rawHead = await fetch(`${pr}/raw?path=img.png&rev=head`);
  assert.equal(rawHead.status, 200);
  assert.equal(rawHead.headers.get("content-type"), "image/png");
  assert.equal(rawHead.headers.get("x-content-type-options"), "nosniff");
  assert.match(rawHead.headers.get("content-security-policy") ?? "", /sandbox/);
  const rawBytes = await rawHead.arrayBuffer();
  assert.ok(rawBytes.byteLength > 0);

  const rawPage = await fetch(`${pr}/raw?path=page.html&rev=head`);
  assert.equal(rawPage.status, 200);
  assert.equal(rawPage.headers.get("content-type"), "application/octet-stream");
  assert.equal(
    rawPage.headers.get("content-disposition"),
    "attachment; filename*=UTF-8''page.html",
  );
  assert.match(rawPage.headers.get("content-security-policy") ?? "", /sandbox/);

  const rawSpecial = await fetch(`${pr}/raw?path=${encodeURIComponent("it's (1).html")}&rev=head`);
  assert.equal(rawSpecial.status, 200);
  assert.equal(rawSpecial.headers.get("content-type"), "application/octet-stream");
  assert.equal(
    rawSpecial.headers.get("content-disposition"),
    "attachment; filename*=UTF-8''it%27s%20%281%29.html",
  );
  assert.match(rawSpecial.headers.get("content-security-policy") ?? "", /sandbox/);

  const rawExclaim = await fetch(
    `${pr}/raw?path=${encodeURIComponent("hello!world.html")}&rev=head`,
  );
  assert.equal(rawExclaim.status, 200);
  assert.equal(rawExclaim.headers.get("content-type"), "application/octet-stream");
  assert.equal(
    rawExclaim.headers.get("content-disposition"),
    "attachment; filename*=UTF-8''hello!world.html",
  );
  assert.match(rawExclaim.headers.get("content-security-policy") ?? "", /sandbox/);

  const rawPic = await fetch(`${pr}/raw?path=pic.svg&rev=head`);
  assert.equal(rawPic.status, 200);
  assert.equal(rawPic.headers.get("content-type"), "image/svg+xml");
  assert.match(rawPic.headers.get("content-security-policy") ?? "", /sandbox/);

  // Missing file at rev: 404
  const rawMissing = await fetch(`${pr}/raw?path=nonexistent.png&rev=head`);
  assert.equal(rawMissing.status, 404);

  // Path traversal: 400
  const rawTraversal = await fetch(`${pr}/raw?path=../etc/passwd&rev=head`);
  assert.equal(rawTraversal.status, 400);

  // A rev outside the PR's commits (e.g. a force-pushed-away originalCommit): 400.
  assert.equal((await fetch(query("deadbeef", "src/app.ts", midOid, "src/app.ts"))).status, 400);
  assert.equal((await fetch(query("head", "src/app.ts", "deadbeef", "src/app.ts"))).status, 400);
  // A path this PR never touched, on either side: 400, no git spawn on it.
  assert.equal((await fetch(query("head", "README.md", midOid, "src/app.ts"))).status, 400);
  assert.equal((await fetch(query("head", "src/app.ts", midOid, "../etc/passwd"))).status, 400);
  // Missing params: 400.
  assert.equal((await fetch(`${pr}/linemap?from=head`)).status, 400);
  // A foreign Origin is rejected like every other route: 403.
  const foreign = await fetch(query("head", "src/app.ts", midOid, "src/app.ts"), {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(foreign.status, 403);
  // Read-only: whatever the server's background polling asked gh in the
  // meantime, nothing here ever issued a mutation or a non-GET REST call.
  for (const req of gh.requests()) {
    if (req.endpoint !== "graphql") {
      assert.equal(req.method, "GET", `unexpected explicit method: ${req.method}`);
    } else {
      const q =
        typeof req.body === "object" && req.body !== null && "query" in req.body
          ? String((req.body as Record<string, unknown>).query)
          : "";
      assert.ok(!/^mutation\b|\bmutation\s*\(/.test(q), `unexpected GraphQL mutation: ${q}`);
    }
  }
});
