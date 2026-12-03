import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  hotfix,
  loadPrs,
  parsePrNumbers,
  pickMarkers,
  requireHotfixWorkflow,
  type Git,
} from "../scripts/hotfix.ts";
import { RELEASES_PATH, REPO, fakeGh, type Routes } from "./helpers/fakeGh.ts";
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

/** The numbers of `skipped`. */
const numbers = (skipped: ReadonlyArray<{ number: number }>): number[] =>
  skipped.map((x) => x.number);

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
 * An origin with #10 then v0.3.0 on main, three squash commits after it (#11
 * #12 #13, in that order), and a fresh clone of it to run the hotfix in.
 */
const setup = (t: Parameters<typeof tmpDir>[0]) => {
  const root = tmpDir(t, "purr-hotfix-");
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  sh(root, "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "init", "-q", "-b", "main", seed);
  commit(seed, "README", "purr\n", "chore: start");
  const before = commit(seed, "z.txt", "z\n", "fix: zero (#10)");
  commit(seed, "a.txt", "1\n2\n3\n", "chore(main): release 0.3.0");
  sh(seed, "tag", "v0.3.0");
  const shas = {
    10: before,
    11: commit(seed, "b.txt", "b\n", "fix: one (#11)"),
    12: commit(seed, "a.txt", "one\n2\n3\n", "fix: two (#12)"),
    13: commit(seed, "c.txt", "c\n", "fix: three (#13)"),
  };
  sh(seed, "remote", "add", "origin", origin);
  sh(seed, "push", "-q", "origin", "main", "v0.3.0");

  const work = join(root, "work");
  sh(root, "clone", "-q", origin, work);
  const git: Git = (args) => Promise.resolve(sh(work, ...args));

  const routes: Routes = {
    [RELEASES_PATH]: [{ id: 1, tag_name: "v0.3.0", draft: false, prerelease: false }],
  };
  /** Pull request `n`, squash-merged into main as `sha`. */
  const pr = (n: number, sha: string): void => {
    const parent = sh(seed, "rev-parse", `${sha}^`);
    routes[`repos/${REPO}/pulls/${n}`] = {
      number: n,
      merged_at: "2026-12-01T10:00:00Z",
      base: { ref: "main" },
      merge_commit_sha: sha,
    };
    routes[`repos/${REPO}/commits/${sha}`] = { parents: [{ sha: parent }] };
    routes[`repos/${REPO}/commits/${parent}/pulls`] = [{ number: 1 }];
    routes[`repos/${REPO}/compare/${sha}...main`] = { status: "ahead" };
  };
  for (const n of [10, 11, 12, 13] as const) pr(n, shas[n]);
  /** Commit subjects on origin's release/v0.3 after the tag, oldest first. */
  const line = (): string[] =>
    sh(origin, "log", "--reverse", "--format=%s", "v0.3.0..release/v0.3")
      .split("\n")
      .filter(Boolean);
  const parentOf = (sha: string): string => sh(seed, "rev-parse", `${sha}^`);
  return { origin, seed, work, git, shas, routes, pr, parentOf, line };
};

void test("hotfix makes release/vX.Y from the latest release and picks in merge order, with -x", async (t) => {
  const s = setup(t);
  const { gh, calls } = fakeGh(s.routes);
  // Asked for in the other order: they are picked in the order they merged.
  const result = await hotfix({ gh, git: s.git, repo: REPO, numbers: [12, 11] });
  assert.deepEqual(result, { branch: "release/v0.3", picked: [11, 12], skipped: [], empty: [] });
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

void test("hotfix skips what the line has: in its history, or picked with -x; a hand pick is an empty pick", async (t) => {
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
  const logged: string[] = [];
  // #10 is in v0.3.0 itself; #11 has its -x trailer; #13's change is there.
  const result = await hotfix({
    gh,
    git: s.git,
    repo: REPO,
    numbers: [10, 11, 13],
    log: (line) => logged.push(line),
  });
  assert.deepEqual(result.picked, []);
  assert.deepEqual(result.empty, [13]);
  const line11 = sh(s.origin, "rev-parse", "release/v0.3~1");
  assert.deepEqual(result.skipped, [
    { number: 10, reason: "already on the line (its commit is in the line's history)" },
    {
      number: 11,
      reason: `picked onto the line as ${line11} (its cherry-pick line, and it changes b.txt)`,
    },
  ]);
  // Every skip is in the run's output with its reason.
  for (const { number, reason } of result.skipped) {
    assert.ok(logged.includes(`#${number} skipped: ${reason}`), `#${number} logged`);
  }
  assert.deepEqual(s.line(), before, "nothing new on the line");
  assert.equal(sh(s.work, "status", "--porcelain"), "", "the empty pick was skipped");
  assert.ok(!calls.some((c) => c.includes("POST")), "no comments");
});

void test("hotfix picks a change whose patch differs from one on the line only in whitespace", async (t) => {
  const s = setup(t);
  // The line added c.txt with "c " and removed it again; #13 adds "c".
  sh(s.seed, "checkout", "-q", "-b", "line", "v0.3.0");
  commit(s.seed, "c.txt", "c \n", "fix: spaced c");
  sh(s.seed, "rm", "-q", "c.txt");
  sh(s.seed, "commit", "-q", "-m", "revert: spaced c");
  sh(s.seed, "push", "-q", "origin", "line:release/v0.3");
  sh(s.work, "fetch", "-q", "origin");

  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [13] });
  assert.deepEqual(result.picked, [13]);
  assert.equal(sh(s.origin, "show", "release/v0.3:c.txt"), "c");
});

void test("hotfix picks in main's order, whatever the merge times and numbers", async (t) => {
  const s = setup(t);
  // Merged in the same second; #22 is older on main than #21.
  s.pr(21, s.shas[13]);
  s.pr(22, s.shas[11]);
  const result = await hotfix({
    gh: fakeGh(s.routes).gh,
    git: s.git,
    repo: REPO,
    numbers: [21, 22],
  });
  assert.deepEqual(result.picked, [22, 21]);
  assert.deepEqual(s.line(), ["fix: one (#11)", "fix: three (#13)"]);
});

void test("hotfix stops on a conflict: earlier picks are pushed, that PR and later ones are not, and the PR gets a comment", async (t) => {
  const s = setup(t);
  // The line already changed a.txt's first line, which #12 also changes.
  sh(s.seed, "checkout", "-q", "-b", "line", "v0.3.0");
  commit(s.seed, "a.txt", "uno\n2\n3\n", "fix: adapted on the line");
  sh(s.seed, "push", "-q", "origin", "line:release/v0.3");
  sh(s.work, "fetch", "-q", "origin");

  let lineAtComment: string[] = [];
  const { gh, calls } = fakeGh(s.routes, {
    after: (args) => {
      if (args.includes("POST")) lineAtComment = s.line();
    },
  });
  await assert.rejects(
    () => hotfix({ gh, git: s.git, repo: REPO, numbers: [11, 12, 13], runUrl: "https://run" }),
    /#12 conflicts with release\/v0\.3 \(a\.txt\); nothing from it or later pull requests was pushed/,
  );
  assert.deepEqual(s.line(), ["fix: adapted on the line", "fix: one (#11)"]);
  assert.deepEqual(lineAtComment, s.line(), "the line was pushed before the comment");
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

  const none = {
    ...s.routes,
    [RELEASES_PATH]: [
      { id: 2, tag_name: "v0.3.0", draft: true, prerelease: false },
      { id: 3, tag_name: "v0.4.0", draft: false, prerelease: true },
    ],
  };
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
      "rebase-merged as several commits",
      { [`repos/${REPO}/commits/${s.parentOf(sha)}/pulls`]: [{ number: 11 }] },
      /#11 was rebase-merged as several commits/,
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

void test("hotfix skips a pull request picked with -x and adapted, even before the last patch release", async (t) => {
  const s = setup(t);
  // #12 picked by hand with -x and changed, then released as v0.3.1.
  sh(s.seed, "checkout", "-q", "-b", "line", "v0.3.0");
  writeFileSync(join(s.seed, "a.txt"), "one, adapted\n2\n3\n");
  sh(s.seed, "add", "a.txt");
  sh(s.seed, "commit", "-q", "-m", `fix: two (#12)\n\n(cherry picked from commit ${s.shas[12]})`);
  commit(s.seed, "a.txt", "one, adapted\n2\n3\nv0.3.1\n", "chore(release/v0.3): release 0.3.1");
  sh(s.seed, "tag", "v0.3.1");
  sh(s.seed, "push", "-q", "origin", "line:release/v0.3", "v0.3.1");
  sh(s.work, "fetch", "-q", "--tags", "origin");
  const routes = {
    ...s.routes,
    [RELEASES_PATH]: [
      { id: 1, tag_name: "v0.3.0", draft: false, prerelease: false },
      { id: 2, tag_name: "v0.3.1", draft: false, prerelease: false },
    ],
  };

  const result = await hotfix({ gh: fakeGh(routes).gh, git: s.git, repo: REPO, numbers: [12] });
  assert.deepEqual(result.picked, []);
  assert.deepEqual(numbers(result.skipped), [12]);
  assert.match(result.skipped[0]?.reason ?? "", /picked onto the line as [0-9a-f]{40} .*a\.txt/);
});

void test("hotfix stops before any change when a pull request's commit is not in the checkout's main", async (t) => {
  const s = setup(t);
  // GitHub says #30 is on main, but this checkout's main does not have it.
  sh(s.seed, "checkout", "-q", "-b", "elsewhere", "v0.3.0");
  const sha = commit(s.seed, "e.txt", "e\n", "fix: elsewhere (#30)");
  sh(s.seed, "push", "-q", "origin", "elsewhere");
  sh(s.work, "fetch", "-q", "origin");
  s.pr(30, sha);
  const { gh, calls } = fakeGh(s.routes);
  await assert.rejects(
    () => hotfix({ gh, git: s.git, repo: REPO, numbers: [11, 30] }),
    /#30's commit [0-9a-f]+ is not in this checkout's main/,
  );
  assert.ok(!calls.some((c) => c[0] === "workflow"));
  assert.deepEqual(sh(s.origin, "branch", "--list", "release/*"), "");
});

/** Adds #14 to main: a change to a.txt that conflicts with v0.3.0's a.txt. */
const addConflicting = (s: ReturnType<typeof setup>): void => {
  sh(s.seed, "checkout", "-q", "main");
  const sha = commit(s.seed, "a.txt", "one\ntwo\n3\n", "fix: four (#14)");
  sh(s.seed, "push", "-q", "origin", "main");
  sh(s.work, "fetch", "-q", "origin");
  s.pr(14, sha);
};

void test("a conflict on the first pick still creates the line before the comment", async (t) => {
  const s = setup(t);
  addConflicting(s);
  let branchAtComment = "";
  const { gh, calls } = fakeGh(s.routes, {
    after: (args) => {
      if (args.includes("POST")) branchAtComment = sh(s.origin, "rev-parse", "release/v0.3");
    },
  });
  await assert.rejects(
    () => hotfix({ gh, git: s.git, repo: REPO, numbers: [14] }),
    /#14 conflicts with release\/v0\.3 \(a\.txt\)/,
  );
  assert.equal(branchAtComment, sh(s.origin, "rev-parse", "v0.3.0^{commit}"), "made from the tag");
  assert.equal(calls.filter((c) => c.includes("POST")).length, 1);
});

void test("a failed conflict comment loses no earlier pick", async (t) => {
  const s = setup(t);
  addConflicting(s);
  const { gh: fake } = fakeGh(s.routes);
  const gh: typeof fake = (args) =>
    args.includes("POST") ? Promise.reject(new Error("gh: HTTP 502")) : fake(args);
  await assert.rejects(() => hotfix({ gh, git: s.git, repo: REPO, numbers: [11, 14] }), /HTTP 502/);
  assert.deepEqual(s.line(), ["fix: one (#11)"]);
});

void test("a failed Release dispatch still posts the conflict comment, and the error keeps both", async (t) => {
  const s = setup(t);
  addConflicting(s);
  const { gh: fake, calls } = fakeGh(s.routes);
  const gh: typeof fake = (args) =>
    args[0] === "workflow" ? Promise.reject(new Error("gh: HTTP 500 dispatch")) : fake(args);
  await assert.rejects(
    () => hotfix({ gh, git: s.git, repo: REPO, numbers: [11, 14] }),
    (err: Error) => {
      assert.match(err.message, /#14 conflicts with release\/v0\.3 \(a\.txt\)/);
      assert.match(err.message, /it has a comment with the manual path/);
      assert.match(
        err.message,
        /starting the Release workflow on release\/v0\.3 failed .*HTTP 500 dispatch/,
      );
      return true;
    },
  );
  assert.equal(calls.filter((c) => c.includes("POST")).length, 1, "commented");
  assert.deepEqual(s.line(), ["fix: one (#11)"]);
});

void test("a cherry-pick marker quoted in a commit's body is not a pick", async (t) => {
  const s = setup(t);
  sh(s.seed, "checkout", "-q", "-b", "line", "v0.3.0");
  writeFileSync(join(s.seed, "notes.md"), "notes\n");
  sh(s.seed, "add", "notes.md");
  sh(
    s.seed,
    "commit",
    "-q",
    "-m",
    `docs: how picks are marked\n\nA pick says\n(cherry picked from commit ${s.shas[13]})\nat its end.\n\nSigned-off-by: t <t@example.invalid>`,
  );
  sh(s.seed, "push", "-q", "origin", "line:release/v0.3");
  sh(s.work, "fetch", "-q", "origin");

  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [13] });
  assert.deepEqual(result.picked, [13]);
  assert.deepEqual(s.line(), ["docs: how picks are marked", "fix: three (#13)"]);
});

void test("hotfix stops when a published release's tag is not vX.Y.Z", async (t) => {
  const s = setup(t);
  const routes = {
    ...s.routes,
    [RELEASES_PATH]: [
      { id: 1, tag_name: "v0.3.0", draft: false, prerelease: false },
      { id: 2, tag_name: "0.3.1", draft: false, prerelease: false },
    ],
  };
  const { gh, calls } = fakeGh(routes);
  await assert.rejects(
    () => hotfix({ gh, git: s.git, repo: REPO, numbers: [11] }),
    /published release 2 is tagged "0\.3\.1", not vX\.Y\.Z, so the latest release cannot be told/,
  );
  assert.ok(!calls.some((c) => c[0] === "workflow"));
});

/** Commits `message` (raw bytes allowed) on a line from v0.3.0 and pushes it as release/v0.3. */
const lineWithMessage = (
  s: ReturnType<typeof setup>,
  message: string | Buffer,
  files: Record<string, string> = { "notes.md": "notes\n" },
): void => {
  sh(s.seed, "checkout", "-q", "-b", "line", "v0.3.0");
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(s.seed, name), text);
    sh(s.seed, "add", name);
  }
  const file = join(s.seed, "..", "message.txt");
  writeFileSync(file, message);
  sh(s.seed, "-c", "i18n.commitEncoding=UTF-8", "commit", "-q", "--cleanup=verbatim", "-F", file);
  sh(s.seed, "push", "-q", "origin", "line:release/v0.3");
  sh(s.work, "fetch", "-q", "origin");
};

