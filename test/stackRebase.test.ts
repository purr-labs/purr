import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { cacheDir } from "../src/hostStorage.ts";
import {
  answerHistory,
  historyPage,
  rewrite,
  stackFixture as fixture,
} from "./helpers/stackFixture.ts";

void test("replays just each layer and publishes both branches atomically without touching the checkout", async (t) => {
  const { git, run, pushes, trunk } = await fixture(t);
  assert.deepEqual(await run(), [1, 2]);
  assert.equal(git("rev-parse", "lower^"), trunk);
  assert.equal(git("rev-parse", "upper^"), git("rev-parse", "lower"));
  assert.equal(git("show", "upper:shared"), "child");
  assert.equal(git("log", "--format=%s", "main..upper"), "child\nparent");
  assert.equal(git("log", "-1", "--format=%ce", "upper"), "101+octocat@users.noreply.github.com");
  assert.equal(git("log", "-1", "--format=%ae", "upper"), "test@example.org");
  assert.equal(git("status", "--porcelain", "--branch"), "## main");
  assert.equal(pushes.length, 1);
  assert.ok(pushes[0]!.includes("--atomic"));
});

void test("a child of a rewritten branch uses the last verified old tip, never replays the old parent", async (t) => {
  const { git, run, layers, lower, gh, dir } = await fixture(t);
  git("switch", "-q", "lower");
  git("rebase", "-q", "main");
  // Changing the parent's patch defeats Git's patch-id deduplication. A
  // plain rebase would try to add this file again and conflict.
  writeFileSync(join(dir, "parent-only"), "amended");
  git("commit", "-qam", "changed parent", "--amend");
  layers[0]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  answerHistory(gh, "PR2", rewrite(lower, layers[0]!.headOid));
  assert.deepEqual(await run(), [2]);
  assert.equal(git("show", "upper:parent-only"), "amended");
  assert.equal(git("rev-parse", "upper^"), layers[0]!.headOid);
  assert.equal(git("show", "upper:shared"), "child");
});

void test("a conflict in the last layer leaves even the clean first layer untouched", async (t) => {
  const { git, run, pushes, lower, upper } = await fixture(t, true);
  await assert.rejects(run(), { code: "update_conflict", failedAt: 2 });
  assert.deepEqual(pushes, []);
  assert.equal(git("rev-parse", "lower"), lower);
  assert.equal(git("rev-parse", "upper"), upper);
});

void test("an unverified old parent stops a rebase without publishing", async (t) => {
  const { git, run, layers, pushes, gh } = await fixture(t);
  git("switch", "-q", "lower");
  git("rebase", "-q", "main");
  layers[0]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  answerHistory(gh, "PR2", {
    ref: { name: "other" },
    beforeCommit: { oid: git("rev-parse", "main^") },
  });
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 2 });
  assert.deepEqual(pushes, []);
});

void test("a lease invalidated after preparation cannot publish the stack", async (t) => {
  const { run, gh, pushes } = await fixture(t);
  await assert.rejects(
    run(async () => {
      await gh.account.switchUser("token_other", { id: "U_other", login: "other" });
      gh.account.advance(60_000);
      await gh.account.lease();
    }),
    { name: "AccountChangedError" },
  );
  assert.deepEqual(pushes, []);
});

void test("a new commit on the parent can be picked up without replaying the shared history", async (t) => {
  const { git, run, layers, commit } = await fixture(t);
  git("switch", "-q", "lower");
  layers[0]!.headOid = commit("extra", "another parent change");
  git("switch", "-q", "main");
  assert.deepEqual(await run(), [1, 2]);
  assert.equal(git("show", "upper:extra"), "another parent change");
  assert.equal(git("log", "--format=%s", "lower..upper"), "child");
});

void test("borrowing objects from Purr's complete cache leaves its refs untouched", async (t) => {
  const { git, dir, run, lower, upper } = await fixture(t);
  const root = join(cacheDir(), "repos");
  mkdirSync(root, { recursive: true });
  const cache = join(root, basename(dir));
  git("clone", "-q", "--bare", "--no-hardlinks", dir, cache);
  assert.deepEqual(await run(undefined, cache), [1, 2]);
  assert.equal(git("--git-dir=" + cache, "rev-parse", "lower"), lower);
  assert.equal(git("--git-dir=" + cache, "rev-parse", "upper"), upper);
});

