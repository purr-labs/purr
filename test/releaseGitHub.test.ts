import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  BOOTSTRAP_RELEASE,
  attachToDraft,
  checkDraft,
  downloadFromDraft,
  publishDraft,
  resolveRelease,
  trustedUpdaterPubkey,
} from "../scripts/releaseGitHub.ts";
import {
  DRAFT,
  OTHER,
  PULLS_PATH,
  PULL_LIST,
  pullsPath,
  RELEASE,
  RELEASES_PATH,
  RELEASE_LIST,
  REPO,
  SHA,
  b64json,
  digestOf,
  fakeGh,
  releaseRoutes,
  type Routes,
} from "./helpers/fakeGh.ts";
import { tmpDir } from "./helpers/tmp.ts";

const RELEASES = RELEASES_PATH;
const PULLS = PULLS_PATH;

const conf = (pubkey: string): unknown => ({
  content: b64json({ plugins: { updater: { pubkey } } }),
});

const isWrite = (call: readonly string[]): boolean =>
  call.includes("POST") || call.includes("DELETE") || call.includes("PATCH");

const withAsset = (asset: Record<string, unknown>): Routes =>
  releaseRoutes({ [`repos/${REPO}/releases/9`]: { ...DRAFT, assets: [asset] } });

void test("resolveRelease names the draft, merge commit and tag of a merged release pull request, across every page", async () => {
  const routes = releaseRoutes();
  // The draft and its pull request are both on a second page.
  const pages = {
    [RELEASES]: [[{ id: 1, tag_name: "v0.1.0", draft: false }], RELEASE_LIST],
    [PULLS]: [[], PULL_LIST],
  };
  assert.deepEqual(await resolveRelease(fakeGh(routes, { pages }).gh, REPO), {
    release: RELEASE,
    assets: [],
  });

  // An annotated tag is peeled to its commit.
  const annotated = releaseRoutes({
    [`repos/${REPO}/git/ref/tags/v0.3.0`]: { object: { type: "tag", sha: "c".repeat(40) } },
    [`repos/${REPO}/git/tags/${"c".repeat(40)}`]: { object: { type: "commit", sha: SHA } },
  });
  assert.equal((await resolveRelease(fakeGh(annotated).gh, REPO))?.release.sha, SHA);
});

void test("resolveRelease finds nothing to do without a draft release, so a published release is final", async () => {
  const published = releaseRoutes({
    [RELEASES]: [{ id: 9, tag_name: "v0.3.0", draft: false, target_commitish: SHA }],
  });
  assert.equal(await resolveRelease(fakeGh(published).gh, REPO), null);
});

void test("resolveRelease refuses a release whose parts disagree", async () => {
  const cases: Array<[string, Routes, RegExp]> = [
    [
      "a tag that already pointed at another commit",
      { [`repos/${REPO}/git/ref/tags/v0.3.0`]: { object: { type: "commit", sha: OTHER } } },
      /tag v0\.3\.0 is on b+, not on release commit a+/,
    ],
    [
      "a draft that targets another commit",
      {
        [`repos/${REPO}/releases/9`]: {
          id: 9,
          tag_name: "v0.3.0",
          draft: true,
          target_commitish: OTHER,
        },
      },
      /now targets b+, not a+/,
    ],
    [
      "a release pull request not opened by release-please",
      {
        [PULLS]: [
          {
            number: 52,
            title: "chore(main): release 0.3.0",
            merged_at: "x",
            merge_commit_sha: SHA,
            user: { login: "someone" },
          },
        ],
      },
      /opened by someone/,
    ],
    [
      "no merged release pull request for the version",
      { [PULLS]: [] },
      /expected one merged release pull request for 0\.3\.0 \(into main or release\/v0\.3\), found 0/,
    ],
    [
      "a merge commit that is not on main",
      { [`repos/${REPO}/compare/${SHA}...main`]: { status: "diverged" } },
      /is not on main \(diverged\)/,
    ],
    [
      "a commit whose package.json has another version",
      {
        [`repos/${REPO}/contents/package.json?ref=${SHA}`]: {
          content: b64json({ version: "0.2.9" }),
        },
      },
      /package\.json at a+ says 0\.2\.9, not 0\.3\.0/,
    ],
    [
      "two draft releases",
      {
        [RELEASES]: [
          { id: 9, tag_name: "v0.3.0", draft: true },
          { id: 10, tag_name: "v0.3.1", draft: true },
        ],
      },
      /several draft releases \(v0\.3\.0, v0\.3\.1\)/,
    ],
  ];
  for (const [name, over, error] of cases) {
    await assert.rejects(() => resolveRelease(fakeGh(releaseRoutes(over)).gh, REPO), error, name);
  }
});

