// The demo's scenarios, read from disk: one directory per scenario under `demo/` (its schema is in
// `demo/README.md`). A scenario is a small repository's history as data (every commit's changed
// files, whole, and its deletions) and the review around it (threads, reviews, conversation, the
// places the tour points at). This module reads and checks one; its trees are computed here, in
// memory, the one place a scenario's history is put together (`repository.ts` writes them as git
// objects). Nothing here runs git.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactionContent, ReviewEventState } from "@purr/api-types";
import { z } from "zod";

/** A scenario's or a commit's id: its directory's name. */
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * The longest change name a scenario may resolve to (its `change.name`, or its id): the provider
 * appends a 13-character version (`-<12 hex>`), and a locator's name holds 64 at most.
 */
const MAX_CHANGE_NAME = 51;

/** The ids a running change hands out (`demo-<kind>-<n>`): no seeded id may take that form. */
const RUNTIME_ID = /^demo-[a-z]+-\d+$/;

const REACTIONS = [
  "THUMBS_UP",
  "THUMBS_DOWN",
  "LAUGH",
  "HOORAY",
  "CONFUSED",
  "HEART",
  "ROCKET",
  "EYES",
] as const satisfies readonly ReactionContent[];

const VERDICTS = [
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
] as const satisfies readonly ReviewEventState[];

const login = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "not a login");
const instant = z.iso.datetime({ message: "not an ISO instant (2026-11-18T10:05:00Z)" });
const id = z.string().regex(ID, "not an id ([a-z0-9][a-z0-9_-]*)");
const nonEmpty = z.string().min(1);
const seededId = z
  .string()
  .min(1)
  .refine((value) => !RUNTIME_ID.test(value), "takes the form of an id the demo hands out");

const anchorSchema = z.strictObject({ path: nonEmpty, text: nonEmpty });
const placeSchema = anchorSchema.extend({ commit: id });
const symbolPlaceSchema = placeSchema.extend({ symbol: nonEmpty });
const spanSchema = placeSchema.extend({ endText: nonEmpty });

const reactionSchema = z.strictObject({ content: z.enum(REACTIONS), count: z.int().positive() });
const commentSchema = z.strictObject({
  id: seededId,
  author: login,
  at: instant,
  body: nonEmpty,
  reactions: z.array(reactionSchema).default([]),
});

const scenarioSchema = z.strictObject({
  schema: z.literal(1),
  language: nonEmpty,
  order: z.int().nonnegative(),
  change: z.strictObject({
    // Its length is checked once resolved (`MAX_CHANGE_NAME`), whether given or the id.
    name: id.optional(),
    title: nonEmpty,
    baseBranch: nonEmpty,
    headBranch: nonEmpty,
    display: z.strictObject({ owner: nonEmpty, repo: nonEmpty }),
  }),
  people: z.strictObject({ author: login, requested: z.array(login).default([]) }),
  history: z.strictObject({
    base: z.array(id).min(1),
    change: z.array(id).min(1),
    main: z.array(id).min(1),
    fixes: z.array(id).min(1),
  }),
  pushedAt: instant,
  viewerReviewedAt: instant,
  reviews: z
    .array(z.strictObject({ id: seededId, author: login, state: z.enum(VERDICTS), at: instant }))
    .default([]),
  threads: z.array(
    z.strictObject({
      id: seededId,
      anchor: anchorSchema,
      resolved: z.boolean(),
      comment: commentSchema,
    }),
  ),
  conversation: z.array(commentSchema).default([]),
  artifacts: z
    .array(
      z.strictObject({
        id: seededId,
        number: z.number().int().positive(),
        name: nonEmpty,
        format: z.enum(["markdown", "html"]),
        // Oldest first.
        versions: z
          .array(
            z.strictObject({
              body: z.string(),
              author: login,
              at: instant,
              // An index into the change's commits; null: the whole PR.
              commit: z.number().int().nonnegative().nullable(),
            }),
          )
          .min(1),
      }),
    )
    .default([]),
  inboxThreads: z.array(seededId).min(1, "names no thread: the tour has nothing to work through"),
  targets: z.strictObject({
    movedSource: placeSchema,
    movedTarget: symbolPlaceSchema.extend({ endText: nonEmpty }),
    valueFlow: symbolPlaceSchema,
    behaviorChange: spanSchema,
    docs: placeSchema,
    dependency: placeSchema,
    fix: anchorSchema,
    definition: symbolPlaceSchema.optional(),
  }),
  names: z.record(nonEmpty, nonEmpty).refine((names) => "movedFunction" in names, {
    message: "has no movedFunction",
  }),
});