void test("flattening a merge must not lose changes recorded only in its resolution", async (t) => {
  const { git, dir, run, commit, layers, pushes } = await fixture(t);
  git("switch", "-qc", "topic", "lower");
  commit("topic", "side change");
  git("switch", "-q", "upper");
  git("merge", "-q", "--no-ff", "--no-commit", "topic");
  writeFileSync(join(dir, "resolution"), "only in the merge");
  git("add", "resolution");
  git("commit", "-qm", "manual resolution");
  layers[1]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 2 });
  assert.deepEqual(pushes, []);
  assert.equal(git("show", "upper:resolution"), "only in the merge");
});

void test("a parent advanced normally after a previous cascade uses the new shared tip", async (t) => {
  const { git, run, layers, commit, gh, lower } = await fixture(t);
  git("switch", "-q", "lower");
  git("rebase", "-q", "main");
  const rewritten = git("rev-parse", "HEAD");
  git("switch", "-q", "upper");
  git("rebase", "-q", "--onto", rewritten, lower);
  layers[1]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "lower");
  layers[0]!.headOid = commit("later", "new change");
  git("switch", "-q", "main");
  answerHistory(gh, "PR2", rewrite(lower, rewritten));
  assert.deepEqual(await run(), [2]);
  assert.equal(git("rev-parse", "upper^"), layers[0]!.headOid);
  assert.equal(git("show", "upper:later"), "new change");
});

void test("a rewind followed by an amendment cannot silently assign the displaced commit to either layer", async (t) => {
  const { git, run, layers, commit, gh, lower } = await fixture(t);
  git("switch", "-q", "lower");
  const moved = commit("moved", "child owns this now");
  git("switch", "-q", "upper");
  git("rebase", "-q", "lower");
  layers[1]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "lower");
  git("reset", "--hard", lower);
  git("commit", "--amend", "-qm", "parent revised");
  const amended = git("rev-parse", "HEAD");
  layers[0]!.headOid = amended;
  git("switch", "-q", "main");
  answerHistory(gh, "PR2", rewrite(moved, lower), rewrite(lower, amended));
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 2 });
  assert.equal(git("rev-parse", "upper"), layers[1]!.headOid);
  assert.equal(git("rev-parse", "lower"), amended);
  assert.equal(git("show", "upper:moved"), "child owns this now");
});

void test("a rewritten grandparent is not a valid fork point for a third layer", async (t) => {
  const { git, run, layers, commit, gh, lower, pushes } = await fixture(t);
  git("switch", "-qc", "third", "upper");
  const third = commit("last", "third layer");
  layers.push({
    number: 3,
    historyDepth: 8,
    changeId: "PR3",
    headName: "third",
    baseName: "upper",
    headOid: third,
  });
  git("switch", "-q", "upper");
  git("reset", "--hard", lower);
  layers[1]!.headOid = commit("other", "new middle layer");
  git("switch", "-q", "lower");
  git("rebase", "-q", "main");
  layers[0]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  answerHistory(gh, "PR2", rewrite(lower, layers[0]!.headOid));
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 3 });
  assert.deepEqual(pushes, []);
});

void test("a race on an unchanged lower layer during push prevents publishing its child", async (t) => {
  const { git, run, layers, lower, trunk, upper, gh, transport } = await fixture(t);
  git("switch", "-q", "lower");
  git("rebase", "-q", "main");
  const rewritten = git("rev-parse", "HEAD");
  layers[0]!.headOid = rewritten;
  git("switch", "-q", "main");
  answerHistory(gh, "PR2", rewrite(lower, rewritten));
  transport.beforeDispatch = () => git("update-ref", "refs/heads/lower", trunk);
  await assert.rejects(run(), { code: "head_moved" });
  assert.equal(git("rev-parse", "lower"), trunk);
  assert.equal(git("rev-parse", "upper"), upper);
});

void test("an already applied layer stops the stack with an actionable message", async (t) => {
  const { git, run, lower, pushes } = await fixture(t);
  git("cherry-pick", lower);
  await assert.rejects(run(), { code: "not_mergeable", message: /already.*main/, failedAt: 1 });
  assert.deepEqual(pushes, []);
});

void test("a normal retarget without a known cutoff stops the replay", async (t) => {
  const { git, commit, run, layers, gh, pushes } = await fixture(t);
  git("switch", "-q", "lower");
  layers[0]!.headOid = commit("extra", "new parent change");
  git("switch", "-q", "main");
  answerHistory(gh, "PR2", { currentRefName: "lower" });
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 2 });
  assert.deepEqual(pushes, []);
});

