// Another pull request of a stack, as GitHub answers it: what is asked, and what is made of it.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { NO_CAPABILITIES, PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { githubChangeOperations } from "../src/providers/github/operations.ts";
import { RateLimitedError } from "../src/github.ts";
import { GitHubAbortError, GitHubTooLongError } from "../src/githubErrors.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";

const PULL = {
  title: "Retry",
  body: null,
  state: "open",
  merged: false,
  draft: false,
  user: { login: "mona" },
};

const file = (filename: string, changes = {}) => ({
  filename,
  status: "modified",
  additions: 1,
  deletions: 2,
  patch: "@@ -1 +1 @@\n-a\n+b",
  ...changes,
});

const opsOf = (t: TestContext, capabilities = PROVIDER_COLUMNS.github) => {
  const gh = fakeGitHub(t);
  return { gh, ops: githubChangeOperations(gh.github, { repo: "o/r", number: 1 }, capabilities) };
};

/** Of a question nobody stops. */
const going = new AbortController().signal;

const next = { link: '<https://elsewhere.example/x?page=9>; rel="next"' };

void test("its text and files are read, by purr's own page numbers, up to three pages", async (t) => {
  const { gh, ops } = opsOf(t);
  gh.respondAlways("repos/o/r/pulls/7", {
    status: 200,
    body: { ...PULL, body: "Because.", state: "closed", merged: true },
  });
  gh.respondAlways("repos/o/r/pulls/7/files", ({ query }) => ({
    status: 200,
    headers: next,
    body: [
      file(`p${query?.page ?? ""}.ts`),
      ...(query?.page === "2"
        ? [
            file("new.ts", { status: "renamed", previous_filename: "old.ts", patch: undefined }),
            file("mode.sh", { status: "changed" }),
          ]
        : []),
    ],
  }));
  const read = await ops.stackedChange(7, going);
  assert.deepEqual(
    { ...read, files: read.files.map(({ path, oldPath, status }) => [path, oldPath, status]) },
    {
      title: "Retry",
      author: "mona",
      state: "MERGED",
      isDraft: false,
      description: "Because.",
      hasMoreFiles: true,
      files: [
        ["p1.ts", "p1.ts", "modified"],
        ["p2.ts", "p2.ts", "modified"],
        ["new.ts", "old.ts", "renamed"],
        ["mode.sh", "mode.sh", "modified"],
        ["p3.ts", "p3.ts", "modified"],
      ],
    },
  );
  assert.equal(read.files[2]?.patch, null);
  assert.deepEqual(
    gh.requests().map(({ path, query }) => [path.replace(/^\//, ""), query?.page]),
    [
      ["repos/o/r/pulls/7", undefined],
      ["repos/o/r/pulls/7/files", "1"],
      ["repos/o/r/pulls/7/files", "2"],
      ["repos/o/r/pulls/7/files", "3"],
    ],
  );
});

void test("of very long diffs no more is kept than there is room for", async (t) => {
  const { gh, ops } = opsOf(t);
  gh.respondAlways("repos/o/r/pulls/7", { status: 200, body: { ...PULL, user: null } });
  const patch = "x".repeat(900_000);
  gh.respondAlways("repos/o/r/pulls/7/files", {
    status: 200,
    body: ["a", "b", "c"].map((name) => file(name, { patch })),
  });
  const { files, author, state, hasMoreFiles } = await ops.stackedChange(7, going);
  assert.deepEqual([author, state, hasMoreFiles], [null, "OPEN", false]);
  assert.deepEqual(
    files.map((one) => one.patch?.length ?? null),
    [900_000, 900_000, null],
  );
});

void test("nothing is asked without stacks, or for what is no number of a pull request", async (t) => {
  const without = opsOf(t, NO_CAPABILITIES);
  await assert.rejects(without.ops.stackedChange(7, going));
  const { gh, ops } = opsOf(t);
  for (const number of [0, -1, 1.5, Number.NaN])
    await assert.rejects(ops.stackedChange(number, going));
  assert.deepEqual([...without.gh.requests(), ...gh.requests()], []);
});

void test("an answer that is not what GitHub documents, and one it refuses, are failures", async (t) => {
  const { gh, ops } = opsOf(t);
  gh.respondWhen("repos/o/r/pulls/7", { status: 200, body: { message: "?" } });
  await assert.rejects(ops.stackedChange(7, going));
  gh.respondWhen("repos/o/r/pulls/7", { status: 404, body: { message: "Not Found" } });
  await assert.rejects(ops.stackedChange(7, going));
  gh.respondWhen("repos/o/r/pulls/7", {
    status: 403,
    headers: {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 600),
    },
    body: { message: "API rate limit exceeded" },
  });
  await assert.rejects(ops.stackedChange(7, going), RateLimitedError);
  const asked = gh.requests().length;
  // It is optional: while the limit holds it is not even asked.
  await assert.rejects(ops.stackedChange(7, going), RateLimitedError);
  assert.equal(gh.requests().length, asked);
});

void test("once it is stopped, nothing more is asked", async (t) => {
  for (const [at, asked] of [
    ["repos/o/r/pulls/7", 1],
    ["repos/o/r/pulls/7/files", 2],
  ] as const) {
    const { gh, ops } = opsOf(t);
    gh.respondAlways("repos/o/r/pulls/7", { status: 200, body: PULL });
    gh.respondAlways("repos/o/r/pulls/7/files", { status: 200, headers: next, body: [] });
    const answer = at.endsWith("/files") ? [] : PULL;
    const held = gh.respondWhenGated(at, { status: 200, headers: next, body: answer });
    const stop = new AbortController();
    const reading = ops.stackedChange(7, stop.signal);
    await held.reached();
    stop.abort();
    held.release();
    await assert.rejects(reading, GitHubAbortError);
    assert.equal(gh.requests().length, asked);
  }
});

void test("a page of files too long to read leaves what was read before it", async (t) => {
  const { gh } = opsOf(t);
  const pages: number[] = [];
  const github = {
    ...gh.github,
    pullSummary: async () => PULL,
    pullFilesPage: async (_repo: string, _number: number, page: number) => {
      pages.push(page);
      if (page === 2) throw new GitHubTooLongError();
      return { json: [file("a.ts")], hasNext: true };
    },
  };
  const ops = githubChangeOperations(github, { repo: "o/r", number: 1 }, PROVIDER_COLUMNS.github);
  const { files, hasMoreFiles } = await ops.stackedChange(7, going);
  assert.deepEqual([files.length, hasMoreFiles, pages], [1, true, [1, 2]]);
});
