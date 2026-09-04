import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { execFileSync } from "node:child_process";

import { currentRepoOrNull } from "../src/github.ts";
import { remoteRepoOf } from "../src/git.ts";

const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
};

/** A fake `gh` answering `repo view --json nameWithOwner`, first on PATH. */
const installFakeGh = (t: TestContext, script: string): void => {
  const bin = mkdtempSync(join(tmpdir(), "purr-fake-gh-"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "gh"), 0o755);
  withEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
};

void test("cwd repo resolution follows gh's base-repo pick, not the origin remote", (t) => {
  // A fork clone: origin points at the fork, but gh resolves the base repo
  // (preferring the upstream remote). Bare PR numbers and /api/prs/recent
  // must scope to what gh says — psf/requests — never to the origin URL.
  const root = mkdtempSync(join(tmpdir(), "purr-fork-"));
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", [
    "-C",
    root,
    "remote",
    "add",
    "origin",
    "https://github.com/someone/requests.git",
  ]);
  installFakeGh(
    t,
    `if [ "$1 $2" = "repo view" ]; then echo '{"nameWithOwner":"psf/requests"}'; else exit 1; fi`,
  );

  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));

  assert.equal(remoteRepoOf(root), "someone/requests", "origin names the fork");
  assert.equal(currentRepoOrNull(), "psf/requests", "gh names the base repo");
});

void test("currentRepoOrNull is null when gh cannot resolve a repo", (t) => {
  installFakeGh(t, "exit 1");
  assert.equal(currentRepoOrNull(), null);
});
