import { test } from "node:test";
import assert from "node:assert/strict";

import {
  RELEASE_BRANCH,
  attachToDraft,
  publishDraft,
  resolveRelease,
  trustedUpdaterPubkey,
  type Gh,
} from "../scripts/releaseGitHub.ts";

const REPO = "purr-labs/purr";
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const b64 = (value: unknown): string =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64");

type Routes = Record<string, unknown>;

/** A healthy unfinished v0.3.0 release; tests override single routes. */
const releaseRoutes = (over: Routes = {}): Routes => ({
  [`repos/${REPO}/releases?per_page=100`]: [
    { id: 7, tag_name: "v0.2.9", draft: false, target_commitish: OTHER, assets: [] },
    {
      id: 9,
      tag_name: "v0.3.0",
      draft: true,
      target_commitish: SHA,
      assets: [{ name: "purr-0.3.0-linux-x64.AppImage", size: 3 }],
    },
  ],
  [`repos/${REPO}/pulls?state=closed&base=main&head=purr-labs:${RELEASE_BRANCH}&per_page=100`]: [
    {
      number: 41,
      title: "chore(main): release 0.2.9",
      merged_at: "x",
      merge_commit_sha: OTHER,
      user: { login: "github-actions[bot]" },
    },
    {
      number: 52,
      title: "chore(main): release 0.3.0",
      merged_at: "x",
      merge_commit_sha: SHA,
      user: { login: "github-actions[bot]" },
    },
  ],
  [`repos/${REPO}/git/ref/tags/v0.3.0`]: { object: { type: "commit", sha: SHA } },
  [`repos/${REPO}/compare/${SHA}...main`]: { status: "ahead" },
  [`repos/${REPO}/contents/package.json?ref=${SHA}`]: { content: b64({ version: "0.3.0" }) },
  [`repos/${REPO}/releases/9`]: { id: 9, tag_name: "v0.3.0", draft: true },
  ...over,
});

const fakeGh = (routes: Routes, calls: string[][] = []): Gh => {
  return (args) => {
    calls.push([...args]);
    if (args[0] !== "api" || args.length !== 2) return Promise.resolve("");
    const path = args[1] ?? "";
    if (!(path in routes)) return Promise.reject(new Error(`gh: Not Found (HTTP 404) ${path}`));
    return Promise.resolve(JSON.stringify(routes[path]));
  };
};

void test("resolveRelease names the draft, merge commit and tag of a merged release pull request", async () => {
  assert.deepEqual(await resolveRelease(fakeGh(releaseRoutes()), REPO, { head: SHA }), {
    tag: "v0.3.0",
    version: "0.3.0",
    sha: SHA,
    releaseId: 9,
    assets: [{ name: "purr-0.3.0-linux-x64.AppImage", size: 3 }],
  });
  // An annotated tag is peeled to its commit.
  const annotated = releaseRoutes({
    [`repos/${REPO}/git/ref/tags/v0.3.0`]: { object: { type: "tag", sha: "c".repeat(40) } },
    [`repos/${REPO}/git/tags/${"c".repeat(40)}`]: { object: { type: "commit", sha: SHA } },
  });
  assert.equal((await resolveRelease(fakeGh(annotated), REPO))?.sha, SHA);
});

void test("resolveRelease finds nothing to do without a draft release, so a published release is final", async () => {
  const published = releaseRoutes({
    [`repos/${REPO}/releases?per_page=100`]: [
      { id: 9, tag_name: "v0.3.0", draft: false, target_commitish: SHA, assets: [] },
    ],
  });
  assert.equal(await resolveRelease(fakeGh(published), REPO), null);
  assert.equal(await resolveRelease(fakeGh(releaseRoutes()), REPO, { version: "0.3.1" }), null);
});

