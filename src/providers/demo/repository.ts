// A demo scenario's origin repository, built from its history (`scenarios.ts`) in the local
// provider namespace: a bare repository whose objects are written directly (blobs, trees, and
// commits with fixed authors and times), so the same scenario makes the same commits on every
// machine. Every commit the demo can show is pinned under `refs/demo/`, outside the change's own
// ref prefix, so a clone can always fetch it; the change's own refs are its provider state's alone.

import { mkdirSync } from "node:fs";
import { DEMO_PROVIDER, type Side } from "@purr/api-types";
import { git, gitText } from "../../git.ts";
import { ensureLocalProvidersRoot, localOriginDir, requireCanonical } from "../local/namespace.ts";
import type { DemoBuiltCommit, DemoScenario, DemoTree } from "./scenarios.ts";

/** The commits a scenario's change is made of, by oid. */
export interface DemoRepository {
  /** The origin's directory. */
  readonly dir: string;
  /** `main` as the change finds it. */
  readonly main: string;
  /** The change's head as first opened, and its commits (oldest first). */
  readonly initialHead: string;
  readonly initialCommits: readonly string[];
  /** The change's head once its author pushed, and its commits (oldest first). */
  readonly pushedHead: string;
  readonly pushedCommits: readonly string[];
  /** Every commit, by the scenario's id for it (`<commitId>`, or `<commitId>@rebased`). */
  readonly oids: Readonly<Record<string, string>>;
}

/** Git writes the demo's objects as: plain, with no hooks or settings of the user's. */
const run = (dir: string, args: readonly string[], input?: string): Promise<string> =>
  gitText(["-C", dir, ...args], input).then((out) => out.trim());

/** Writes `tree` (repository path → content) as nested trees: the root tree's oid. */
const writeTree = async (dir: string, tree: DemoTree): Promise<string> => {
  const files = new Map<string, string>();
  const subdirs = new Map<string, Map<string, string>>();
  for (const [path, content] of tree) {
    const slash = path.indexOf("/");
    if (slash < 0) {
      files.set(path, content);
      continue;
    }
    const head = path.slice(0, slash);
    const nested = subdirs.get(head) ?? new Map<string, string>();
    nested.set(path.slice(slash + 1), content);
    subdirs.set(head, nested);
  }
  const entries: string[] = [];
  for (const [name, content] of files) {
    entries.push(
      `100644 blob ${await run(dir, ["hash-object", "-w", "--stdin"], content)}\t${name}`,
    );
  }
  for (const [name, nested] of subdirs) {
    entries.push(`040000 tree ${await writeTree(dir, nested)}\t${name}`);
  }
  return run(dir, ["mktree"], `${entries.join("\n")}\n`);
};

/** `commit` on `parent` as a raw commit object: its author and time are the scenario's own. */
const writeCommit = async (
  dir: string,
  commit: DemoBuiltCommit,
  parent: string | null,
): Promise<string> => {
  const seconds = Math.floor(Date.parse(commit.at) / 1000);
  const who = `${commit.author} <${commit.author}@demo.invalid> ${seconds} +0000`;
  const text = [
    `tree ${await writeTree(dir, commit.tree)}`,
    ...(parent === null ? [] : [`parent ${parent}`]),
    `author ${who}`,
    `committer ${who}`,
    "",
    commit.message.endsWith("\n") ? commit.message.slice(0, -1) : commit.message,
    "",
  ].join("\n");
  return run(dir, ["hash-object", "-t", "commit", "-w", "--stdin"], text);
};

/** Writes `commits` in order on `parent`, recording each in `oids`: their oids, oldest first. */
const writeChain = async (
  dir: string,
  commits: readonly DemoBuiltCommit[],
  parent: string | null,
  oids: Record<string, string>,
): Promise<string[]> => {
  const written: string[] = [];
  let at = parent;
  for (const commit of commits) {
    at = await writeCommit(dir, commit, at);
    oids[commit.id] = at;
    written.push(at);
  }
  return written;
};

/** Writes `scenario`'s history into the bare repository `dir` (made if missing) and pins it. */
export const buildDemoRepository = async (
  dir: string,
  scenario: DemoScenario,
): Promise<DemoRepository> => {
  mkdirSync(dir, { recursive: true });
  await git("-C", dir, "init", "-q", "--bare", ".");
  const oids: Record<string, string> = {};
  const { history } = scenario;
  const started = (await writeChain(dir, history.base, null, oids)).at(-1) ?? null;
  const initialCommits = await writeChain(dir, history.change, started, oids);
  const main = (await writeChain(dir, history.main, started, oids)).at(-1);
  if (main === undefined) throw new Error(`${scenario.id}: the scenario's main never advances`);
  const pushedCommits = await writeChain(dir, history.pushed, main, oids);
  const initialHead = initialCommits.at(-1);
  const pushedHead = pushedCommits.at(-1);
  if (initialHead === undefined || pushedHead === undefined) {
    throw new Error(`${scenario.id}: the scenario has a change with no commits`);
  }
  // Pinned, so every commit the demo shows stays fetchable whatever its change does.
  for (const [ref, oid] of [
    ["refs/demo/main", main],
    ["refs/demo/initial", initialHead],
    ["refs/demo/pushed", pushedHead],
  ] as const) {
    await git("-C", dir, "update-ref", ref, oid);
  }
  return { dir, main, initialHead, initialCommits, pushedHead, pushedCommits, oids };
};

// oxlint-disable-next-line purr/no-adhoc-state -- index: each origin's one build in this process, by directory
const builds = new Map<string, Promise<DemoRepository>>();

/**
 * `scenario`'s origin for its change `name` (`demoChangeName`, which carries the history's
 * version, so one origin holds one history), built on first use in this process.
 */
export const demoRepository = (scenario: DemoScenario, name: string): Promise<DemoRepository> => {
  ensureLocalProvidersRoot("state");
  const dir = localOriginDir(DEMO_PROVIDER, name);
  const known = builds.get(dir);
  if (known !== undefined) return known;
  // Checked before anything is made, so nothing is created where a link would lead.
  requireCanonical(dir);
  const building = buildDemoRepository(dir, scenario).catch((error: unknown) => {
    builds.delete(dir);
    throw error;
  });
  builds.set(dir, building);
  return building;
};

/** Whether `patch` (a unified diff, context included) shows `anchor`'s line on its side. */
export const shownIn = (patch: string, anchor: { side: Side; line: number }): boolean =>
  [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].some((hunk) => {
    const [start, count] =
      anchor.side === "LEFT" ? [hunk[1], hunk[2] ?? "1"] : [hunk[3], hunk[4] ?? "1"];
    return anchor.line >= Number(start) && anchor.line < Number(start) + Number(count);
  });
