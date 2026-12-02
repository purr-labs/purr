// Scratch repositories for line-history tests: commit whole files, get oids.

import type { TestContext } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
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

/**
 * A bare partial clone of `repo` (`filter`, blob:none by default) holding,
 * beyond what the filter keeps, only the objects `hydrate` names
 * (`<rev>:<path>` specs), downloaded here with lazy fetching on. With
 * `checkout`, a working clone instead, which also holds what checking out
 * the tip downloaded (its trees and files).
 */
export const partialClone = (
  t: TestContext,
  repo: HistoryRepo,
  {
    filter = "blob:none",
    hydrate = [],
    checkout = false,
  }: { filter?: string; hydrate?: string[]; checkout?: boolean } = {},
): string => {
  repo.git("config", "uploadpack.allowFilter", "true");
  const clone = join(tmpDir(t, "purr-history-partial-"), "c");
  execFileSync("git", [
    "clone",
    "-q",
    ...(checkout ? [] : ["--bare"]),
    `--filter=${filter}`,
    `file://${repo.root}`,
    clone,
  ]);
  for (const spec of hydrate) execFileSync("git", ["-C", clone, "cat-file", "-e", spec]);
  return clone;
};

let honoured: boolean | undefined;

/**
 * Skips `t` (and says so) on a git that fetches a partial clone's missing
 * objects despite `GIT_NO_LAZY_FETCH` in something these tests run: `walkEnv`
 * lists the versions, and blame's rename detection is the last to honour it.
 * The probe blames across a content-changing rename and checks the old blob
 * is still missing.
 */
export const skipIfGitFetchesRegardless = (t: TestContext): boolean => {
  if (honoured === undefined) {
    const repo = historyRepo(t, "purr-lazy-probe-");
    const body = filler("p", 8);
    repo.commit({ "old.ts": `${body.join("\n")}\n` });
    const old = repo.git("rev-parse", "HEAD:old.ts");
    repo.git("mv", "old.ts", "new.ts");
    repo.commit({ "new.ts": `${[...body, "extra"].join("\n")}\n` }, "rename");
    const clone = partialClone(t, repo, { hydrate: ["HEAD:new.ts"] });
    const env = { ...process.env, GIT_NO_LAZY_FETCH: "1" };
    const git = (...args: string[]) => spawnSync("git", ["-C", clone, ...args], { env }).status;
    git("blame", "--porcelain", "HEAD", "--", "new.ts");
    honoured = git("cat-file", "-e", old) !== 0;
  }
  if (!honoured) t.skip("this git fetches missing objects regardless");
  return !honoured;
};