void test("checkDraft refuses a release that is gone, published, retagged, retargeted, or whose tag moved", async () => {
  const draft = DRAFT;
  const cases: Array<[string, Routes, RegExp]> = [
    [
      "deleted",
      { [`repos/${REPO}/releases/9`]: undefined },
      /release 9 \(v0\.3\.0\) no longer exists/,
    ],
    [
      "published",
      { [`repos/${REPO}/releases/9`]: { ...draft, draft: false } },
      /no longer a draft/,
    ],
    [
      "retagged",
      { [`repos/${REPO}/releases/9`]: { ...draft, tag_name: "v0.3.1" } },
      /now tagged v0\.3\.1/,
    ],
    [
      "retargeted",
      { [`repos/${REPO}/releases/9`]: { ...draft, target_commitish: OTHER } },
      /now targets/,
    ],
    [
      "tag moved",
      { [`repos/${REPO}/git/ref/tags/v0.3.0`]: { object: { type: "commit", sha: OTHER } } },
      /tag v0\.3\.0 is on b+/,
    ],
  ];
  for (const [name, over, error] of cases) {
    const routes = releaseRoutes(over);
    for (const [path, value] of Object.entries(over)) if (value === undefined) delete routes[path];
    await assert.rejects(() => checkDraft(fakeGh(routes).gh, REPO, RELEASE), error, name);
  }
  // A version that does not match the tag is refused even if GitHub agrees.
  await assert.rejects(
    () => checkDraft(fakeGh(releaseRoutes()).gh, REPO, { ...RELEASE, version: "0.3.1" }),
    /now tagged v0\.3\.0/,
  );
});

void test("attaching to or publishing a release that is no longer a draft only reads", async (t) => {
  const dir = tmpDir(t, "purr-attach-published-");
  writeFileSync(join(dir, "a"), "a");
  const draft = DRAFT;
  const { gh, calls } = fakeGh(
    releaseRoutes({ [`repos/${REPO}/releases/9`]: { ...draft, draft: false } }),
  );
  await assert.rejects(() => attachToDraft(gh, REPO, RELEASE, dir, ["a"]), /no longer a draft/);
  await assert.rejects(() => publishDraft(gh, REPO, RELEASE), /no longer a draft/);
  assert.ok(
    calls.every((c) => c[0] === "api" && c.length === 2),
    "only reads were made",
  );
});

void test("attachToDraft uploads only what is missing, never replaces, and requires every file attached", async (t) => {
  const dir = tmpDir(t, "purr-attach-");
  writeFileSync(join(dir, "a"), "a bytes");
  writeFileSync(join(dir, "b"), "b bytes");
  // `a` is attached with the same bytes: only `b` is uploaded, to release 9
  // by id (never by tag, which could name another release by then).
  const same = fakeGh(withAsset({ name: "a", size: 7, digest: digestOf("a bytes") }));
  await attachToDraft(same.gh, REPO, RELEASE, dir, ["a", "b"]);
  assert.deepEqual(same.calls.filter(isWrite), [
    [
      "api",
      "--method",
      "POST",
      "-H",
      "Content-Type: application/octet-stream",
      "--input",
      join(dir, "b"),
      `https://uploads.github.com/repos/${REPO}/releases/9/assets?name=b`,
    ],
  ]);

  // `a` is attached with other bytes: an error, and nothing is uploaded.
  const other = fakeGh(withAsset({ name: "a", size: 7, digest: digestOf("A BYTES") }));
  await assert.rejects(
    () => attachToDraft(other.gh, REPO, RELEASE, dir, ["a", "b"]),
    /already has a with other bytes .*never replaced/,
  );
  assert.deepEqual(other.calls.filter(isWrite), []);

  // An upload that did not land leaves the release incomplete: an error.
  const lost = fakeGh(releaseRoutes(), { loseUploads: new Set(["b"]) });
  await assert.rejects(
    () => attachToDraft(lost.gh, REPO, RELEASE, dir, ["a", "b"]),
    /v0\.3\.0 is missing or has other bytes for b/,
  );
});

void test("downloadFromDraft takes the draft's copies of the files it has", async (t) => {
  const dir = tmpDir(t, "purr-download-");
  writeFileSync(join(dir, "a"), "local build");
  const routes = releaseRoutes({
    [`repos/${REPO}/releases/9`]: {
      id: 9,
      tag_name: "v0.3.0",
      draft: true,
      target_commitish: SHA,
      assets: [{ name: "a", size: 5, digest: digestOf("draft") }],
    },
  });
  const { gh } = fakeGh(routes, { assetBytes: new Map([["a", "draft"]]) });
  assert.deepEqual(await downloadFromDraft(gh, REPO, RELEASE, dir, ["a", "b"]), ["a"]);
  assert.equal(readFileSync(join(dir, "a"), "utf8"), "draft");
});

