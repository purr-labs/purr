// A second process for the clone tests: opens one repository's cache clone as a session does
// (`resolveRepoDir`, a real bare `git clone`), once per cache directory it is given. Before each
// clone it says so on stdout and waits for a line on stdin, so the test lets two processes make
// their clones at the same moment, each having already chosen its directory.
import { execFile } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import { createDisposerScope } from "../../src/cache.ts";
import { remoteRepoOf } from "../../src/git.ts";
import { resolveRepoDir } from "../../src/sessions.ts";
import { fakeAccount } from "./fakeGitHubEngine.ts";

const [host = "", owner = "", repo = "", origin = "", ...caches] = process.argv.slice(2);
const say = (message: object): void => console.log(JSON.stringify(message));
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();

const account = fakeAccount();
const scope = createDisposerScope();
for (const cache of caches) {
  process.env.PURR_CACHE_DIR = cache;
  try {
    const dir = await resolveRepoDir(
      { owner, repo, number: 1 },
      {
        host,
        account,
        scope,
        cwd: () => cache,
        remoteRepoOf,
        savedSessions: () => [],
        exists: existsSync,
        remove: (slot) => rmSync(slot, { recursive: true, force: true }),
        clone: async (_name, slot) => {
          say({ at: "clone" });
          await lines.next();
          await promisify(execFile)("git", ["clone", "-q", "--bare", origin, slot]);
        },
      },
    );
    say({ dir });
  } catch (error) {
    say({ error: String(error) });
  }
}
process.exit(0);
