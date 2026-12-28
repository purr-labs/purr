// Design 2026-10-01: a replay conflict resolves path by path to the scope's
// left side, and the server labels exactly those files, in views and diffs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { sessionFor } from "./helpers/sinceScenarios.ts";
import { ALL_SCOPE_PARAMS, ensureScopesForRequest } from "../src/requestScopes.ts";
import { diffFor, rangeView } from "../src/review.ts";
import { resolvedScope } from "../src/scopeResolver.ts";

const sh = (cwd: string, c: string): string =>
  execFileSync("/bin/sh", ["-c", c], { cwd, encoding: "utf8" }).trim();
const G = "git -c user.email=t@t -c user.name=t";

/**
 * The PR edits f.txt and kept.txt; the base then deletes f.txt and edits
 * other.txt; the PR merges the base, accepting the deletion, then edits
 * kept.txt again.
 */
const modifyDeleteRepo = (root: string) => {
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "f.txt"), "f\n");
  writeFileSync(join(root, "kept.txt"), "k\n");
  writeFileSync(join(root, "other.txt"), "o\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b pr && echo pr >> f.txt && echo pr >> kept.txt`);
  sh(root, `${G} commit -qam 'pr edits f and kept'`);
  const reviewed = sh(root, "git rev-parse HEAD");
  sh(root, `git checkout -q main && git rm -q f.txt && echo base >> other.txt`);
  sh(root, `${G} commit -qam 'main deletes f, edits other'`);
  sh(
    root,
    `git checkout -q pr && (${G} merge -q --no-edit main || true) && git rm -q f.txt && ${G} commit -q --no-edit`,
  );
  sh(root, `echo later >> kept.txt && ${G} commit -qam 'pr edits kept again'`);
  const head = sh(root, "git rev-parse HEAD");
  return { reviewed, head, base: sh(root, `git merge-base ${head} main`) };
};

void test("a since view over a modify/delete replay labels only the conflicted file", async (t) => {
  const root = tmpDir(t, "purr-replay-conflict-");
  const r = modifyDeleteRepo(root);
  const session = sessionFor(root, { base: r.base, head: r.head }, [r.reviewed]);
  await ensureScopesForRequest(
    session,
    new URL(`http://x/?since=${r.reviewed}`),
    null,
    ALL_SCOPE_PARAMS,
  );
  const resolved = await resolvedScope(session, `since:${r.reviewed}`);
  assert.equal(resolved.baseline, "replayed");
  const view = await rangeView(session, resolved, "shown");
  assert.deepEqual(
    view.files.map((file) => [file.path, file.replayConflict === true]),
    [
      ["f.txt", true],
      ["kept.txt", false],
    ],
  );
  // The labeled file's left side is the reviewed version, so its commit is the reviewed one.
  assert.equal(view.files.find((file) => file.path === "f.txt")?.leftCommit, r.reviewed);
  const diff = await diffFor(session, { scope: resolved });
  assert.deepEqual(
    diff.files.map((file) => [file.oldPath ?? file.path, file.replayConflict === true]),
    [
      ["f.txt", true],
      ["kept.txt", false],
    ],
  );
});

void test("a content conflict the author resolved to the base's lines is labeled, and base-only files stay out", async (t) => {
  const root = tmpDir(t, "purr-replay-content-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "shared.txt"), "a\nline\nz\n");
  writeFileSync(join(root, "base-only.txt"), "b\n");
  writeFileSync(join(root, "mine.txt"), "m\n");
  sh(root, `git add -A && ${G} commit -qm init`);
  sh(root, `git checkout -q -b pr && sed -i 's/^line$/line-pr/' shared.txt`);
  sh(root, `${G} commit -qam 'pr edits shared'`);
  const reviewed = sh(root, "git rev-parse HEAD");
  sh(
    root,
    `git checkout -q main && sed -i 's/^line$/line-base/' shared.txt && echo more >> base-only.txt`,
  );
  sh(root, `${G} commit -qam 'main edits shared and base-only'`);
  // The author's merge takes the base's line, then edits mine.txt.
  sh(root, `git checkout -q pr && (${G} merge -q --no-edit main || true)`);
  sh(root, `git checkout --theirs shared.txt && git add shared.txt && ${G} commit -q --no-edit`);
  sh(root, `echo later >> mine.txt && ${G} commit -qam 'pr edits mine'`);
  const head = sh(root, "git rev-parse HEAD");
  const base = sh(root, `git merge-base ${head} main`);
  const session = sessionFor(root, { base, head }, [reviewed]);
  await ensureScopesForRequest(
    session,
    new URL(`http://x/?since=${reviewed}`),
    null,
    ALL_SCOPE_PARAMS,
  );
  const view = await rangeView(session, await resolvedScope(session, `since:${reviewed}`), "shown");
  assert.equal(view.baseline, "replayed");
  assert.deepEqual(
    view.files.map((file) => [file.path, file.replayConflict === true]),
    [
      ["mine.txt", false],
      ["shared.txt", true],
    ],
  );
});