void test("a marker in a docs commit that changes none of the pull request's files is not a pick", async (t) => {
  const s = setup(t);
  lineWithMessage(
    s,
    `docs: deferred fixes\n\nThis fix was considered:\n(cherry picked from commit ${s.shas[13]})\nThe fix was deferred.\n`,
  );
  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [13] });
  assert.deepEqual(result.picked, [13]);
  assert.equal(sh(s.origin, "show", "release/v0.3:c.txt"), "c");
});

void test("a marker in a trailer block with Signed-off-by is a pick, whatever bytes the body has", async (t) => {
  const s = setup(t);
  lineWithMessage(
    s,
    Buffer.concat([
      Buffer.from("fix: three, adapted (#13)\n\nBody with a stray byte: "),
      Buffer.from([0xff, 0xfe]),
      Buffer.from(
        `\n\n(cherry picked from commit ${s.shas[13]})\nSigned-off-by: t <t@example.invalid>\n`,
      ),
    ]),
    { "c.txt": "c, adapted\n" },
  );
  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [13] });
  assert.deepEqual(numbers(result.skipped), [13]);
});

void test("a docs-only commit with a well-formed marker for the pull request is not a pick", async (t) => {
  const s = setup(t);
  lineWithMessage(
    s,
    `docs: list the picks\n\nNotes on #13.\n\n(cherry picked from commit ${s.shas[13]})\n`,
  );
  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [13] });
  assert.deepEqual(result.picked, [13]);
});