const commitSchema = z.strictObject({
  author: login,
  at: instant,
  message: nonEmpty,
  deletions: z.array(nonEmpty).default([]),
  rebasedAt: instant.optional(),
});

type ScenarioMetadata = z.infer<typeof scenarioSchema>;

/** One file tree: repository path → content. */
export type DemoTree = ReadonlyMap<string, string>;

/** One commit as the scenario writes it: what it changes on its parent. */
export interface DemoScenarioCommit {
  readonly id: string;
  readonly author: string;
  readonly at: string;
  readonly message: string;
  /** Every file the commit adds or modifies, whole. */
  readonly files: DemoTree;
  readonly deletions: readonly string[];
  /** When the author's push made this change commit's rebased copy; null for other commits. */
  readonly rebasedAt: string | null;
}

/** A commit to write: its id (`<commitId>` or `<commitId>@rebased`), who, when, what, its tree. */
export interface DemoBuiltCommit {
  readonly id: string;
  readonly author: string;
  readonly at: string;
  readonly message: string;
  readonly tree: DemoTree;
}

/** The scenario's history, put together: each chain's commits, in order, with their trees. */
export interface DemoHistory {
  readonly base: readonly DemoBuiltCommit[];
  /** The change as first opened, on the base's tip. */
  readonly change: readonly DemoBuiltCommit[];
  /** `main` advanced past where the change started, on the base's tip. */
  readonly main: readonly DemoBuiltCommit[];
  /** The author's push: the change reapplied on the advanced main, then its fixes. */
  readonly pushed: readonly DemoBuiltCommit[];
}

/** A line in a scenario's tree (1-based), and where its symbol starts there (0-based). */
export interface DemoPlace {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly symbol: string | null;
  /** The span's last line, for a place with an `endText`; else null. */
  readonly endLine: number | null;
}

export interface DemoSeededComment {
  readonly id: string;
  readonly author: string;
  readonly at: string;
  readonly body: string;
  readonly reactions: readonly { content: ReactionContent; count: number }[];
}

export interface DemoSeededThread {
  readonly id: string;
  readonly path: string;
  /** Its line in the change's first version (the initial head). */
  readonly line: number;
  readonly resolved: boolean;
  readonly comment: DemoSeededComment;
}

/** The places the tour points at, resolved. */
export interface DemoTargets {
  readonly movedSource: DemoPlace;
  readonly movedTarget: DemoPlace;
  readonly valueFlow: DemoPlace;
  readonly behaviorChange: DemoPlace;
  readonly docs: DemoPlace;
  readonly dependency: DemoPlace;
  /** In the pushed head's tree. */
  readonly fix: DemoPlace;
  readonly definition: DemoPlace | null;
}

export interface DemoArtifactVersion {
  readonly body: string;
  readonly author: string;
  readonly at: string;
  /** The index of the change's commit it is for (0 is the oldest); null: the whole PR. */
  readonly commit: number | null;
}

/** One artifact a scenario's change carries; its versions are oldest first. */
export interface DemoArtifact {
  readonly id: string;
  readonly number: number;
  readonly name: string;
  readonly format: "markdown" | "html";
  readonly versions: readonly DemoArtifactVersion[];
}

