// The messages of the commits a model is told of, read from the clone at once.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { commitTexts, OutputTooLongError, RevisionMissingError } from "../src/git.ts";
import { builderGit, getBuilderEnv } from "./helpers/fixtureGit.ts";
import { tmpDir } from "./helpers/tmp.ts";

const MANY = 1024 * 1024;

void test("each commit has who wrote it and its whole message, in the order asked for", async (t) => {
  const dir = tmpDir(t, "purr-commit-texts-");
  builderGit("init", "-q", "-b", "main", dir);
  let day = 0;
  const commit = (message: string): string => {
    day += 1;
    const env = {
      ...getBuilderEnv({ fixedIdentity: true }),
      GIT_COMMITTER_DATE: `2026-01-0${String(day)}T00:00:00Z`,
    };
    writeFileSync(join(dir, "message"), message);
    const args = ["commit", "-q", "--allow-empty", "--allow-empty-message", "-F", "message"];
    args.push("--cleanup=verbatim", "--author=Mona L. <mona@example.com>");
    execFileSync("git", args, { cwd: dir, env });
    return builderGit("-C", dir, "rev-parse", "HEAD").trim();
  };
  const first = commit("Spell é\n\nBecause.\n\ncommit 1234\n%H <tag>\n");
  const empty = commit("");
  const last = commit("Last");
  const options = { dir, signal: AbortSignal.timeout(10_000) };

  const texts = await commitTexts([first, last, empty], MANY, options);
  assert.deepEqual(
    texts.map(({ oid, author, message }) => [oid, author, message.trimEnd()]),
    [
      [first, "Mona L.", "Spell é\n\nBecause.\n\ncommit 1234\n%H <tag>"],
      [last, "Mona L.", "Last"],
      [empty, "Mona L.", ""],
    ],
  );
  assert.deepEqual(await commitTexts([], MANY, options), []);
  await assert.rejects(commitTexts([last, "1".repeat(40)], MANY, options), RevisionMissingError);
  await assert.rejects(commitTexts([first], 10, options), OutputTooLongError);
  await assert.rejects(commitTexts([first], MANY, { dir, signal: AbortSignal.abort() }));
});