void test("an old stack can still rebase after trunk has advanced more than 512 commits", async (t) => {
  const { dir, git, layers, run } = await fixture(t);
  const from = git("rev-parse", "main");
  const commits = Array.from(
    { length: 520 },
    (_, i) => `commit refs/heads/main
committer Test <test@example.org> ${1700000000 + i} +0000
data 4
test
${i === 0 ? "from " + from + "\n" : ""}
`,
  ).join("");
  execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, input: commits });
  const trunk = git("rev-parse", "main");
  layers[0]!.historyDepth = 522;
  assert.deepEqual(await run(), [1, 2]);
  assert.equal(git("rev-parse", "lower^"), trunk);
});

// Treat the original lower tip as the displaced trunk. Neither PR owns its files.
const rewrittenTrunk = async (t: TestContext) => {
  const f = await fixture(t);
  const { git, layers, commit } = f;
  git("switch", "-q", "lower");
  layers[0]!.headOid = commit("first", "bottom change");
  git("switch", "-q", "upper");
  git("reset", "--hard", layers[0]!.headOid);
  layers[1]!.headOid = commit("second", "top change");
  git("switch", "-q", "main");
  return f;
};

void test("a rewritten trunk cannot reintroduce discarded work into the bottom PR", async (t) => {
  const { git, run, gh, lower, trunk } = await rewrittenTrunk(t);
  answerHistory(gh, "PR1", rewrite(lower, trunk, "main"));
  assert.deepEqual(await run(), [1, 2]);
  assert.equal(git("diff", "--name-only", "main..lower"), "first");
  assert.equal(git("diff", "--name-only", "lower..upper"), "second");
  assert.equal(git("rev-parse", "lower^"), trunk);
});

void test("two successive parent rewrites use the child's actual base when the intermediate tip is outside the fetched refs", async (t) => {
  const { git, layers, lower, gh, run, dir } = await fixture(t);
  git("switch", "-q", "lower");
  git("rebase", "-q", "main");
  const intermediate = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "parent-only"), "amended twice");
  git("commit", "-qam", "revised parent", "--amend");
  layers[0]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  gh.respondWhen('"id":"PR2"', historyPage([rewrite(intermediate, layers[0]!.headOid)], "older"));
  gh.respondWhen('"before":"older"', historyPage([rewrite(lower, intermediate)]));
  assert.deepEqual(await run(), [2]);
  assert.equal(git("rev-parse", "upper^"), layers[0]!.headOid);
  assert.equal(git("show", "upper:parent-only"), "amended twice");
});

void test("a gap in the rewrite chain cannot authorize an older cutoff", async (t) => {
  const { git, layers, lower, gh, run, pushes } = await fixture(t);
  git("switch", "-q", "lower");
  git("rebase", "-q", "main");
  layers[0]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  const first = git("commit-tree", "main^{tree}", "-p", "main", "-m", "first intermediate");
  const other = git("commit-tree", "main^{tree}", "-p", "main", "-m", "unconnected intermediate");
  answerHistory(gh, "PR2", rewrite(lower, first), rewrite(other, layers[0]!.headOid));
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 2 });
  assert.deepEqual(pushes, []);
});

void test("a missing push acknowledgement is not a branch-rule refusal", async (t) => {
  const { transport, run } = await fixture(t);
  transport.failure =
    "!\tHEAD:refs/heads/lower\t[remote failure] (remote failed to report status)\n";
  await assert.rejects(run(), { code: "outcome_unknown" });
});

void test("a hook rejecting the atomic push is a definite refusal", async (t) => {
  const { transport, run } = await fixture(t);
  transport.failure = "!\tHEAD:refs/heads/lower\t[remote rejected] (pre-receive hook declined)\n";
  await assert.rejects(run(), { code: "blocked" });
});

void test("a trunk rewind followed by ordinary commits cannot silently restore the dropped files", async (t) => {
  const { git, run, lower, trunk, gh, pushes } = await rewrittenTrunk(t);
  answerHistory(gh, "PR1", rewrite(lower, git("rev-parse", trunk + "^"), "main"));
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 1 });
  assert.deepEqual(pushes, []);
});

void test("a shared rewind target cannot hide a displaced trunk tip across a missing intermediate", async (t) => {
  const { git, run, lower, gh, pushes } = await rewrittenTrunk(t);
  const missing = git("commit-tree", "main^{tree}", "-p", "main^", "-m", "intermediate");
  answerHistory(
    gh,
    "PR1",
    rewrite(lower, missing, "main"),
    rewrite(missing, git("rev-parse", "main^"), "main"),
  );
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 1 });
  assert.deepEqual(pushes, []);
});

