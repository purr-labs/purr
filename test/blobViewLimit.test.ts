// The file view's size limit: `GET blob` (PR and repository routes) answers a
// file past `MAX_BLOB_VIEW_BYTES` with its size and `tooLarge`, never its
// content, and whole-file blame (`all=true`) refuses it, by the same check.
// A real server against a scratch origin + clone, as blameRoute.test.ts does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

import { prApiPath, type BlobPayload, type LineRun } from "@purr/api-types";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { builtLocator } from "./helpers/builtKeys.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { rawPrResponse } from "./helpers/rawPrFixture.ts";
import { startServer } from "../src/server.ts";
import { resetForTests as resetConnectivity } from "../src/connectivity.ts";
import {
  fileBlobAt,
  MAX_BLOB_VIEW_BYTES,
  setGitLauncherForTests,
  viewableBlobContents,
} from "../src/git.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createHighlightSides } from "../src/highlightSides.ts";

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

/** `bytes` bytes of short lines. */
const textOf = (bytes: number): string => {
  const line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n";
  return line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
};

const OVER = MAX_BLOB_VIEW_BYTES + 1;

/**
 * base, then one PR commit adding `big.txt` (one byte past the limit), `edge.txt` (exactly at it)
 * and `wide.txt` (a short line, then one that passes the limit by itself).
 */
const makeRepos = (root: string): { cloneDir: string; baseOid: string; headOid: string } => {
  const originDir = join(root, "github.com", "octo", "bigfile.git");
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
  writeFileSync(join(cloneDir, "big.txt"), textOf(OVER));
  writeFileSync(join(cloneDir, "edge.txt"), textOf(MAX_BLOB_VIEW_BYTES));
  writeFileSync(join(cloneDir, "wide.txt"), `short\n${"x".repeat(OVER)}\n`);
  git(cloneDir, "add", ".");
  git(cloneDir, "commit", "-qm", "add big files");
  const headOid = git(cloneDir, "rev-parse", "HEAD");
  git(cloneDir, "push", "-q", "origin", `${baseOid}:refs/heads/main`);
  git(cloneDir, "push", "-q", "origin", `${headOid}:refs/pull/1/head`);
  git(cloneDir, "checkout", "-qB", "main", baseOid);
  return { cloneDir, baseOid, headOid };
};

const prJson = (headOid: string): string =>
  rawPrResponse({
    id: "PR_bigfile1",
    number: 1,
    title: "Big file PR",
    body: "",
    url: "https://github.com/octo/bigfile/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: headOid,
    isDraft: false,
    state: "OPEN",
    additions: 3,
    deletions: 0,
    changedFiles: 3,
    commits: [
      {
        oid: headOid,
        messageHeadline: "add big files",
        messageBody: "",
        authoredDate: "2026-09-01T00:00:00Z",
        committedDate: "2026-09-01T00:00:00Z",
        authors: [{ login: "smoke" }],
      },
    ],
    files: [
      { path: "big.txt", additions: 1, deletions: 0 },
      { path: "edge.txt", additions: 1, deletions: 0 },
      { path: "wide.txt", additions: 2, deletions: 0 },
    ],
    reviewDecision: null,
    statusCheckRollup: [],
    reviewRequests: [],
    latestReviews: [],
    assignees: [],
    updatedAt: "2026-09-01T00:00:00Z",
  });

// oxlint-disable-next-line no-unnecessary-type-parameters, no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

const blobOf = async (response: Response): Promise<BlobPayload> => {
  assert.equal(response.status, 200, await response.clone().text());
  return json<BlobPayload>(response);
};

