import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sh = (cwd: string, c: string): string =>
  execFileSync("/bin/sh", ["-c", c], { cwd, encoding: "utf8" }).trim();
const G = "git -c user.email=t@t -c user.name=t";
/** Git with an argument list: what a commit message or a revision goes through, never a shell line. */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

export interface Shapes {
  root: string;
  /** PR 2: clean merge from main. */
  p2: {
    change1: string;
    change2: string;
    merge: string;
    change3: string;
    base: string;
    expectedRangeFromMergePaths: string[];
    commits: string[];
  };
  /** PR 8: conflicting merge, resolved; then a later commit. */
  p8: { c1: string; merge: string; c2: string; base: string };
  /** PR 9: one file with a conflicting hunk AND a clean main hunk. */
  p9: { x: string; merge: string; base: string };
}

export const buildShapes = (root: string): Shapes => {
  const commit = (m: string) => {
    git(root, "add", "-A");
    git(root, "commit", "-qm", m);
    return git(root, "rev-parse", "HEAD");
  };
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "b.txt"), "line 1\nline 2\nline 3\n");
  writeFileSync(join(root, "upstream.txt"), "upstream v1\n");
  writeFileSync(join(root, "conf.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(root, "mix.txt"), "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n");
  commit("init");
  // PR 2
  sh(root, "git checkout -q -b p2 main");
  appendFileSync(join(root, "b.txt"), "p2 change 1\n");
  const change1 = commit("p2 1");
  appendFileSync(join(root, "b.txt"), "p2 change 2\n");
  const change2 = commit("p2 2");
  sh(root, "git checkout -q main");
  appendFileSync(join(root, "upstream.txt"), "upstream v2\n");
  commit("main v2");
  sh(root, `git checkout -q p2 && ${G} merge -q --no-edit main`);
  const merge2 = sh(root, "git rev-parse HEAD");
  appendFileSync(join(root, "b.txt"), "p2 change 3\n");
  const change3 = commit("p2 3");
  // PR 8
  sh(root, "git checkout -q -b p8 main");
  sh(root, "sed -i 's/^two$/two-branch/' conf.txt");
  const c1 = commit("p8 two");
  sh(root, "git checkout -q main && sed -i 's/^two$/two-main/' conf.txt");
  commit("main two");
  sh(root, `git checkout -q p8 && (${G} merge -q --no-edit main || true)`);
  writeFileSync(join(root, "conf.txt"), "one\ntwo-resolved\nthree\n");
  sh(root, `git add conf.txt && ${G} commit -q --no-edit`);
  const merge8 = sh(root, "git rev-parse HEAD");
  sh(root, "sed -i 's/^three$/three-branch/' conf.txt");
  const c2 = commit("p8 three");
  // PR 9
  sh(root, "git checkout -q -b p9 main");
  sh(root, "sed -i 's/^l2$/l2-branch/' mix.txt");
  const x9 = commit("p9 l2");
  sh(root, "git checkout -q main && sed -i 's/^l2$/l2-main/; s/^l9$/l9-main/' mix.txt");
  commit("main l2 l9");
  sh(root, `git checkout -q p9 && (${G} merge -q --no-edit main || true)`);
  writeFileSync(join(root, "mix.txt"), "l1\nl2-resolved\nl3\nl4\nl5\nl6\nl7\nl8\nl9-main\nl10\n");
  sh(root, `git add mix.txt && ${G} commit -q --no-edit`);
  const merge9 = sh(root, "git rev-parse HEAD");
  const baseOf = (y: string) => git(root, "merge-base", y, "main");
  return {
    root,
    p2: {
      change1,
      change2,
      merge: merge2,
      change3,
      base: baseOf(change3),
      expectedRangeFromMergePaths: ["b.txt"],
      commits: [change1, change2, merge2, change3],
    },
    p8: { c1, merge: merge8, c2, base: baseOf(c2) },
    p9: { x: x9, merge: merge9, base: baseOf(merge9) },
  };
};

export const patchLines = (root: string, from: string, to: string): string[] =>
  git(root, "diff", from, to)
    .split("\n")
    .filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l));