/** One scenario, read and checked. */
export interface DemoScenario {
  /** Its stable opaque identity: the directory's name. */
  readonly id: string;
  readonly language: string;
  readonly order: number;
  readonly dir: string;
  /**
   * What its change's stored review depends on, hashed (`reviewKeyOf`): the provider names its
   * change by it, so other commits or seeds are another change, and what was written to the old
   * one stays with it.
   */
  readonly reviewKey: string;
  readonly change: {
    /** The change's name, as the scenario declares it; its locators carry it versioned (`demoChangeName`). */
    readonly name: string;
    readonly title: string;
    readonly description: string;
    readonly baseBranch: string;
    readonly headBranch: string;
    readonly display: { readonly owner: string; readonly repo: string };
  };
  readonly author: string;
  /** The reviewers asked for a review as the change opens. */
  readonly requested: readonly string[];
  readonly history: DemoHistory;
  readonly pushedAt: string;
  readonly viewerReviewedAt: string;
  readonly reviews: readonly {
    id: string;
    author: string;
    state: ReviewEventState;
    at: string;
  }[];
  readonly threads: readonly DemoSeededThread[];
  readonly conversation: readonly DemoSeededComment[];
  /** The change's artifacts, each version tied to a commit by its index (`artifacts` in the metadata). */
  readonly artifacts: readonly DemoArtifact[];
  readonly inboxThreads: readonly string[];
  readonly targets: DemoTargets;
  readonly names: Readonly<Record<string, string>>;
}

/** A scenario that cannot be served: every problem found, each as `<scenario>: <where>: <what>`. */
export class DemoScenarioError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(problems.join("\n"));
    this.name = "DemoScenarioError";
    this.problems = problems;
  }
}

/**
 * Whether `path` can name a file in a scenario's tree: relative, `/`-separated, with no empty,
 * `.`, `..` or `.git` segment, and no backslash or control character (git's tree format and
 * `mktree` take neither).
 */
export const isScenarioPath = (path: string): boolean =>
  path !== "" &&
  !path.includes("\\") &&
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what is refused
  !/[\u0000-\u001f\u007f]/.test(path) &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part !== ".git");

/** The directory scenarios are read from: `PURR_DEMO_DIR`, else the bundle's, else the repo's. */
export const demoScenariosDir = (moduleUrl: string = import.meta.url): string => {
  const env = process.env.PURR_DEMO_DIR?.trim();
  if (env) return env;
  // The desktop sidecar's bundle: `demo/` next to the bundled server.
  const bundled = fileURLToPath(new URL("./demo", moduleUrl));
  if (existsSync(bundled)) return bundled;
  return fileURLToPath(new URL("../../../demo", moduleUrl));
};

/**
 * `text` with LF line ends. A scenario's files are LF (`.gitattributes` pins `demo/**`), but a
 * checkout may still have written CRLF (`core.autocrlf`, an editor). Read as LF, every checkout
 * makes the same commits, places and locators.
 */
const lf = (text: string): string => text.replaceAll("\r\n", "\n");

/** Every file under `dir`, by `/`-separated path relative to it; anything else is a problem. */
const readFiles = async (
  dir: string,
  problem: (message: string) => void,
  prefix = "",
): Promise<Map<string, string>> => {
  const files = new Map<string, string>();
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      for (const [nested, content] of await readFiles(join(dir, entry.name), problem, `${path}/`)) {
        files.set(nested, content);
      }
    } else if (entry.isFile()) {
      files.set(path, lf(await readFile(join(dir, entry.name), "utf8")));
    } else {
      problem(`${path} is neither a file nor a directory`);
    }
  }
  return files;
};

const readJson = async (path: string): Promise<unknown> =>
  JSON.parse(await readFile(path, "utf8")) as unknown;

/** `error`'s issues, each as `<where>: <what>`. */
const issuesOf = (where: string, error: z.ZodError): string[] =>
  error.issues.map(
    (issue) =>
      `${where}${issue.path.length > 0 ? `.${issue.path.join(".")}` : ""}: ${issue.message}`,
  );

/** The paths in `tree` that are also directories of another of its paths: git can't hold both. */
const fileDirClashes = (tree: DemoTree): string[] => {
  const dirs = new Set<string>();
  for (const path of tree.keys()) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return [...tree.keys()].filter((path) => dirs.has(path));
};

/** `commit` written on `parent`'s tree; what doesn't fit is reported to `problem`. */
const applied = (
  parent: DemoTree,
  commit: DemoScenarioCommit,
  problem: (message: string) => void,
): DemoTree => {
  const tree = new Map(parent);
  for (const path of commit.deletions) {
    if (!tree.delete(path)) problem(`deletes ${path}, which its parent doesn't have`);
  }
  for (const [path, content] of commit.files) {
    if (parent.get(path) === content) problem(`writes ${path} unchanged`);
    tree.set(path, content);
  }
  for (const path of fileDirClashes(tree)) problem(`${path} is both a file and a directory`);
  return tree;
};