void test("the file view refuses a file past MAX_BLOB_VIEW_BYTES: GET blob and blame all", async (t) => {
  const root = tmpDir(t, "purr-blob-limit-");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const previousStateDir = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = stateDir;
  resetConnectivity();
  t.after(() => {
    process.env.PURR_STATE_DIR = previousStateDir;
    resetConnectivity();
  });

  const { cloneDir, headOid } = makeRepos(root);
  writeStateFile(stateDir, "octo/bigfile", 1, { collapsed: [], notes: [], repoPath: cloneDir });

  // The git layer: past the limit, the size and the blob's oid; no content read.
  const big = await fileBlobAt(headOid, "big.txt", cloneDir);
  assert.deepEqual(big, {
    tooLarge: true,
    oid: git(cloneDir, "rev-parse", `${headOid}:big.txt`),
    size: OVER,
  });
  const edge = await fileBlobAt(headOid, "edge.txt", cloneDir);
  assert.ok(edge && !edge.tooLarge, "a file exactly at the limit is read");
  assert.equal(edge.size, MAX_BLOB_VIEW_BYTES);

  const gh = fakeGitHub(t);
  const server: Server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const pr = `${base}${prApiPath({ locator: builtLocator(gh.account.host().host, { owner: "octo", repo: "bigfile", number: 1 }) })}`;
  const repo = `${base}/api/hosts/github.com/repos/octo/bigfile`;
  gh.respond(prJson(headOid));
  assert.equal((await fetch(`${pr}/session`)).status, 200);

  for (const [route, prefix] of [
    ["PR", pr],
    ["repository", repo],
  ] as const) {
    const tooLarge = await blobOf(await fetch(`${prefix}/blob?path=big.txt&rev=${headOid}`));
    assert.deepEqual(
      tooLarge,
      {
        owner: "octo",
        repo: "bigfile",
        rev: headOid,
        oid: headOid,
        path: "big.txt",
        tooLarge: true,
        size: OVER,
      },
      `${route} GET blob: the size, no content or lines`,
    );

    const shown = await blobOf(await fetch(`${prefix}/blob?path=edge.txt&rev=${headOid}`));
    assert.ok(!shown.tooLarge, `${route} GET blob: a file at the limit is shown`);
    assert.equal(shown.size, MAX_BLOB_VIEW_BYTES);
    assert.equal(shown.content.length, MAX_BLOB_VIEW_BYTES);
    assert.equal(shown.totalLines, shown.lines.length);

    // Context lines of a too-large file: streamed, never read whole. No `git show` of the
    // file, and every blob read is stopped before its end.
    const launches: { args: string[]; killed: () => boolean }[] = [];
    const restore = setGitLauncherForTests((launcher) => ({
      spawn: (args, options) => {
        const child = launcher.spawn(args, options);
        let killed = false;
        const kill = child.kill.bind(child);
        child.kill = (signal?: NodeJS.Signals | number) => {
          killed = true;
          return kill(signal);
        };
        launches.push({ args, killed: () => killed });
        return child;
      },
      execFile: (args, options) => {
        launches.push({ args, killed: () => false });
        return launcher.execFile(args, options);
      },
    }));
    try {
      const lines = await fetch(`${prefix}/lines?path=big.txt&rev=${headOid}&from=2&to=3`);
      assert.equal(lines.status, 200, `${route} GET lines of a too-large file`);
      const line = textOf(64).slice(0, -1);
      assert.deepEqual(
        await json(lines),
        { rev: headOid, path: "big.txt", from: 2, to: 3, lines: [line, line] },
        `${route} GET lines: the range, from a too-large file`,
      );
      const pastEnd = await json<{ from: number; to: number; lines: string[] }>(
        await fetch(`${prefix}/lines?path=big.txt&rev=${headOid}&from=900000&to=900001`),
      );
      assert.deepEqual(
        [pastEnd.from, pastEnd.to, pastEnd.lines],
        [900000, 899999, []],
        `${route} GET lines past the end of a too-large file`,
      );
    } finally {
      restore();
    }
    assert.ok(
      !launches.some(({ args }) => args.includes("show")),
      `${route} GET lines never shows a too-large file whole`,
    );
    const blobReads = launches.filter(
      ({ args }) => args.includes("cat-file") && args.includes("blob"),
    );
    assert.ok(blobReads.length > 0, `${route} GET lines streams the blob`);
    assert.ok(
      blobReads.slice(0, 1).every(({ killed }) => killed()),
      `${route} GET lines stops reading after the range`,
    );

    // A range whose own text passes the limit is refused; the same file's short line is not.
    const short = await fetch(`${prefix}/lines?path=wide.txt&rev=${headOid}&from=1&to=1`);
    assert.equal(short.status, 200);
    assert.deepEqual((await json<{ lines: string[] }>(short)).lines, ["short"]);
    const wide = await fetch(`${prefix}/lines?path=wide.txt&rev=${headOid}&from=1&to=2`);
    assert.equal(wide.status, 400, `${route} GET lines refuses a range too large to send`);
    assert.match((await json<{ error: string }>(wide)).error, /^lines 1–2 of .* are too large/);

    // Under the limit, the lines route answers as before, a `./` before the path included.
    const edgeLines = await fetch(`${prefix}/lines?path=edge.txt&rev=${headOid}&from=1&to=2`);
    assert.equal(edgeLines.status, 200);
    const edgeLine = textOf(64).slice(0, -1);
    assert.deepEqual((await json<{ lines: string[] }>(edgeLines)).lines, [edgeLine, edgeLine]);
    const dotted = await fetch(`${prefix}/lines?path=./edge.txt&rev=${headOid}&from=1&to=1`);
    assert.equal(dotted.status, 200);
    assert.deepEqual((await json<{ lines: string[] }>(dotted)).lines, [edgeLine]);

    const blameAll = await fetch(`${prefix}/blame?path=big.txt&rev=${headOid}&all=true`);
    assert.equal(blameAll.status, 400, `${route} blame all refuses a too-large file`);
    assert.match(
      (await json<{ error: string }>(blameAll)).error,
      new RegExp(`too large.*${OVER} bytes`),
    );
  }
});

