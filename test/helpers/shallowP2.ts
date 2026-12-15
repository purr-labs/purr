import type { TestContext } from "node:test";
import { PROVIDER_COLUMNS } from "../../src/providers/capabilities.ts";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { tmpDir } from "./tmp.ts";
import { buildShapes } from "./prRelativeScenarios.ts";
import { sessionFor } from "./sinceScenarios.ts";
import type { GitHubSession } from "../../src/review.ts";

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();

import { createScopeDeps } from "../../src/scopeResolver.ts";
import { createDisposerScope } from "../../src/cache.ts";

export const shallowP2 = (
  t: TestContext,
): {
  origin: string;
  clone: string;
  p2: ReturnType<typeof buildShapes>["p2"];
  session: GitHubSession;
} => {
  const origin = tmpDir(t, "purr-shallow-refresh-ranges-origin-");
  const shapes = buildShapes(origin);
  const p2 = shapes.p2;
  sh(origin, "git config uploadpack.allowAnySHA1InWant true");
  const clones = tmpDir(t, "purr-shallow-refresh-ranges-");
  sh(clones, `git clone -q --no-local --depth=2 --branch p2 ${origin} c`);
  const clone = join(clones, "c");

  sh(clone, `git fetch -q --depth=2 origin ${p2.change1} ${p2.change2} ${p2.merge} ${p2.change3}`);

  const commits = [p2.change1, p2.change2, p2.merge, p2.change3];
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const session = sessionFor(clone, { base: p2.base, head: p2.change3 }, commits, scope);
  const scopeDeps = createScopeDeps({ account: session.account, scope });
  session.owner = { scope, account: session.account };
  session.deps = {
    capabilities: PROVIDER_COLUMNS.github,
    youLogins: () => undefined,
    scope,
    scopeDeps,
  };

  session.pr = {
    ...session.pr,
    commits: commits.map((oid) => ({ oid })),
  };

  return { origin, clone, p2, session };
};