void test("resolveRelease refuses a release whose parts disagree", async () => {
  const cases: Array<[string, Routes, { head?: string }, RegExp]> = [
    [
      "a tag that already pointed at another commit",
      { [`repos/${REPO}/git/ref/tags/v0.3.0`]: { object: { type: "commit", sha: OTHER } } },
      {},
      /tag v0\.3\.0 is on b+, but release pull request #52 merged as a+/,
    ],
    [
      "a draft that targets another commit",
      {
        [`repos/${REPO}/releases?per_page=100`]: [
          { id: 9, tag_name: "v0.3.0", draft: true, target_commitish: OTHER, assets: [] },
        ],
      },
      {},
      /draft release v0\.3\.0 targets b+, not a+/,
    ],
    [
      "a release pull request not opened by release-please",
      {
        [`repos/${REPO}/pulls?state=closed&base=main&head=purr-labs:${RELEASE_BRANCH}&per_page=100`]:
          [
            {
              number: 52,
              title: "chore(main): release 0.3.0",
              merged_at: "x",
              merge_commit_sha: SHA,
              user: { login: "someone" },
            },
          ],
      },
      {},
      /opened by someone/,
    ],
    [
      "no merged release pull request for the version",
      {
        [`repos/${REPO}/pulls?state=closed&base=main&head=purr-labs:${RELEASE_BRANCH}&per_page=100`]:
          [],
      },
      {},
      /expected one merged release pull request titled "chore\(main\): release 0\.3\.0", found 0/,
    ],
    [
      "a merge commit that is not on main",
      { [`repos/${REPO}/compare/${SHA}...main`]: { status: "diverged" } },
      {},
      /is not on main \(diverged\)/,
    ],
    [
      "a commit whose package.json has another version",
      {
        [`repos/${REPO}/contents/package.json?ref=${SHA}`]: { content: b64({ version: "0.2.9" }) },
      },
      {},
      /package\.json at a+ says 0\.2\.9, not 0\.3\.0/,
    ],
    [
      "a checkout of another commit",
      {},
      { head: OTHER },
      /the checkout is b+, but release v0\.3\.0 is a+/,
    ],
    [
      "two draft releases",
      {
        [`repos/${REPO}/releases?per_page=100`]: [
          { id: 9, tag_name: "v0.3.0", draft: true, target_commitish: SHA, assets: [] },
          { id: 10, tag_name: "v0.3.1", draft: true, target_commitish: OTHER, assets: [] },
        ],
      },
      {},
      /several draft releases \(v0\.3\.0, v0\.3\.1\)/,
    ],
  ];
  for (const [name, over, expect, error] of cases) {
    await assert.rejects(
      () => resolveRelease(fakeGh(releaseRoutes(over)), REPO, expect),
      error,
      name,
    );
  }
});

void test("attaching to or publishing a release that is no longer a draft is refused", async () => {
  const release = (await resolveRelease(fakeGh(releaseRoutes()), REPO))!;
  const published = releaseRoutes({
    [`repos/${REPO}/releases/9`]: { id: 9, tag_name: "v0.3.0", draft: false },
  });
  const calls: string[][] = [];
  await assert.rejects(
    () => attachToDraft(fakeGh(published, calls), REPO, release, ["a"]),
    /no longer a draft; a published release is final/,
  );
  await assert.rejects(
    () => publishDraft(fakeGh(published, calls), REPO, release),
    /no longer a draft/,
  );
  assert.ok(
    calls.every((c) => c[0] === "api" && c.length === 2),
    "only reads were made",
  );

  const ok: string[][] = [];
  await attachToDraft(fakeGh(releaseRoutes(), ok), REPO, release, ["dist/a"]);
  await publishDraft(fakeGh(releaseRoutes(), ok), REPO, release);
  assert.deepEqual(
    ok.filter((c) => c.length > 2),
    [
      ["release", "upload", "v0.3.0", "dist/a", "--clobber", "--repo", REPO],
      [
        "api",
        "--method",
        "PATCH",
        `repos/${REPO}/releases/9`,
        "-F",
        "draft=false",
        "-f",
        "make_latest=true",
      ],
    ],
  );
});

void test("the trusted updater key is the latest published release's, or the release commit's before any", async () => {
  const conf = (pubkey: string): unknown => ({
    content: b64({ plugins: { updater: { pubkey } } }),
  });
  const withLatest = fakeGh({
    [`repos/${REPO}/releases/latest`]: { tag_name: "v0.2.9" },
    [`repos/${REPO}/contents/desktop/tauri.conf.json?ref=v0.2.9`]: conf("OLD"),
    [`repos/${REPO}/contents/desktop/tauri.conf.json?ref=${SHA}`]: conf("NEW"),
  });
  assert.deepEqual(await trustedUpdaterPubkey(withLatest, REPO, SHA), {
    pubkey: "OLD",
    from: "v0.2.9",
  });
  const first = fakeGh({
    [`repos/${REPO}/contents/desktop/tauri.conf.json?ref=${SHA}`]: conf("NEW"),
  });
  assert.deepEqual(await trustedUpdaterPubkey(first, REPO, SHA), { pubkey: "NEW", from: SHA });
});