/**
 * A repo whose `big.ts` (one byte past the limit) is a loose object cut
 * short after its header: `cat-file -s` still answers its size, but any
 * read of its content fails. So a path that answers without error never
 * read the content.
 */
const makeUnreadableBigRepo = (root: string): { dir: string; head: string; bigOid: string } => {
  const dir = join(root, "unreadable");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "s@s");
  git(dir, "config", "user.name", "smoke");
  writeFileSync(join(dir, "big.ts"), textOf(OVER));
  writeFileSync(join(dir, "small.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "edge.ts"), textOf(MAX_BLOB_VIEW_BYTES));
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "big");
  const bigOid = git(dir, "rev-parse", "HEAD:big.ts");
  const loose = join(dir, ".git", "objects", bigOid.slice(0, 2), bigOid.slice(2));
  chmodSync(loose, 0o600);
  truncateSync(loose, 2048);
  assert.equal(git(dir, "cat-file", "-s", bigOid), String(OVER));
  assert.throws(() => git(dir, "cat-file", "blob", bigOid));
  return { dir, head: git(dir, "rev-parse", "HEAD"), bigOid };
};

/** A highlighter that answers whatever `load` gives it, so a failed read rejects. */
const loadingService = () => ({
  highlight: async (_blob: string, _language: string, load: () => Promise<string | null>) => {
    const text = await load();
    return text === null ? null : text.split("\n");
  },
  // These answer null once `load` settles: only a failed read rejects.
  outline: async (_blob: string, _language: string, load: () => Promise<string | null>) => {
    await load();
    return null;
  },
  resolve: async (_blob: string, _language: string, load: () => Promise<string | null>) => {
    await load();
    return null;
  },
  flow: async (_blob: string, _language: string, load: () => Promise<string | null>) => {
    await load();
    return null;
  },
  formatting: async (
    _oldBlob: string,
    _newBlob: string,
    _language: string,
    runs: readonly LineRun[],
    loadOld: () => Promise<string | null>,
    loadNew: () => Promise<string | null>,
  ) => {
    const [oldText, newText] = await Promise.all([loadOld(), loadNew()]);
    return oldText === null || newText === null ? [] : [...runs];
  },
});

// Highlighting and the symbol paths built on it (outline, which definition
// peek and move detection read, and resolve/flow) size a blob before reading
// it: past the file view's limit they answer "not highlighted" (lines null)
// with the content never read. They used to read all of it through
// `git cat-file blob` first.
void test("highlighting and outlines size a blob past MAX_BLOB_VIEW_BYTES and never read it", async (t) => {
  const root = tmpDir(t, "purr-blob-limit-hl-");
  const { dir, head, bigOid } = makeUnreadableBigRepo(root);
  const sides = createHighlightSides(loadingService(), undefined, {
    scope: createDisposerScope(),
  });
  const big = { rev: head, path: "big.ts" };

  assert.deepEqual(await sides.highlight(dir, [big]), [
    { blob: bigOid, language: "typescript", lines: null },
  ]);
  assert.deepEqual(await sides.outline(dir, [big]), [null]);
  assert.equal(await sides.resolve(dir, big, 1, 0), null);
  assert.equal(await sides.flow(dir, big, { mode: "slice", line: 1, column: 0 }), null);
  const runs: LineRun[] = [{ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 1 }];
  assert.deepEqual(await sides.formatting(dir, { rev: head, path: "small.ts" }, big, runs), []);
  // Read together, the big one is still only sized and the other still read.
  const smallOid = git(dir, "rev-parse", `${head}:small.ts`);
  assert.deepEqual(
    await viewableBlobContents([bigOid, smallOid], dir),
    new Map([
      [bigOid, null],
      [smallOid, "export const a = 1;\n"],
    ]),
  );
  // A file exactly at the limit is still read, as the file view reads it.
  const [edge] = await sides.highlight(dir, [{ rev: head, path: "edge.ts" }]);
  assert.equal(edge?.lines?.join("\n").length, MAX_BLOB_VIEW_BYTES);
  // A file under the limit is still read and highlighted.
  const [small] = await sides.highlight(dir, [{ rev: head, path: "small.ts" }]);
  assert.deepEqual(small?.lines, ["export const a = 1;", ""]);
});

void test("blobs read together stop at 16 MB in all, leaving the rest to be read alone", async (t) => {
  const dir = tmpDir(t, "purr-blob-batch-");
  git(dir, "init", "-q");
  const oids = ["a", "b", "c", "d", "e"].map((name) => {
    writeFileSync(join(dir, name), name.repeat(4 * 1024 * 1024));
    return git(dir, "hash-object", "-w", name);
  });
  const contents = await viewableBlobContents(oids, dir);
  assert.deepEqual([...contents.keys()], oids.slice(0, 4));
});
