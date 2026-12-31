// A small change for tests of what a model is asked about it and can read of it.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import type { FeatureContext } from "../../src/ai/features/feature.ts";
import type { AboutChange } from "../../src/ai/about.ts";
import { allFound, followPlaces } from "../../src/ai/follow.ts";
import type { RepoSides } from "../../src/ai/tools/repo.ts";
import { aboutOf } from "./aiAbout.ts";
import { builderGit } from "./fixtureGit.ts";
import { tmpDir } from "./tmp.ts";

export const numbered = (count: number, word = "line"): string[] =>
  Array.from({ length: count }, (_, index) => `${word} ${String(index + 1)}`);

export const file = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

export type Files = Record<string, string | null>;

/** A repository with a commit for each of `versions`, each changing the one before (null removes). */
export const historyOf = (
  t: TestContext,
  versions: readonly Files[],
): { dir: string; oids: string[] } => {
  const dir = tmpDir(t, "purr-ai-change-");
  builderGit("init", "-q", "-b", "main", dir);
  const oids = versions.map((files) => {
    for (const [path, content] of Object.entries(files)) {
      const at = join(dir, path);
      mkdirSync(dirname(at), { recursive: true });
      if (content === null) rmSync(at);
      else writeFileSync(at, content);
    }
    builderGit("-C", dir, "add", "-A");
    builderGit("-C", dir, "commit", "--allow-empty", "-qm", "change");
    return builderGit("-C", dir, "rev-parse", "HEAD");
  });
  return { dir, oids };
};

/** A repository with two commits: `before`'s files, then `after`'s changes (null removes one). */
export const changeOf = (t: TestContext, before: Files, after: Files): RepoSides => {
  const { dir, oids } = historyOf(t, [before, after]);
  return { dir, before: oids[0]!, after: oids[1]! };
};

/** `repo` as a feature is asked about it, by a page that may name both its versions. */
export const contextOf = (
  repo: RepoSides,
  description = "",
  about: AboutChange = aboutOf(),
): FeatureContext => {
  const known = [repo.before, repo.after];
  const isKnown = async (rev: string) => (known.includes(rev) ? rev : null);
  const sides = { left: repo.before, right: repo.after };
  const find: FeatureContext["find"] = async (places, signal) =>
    await followPlaces(repo.dir, places, sides, "exact", isKnown, signal);
  return {
    repo,
    title: "Spell numbers",
    description,
    isPart: false,
    about,
    signal: new AbortController().signal,
    find,
    carried: async () => {
      throw new Error("Nothing is carried over here");
    },
    follow: async (places) => allFound(await find(places)),
  };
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