void test("a subject that is a cherry-pick line is not a trailer", async (t) => {
  const s = setup(t);
  // It changes a.txt, as #12 does, but away from #12's line, so #12 applies.
  lineWithMessage(s, `(cherry picked from commit ${s.shas[12]})\n`, { "a.txt": "1\n2\nthree\n" });
  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [12] });
  assert.deepEqual(result.picked, [12]);
  assert.equal(sh(s.origin, "show", "release/v0.3:a.txt"), "one\n2\nthree");
});

/** Adds #15 to main: d.txt, with a body whose last paragraph is prose then a sign-off. */
const addSignedOff = (s: ReturnType<typeof setup>): string => {
  sh(s.seed, "checkout", "-q", "main");
  writeFileSync(join(s.seed, "d.txt"), "d\n");
  sh(s.seed, "add", "d.txt");
  sh(
    s.seed,
    "commit",
    "-q",
    "-m",
    "fix: five (#15)\n\nExplains the fix.\nSigned-off-by: t <t@example.invalid>",
  );
  const sha = sh(s.seed, "rev-parse", "HEAD");
  sh(s.seed, "push", "-q", "origin", "main");
  sh(s.work, "fetch", "-q", "origin");
  s.pr(15, sha);
  return sha;
};

void test("a pick git made with -x into a prose-and-sign-off paragraph is recognised", async (t) => {
  const s = setup(t);
  const sha = addSignedOff(s);
  // Picked by hand with -x, then adapted, so picking it again would conflict.
  sh(s.seed, "checkout", "-q", "-b", "line", "v0.3.0");
  sh(s.seed, "cherry-pick", "-x", sha);
  assert.match(
    sh(s.seed, "log", "-1", "--format=%B"),
    new RegExp(`Explains the fix\\.\nSigned-off-by: .*\n\\(cherry picked from commit ${sha}\\)$`),
    "git appends the marker to the prose paragraph",
  );
  writeFileSync(join(s.seed, "d.txt"), "d, adapted\n");
  sh(s.seed, "commit", "-q", "-a", "--amend", "--no-edit");
  sh(s.seed, "push", "-q", "origin", "line:release/v0.3");
  sh(s.work, "fetch", "-q", "origin");

  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [15] });
  assert.deepEqual(numbers(result.skipped), [15]);
});

