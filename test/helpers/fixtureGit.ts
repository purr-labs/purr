// Allowlisted builder environment and runner for scratch fixtures.
// See docs/superpowers/specs/2026-10-12-git-fixture-templates-design.md §2.0

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { processTmpDir } from "./tmp.ts";

export const FIXED_DATE = "2026-01-01T00:00:00Z";

let emptyDir: string | null = null;

export const getEmptyDir = (): string => {
  if (!emptyDir) {
    const base = processTmpDir("purr-fixture-builder-");
    emptyDir = join(base, "empty");
    mkdirSync(emptyDir, { recursive: true });
  }
  return emptyDir;
};

/**
 * Builds an allowlisted environment constructed strictly from scratch (§2.0).
 * Nothing else passes through: no GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE,
 * object-directory variables, GIT_DEFAULT_HASH, or inherited GIT_CONFIG_* entries.
 */
export const getBuilderEnv = (options?: { fixedIdentity?: boolean }): NodeJS.ProcessEnv => {
  const empty = getEmptyDir();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: empty,
    XDG_CONFIG_HOME: empty,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TEMPLATE_DIR: empty,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "maintenance.auto",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "gc.auto",
    GIT_CONFIG_VALUE_1: "0",
  };
  if (options?.fixedIdentity) {
    env.GIT_AUTHOR_DATE = FIXED_DATE;
    env.GIT_COMMITTER_DATE = FIXED_DATE;
    env.GIT_AUTHOR_NAME = "scratch";
    env.GIT_AUTHOR_EMAIL = "scratch@example.invalid";
    env.GIT_COMMITTER_NAME = "scratch";
    env.GIT_COMMITTER_EMAIL = "scratch@example.invalid";
  }
  return env;
};

/** Runs a git command in the §2.0 allowlisted builder environment with fixed identities. */
export const builderGit = (...args: string[]): string =>
  execFileSync("git", args, {
    encoding: "utf8",
    env: getBuilderEnv({ fixedIdentity: true }),
  }).trim();

/** Runs a git command in the §2.0 allowlisted builder environment without fixed identities (e.g. initRepo). */
export const builderGitInit = (...args: string[]): string =>
  execFileSync("git", args, {
    encoding: "utf8",
    env: getBuilderEnv({ fixedIdentity: false }),
  }).trim();

/** Runs a git command in the builder environment ignoring standard output and warnings. */
export const builderGitQuiet = (...args: string[]): void => {
  execFileSync("git", args, {
    stdio: ["ignore", "ignore", "ignore"],
    env: getBuilderEnv({ fixedIdentity: false }),
  });
};