/** The paths `commit` touches: those it writes and those it deletes. */
const touched = (commit: DemoScenarioCommit): string[] => [
  ...commit.files.keys(),
  ...commit.deletions,
];

/** Where `anchor` is in `tree`: the one line holding its text; problems if none or several. */
const resolve = (
  tree: DemoTree,
  anchor: { path: string; text: string; symbol?: string; endText?: string },
  problem: (message: string) => void,
): DemoPlace | null => {
  const content = tree.get(anchor.path);
  if (content === undefined) {
    problem(`${anchor.path} is not in the tree`);
    return null;
  }
  const lines = content.split("\n");
  const found = lines.flatMap((line, index) => (line.includes(anchor.text) ? [index] : []));
  if (found.length === 0) {
    problem(`missing anchor: no line of ${anchor.path} holds ${JSON.stringify(anchor.text)}`);
    return null;
  }
  if (found.length > 1) {
    problem(
      `ambiguous anchor: lines ${found.map((index) => index + 1).join(", ")} of ${anchor.path} hold ${JSON.stringify(anchor.text)}`,
    );
    return null;
  }
  const index = found[0] ?? 0;
  const row = lines[index] ?? "";
  let column = 0;
  if (anchor.symbol !== undefined) {
    column = row.indexOf(anchor.symbol);
    if (column < 0) {
      problem(`${JSON.stringify(anchor.symbol)} is not on line ${index + 1} of ${anchor.path}`);
      return null;
    }
  }
  let endLine: number | null = null;
  if (anchor.endText !== undefined) {
    const end = lines.findIndex((line, at) => at >= index && line === anchor.endText);
    if (end < 0) {
      problem(
        `no line of ${anchor.path} from line ${index + 1} on is exactly ${JSON.stringify(anchor.endText)}`,
      );
      return null;
    }
    endLine = end + 1;
  }
  return { path: anchor.path, line: index + 1, column, symbol: anchor.symbol ?? null, endLine };
};

/**
 * What a change's stored review depends on, hashed: the history (each commit's author, time,
 * message and whole tree, chain by chain) and the identities the change is seeded with (each
 * thread's id, place, state and comment id, the conversation's ids, each review's id, author,
 * verdict and time, the viewer's earlier review and the push's times). Bodies and reactions,
 * the scenario's other metadata, its commit ids, its formatting and any file outside `commits/`
 * don't change it.
 */
const reviewKeyOf = (
  history: DemoHistory,
  seeds: {
    threads: readonly DemoSeededThread[];
    conversation: readonly DemoSeededComment[];
    reviews: DemoScenario["reviews"];
    viewerReviewedAt: string;
    pushedAt: string;
  },
): string => {
  const hash = createHash("sha256");
  const digest = (content: string): string => createHash("sha256").update(content).digest("hex");
  const chains = [
    ["base", history.base],
    ["change", history.change],
    ["main", history.main],
    ["pushed", history.pushed],
  ] as const;
  for (const [chain, commits] of chains) {
    for (const commit of commits) {
      const tree = [...commit.tree].toSorted(([a], [b]) => (a < b ? -1 : 1));
      const files = tree.map(([path, content]) => [path, digest(content)]);
      hash.update(`${JSON.stringify([chain, commit.author, commit.at, commit.message, files])}\n`);
    }
  }
  hash.update(
    JSON.stringify({
      threads: seeds.threads.map((t) => [t.id, t.path, t.line, t.resolved, t.comment.id]),
      conversation: seeds.conversation.map((comment) => comment.id),
      reviews: seeds.reviews.map((r) => [r.id, r.author, r.state, r.at]),
      viewerReviewedAt: seeds.viewerReviewedAt,
      pushedAt: seeds.pushedAt,
    }),
  );
  return hash.digest("hex");
};

/**
 * The scenario in `dir`, read and checked: its metadata against the schema, its commits' paths,
 * its history (each commit changes something, the advanced main and the change touch no path in
 * common, so the push reapplies the change's own files), and every place it names. Throws a
 * `DemoScenarioError` listing every problem found.
 */
