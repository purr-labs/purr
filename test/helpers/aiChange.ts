// A small change for tests of what a model is asked about it and can read of it.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import type { RepoSides } from "../../src/ai/tools/repo.ts";
import { builderGit } from "./fixtureGit.ts";
import { tmpDir } from "./tmp.ts";

export const numbered = (count: number, word = "line"): string[] =>
  Array.from({ length: count }, (_, index) => `${word} ${String(index + 1)}`);

export const file = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

type Files = Record<string, string | null>;

/** A repository with two commits: `before`'s files, then `after`'s changes (null removes one). */
export const changeOf = (t: TestContext, before: Files, after: Files): RepoSides => {
  const dir = tmpDir(t, "purr-ai-change-");
  builderGit("init", "-q", "-b", "main", dir);
  const commit = (files: Files): string => {
    for (const [path, content] of Object.entries(files)) {
      const at = join(dir, path);
      mkdirSync(dirname(at), { recursive: true });
      if (content === null) rmSync(at);
      else writeFileSync(at, content);
    }
    builderGit("-C", dir, "add", "-A");
    builderGit("-C", dir, "commit", "-qm", "change");
    return builderGit("-C", dir, "rev-parse", "HEAD");
  };
  return { dir, before: commit(before), after: commit(after) };
};

const LONG = numbered(1000);

/**
 * A change that edits `src/long.ts` at lines 50 and 500, renames `old.ts` to `new.ts` with an
 * edit, removes `gone.ts`, and leaves `same.ts` and the binary `logo.bin` alone.
 */
export const change = (t: TestContext): RepoSides =>
  changeOf(
    t,
    {
      "src/long.ts": file(LONG),
      "old.ts": file(numbered(20, "moved")),
      "gone.ts": file(["const gone = 1;", "const also = 2;"]),
      "same.ts": file(["const same = 1;"]),
      "logo.bin": "\0\0\0",
    },
    {
      "src/long.ts": file(LONG.with(49, "fifty").with(499, "five hundred")),
      "old.ts": null,
      "new.ts": file(["first", ...numbered(20, "moved")]),
      "gone.ts": null,
    },
  );
