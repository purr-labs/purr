// Spec 2026-09-24 §2's seven GitHub-verified scenarios, rebuilt locally: one
// repo, one branch per scenario, a "review" recorded at each branch's head,
// then `main` moves and each branch changes as the table says. The expected
// patch lines are the ones GitHub showed (rows 1–2) and the replay produced
// (rows 3–7), verified live on 2026-09-24.

import { sessionChangeOf } from "./sessionChange.ts";
import { PROVIDER_COLUMNS } from "../../src/providers/capabilities.ts";
import { execFileSync } from "node:child_process";
import { writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

import type { GitHubSession } from "../../src/review.ts";
import { withLedger } from "./ledger.ts";
import { fakeAccount } from "./fakeGitHubEngine.ts";

import { createDisposerScope } from "../../src/cache.ts";

export interface SinceScenario {
  name: string;
  /** The reviewed commit R. */
  reviewed: string;
  head: string;
  /** The session's merge base B: merge-base(head, main). */
  base: string;
  expectedBaseline: "exact" | "replayed";
  expectedStatus: "changes" | "unchanged";
  /** Every `+`/`-` content line of `git diff T head`, in order. */
  expectedLines: string[];
}

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();

export const buildSinceScenarios = (root: string): SinceScenario[] => {
  const commit = (message: string): string => {
    sh(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
    return sh(root, "git rev-parse HEAD");
  };
  sh(root, "git init -q -b main");
  for (const f of ["a", "b", "c", "d", "e", "f", "g"]) {
    writeFileSync(join(root, `${f}.txt`), "line 1\nline 2\nline 3\n");
  }
  writeFileSync(join(root, "upstream.txt"), "upstream v1\n");
  commit("init");

  const branch = (name: string, file: string, count: number): string => {
    sh(root, `git checkout -q -b ${name} main`);
    for (let i = 1; i <= count; i += 1) {
      appendFileSync(join(root, file), `${name} change ${i}\n`);
      commit(`${name}: change ${i}`);
    }
    return sh(root, "git rev-parse HEAD");
  };
  const reviewed = {
    s1: branch("s1", "a.txt", 2),
    s2: branch("s2", "b.txt", 2),
    s3: branch("s3", "c.txt", 2),
    s4: branch("s4", "d.txt", 2),
    s5: branch("s5", "e.txt", 2),
    s6: branch("s6", "f.txt", 3),
    s7: branch("s7", "g.txt", 3),
  };

  sh(root, "git checkout -q main");
  appendFileSync(join(root, "upstream.txt"), "upstream v2\n");
  commit("main: upstream change");

  sh(root, "git checkout -q s1");
  appendFileSync(join(root, "a.txt"), "s1 change 3\n");
  commit("s1: change 3");

  sh(root, "git checkout -q s2");
  sh(root, "git -c user.email=t@t -c user.name=t merge -q --no-edit main");
  appendFileSync(join(root, "b.txt"), "s2 change 3\n");
  commit("s2: change 3");

  sh(root, "git checkout -q s3");
  sh(root, "git -c user.email=t@t -c user.name=t rebase -q main");

  sh(root, "git checkout -q s4");
  sh(root, "git -c user.email=t@t -c user.name=t rebase -q main");
  appendFileSync(join(root, "d.txt"), "s4 edited during rebase\n");
  sh(root, "git add -A && git -c user.email=t@t -c user.name=t commit -q --amend --no-edit");

  sh(root, "git checkout -q s5");
  appendFileSync(join(root, "e.txt"), "s5 amended\n");
  sh(root, "git add -A && git -c user.email=t@t -c user.name=t commit -q --amend --no-edit");

  sh(root, "git checkout -q s6");
  sh(root, "git reset -q --hard HEAD~2");

  sh(root, "git checkout -q s7");
  sh(root, "git reset -q --soft main~1");
  appendFileSync(join(root, "g.txt"), "s7 extra\n");
  commit("s7: squashed");

  const at = (name: string) => {
    const head = sh(root, `git rev-parse ${name}`);
    return { head, base: sh(root, `git merge-base ${head} main`) };
  };
  return [
    {
      name: "s1 new commit",
      reviewed: reviewed.s1,
      ...at("s1"),
      expectedBaseline: "exact",
      expectedStatus: "changes",
      expectedLines: ["+s1 change 3"],
    },
    {
      name: "s2 merged main then new commit",
      reviewed: reviewed.s2,
      ...at("s2"),
      expectedBaseline: "replayed",
      expectedStatus: "changes",
      expectedLines: ["+s2 change 3"],
    },
    {
      name: "s3 rebased, no edits",
      reviewed: reviewed.s3,
      ...at("s3"),
      expectedBaseline: "replayed",
      expectedStatus: "unchanged",
      expectedLines: [],
    },
    {
      name: "s4 rebased with an edit",
      reviewed: reviewed.s4,
      ...at("s4"),
      expectedBaseline: "replayed",
      expectedStatus: "changes",
      expectedLines: ["+s4 edited during rebase"],
    },
    {
      name: "s5 amended",
      reviewed: reviewed.s5,
      ...at("s5"),
      expectedBaseline: "exact",
      expectedStatus: "changes",
      expectedLines: ["+s5 amended"],
    },
    {
      name: "s6 dropped commits",
      reviewed: reviewed.s6,
      ...at("s6"),
      expectedBaseline: "exact",
      expectedStatus: "changes",
      expectedLines: ["-s6 change 2", "-s6 change 3"],
    },
    {
      name: "s7 squashed plus an edit",
      reviewed: reviewed.s7,
      ...at("s7"),
      expectedBaseline: "exact",
      expectedStatus: "changes",
      expectedLines: ["+s7 extra"],
    },
  ];
};

/** The `+`/`-` content lines of `git diff from to` (no headers). */
export const patchLines = (root: string, from: string, to: string): string[] =>
  sh(root, `git diff ${from} ${to}`)
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line));

/**
 * A test double GitHubSession for a since-scenario repo: base and head with optional
 * review commits to populate reviewCommits.
 */
export const sessionFor = (
  root: string,
  s: { base: string; head: string },
  reviewCommits: string[],
  scope = createDisposerScope(),
): GitHubSession => {
  const account = fakeAccount();
  return {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "PR_x",
      number: 1,
      commits: [{ oid: s.head }],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    head: s.head,
    base: s.base,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }, { repo: "o/r", number: 1 }),
    dir: root,
    reviewCommits,
    owner: { scope, account },
    account,
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };
};
