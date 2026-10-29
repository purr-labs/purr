import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// @ts-expect-error — a plain .mjs module without types
import { APP_DIR, BIG_FILE, LOCKFILE, buildFixture } from "../perf/fixture.mjs";

const tree = (clone: string, rev: string): string =>
  execFileSync("git", ["-C", clone, "rev-parse", `${rev}^{tree}`], { encoding: "utf8" }).trim();

void test("the perf fixture has a 10k-line file, a 60-file folder and a lockfile, all changed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "purr-perf-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = buildFixture(dir);
  const lines = (rev: string, path: string): number =>
    execFileSync("git", ["-C", fixture.clone, "show", `${rev}:${path}`], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }).split("\n").length - 1;
  assert.equal(lines(fixture.base, BIG_FILE), 10_000);
  const appFiles = fixture.files.filter((file: { path: string }) =>
    file.path.startsWith(`${APP_DIR}/`),
  );
  assert.equal(appFiles.length, 60);
  assert.ok(fixture.files.some((file: { path: string }) => file.path === LOCKFILE));
  const big = fixture.files.find((file: { path: string }) => file.path === BIG_FILE);
  assert.ok(big && big.additions + big.deletions > 400 && big.additions + big.deletions < 5000);
  assert.ok(fixture.extraPrs, "must have extraPrs");
  assert.equal(Object.keys(fixture.extraPrs).length, 8);
  for (let p = 101; p <= 108; p++) {
    const prRef = execFileSync("git", ["-C", fixture.origin, "rev-parse", `refs/pull/${p}/head`], {
      encoding: "utf8",
    }).trim();
    assert.equal(prRef.length, 40);
  }
  // Deterministic: a second build produces the same head commit tree.
  const again = buildFixture(mkdtempSync(join(tmpdir(), "purr-perf-fixture-")));
  assert.equal(tree(again.clone, again.head), tree(fixture.clone, fixture.head));
  rmSync(join(again.clone, ".."), { recursive: true, force: true });
});

// Git exports GIT_DIR (and friends) to hooks, and the pre-push hook runs the
// gate: inherited, it pointed every fixture git command at the repository
// being pushed — the fixture's commits landed on the pushed branch, its
// identity in that repository's config, and its push went to that
// repository's real remote.
void test("the perf fixture builds its own repository even under a git hook's environment", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "purr-perf-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const decoy = join(dir, "decoy");
  execFileSync("git", ["init", "-q", decoy]);
  const saved = { GIT_DIR: process.env.GIT_DIR };
  process.env.GIT_DIR = join(decoy, ".git");
  let fixture: { clone: string; head: string } | undefined;
  try {
    fixture = buildFixture(join(dir, "fixture"));
  } catch {
    // Asserted below: whatever it did, it did to the decoy.
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const inDecoy = (...args: string[]): string =>
    execFileSync("git", ["-C", decoy, ...args], { encoding: "utf8" }).trim();
  assert.equal(inDecoy("rev-list", "--all", "--count"), "0", "no commits in the hook's repository");
  assert.equal(inDecoy("config", "--local", "--list").includes("user.email"), false);
  assert.ok(fixture, "the fixture built");
  assert.equal(tree(fixture.clone, fixture.head).length, 40);
});
