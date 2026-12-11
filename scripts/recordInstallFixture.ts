#!/usr/bin/env bun
// Records one install fixture for the upgrade journey (`test/upgradeJourney.test.ts`):
// runs a pinned older commit's server, in a temporary `git worktree`, against the fake
// GitHub engine with temporary PURR_STATE_DIR / PURR_CACHE_DIR, drives it over HTTP the
// way the web app does, then saves the state and cache trees it wrote under
// `test/fixtures/installs/<name>/`, with the run's temp root replaced by a token.
//
//   bun scripts/recordInstallFixture.ts F0|F1|F2
//
// Run once per fixture; the output is committed. Rerunning rewrites the fixture; run
// `bun run fmt` after it (the files are read as JSON, so their layout doesn't matter), and
// rewrite `migrated.json` with `PURR_WRITE_MIGRATED=1` on the upgrade journey.

import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildInstallRepo,
  cleanEnv,
  git,
  INSTALLS_DIR,
  realRoot,
  rewritePaths,
  ROOT_TOKEN,
} from "../test/helpers/installServer.ts";
import { FIXTURES, type Recording } from "../test/helpers/installRecordings.ts";

const name = process.argv[2];
const fixture = FIXTURES.find((f) => f.name === name);
if (!fixture) {
  process.stderr.write(
    `Usage: bun scripts/recordInstallFixture.ts ${FIXTURES.map((f) => f.name).join("|")}\n`,
  );
  process.exit(2);
}

const checkout = join(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), `purr-record-${fixture.name}-`));
const worktree = join(root, "worktree");

const run = async (recording: Recording): Promise<void> => {
  // Before the pinned build runs: every clock it records is at or after this, and a
  // test rebases the clocks it ages from here to its own now.
  const recordedAt = new Date().toISOString();
  git(checkout, "worktree", "add", "-q", "--detach", worktree, fixture.commit);
  const install = Bun.spawnSync(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: worktree,
    env: cleanEnv(),
    stdout: "inherit",
    stderr: "inherit",
  });
  if (install.exitCode !== 0) throw new Error("bun install failed in the pinned worktree");
  // This checkout's child entry, run on the pinned commit's modules.
  cpSync(
    join(checkout, "test", "helpers", "installServerChild.ts"),
    join(worktree, "test", "helpers", "installServerChild.ts"),
  );
  const repo = buildInstallRepo(root);
  await recording({
    root,
    repo,
    entry: join(worktree, "test", "helpers", "installServerChild.ts"),
    state: join(root, "state"),
    cache: join(root, "cache"),
  });

  const out = join(INSTALLS_DIR, fixture.name);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const tree of ["state", "cache"] as const) {
    const from = join(root, tree);
    const to = join(out, tree);
    cpSync(from, to, {
      recursive: true,
      // Clones come from the fast-import stream; locks and temp files are a live run's.
      filter: (src) =>
        !src.startsWith(join(root, "cache", "repos")) &&
        !/\.(lock|tmp)$/.test(src) &&
        !src.endsWith(".pid"),
    });
    rewritePaths(to, realRoot(root), ROOT_TOKEN);
  }
  writeFileSync(
    join(out, "recorded.json"),
    `${JSON.stringify({ commit: fixture.commit, recordedAt, by: `bun scripts/recordInstallFixture.ts ${fixture.name}`, contents: fixture.contents }, null, 2)}\n`,
  );
};

try {
  await run(fixture.record);
  process.stdout.write(`recorded ${fixture.name} into test/fixtures/installs/${fixture.name}\n`);
} finally {
  if (existsSync(worktree)) git(checkout, "worktree", "remove", "--force", worktree);
  // PURR_RECORD_KEEP=1 keeps the run's directory, to see what the old build wrote.
  if (process.env.PURR_RECORD_KEEP === "1") process.stdout.write(`kept ${root}\n`);
  else rmSync(root, { recursive: true, force: true });
}