void test("a pick whose message has CRLF line ends is recognised", async (t) => {
  const s = setup(t);
  const sha = addSignedOff(s);
  lineWithMessage(
    s,
    `fix: five (#15)\r\n\r\nExplains the fix.\r\nSigned-off-by: t <t@example.invalid>\r\n(cherry picked from commit ${sha})\r\n`,
    { "d.txt": "d, adapted\n" },
  );
  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [15] });
  assert.deepEqual(numbers(result.skipped), [15]);
});

void test("only commits added on the line count: a marker on main does not", async (t) => {
  const s = setup(t);
  // A later commit on main says it was picked from #13 and changes c.txt.
  sh(s.seed, "checkout", "-q", "main");
  commit(
    s.seed,
    "c.txt",
    "c2\n",
    `fix: follow-up (#16)\n\nAdjusts #13.\n\n(cherry picked from commit ${s.shas[13]})`,
  );
  sh(s.seed, "push", "-q", "origin", "main");
  sh(s.work, "fetch", "-q", "origin");
  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [13] });
  assert.deepEqual(result.picked, [13]);
});

void test("pickMarkers reads the trailer block as git's trailer.c does", () => {
  const a = `(cherry picked from commit ${"a".repeat(40)})`;
  const b = `(cherry picked from commit ${"b".repeat(40)})`;
  assert.deepEqual(pickMarkers(`fix: x\n\n${a}\n`), [a]);
  assert.deepEqual(pickMarkers(`fix: x\n\nbody\n\n${a}\nSigned-off-by: t <t@x>`), [a]);
  assert.deepEqual(pickMarkers(`fix: x\n\nCo-authored-by: t\n  continued\n${a}\n${b}`), [a, b]);
  // What -x writes after a paragraph of prose ending in a sign-off.
  assert.deepEqual(pickMarkers(`fix: x\n\nExplains.\nSigned-off-by: t\n${a}`), [a]);
  assert.deepEqual(pickMarkers(`fix: x\r\n\r\nExplains.\r\nSigned-off-by: t\r\n${a}\r\n`), [a]);
  // A quarter of trailer lines, one git-generated, is a block, as in git.
  assert.deepEqual(pickMarkers(`docs: x\n\nSee this:\n${a}\nDeferred.`), [a]);
  // Less than a quarter is prose.
  assert.deepEqual(pickMarkers(`docs: x\n\none\ntwo\nthree\nfour\n${a}`), []);
  // The subject is never a trailer block.
  assert.deepEqual(pickMarkers(a), []);
  assert.deepEqual(pickMarkers(`${a}\n`), []);
  // Not the last paragraph (git -x never writes this), or not exactly a marker.
  assert.deepEqual(pickMarkers(`fix: x\n\n${a}\n\nSigned-off-by: t`), []);
  assert.deepEqual(pickMarkers(`docs: x\n\n${a} (quoted)\nSigned-off-by: t`), []);
});

void test("an adapted pick of a renaming fix counts by the file's old name", async (t) => {
  const s = setup(t);
  // #17 on main renames z.txt; the line kept z.txt and adapted the fix there.
  sh(s.seed, "checkout", "-q", "main");
  sh(s.seed, "mv", "z.txt", "zed.txt");
  sh(s.seed, "commit", "-q", "-m", "fix: rename z (#17)");
  const sha = sh(s.seed, "rev-parse", "HEAD");
  sh(s.seed, "push", "-q", "origin", "main");
  sh(s.work, "fetch", "-q", "origin");
  s.pr(17, sha);
  lineWithMessage(s, `fix: rename z, adapted (#17)\n\n(cherry picked from commit ${sha})\n`, {
    "z.txt": "z, adapted\n",
  });
  const result = await hotfix({ gh: fakeGh(s.routes).gh, git: s.git, repo: REPO, numbers: [17] });
  assert.deepEqual(numbers(result.skipped), [17]);
  assert.match(result.skipped[0]?.reason ?? "", /changes z\.txt\)$/);
});
