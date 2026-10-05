// Scratch repositories for line-history tests: commit whole files, get oids.

import type { TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { tmpDir } from "./tmp.ts";

export interface HistoryRepo {
  root: string;
  git: (...args: string[]) => string;
  /** Writes `files` (null deletes), commits everything, returns the oid. */
  commit: (files: Record<string, string | null>, message?: string) => string;
}

export const historyRepo = (t: TestContext, prefix = "purr-history-"): HistoryRepo => {
  const root = tmpDir(t, prefix);
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  let tick = 0;
  const commit = (files: Record<string, string | null>, message = "change"): string => {
    for (const [path, content] of Object.entries(files)) {
      const full = join(root, path);
      if (content === null) rmSync(full, { force: true });
      else {
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
    }
    git("add", "-A");
    // Distinct, increasing timestamps keep blame's ordering deterministic.
    tick++;
    const date = `2020-01-01T00:00:${String(tick).padStart(2, "0")}Z`;
    execFileSync("git", ["commit", "-qm", message], {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    return git("rev-parse", "HEAD");
  };
  return { root, git, commit };
};

/** `n` distinct filler lines, long enough for git's move/copy thresholds. */
export const filler = (tag: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `const ${tag}Value${i} = computeSomething(${i}, "${tag}");`);
