// What a scenario must hold beyond what loading it checks (`loadDemoScenario`): checks that
// need its history written as git objects. The repository is built twice, in two places, and
// must come out the same (the demo's commits are the same on every machine). Each seeded thread
// must sit on a line the change's diff shows, as a comment the viewer writes would have to
// (`shownIn`). The fix target must be a line the author's push changes.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitText } from "../../git.ts";
import { buildDemoRepository, shownIn } from "./repository.ts";
import type { DemoScenario } from "./scenarios.ts";

/** Every problem `scenario`'s built history shows, each as `<scenario>: <where>: <what>`. */
export const validateDemoScenario = async (scenario: DemoScenario): Promise<string[]> => {
  const problems: string[] = [];
  const problem = (where: string, message: string): void => {
    problems.push(`${scenario.id}: ${where}: ${message}`);
  };
  const scratch = await mkdtemp(join(tmpdir(), "purr-demo-validate-"));
  try {
    const repo = await buildDemoRepository(join(scratch, "one"), scenario);
    const again = await buildDemoRepository(join(scratch, "two"), scenario);
    if (JSON.stringify(repo.oids) !== JSON.stringify(again.oids)) {
      problem("history", "two builds made different commits: the history is not deterministic");
    }
    const git = (args: readonly string[]): Promise<string> => gitText(["-C", repo.dir, ...args]);
    const base = (await git(["merge-base", repo.main, repo.initialHead])).trim();
    for (const thread of scenario.threads) {
      const patch = await git(["diff", "-U3", base, repo.initialHead, "--", thread.path]);
      if (!shownIn(patch, { side: "RIGHT", line: thread.line })) {
        problem(
          `threads.${thread.id}`,
          `line ${thread.line} of ${thread.path} is not in the change's diff`,
        );
      }
    }
    // The change reapplied on the advanced main, before its fixes.
    const rebasedTip = repo.oids[`${scenario.history.change.at(-1)?.id ?? ""}@rebased`];
    const { fix } = scenario.targets;
    const fixPatch =
      rebasedTip === undefined
        ? ""
        : await git(["diff", "-U0", rebasedTip, repo.pushedHead, "--", fix.path]);
    if (!shownIn(fixPatch, { side: "RIGHT", line: fix.line })) {
      problem("targets.fix", `line ${fix.line} of ${fix.path} is not one the push's fixes change`);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return problems;
};
