// The demo's origin repository, built from its content (`content.ts`) in the local provider
// namespace: a bare repository whose objects are written directly (blobs, trees, and commits with
// fixed authors and times), so the same content makes the same commits on every machine. Every
// commit the demo can show is pinned under `refs/demo/`, outside the change's own ref prefix, so a
// clone can always fetch it; the change's own refs are its provider state's alone.

import { mkdirSync } from "node:fs";
import { DEMO_PROVIDER } from "@purr/api-types";
import { git, gitText } from "../../git.ts";
import { ensureLocalProvidersRoot, localOriginDir, requireCanonical } from "../local/namespace.ts";
import {
  BASE_HISTORY,
  DEMO_NAME,
  INITIAL_COMMITS,
  MAIN_UPDATE,
  PUSHED_COMMITS,
  type DemoCommit,
  type DemoTree,
} from "./content.ts";

/** The commits the demo's change is made of, by oid. */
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
}

/** Git writes the demo's objects as: plain, with no hooks or settings of the user's. */
const run = (dir: string, args: readonly string[], input?: string): Promise<string> =>
  gitText(["-C", dir, ...args], input).then((out) => out.trim());

const writeBlob = (dir: string, content: string): Promise<string> =>
  run(dir, ["hash-object", "-w", "--stdin"], content);

/** Writes `tree` (repository path → content) as nested trees: the root tree's oid. */
const writeTree = async (dir: string, tree: DemoTree): Promise<string> => {
  const files = new Map<string, string>();
  const subdirs = new Map<string, Record<string, string>>();
  for (const [path, content] of Object.entries(tree)) {
    const slash = path.indexOf("/");
    if (slash < 0) {
      files.set(path, content);
      continue;
    }
    const head = path.slice(0, slash);
    const nested = subdirs.get(head) ?? {};
    nested[path.slice(slash + 1)] = content;
    subdirs.set(head, nested);
  }
  const entries: string[] = [];
  for (const [name, content] of files) {
    entries.push(`100644 blob ${await writeBlob(dir, content)}\t${name}`);
  }
  for (const [name, nested] of subdirs) {
    entries.push(`040000 tree ${await writeTree(dir, nested)}\t${name}`);
  }
  return run(dir, ["mktree"], `${entries.join("\n")}\n`);
};

/** `commit` on `parent` as a raw commit object: its author and time are the content's own. */
const writeCommit = async (
  dir: string,
  commit: DemoCommit,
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
    commit.message,
    "",
  ].join("\n");
  return run(dir, ["hash-object", "-t", "commit", "-w", "--stdin"], text);
};

/** Writes `commits` in order on `parent`: their oids, oldest first. */
const writeChain = async (
  dir: string,
  commits: readonly DemoCommit[],
  parent: string | null,
): Promise<string[]> => {
  const oids: string[] = [];
  let at = parent;
  for (const commit of commits) {
    at = await writeCommit(dir, commit, at);
    oids.push(at);
  }
  return oids;
};

const build = async (dir: string): Promise<DemoRepository> => {
  // Checked before anything is made, so nothing is created where a link would lead.
  requireCanonical(dir);
  mkdirSync(dir, { recursive: true });
  await git("-C", dir, "init", "-q", "--bare", ".");
  const base = await writeChain(dir, BASE_HISTORY, null);
  const started = base.at(-1) ?? null;
  const initialCommits = await writeChain(dir, INITIAL_COMMITS, started);
  const main = await writeCommit(dir, MAIN_UPDATE, started);
  const pushedCommits = await writeChain(dir, PUSHED_COMMITS, main);
  const initialHead = initialCommits.at(-1);
  const pushedHead = pushedCommits.at(-1);
  if (initialHead === undefined || pushedHead === undefined) {
    throw new Error("the demo's content has a change with no commits");
  }
  // Pinned, so every commit the demo shows stays fetchable whatever its change does.
  for (const [ref, oid] of [
    ["refs/demo/main", main],
    ["refs/demo/initial", initialHead],
    ["refs/demo/pushed", pushedHead],
  ] as const) {
    await git("-C", dir, "update-ref", ref, oid);
  }
  return { dir, main, initialHead, initialCommits, pushedHead, pushedCommits };
};

// oxlint-disable-next-line purr/no-adhoc-state -- index: each origin's one build in this process, by directory
const builds = new Map<string, Promise<DemoRepository>>();

/**
 * The demo's origin, built on first use in this process. Its objects are rewritten then (the same
 * content is the same objects), so a repository from an older content is brought up to this one.
 */
export const demoRepository = (): Promise<DemoRepository> => {
  ensureLocalProvidersRoot("state");
  const dir = localOriginDir(DEMO_PROVIDER, DEMO_NAME);
  const known = builds.get(dir);
  if (known !== undefined) return known;
  const building = build(dir).catch((error: unknown) => {
    builds.delete(dir);
    throw error;
  });
  builds.set(dir, building);
  return building;
};