for (const known of [true, false]) {
  void test(`a rewind cannot revive earlier trunk work when the old tip is ${known ? "fetchable" : "unavailable"}`, async (t) => {
    const { git, run, lower, gh, pushes } = await rewrittenTrunk(t);
    const missing = known
      ? git("commit-tree", "lower^{tree}", "-p", lower, "-m", "old trunk followup")
      : "d".repeat(40);
    answerHistory(gh, "PR1", rewrite(missing, git("rev-parse", "main^"), "main"));
    await assert.rejects(
      run(),
      known
        ? { code: "not_mergeable", failedAt: 1 }
        : { code: "not_mergeable", message: /verify the stack's previous history/ },
    );
    assert.deepEqual(pushes, []);
  });
}

void test("finding a reachable old trunk does not bypass a previous rewind", async (t) => {
  const { git, run, gh, lower, commit, layers, pushes, trunk } = await rewrittenTrunk(t);
  git("switch", "-qc", "old-trunk", lower);
  const dropped = commit("dropped", "removed upstream");
  layers[0]!.headOid = commit("bottom", "only this is new");
  git("branch", "-f", "lower", layers[0]!.headOid);
  layers[1]!.headOid = commit("next", "second change");
  git("branch", "-f", "upper", layers[1]!.headOid);
  git("switch", "-q", "main");
  answerHistory(gh, "PR1", rewrite(dropped, lower, "main"), rewrite(lower, trunk, "main"));
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 1 });
  assert.deepEqual(pushes, []);
});

void test("a child of a rewound parent is checked even when it still contains the current parent", async (t) => {
  const { git, run, gh, lower, commit, layers, pushes } = await fixture(t);
  git("switch", "-q", "upper");
  const displaced = git("rev-parse", "upper");
  layers[1]!.headOid = commit("next", "child only");
  git("switch", "-q", "main");
  answerHistory(gh, "PR2", rewrite(displaced, lower));
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 2 });
  assert.deepEqual(pushes, []);
});

void test("a linear prefix must not hide a trunk rewind when an upper layer needs replay", async (t) => {
  const { git, run, gh, lower, commit, layers, pushes } = await fixture(t);
  git("switch", "-q", "lower");
  layers[0]!.headOid = commit("later", "parent advanced");
  git("switch", "-q", "main");
  git("reset", "--hard", "main^");
  answerHistory(gh, "PR1", rewrite(lower, git("rev-parse", "main"), "main"));
  await assert.rejects(run(), { code: "not_mergeable", failedAt: 1 });
  assert.deepEqual(pushes, []);
});

void test("an old fork beyond the shallow boundary is verified using the full commit graph", async (t) => {
  const { git, run, gh, layers, commit } = await fixture(t);
  const root = git("rev-parse", "main");
  const old = git("commit-tree", "main^{tree}", "-p", root, "-m", "old parent");
  for (let i = 0; i < 5; i++) commit("progress", "trunk " + i);
  git("switch", "-q", "lower");
  git("reset", "--hard", "main");
  const rewritten = commit("feature", "new parent");
  git("switch", "-q", "upper");
  git("reset", "--hard", "lower");
  layers[1]!.headOid = commit("child", "child change");
  git("switch", "-q", "lower");
  layers[0]!.headOid = commit("later", "parent advanced");
  git("switch", "-q", "main");
  for (const layer of layers) layer.historyDepth = 3;
  answerHistory(gh, "PR2", rewrite(old, rewritten));
  assert.deepEqual(await run(), [2]);
  assert.equal(git("log", "--format=%s", "lower..upper"), "child change");
});

for (const cached of [true, false]) {
  void test(`partial merge of an intermediate trunk cannot restore discarded work (${cached ? "cached fork" : "remote fork"})`, async (t) => {
    const { git, lower, commit, gh, layers, run, trunk, pushes, dir } = await rewrittenTrunk(t);
    git("switch", "-qc", "intermediate", "main^");
    const shared = commit("discarded", "old trunk work");
    const tip = commit("temporary", "old trunk follow-up");
    git("switch", "-q", "lower");
    git("merge", "-q", "--no-edit", shared);
    layers[0]!.headOid = git("rev-parse", "HEAD");
    git("switch", "-q", "upper");
    git("reset", "--hard", layers[0]!.headOid);
    layers[1]!.headOid = commit("second", "top change");
    git("switch", "-q", "main");
    answerHistory(gh, "PR1", rewrite(lower, tip, "main"), rewrite(tip, trunk, "main"));
    let cache: string | undefined;
    if (cached) {
      const root = join(cacheDir(), "repos");
      mkdirSync(root, { recursive: true });
      cache = join(root, basename(dir));
      git("clone", "-q", "--bare", "--no-hardlinks", dir, cache);
    }
    await assert.rejects(run(undefined, cache), { code: "not_mergeable", failedAt: 1 });
    assert.deepEqual(pushes, []);
  });
}