void test("the trusted updater key is pinned to the previous release's merge commit, or the bootstrap commit", async () => {
  const routes = releaseRoutes({
    [RELEASES]: [
      { id: 6, tag_name: "v0.2.8", draft: false, prerelease: false },
      ...RELEASE_LIST,
      // Neither a prerelease nor a draft is the latest release.
      { id: 10, tag_name: "v0.4.0", draft: false, prerelease: true },
    ],
    [`repos/${REPO}/contents/desktop/tauri.conf.json?ref=${OTHER}`]: conf("PREVIOUS"),
    [`repos/${REPO}/contents/desktop/tauri.conf.json?ref=v0.2.9`]: conf("MOVED TAG"),
    [`repos/${REPO}/contents/desktop/tauri.conf.json?ref=${SHA}`]: conf("CANDIDATE"),
  });
  assert.deepEqual(await trustedUpdaterPubkey(fakeGh(routes).gh, REPO), {
    pubkey: "PREVIOUS",
    from: `v0.2.9 (${OTHER})`,
  });

  // No GitHub Release yet: the bootstrap commit's key, never the candidate's.
  const first: Routes = { ...routes, [RELEASES]: [RELEASE_LIST[1]] };
  first[`repos/${REPO}/contents/desktop/tauri.conf.json?ref=${BOOTSTRAP_RELEASE.sha}`] =
    conf("BOOTSTRAP");
  assert.deepEqual(await trustedUpdaterPubkey(fakeGh(first).gh, REPO), {
    pubkey: "BOOTSTRAP",
    from: `v0.2.1 (${BOOTSTRAP_RELEASE.sha})`,
  });
});

void test("a draft tagged other than v plus a release version is not an unfinished release", async () => {
  for (const tag of ["0.3.0", "x0.3.0", "v0.3.0-rc.1", "v03.0.0", "v0.3"]) {
    const draft = releaseRoutes({ [RELEASES]: [{ ...RELEASE_LIST[1], tag_name: tag }] });
    assert.equal(await resolveRelease(fakeGh(draft).gh, REPO), null, tag);
  }
});

/** A hotfix: draft v0.3.1 from the release line, after v0.3.0 was published from main. */
const hotfixRoutes = (over: Routes = {}): Routes =>
  releaseRoutes({
    [RELEASES]: [
      { id: 7, tag_name: "v0.3.0", draft: false, target_commitish: OTHER, assets: [] },
      { id: 9, tag_name: "v0.3.1", draft: true, target_commitish: SHA, assets: [] },
    ],
    [PULLS]: [PULL_LIST[1]],
    [pullsPath("release/v0.3")]: [
      {
        number: 60,
        title: "chore(release/v0.3): release 0.3.1",
        merged_at: "x",
        merge_commit_sha: SHA,
        user: { login: "github-actions[bot]" },
      },
    ],
    [`repos/${REPO}/git/ref/tags/v0.3.1`]: { object: { type: "commit", sha: SHA } },
    [`repos/${REPO}/compare/${SHA}...release/v0.3`]: { status: "identical" },
    [`repos/${REPO}/contents/package.json?ref=${SHA}`]: { content: b64json({ version: "0.3.1" }) },
    [`repos/${REPO}/releases/9`]: { ...DRAFT, tag_name: "v0.3.1" },
    ...over,
  });

void test("resolveRelease accepts a hotfix release merged into its release line", async () => {
  const expected = {
    release: { releaseId: 9, tag: "v0.3.1", version: "0.3.1", sha: SHA },
    assets: [],
  };
  assert.deepEqual(await resolveRelease(fakeGh(hotfixRoutes()).gh, REPO), expected);
  // A prerelease is not published: a newer one does not hold the hotfix back.
  const prerelease = hotfixRoutes({
    [RELEASES]: [
      { id: 7, tag_name: "v0.3.0", draft: false, prerelease: false },
      { id: 8, tag_name: "v0.4.0", draft: false, prerelease: true },
      { id: 9, tag_name: "v0.3.1", draft: true, prerelease: false },
    ],
  });
  assert.deepEqual(await resolveRelease(fakeGh(prerelease).gh, REPO), expected);
});