export const loadDemoScenario = async (dir: string): Promise<DemoScenario> => {
  const scenarioId = dir.split(/[\\/]/).findLast((part) => part !== "") ?? dir;
  const problems: string[] = [];
  const problemAt =
    (where: string) =>
    (message: string): void => {
      problems.push(`${scenarioId}: ${where}: ${message}`);
    };
  const fail = (): never => {
    throw new DemoScenarioError(problems);
  };
  if (!ID.test(scenarioId)) problemAt("directory")("the name is not an id ([a-z0-9][a-z0-9_-]*)");

  let raw: unknown;
  try {
    raw = await readJson(join(dir, "metadata.json"));
  } catch (error) {
    problemAt("metadata.json")(error instanceof Error ? error.message : String(error));
    return fail();
  }
  const parsed = scenarioSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of issuesOf("metadata.json", parsed.error)) problemAt("schema")(issue);
    return fail();
  }
  const meta: ScenarioMetadata = parsed.data;
  let description = "";
  try {
    description = lf(await readFile(join(dir, "description.md"), "utf8"));
  } catch {
    problemAt("description.md")("is missing");
  }

  // Each commit, once.
  const order = [
    ...meta.history.base,
    ...meta.history.change,
    ...meta.history.main,
    ...meta.history.fixes,
  ];
  for (const commitId of new Set(order)) {
    if (order.filter((other) => other === commitId).length > 1) {
      problemAt("history")(`${commitId} is listed more than once`);
    }
  }
  let present: string[] = [];
  try {
    present = (await readdir(join(dir, "commits"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    problemAt("commits")("is missing");
  }
  for (const name of present) {
    if (!order.includes(name)) problemAt(`commits/${name}`)("is not in the history");
  }
  const changeIds = new Set(meta.history.change);
  const commits = new Map<string, DemoScenarioCommit>();
  for (const commitId of new Set(order)) {
    const where = `commits/${commitId}`;
    const problem = problemAt(where);
    if (!present.includes(commitId)) {
      problem("is missing");
      continue;
    }
    let commitRaw: unknown;
    try {
      commitRaw = await readJson(join(dir, "commits", commitId, "metadata.json"));
    } catch (error) {
      problem(error instanceof Error ? error.message : String(error));
      continue;
    }
    const commitParsed = commitSchema.safeParse(commitRaw);
    if (!commitParsed.success) {
      for (const issue of issuesOf(`${where}/metadata.json`, commitParsed.error)) {
        problemAt("schema")(issue);
      }
      continue;
    }
    const commitMeta = commitParsed.data;
    if (changeIds.has(commitId) && commitMeta.rebasedAt === undefined) {
      problem("is a change commit with no rebasedAt");
    }
    if (!changeIds.has(commitId) && commitMeta.rebasedAt !== undefined) {
      problem("has a rebasedAt, but only change commits are rebased");
    }
    const filesDir = join(dir, "commits", commitId, "files");
    const files = existsSync(filesDir)
      ? await readFiles(filesDir, problem)
      : new Map<string, string>();
    for (const path of [...files.keys(), ...commitMeta.deletions]) {
      if (!isScenarioPath(path)) problem(`${JSON.stringify(path)} is not a repository path`);
    }
    for (const path of commitMeta.deletions) {
      if (files.has(path)) problem(`both writes and deletes ${path}`);
    }
    if (files.size === 0 && commitMeta.deletions.length === 0) problem("changes nothing");
    commits.set(commitId, {
      id: commitId,
      author: commitMeta.author,
      at: commitMeta.at,
      message: commitMeta.message,
      files,
      deletions: commitMeta.deletions,
      rebasedAt: commitMeta.rebasedAt ?? null,
    });
  }
  if (problems.length > 0) return fail();

  // The history, put together.
  const commitOf = (commitId: string): DemoScenarioCommit => {
    const found = commits.get(commitId);
    if (found === undefined) throw new Error(`unreachable: ${commitId} was read`);
    return found;
  };
  const trees = new Map<string, DemoTree>();
  const chain = (
    ids: readonly string[],
    start: DemoTree,
    rebased = false,
  ): { built: DemoBuiltCommit[]; tip: DemoTree } => {
    let tree = start;
    const built = ids.map((commitId) => {
      const commit = commitOf(commitId);
      const key = rebased ? `${commitId}@rebased` : commitId;
      tree = applied(tree, commit, problemAt(`commits/${commitId}${rebased ? " (rebased)" : ""}`));
      trees.set(key, tree);
      return {
        id: key,
        author: commit.author,
        at: rebased ? (commit.rebasedAt ?? commit.at) : commit.at,
        message: commit.message,
        tree,
      };
    });
    return { built, tip: tree };
  };
  const base = chain(meta.history.base, new Map());
  const change = chain(meta.history.change, base.tip);
  const main = chain(meta.history.main, base.tip);
  // The push reapplies the change's own files on the advanced main: sound only while the two
  // touch no path in common, which is checked here so it never silently drops main's edit.
  const mainPaths = new Set(meta.history.main.flatMap((commitId) => touched(commitOf(commitId))));
  for (const commitId of meta.history.change) {
    for (const path of touched(commitOf(commitId))) {
      if (mainPaths.has(path)) problemAt("history")(`main and the change both touch ${path}`);
    }
  }
  const rebased = chain(meta.history.change, main.tip, true);
  const fixes = chain(meta.history.fixes, rebased.tip);
  const history: DemoHistory = {
    base: base.built,
    change: change.built,
    main: main.built,
    pushed: [...rebased.built, ...fixes.built],
  };
  const initialHead = change.tip;
  const pushedHead = fixes.tip;

  // The places it names.
  const treeAt = (commitId: string, where: string): DemoTree | null => {
    const tree = trees.get(commitId);
    if (tree === undefined) problemAt(where)(`${commitId} is not a commit of the scenario`);
    return tree ?? null;
  };
  /** A target at its commit, whose file must read the same at the change's first version. */
  const target = (
    name: string,
    anchor: z.infer<typeof placeSchema> & { symbol?: string; endText?: string },
    asAtHead = true,
  ): DemoPlace | null => {
    const where = `targets.${name}`;
    const tree = treeAt(anchor.commit, where);
    if (tree === null) return null;
    if (asAtHead && tree.get(anchor.path) !== initialHead.get(anchor.path)) {
      problemAt(where)(`${anchor.path} at ${anchor.commit} differs from the change's head`);
    }
    return resolve(tree, anchor, problemAt(where));
  };
  const t = meta.targets;
  const movedSource = target("movedSource", t.movedSource, false);
  const movedTarget = target("movedTarget", t.movedTarget);
  const valueFlow = target("valueFlow", t.valueFlow);
  const behaviorChange = target("behaviorChange", t.behaviorChange);
  if (t.behaviorChange.path !== t.movedTarget.path) {
    problemAt("targets.behaviorChange")("is not in movedTarget's file");
  }
  if (initialHead.get(t.behaviorChange.path) !== pushedHead.get(t.behaviorChange.path)) {
    problemAt("targets.behaviorChange")(`${t.behaviorChange.path} changes in the push`);
  }
  const docs = target("docs", t.docs);
  const dependency = target("dependency", t.dependency);
  for (const [name, path] of [
    ["docs", t.docs.path],
    ["dependency", t.dependency.path],
  ] as const) {
    if (base.tip.get(path) === initialHead.get(path)) {
      problemAt(`targets.${name}`)(`the change doesn't change ${path}`);
    }
  }
  const fix = resolve(pushedHead, t.fix, problemAt("targets.fix"));
  const definition = t.definition === undefined ? null : target("definition", t.definition);

  const threadIds = new Set<string>();
  const threads: DemoSeededThread[] = [];
  for (const thread of meta.threads) {
    const place = resolve(initialHead, thread.anchor, problemAt(`threads.${thread.id}`));
    if (place !== null) {
      threads.push({
        id: thread.id,
        path: place.path,
        line: place.line,
        resolved: thread.resolved,
        comment: thread.comment,
      });
    }
    threadIds.add(thread.id);
  }
  for (const inbox of meta.inboxThreads) {
    const thread = meta.threads.find((candidate) => candidate.id === inbox);
    if (thread === undefined) problemAt("inboxThreads")(`${inbox} is not a thread`);
    else if (thread.resolved) problemAt("inboxThreads")(`${inbox} is resolved`);
  }
  const seeded = [
    ...meta.threads.flatMap((thread) => [thread.id, thread.comment.id]),
    ...meta.conversation.map((comment) => comment.id),
    ...meta.reviews.map((review) => review.id),
    ...meta.artifacts.map((artifact) => artifact.id),
  ];
  const artifactNumbers = new Set<number>();
  for (const artifact of meta.artifacts) {
    if (artifactNumbers.has(artifact.number)) {
      problemAt("artifacts")(`${artifact.number} numbers more than one artifact`);
    }
    artifactNumbers.add(artifact.number);
    for (const version of artifact.versions) {
      if (version.commit !== null && version.commit >= history.change.length) {
        problemAt(`artifacts.${artifact.id}`)(
          `names commit ${version.commit}, but the change has ${history.change.length}`,
        );
      }
    }
  }
  for (const seededIdValue of new Set(seeded)) {
    if (seeded.filter((other) => other === seededIdValue).length > 1) {
      problemAt("ids")(`${seededIdValue} names more than one thing`);
    }
  }
  const changeName = meta.change.name ?? scenarioId;
  if (changeName.length > MAX_CHANGE_NAME) {
    problemAt("change.name")(
      `${changeName} is longer than ${MAX_CHANGE_NAME} characters (the provider appends its version)`,
    );
  }
  if (meta.viewerReviewedAt >= meta.pushedAt) {
    problemAt("viewerReviewedAt")("is not before pushedAt");
  }

  if (
    problems.length > 0 ||
    movedSource === null ||
    movedTarget === null ||
    valueFlow === null ||
    behaviorChange === null ||
    docs === null ||
    dependency === null ||
    fix === null
  ) {
    return fail();
  }
  return {
    id: scenarioId,
    language: meta.language,
    order: meta.order,
    dir,
    reviewKey: reviewKeyOf(history, {
      threads,
      conversation: meta.conversation,
      reviews: meta.reviews,
      viewerReviewedAt: meta.viewerReviewedAt,
      pushedAt: meta.pushedAt,
    }),
    change: {
      name: changeName,
      title: meta.change.title,
      description,
      baseBranch: meta.change.baseBranch,
      headBranch: meta.change.headBranch,
      display: meta.change.display,
    },
    author: meta.people.author,
    requested: meta.people.requested,
    history,
    pushedAt: meta.pushedAt,
    viewerReviewedAt: meta.viewerReviewedAt,
    reviews: meta.reviews,
    threads,
    conversation: meta.conversation,
    artifacts: meta.artifacts,
    inboxThreads: meta.inboxThreads,
    targets: {
      movedSource,
      movedTarget,
      valueFlow,
      behaviorChange,
      docs,
      dependency,
      fix,
      definition,
    },
    names: meta.names,
  };
};

/** The scenarios found under a root: those that load, in offer order, and every problem. */
export interface DemoScenarios {
  readonly scenarios: readonly DemoScenario[];
  readonly problems: readonly string[];
}

/**
 * Every scenario under `root` (each directory holding a `metadata.json`), in offer order
 * (`order`, then id). One that fails to load is left out and its problems reported, so the
 * others are still served; two that take one change name are both left out.
 */
export const discoverDemoScenarios = async (
  root: string = demoScenariosDir(),
): Promise<DemoScenarios> => {
  let entries: string[] = [];
  try {
    entries = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "metadata.json")))
      .map((entry) => entry.name)
      .toSorted();
  } catch {
    return { scenarios: [], problems: [`${root}: no scenarios directory`] };
  }
  const problems: string[] = [];
  const loaded: DemoScenario[] = [];
  for (const name of entries) {
    try {
      loaded.push(await loadDemoScenario(join(root, name)));
    } catch (error) {
      if (error instanceof DemoScenarioError) problems.push(...error.problems);
      else problems.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const named = (scenario: DemoScenario): DemoScenario[] =>
    loaded.filter((other) => other.change.name === scenario.change.name);
  const scenarios = loaded.filter((scenario) => {
    if (named(scenario).length === 1) return true;
    problems.push(`${scenario.id}: change.name: ${scenario.change.name} is another scenario's too`);
    return false;
  });
  return {
    scenarios: scenarios.toSorted((a, b) =>
      a.order !== b.order ? a.order - b.order : a.id < b.id ? -1 : 1,
    ),
    problems,
  };
};
