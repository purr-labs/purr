import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  hotfix,
  loadPrs,
  parsePrNumbers,
  requireHotfixWorkflow,
  type Git,
} from "../scripts/hotfix.ts";
import { REPO, fakeGh, type Routes } from "./helpers/fakeGh.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("parsePrNumbers takes numbers separated by spaces or commas, and nothing else", () => {
  assert.deepEqual(parsePrNumbers(" 12 15,12\n,7 "), [12, 15, 7]);
  for (const input of ["", " , ", "12; rm -rf /", "0", "-1", "1e3", "12abc", "#12", "$(id)"]) {
    assert.throws(() => parsePrNumbers(input), /not pull request numbers|no pull request numbers/);
  }
  const many = Array.from({ length: 21 }, (_, i) => String(i + 1)).join(" ");
  assert.throws(() => parsePrNumbers(many), /at most 20/);
});

void test("the hotfix runs only in the Hotfix workflow on main", () => {
  const ci = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: REPO,
    GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/hotfix.yml@refs/heads/main`,
  };
  assert.equal(requireHotfixWorkflow(ci), REPO);
  for (const env of [
    {},
    { ...ci, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/hotfix.yml@refs/heads/topic` },
    { ...ci, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/ci.yml@refs/heads/main` },
  ]) {
    assert.throws(() => requireHotfixWorkflow(env), /only by the Hotfix workflow on main/);
  }
});

const sh = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  }).trim();

const commit = (dir: string, file: string, text: string, message: string): string => {
  writeFileSync(join(dir, file), text);
  sh(dir, "add", file);
  sh(dir, "commit", "-q", "-m", message);
  return sh(dir, "rev-parse", "HEAD");
};

/**
 * An origin with v0.3.0 and three squash commits on main after it (#11 #12
 * #13, merged in that order), and a fresh clone of it to run the hotfix in.
 */
const setup = (t: Parameters<typeof tmpDir>[0]) => {
  const root = tmpDir(t, "purr-hotfix-");
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  sh(root, "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "init", "-q", "-b", "main", seed);
  commit(seed, "a.txt", "1\n2\n3\n", "chore(main): release 0.3.0");
  sh(seed, "tag", "v0.3.0");
  const shas = {
    11: commit(seed, "b.txt", "b\n", "fix: one (#11)"),
    12: commit(seed, "a.txt", "one\n2\n3\n", "fix: two (#12)"),
    13: commit(seed, "c.txt", "c\n", "fix: three (#13)"),
  };
  sh(seed, "remote", "add", "origin", origin);
  sh(seed, "push", "-q", "origin", "main", "v0.3.0");

  const work = join(root, "work");
  sh(root, "clone", "-q", origin, work);
  const git: Git = (args) => Promise.resolve(sh(work, ...args));

  const merged = {
    11: "2026-12-01T10:00:00Z",
    12: "2026-12-01T11:00:00Z",
    13: "2026-12-01T12:00:00Z",
  };
  const routes: Routes = { [`repos/${REPO}/releases/latest`]: { tag_name: "v0.3.0" } };
  for (const n of [11, 12, 13] as const) {
    routes[`repos/${REPO}/pulls/${n}`] = {
      number: n,
      merged_at: merged[n],
      base: { ref: "main" },
      merge_commit_sha: shas[n],
    };
    routes[`repos/${REPO}/commits/${shas[n]}`] = { parents: [{ sha: "p" }] };
    routes[`repos/${REPO}/compare/${shas[n]}...main`] = { status: "ahead" };
  }
  /** Commit subjects on origin's release/v0.3 after the tag, oldest first. */
  const line = (): string[] =>
    sh(origin, "log", "--reverse", "--format=%s", "v0.3.0..release/v0.3")
      .split("\n")
      .filter(Boolean);
  return { origin, seed, work, git, shas, routes, line };
};

void test("hotfix makes release/vX.Y from the latest release and picks in merge order, with -x", async (t) => {
  const s = setup(t);
  const { gh, calls } = fakeGh(s.routes);
  // Asked for in the other order: they are picked in the order they merged.
  const result = await hotfix({ gh, git: s.git, repo: REPO, numbers: [12, 11] });
  assert.deepEqual(result, { branch: "release/v0.3", picked: [11, 12], skipped: [] });
  assert.deepEqual(s.line(), ["fix: one (#11)", "fix: two (#12)"]);
  assert.match(
    sh(s.origin, "log", "-1", "--format=%B", "release/v0.3"),
    new RegExp(`\\(cherry picked from commit ${s.shas[12]}\\)`),
  );
  assert.ok(
    calls.some(
      (c) => c.join(" ") === `workflow run release-please.yml --repo ${REPO} --ref release/v0.3`,
    ),
    "starts the Release workflow on the line",
  );
});

void test("hotfix skips pull requests already on the line, by -x trailer or by patch", async (t) => {
  const s = setup(t);
  await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [11] });
  // #13 picked onto the line by hand, without -x.
  sh(s.seed, "fetch", "-q", "origin");
  sh(s.seed, "checkout", "-q", "-b", "line", "origin/release/v0.3");
  sh(s.seed, "cherry-pick", s.shas[13]);
  sh(s.seed, "push", "-q", "origin", "line:release/v0.3");
  sh(s.work, "fetch", "-q", "origin");
  const before = s.line();

  const { gh, calls } = fakeGh(s.routes);
  const result = await hotfix({ gh, git: s.git, repo: REPO, numbers: [11, 13] });
  assert.deepEqual(result, { branch: "release/v0.3", picked: [], skipped: [11, 13] });
  assert.deepEqual(s.line(), before, "nothing new on the line");
  assert.ok(!calls.some((c) => c.includes("POST")), "no comments");
});

void test("hotfix stops on a conflict: earlier picks are pushed, that PR and later ones are not, and the PR gets a comment", async (t) => {
  const s = setup(t);
  // The line already changed a.txt's first line, which #12 also changes.
  sh(s.seed, "checkout", "-q", "-b", "line", "v0.3.0");
  commit(s.seed, "a.txt", "uno\n2\n3\n", "fix: adapted on the line");
  sh(s.seed, "push", "-q", "origin", "line:release/v0.3");
  sh(s.work, "fetch", "-q", "origin");

  const { gh, calls } = fakeGh(s.routes);
  await assert.rejects(
    () => hotfix({ gh, git: s.git, repo: REPO, numbers: [11, 12, 13], runUrl: "https://run" }),
    /#12 conflicts with release\/v0\.3 \(a\.txt\); nothing from it or later pull requests was pushed/,
  );
  assert.deepEqual(s.line(), ["fix: adapted on the line", "fix: one (#11)"]);
  const comments = calls.filter((c) => c.includes("POST"));
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.[3], `repos/${REPO}/issues/12/comments`);
  const body = comments[0]?.at(-1) ?? "";
  assert.match(body, /- `a\.txt`/);
  assert.match(body, /open a pull request against `release\/v0\.3`/);
  assert.match(body, /Run: https:\/\/run/);
  assert.equal(sh(s.work, "status", "--porcelain"), "", "the cherry-pick was aborted");
});

void test("hotfix refuses a line that does not contain the latest release, and having no release", async (t) => {
  const s = setup(t);
  sh(s.seed, "checkout", "-q", "--orphan", "stray");
  commit(s.seed, "z.txt", "z\n", "unrelated");
  sh(s.seed, "push", "-q", "origin", "stray:release/v0.3");
  sh(s.work, "fetch", "-q", "origin");
  const { gh, calls } = fakeGh(s.routes);
  await assert.rejects(
    () => hotfix({ gh, git: s.git, repo: REPO, numbers: [11] }),
    /release\/v0\.3 exists but does not contain the latest published release v0\.3\.0/,
  );
  assert.ok(!calls.some((c) => c[0] === "workflow" || c.includes("POST")));

  const none = { ...s.routes };
  delete none[`repos/${REPO}/releases/latest`];
  await assert.rejects(
    () => hotfix({ gh: fakeGh(none).gh, git: s.git, repo: REPO, numbers: [11] }),
    /no published release to hotfix/,
  );
});

void test("loadPrs refuses pull requests that are not one merged commit on main", async (t) => {
  const s = setup(t);
  const sha = s.shas[11];
  const cases: Array<[string, Routes, RegExp]> = [
    [
      "not merged",
      { [`repos/${REPO}/pulls/11`]: { number: 11, merged_at: null } },
      /#11 is not merged/,
    ],
    [
      "merged elsewhere",
      {
        [`repos/${REPO}/pulls/11`]: {
          merged_at: "x",
          base: { ref: "release/v0.3" },
          merge_commit_sha: sha,
        },
      },
      /#11 was merged into release\/v0\.3, not main/,
    ],
    [
      "a merge commit",
      { [`repos/${REPO}/commits/${sha}`]: { parents: [{}, {}] } },
      /#11 was not squash-merged: its commit [0-9a-f]+ has 2 parents/,
    ],
    [
      "not on main",
      { [`repos/${REPO}/compare/${sha}...main`]: { status: "diverged" } },
      /is not on main \(diverged\)/,
    ],
  ];
  for (const [name, over, error] of cases) {
    await assert.rejects(
      () => loadPrs(fakeGh({ ...s.routes, ...over }).gh, REPO, [11]),
      error,
      name,
    );
  }
  await assert.rejects(() => loadPrs(fakeGh(s.routes).gh, REPO, [99]), /Not Found/);
});

void test("hotfix skips a pull request picked with -x and adapted, by its trailer", async (t) => {
  const s = setup(t);
  // #12 picked by hand with -x, then changed, so its patch differs from main's.
  sh(s.seed, "checkout", "-q", "-b", "line", "v0.3.0");
  writeFileSync(join(s.seed, "a.txt"), "one, adapted\n2\n3\n");
  sh(s.seed, "add", "a.txt");
  sh(s.seed, "commit", "-q", "-m", `fix: two (#12)\n\n(cherry picked from commit ${s.shas[12]})`);
  sh(s.seed, "push", "-q", "origin", "line:release/v0.3");
  sh(s.work, "fetch", "-q", "origin");

  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [12] });
  assert.deepEqual(result, { branch: "release/v0.3", picked: [], skipped: [12] });
});