/** The hotfix routes with the draft and its release pull request at `version` on `line`. */
const hotfixAt = (version: string, line: string): Routes =>
  hotfixRoutes({
    [RELEASES]: [
      { id: 7, tag_name: "v0.3.0", draft: false },
      { id: 9, tag_name: `v${version}`, draft: true },
    ],
    [pullsPath(line)]: [
      {
        number: 60,
        title: `chore(${line}): release ${version}`,
        merged_at: "x",
        merge_commit_sha: SHA,
        user: { login: "github-actions[bot]" },
      },
    ],
  });

void test("resolveRelease refuses a hotfix that is not the next patch of its line", async () => {
  // A picked commit's `Release-As: 0.3.3` footer skipped versions.
  await assert.rejects(
    () => resolveRelease(fakeGh(hotfixAt("0.3.3", "release/v0.3")).gh, REPO),
    /v0\.3\.3 from release\/v0\.3 is not the next patch of that line \(v0\.3\.1\)/,
  );
  await assert.rejects(
    () =>
      resolveRelease(
        fakeGh({ ...hotfixAt("0.4.1", "release/v0.4"), [pullsPath("main")]: [] }).gh,
        REPO,
      ),
    /v0\.4\.1 from release\/v0\.4 is not the next patch of that line \(nothing published on it\)/,
  );
});

void test("resolveRelease refuses a hotfix that is off its line, doubled, or not newer than the latest release", async () => {
  const cases: Array<[string, Routes, RegExp]> = [
    [
      "a merge commit that is not on the release line",
      { [`repos/${REPO}/compare/${SHA}...release/v0.3`]: { status: "diverged" } },
      /is not on release\/v0\.3 \(diverged\)/,
    ],
    [
      "a release pull request for the version into both main and the line",
      {
        [PULLS]: [
          {
            number: 61,
            title: "chore(main): release 0.3.1",
            merged_at: "x",
            merge_commit_sha: SHA,
            user: { login: "github-actions[bot]" },
          },
        ],
      },
      /found 2/,
    ],
    [
      "a release pull request into the line with main's title",
      {
        [pullsPath("release/v0.3")]: [
          {
            number: 60,
            title: "chore(main): release 0.3.1",
            merged_at: "x",
            merge_commit_sha: SHA,
            user: { login: "github-actions[bot]" },
          },
        ],
      },
      /found 0/,
    ],
    [
      "a newer release published from main meanwhile",
      {
        [RELEASES]: [
          { id: 7, tag_name: "v0.3.0", draft: false },
          { id: 8, tag_name: "v0.4.0", draft: false },
          { id: 9, tag_name: "v0.3.1", draft: true },
        ],
      },
      /v0\.3\.1 is not newer than the latest published release v0\.4\.0/,
    ],
    [
      "the same version already published",
      {
        [RELEASES]: [
          { id: 8, tag_name: "v0.3.1", draft: false },
          { id: 9, tag_name: "v0.3.1", draft: true },
        ],
      },
      /v0\.3\.1 is not newer than the latest published release v0\.3\.1/,
    ],
  ];
  for (const [name, over, error] of cases) {
    await assert.rejects(() => resolveRelease(fakeGh(hotfixRoutes(over)).gh, REPO), error, name);
  }
});

void test("a published release tagged other than vX.Y.Z stops resolve and the trusted key", async () => {
  const bad = { id: 8, tag_name: "0.3.1", draft: false, prerelease: false };
  const error =
    /published release 8 is tagged "0\.3\.1", not vX\.Y\.Z, so the latest release cannot be told/;
  const routes = releaseRoutes({ [RELEASES]: [...RELEASE_LIST, bad] });
  await assert.rejects(() => resolveRelease(fakeGh(routes).gh, REPO), error);
  // Not the bootstrap key (or an older release's): the run stops.
  const first: Routes = { ...routes, [RELEASES]: [bad] };
  await assert.rejects(() => trustedUpdaterPubkey(fakeGh(first).gh, REPO), error);
  for (const tag of ["v01.2.3", "v0.3.1-rc.1", "v1.2.3-..", "v0.3", "x0.3.1", ""]) {
    const odd: Routes = { ...routes, [RELEASES]: [{ ...bad, tag_name: tag }] };
    await assert.rejects(() => trustedUpdaterPubkey(fakeGh(odd).gh, REPO), /is tagged/, tag);
  }
  // A prerelease or a draft with such a tag is not published, so it is ignored.
  const ignored: Routes = {
    ...routes,
    [RELEASES]: [...RELEASE_LIST, { ...bad, prerelease: true }, { ...bad, id: 11, draft: true }],
  };
  assert.equal((await resolveRelease(fakeGh(ignored).gh, REPO))?.release.version, "0.3.0");
});