void test("a verified parent rewrite stops at the retarget to that parent", async (t) => {
  const { git, run, layers, lower, gh } = await fixture(t);
  git("switch", "-q", "lower");
  git("rebase", "-q", "main");
  const rewritten = git("rev-parse", "HEAD");
  layers[0]!.headOid = rewritten;
  git("switch", "-q", "main");
  answerHistory(
    gh,
    "PR2",
    { __typename: "BaseRefChangedEvent", previousRefName: "other", currentRefName: "lower" },
    rewrite(lower, rewritten),
  );
  assert.deepEqual(await run(), [2]);
  assert.equal(git("rev-parse", "upper^"), rewritten);
  assert.equal(git("log", "--format=%s", "lower..upper"), "child");
});

for (const cached of [false, true]) {
  for (const coversBoth of [true, false]) {
    void test(`a ${cached ? "cached" : "remote"} historical criss-cross with ${coversBoth ? "both forks covered" : "one fork outside the cutoff"}`, async (t) => {
      const { git, run, layers, commit, gh, dir, pushes } = await fixture(t);
      git("switch", "-q", "lower");
      git("reset", "--hard", "main");
      const a = commit("a", "left");
      git("switch", "-qc", "historical", "main");
      const b = commit("b", "right");
      git("merge", "-q", "--no-edit", a);
      const historical = git("rev-parse", "HEAD");
      git("switch", "-q", "lower");
      git("merge", "-q", "--no-edit", b);
      const merged = git("rev-parse", "HEAD");
      git("switch", "-q", "upper");
      git("reset", "--hard", merged);
      layers[1]!.headOid = commit("feature", "child");
      git("switch", "-q", "lower");
      const cutoff = coversBoth ? merged : a;
      git("reset", "--hard", cutoff);
      layers[0]!.headOid = commit("later", "new parent");
      git("switch", "-q", "main");
      assert.deepEqual(
        new Set(git("merge-base", "--all", "historical", "upper").split("\n")),
        new Set([a, b]),
      );
      answerHistory(gh, "PR2", rewrite(historical, cutoff));
      let cache: string | undefined;
      if (cached) {
        const root = join(cacheDir(), "repos");
        mkdirSync(root, { recursive: true });
        cache = join(root, basename(dir));
        git("clone", "-q", "--bare", "--no-hardlinks", dir, cache);
      }
      if (!coversBoth) {
        await assert.rejects(run(undefined, cache), { code: "not_mergeable", failedAt: 2 });
        assert.deepEqual(pushes, []);
        return;
      }
      assert.deepEqual(await run(undefined, cache), [2]);
      assert.equal(git("rev-parse", "upper^"), layers[0]!.headOid);
      assert.equal(git("log", "--format=%s", "lower..upper"), "child");
    });
  }
}

void test("a shallow graft cannot put the old trunk history into the replay of a merged side branch", async (t) => {
  const { git, commit, run, layers } = await fixture(t);
  const past = git("rev-parse", "main");
  for (let i = 0; i < 10; i++) commit("history", String(i));
  const fork = git("rev-parse", "main");
  const main = commit("main-change", "new trunk work");
  git("switch", "-qc", "side", past);
  for (let i = 0; i < 5; i++) commit("side" + i, "side work " + i);
  git("switch", "-q", "lower");
  git("reset", "--hard", fork);
  commit("feature", "lower work");
  git("merge", "-q", "--no-edit", "side");
  layers[0]!.headOid = git("rev-parse", "HEAD");
  git("switch", "-q", "upper");
  git("reset", "--hard", "lower");
  layers[1]!.headOid = commit("child", "upper work");
  git("switch", "-q", "main");
  // The comparison includes the merge, the lower change and five side commits.
  assert.equal(git("rev-list", "--count", "main..lower"), "7");
  layers[0]!.historyDepth = 8;
  layers[1]!.historyDepth = 2;
  const expected = git("merge-tree", "--write-tree", "main", "lower");
  assert.deepEqual(await run(), [1, 2]);
  assert.equal(git("rev-parse", "lower^{tree}"), expected);
  assert.equal(git("rev-list", "--count", "main..lower"), "6");
  assert.equal(git("merge-base", "main", "lower"), main);
  assert.equal(git("rev-parse", "upper^"), git("rev-parse", "lower"));
});
