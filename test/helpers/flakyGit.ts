// A `git` wrapper first on PATH that passes everything to the real git,
// except that one subcommand (optionally only with a given first argument)
// exits 128 while failing is on, and that counts the gits it is asked to run
// and the failures it injects: how tests make a lookup fail and confirm that
// it did, or see that none ran, without touching the repository.
// Matching skips the leading `-C <dir>` and `-c <key=value>` pairs (purr's pinned
// configuration precedes every subcommand); the real git always gets the
// original argv. When options.glob is used, the subcommand and firstArg
// arguments are ignored and the wrapper matches the remaining arguments using
// `case "$*" in <glob>`.

import type { TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpDir } from "./tmp.ts";

export interface FlakyGit {
  fail: () => void;
  heal: () => void;
  /** How many gits have run since the wrapper went on PATH. */
  calls: () => number;
  /** How many injected failures have run since the wrapper went on PATH. */
  failures: () => number;
}

export interface FlakyGitOptions {
  glob?: string;
  /**
   * The test arms the failure to prove the run never happens (a cache hit):
   * the wrapper then checks that nothing matched, instead of that something did.
   */
  proveUnused?: boolean;
}

export const flakyGit = (
  t: TestContext,
  subcommand: string,
  firstArg?: string,
  options?: FlakyGitOptions,
): FlakyGit => {
  // Registered before `tmpDir`'s cleanup, so it runs while the count exists.
  let armed = false;
  let failedCount = (): number => 0;
  t.after(() => {
    // A wrapper that was told to fail and matched nothing tested nothing:
    // the argv it expects no longer looks like the one purr builds.
    if (!armed) return;
    if (options?.proveUnused) {
      if (failedCount() > 0)
        throw new Error(`flakyGit: a ${subcommand} run was expected not to happen`);
    } else if (failedCount() === 0) {
      throw new Error(`flakyGit: failing was on, but no ${subcommand} run was failed`);
    }
  });
  const bin = tmpDir(t, "purr-fakegit-");
  const marker = join(bin, "fail");
  const log = join(bin, "calls");
  const failed = join(bin, "failed");
  writeFileSync(log, "");
  writeFileSync(failed, "");
  failedCount = () => readFileSync(failed, "utf8").length;
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const script = join(bin, "git");
  const argTest = firstArg === undefined ? "" : ` && [ "$2" = "${firstArg}" ]`;
  const test = options?.glob
    ? `case "$*" in\n      ${options.glob}) return 0 ;;\n    esac\n    return 1`
    : `[ "$1" = "${subcommand}" ]${argTest}`;
  const matchCondition = `match_args() {\n    while [ "$1" = "-C" ] || [ "$1" = "-c" ]; do shift 2; done\n    ${test}\n  }\n  if match_args "$@"; then echo >> "${failed}"; exit 128; fi`;
  writeFileSync(
    script,
    `#!/bin/sh\necho >> "${log}"\nif [ -e "${marker}" ]; then\n  ${matchCondition}\nfi\nexec "${realGit}" "$@"\n`,
  );
  chmodSync(script, 0o755);
  const prev = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prev ?? ""}`;
  t.after(() => {
    process.env.PATH = prev;
  });
  return {
    fail: () => {
      armed = true;
      writeFileSync(marker, "");
    },
    heal: () => rmSync(marker, { force: true }),
    calls: () => readFileSync(log, "utf8").length,
    failures: () => readFileSync(failed, "utf8").length,
  };
};

/** `flakyGit` failing `cat-file`. */
export const flakyCatFile = (t: TestContext): FlakyGit => flakyGit(t, "cat-file");

/** `flakyGit` failing `cat-file blob`: blob contents, while lookups answer. */
export const flakyBlobRead = (t: TestContext): FlakyGit => flakyGit(t, "cat-file", "blob");

/** `flakyGit` failing the diff of two blobs that a line map is read from. */
export const flakyLineMap = (t: TestContext, options?: FlakyGitOptions): FlakyGit =>
  flakyGit(t, "diff", undefined, { ...options, glob: "diff*-U0*" });
