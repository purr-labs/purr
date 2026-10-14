// A `git` wrapper first on PATH that holds ONE matching call's answer: the
// real git runs at once and its output is captured, then delivery waits until
// the test releases it. How a test makes a read that started before some
// change (a clone's history completing) land after it, with the old answer —
// the interleaving an async cache must not publish. Every other call passes
// straight through, so reads after the held one are never held by accident.

import type { TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpDir } from "./tmp.ts";

/**
 * The wrapper's waits are bounded: a test that hits its timeout never runs
 * `t.after`, and a shell that waited on a release no one will give — or
 * counted slots in a directory no one will recreate — would outlive the whole
 * run. So each loop ends when the barrier directory is gone, and the release
 * wait ends after this many 10 ms naps (five minutes) by delivering anyway.
 */
const MAX_RELEASE_NAPS = 30_000;

export interface GitBarrier {
  /** Resolves once the held call's git has run and its answer is captured. */
  captured: () => Promise<void>;
  /** Lets the held call deliver its captured answer. */
  release: () => void;
}

/**
 * Holds the `skip + 1`-th call whose arguments match `caseGlob` (a shell
 * `case` pattern over `"$*"`), for the test's duration.
 */
export const installGitBarrier = (t: TestContext, caseGlob: string, skip = 0): GitBarrier => {
  // A call still held when the test ends is let go by the directory's removal:
  // the release wait sees it gone and ends.
  const bin = tmpDir(t, "purr-fakegit-barrier-");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const seen = join(bin, "seen");
  const claim = join(bin, "claim");
  const out = join(bin, "out");
  const capturedFile = join(bin, "captured");
  const releaseFile = join(bin, "release");
  mkdirSync(seen);
  const script = join(bin, "git");
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      'case "$*" in',
      `  ${caseGlob})`,
      // Orphaned once the test is over and its directory removed: just be git.
      `    [ -d ${JSON.stringify(bin)} ] || exec "${realGit}" "$@"`,
      // Counted with mkdir, which is atomic: concurrent calls never share a slot.
      "    n=0",
      `    while ! mkdir ${JSON.stringify(seen)}/$n 2>/dev/null; do`,
      `      [ -d ${JSON.stringify(seen)} ] || exec "${realGit}" "$@"`,
      "      n=$((n+1))",
      "    done",
      `    if [ "$n" -eq ${skip} ] && mkdir ${JSON.stringify(claim)} 2>/dev/null; then`,
      `      "${realGit}" "$@" > ${JSON.stringify(out)}`,
      "      status=$?",
      `      : > ${JSON.stringify(capturedFile)}`,
      "      naps=0",
      `      while [ ! -f ${JSON.stringify(releaseFile)} ]; do`,
      `        [ -d ${JSON.stringify(bin)} ] || break`,
      "        naps=$((naps+1))",
      `        [ "$naps" -lt ${MAX_RELEASE_NAPS} ] || break`,
      "        sleep 0.01",
      "      done",
      `      cat ${JSON.stringify(out)} 2>/dev/null`,
      "      exit $status",
      "    fi",
      "    ;;",
      "esac",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  const prev = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${prev ?? ""}`;
  const release = (): void => {
    if (existsSync(bin)) writeFileSync(releaseFile, "");
  };
  t.after(() => {
    process.env.PATH = prev;
  });
  return {
    captured: async () => {
      for (let i = 0; i < 3000 && !existsSync(capturedFile); i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (!existsSync(capturedFile)) throw new Error(`no git call matched ${caseGlob}`);
    },
    release,
  };
};
