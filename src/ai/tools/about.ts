// The model's view of what is said of a change: each text whole, with whose it is, read when the
// model asks for it. It names no place to read from: only what the change itself has.
import type { ThreadAnchor } from "@purr/scope";
import { z } from "zod";

import { isAccountError } from "../../cache.ts";
import type { AboutChange, ArtifactEntry, Remark, TalkThread } from "../about.ts";
import { material, oneLine, pageOf, type Material } from "../material.ts";
import { traceOf } from "../trace.ts";
import { filePath, type RepoSides } from "./repo.ts";
import { answered, defineTool, refused, type Tool, type ToolAnswer } from "./tool.ts";

/** The end of the diff a thread was written on, which is the part around its line. */
const HUNK_LINES = 12;

/** How much of a commit's id names it. */
const ID_CHARS = 10;

const next = z
  .string()
  .max(40)
  .optional()
  .describe("For the part after another: what that one ended with, as it is.");

const PARTS = "A long answer comes in parts; use next for the one after.";

/** What `read` finds, given up once `signal` aborts, whatever it makes of that itself. */
export const until = async <T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> => {
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const stop = (): void => reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([read(), promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
};

/**
 * What `read` answers, or that it could not: the model goes on without. Only when the account it
 * read as is no more, or the turn is over, is there nobody left to answer.
 */
const orUnread = async (
  signal: AbortSignal,
  read: () => Promise<ToolAnswer>,
): Promise<ToolAnswer> => {
  try {
    return await until(read, signal);
  } catch (error) {
    if (signal.aborted || isAccountError(error)) throw error;
    console.error("purr: reading about a change for AI failed:", traceOf(error));
    return refused("This could not be read now. Say so if the answer needs it.");
  }
};

/** The part of `blocks` that `after` is for, or the first; `note` is to be known before any. */
const inPages = (blocks: readonly Material[], after: string | undefined, note = ""): ToolAnswer =>
  blocks.length === 0 && after === undefined
    ? answered([...(note === "" ? [] : [note]), "[There are none.]"].join("\n"))
    : pageOf(blocks, after, note);

/** `remark` in its block; `about` says what it is on. */
export const remarkBlock = (
  { by, part, at, text, verdict }: Remark,
  about: Readonly<Record<string, string | undefined>> = {},
): Material =>
  material(verdict === undefined ? "comment" : "review", { ...about, by, part, at, verdict }, text);

/** The lines of `anchor` in words, by the version their numbers are of. */
const linesOf = (
  path: string,
  { rev, side, startLine, line }: ThreadAnchor,
  { before, after }: Pick<RepoSides, "before" | "after">,
): string => {
  const isLeft = side === "LEFT";
  const version =
    rev === (isLeft ? before : after)
      ? `${isLeft ? "before" : "after"} the change`
      : `at commit ${rev.slice(0, ID_CHARS)}`;
  const range = startLine === null ? String(line) : `${String(startLine)}-${String(line)}`;
  return `${path}:${range}, ${version}`;
};

/** A thread, each comment in a block of its own that says what it is on. */
export const threadBlocks = (
  thread: TalkThread,
  number: number,
  sides: Pick<RepoSides, "before" | "after">,
): Material[] => {
  const { path, anchor, isWholeFile, isResolved, isOutdated, hunk, remarks, isCut } = thread;
  const on = anchor ? linesOf(path, anchor, sides) : isWholeFile ? `${path}, the whole file` : path;
  const states = [...(isResolved ? ["resolved"] : []), ...(isOutdated ? ["outdated"] : [])];
  const about = {
    thread: String(number),
    on,
    state: states.join(", "),
    more: isCut ? "not read" : undefined,
  };
  // Its code may be in no version the model can read, or purr cannot tell in which.
  const wasOn =
    (isOutdated || (anchor === null && !isWholeFile)) && hunk !== ""
      ? [material("diff", { thread: about.thread }, hunk.split("\n").slice(-HUNK_LINES).join("\n"))]
      : [];
  return [...wasOn, ...remarks.map((remark) => remarkBlock(remark, about))];
};

const readComments = (about: AboutChange): Tool =>
  defineTool({
    name: "read_comments",
    description:
      `Read what was said about the change as a whole: its top-level comments, and the texts of ` +
      `reviews with what they concluded, oldest first. For comments on lines of the code, use ` +
      `read_review_threads. ${PARTS}`,
    input: z.strictObject({ next }),
    run: async ({ next: after }, signal) =>
      await orUnread(signal, async () => {
        const { remarks, isPartial } = await about.talk();
        return inPages(
          remarks.map((remark) => remarkBlock(remark)),
          after,
          isPartial ? "[The texts of reviews could not be read.]" : "",
        );
      }),
  });

const readThreads = (about: AboutChange, sides: RepoSides): Tool =>
  defineTool({
    name: "read_review_threads",
    description:
      `Read the comments people made on the code of the change. Each says its thread, the lines ` +
      `it is on and in which version, and whether the thread is resolved, or outdated: then the ` +
      `code was changed since, and the diff it was written on is shown. ${PARTS}`,
    input: z.strictObject({
      path: filePath.optional().describe("Only those on this file, from the repository's root."),
      next,
    }),
    label: ({ path = "" }) => path,
    run: async ({ path = "", next: after }, signal) =>
      await orUnread(signal, async () => {
        const { threads } = await about.talk();
        const blocks = threads.flatMap((thread, index) =>
          path === "" || thread.path === path ? threadBlocks(thread, index + 1, sides) : [],
        );
        return inPages(blocks, after);
      }),
  });

const readCommits = (about: AboutChange): Tool =>
  defineTool({
    name: "read_commits",
    description: `Read the messages of the change's commits in full, oldest first. ${PARTS}`,
    input: z.strictObject({ next }),
    run: async ({ next: after }, signal) =>
      await orUnread(signal, async () => {
        const { commits, hasMore } = await about.commits(signal);
        const blocks = commits.map(({ oid, by, message }) =>
          material("commit", { id: oid.slice(0, ID_CHARS), by }, message.trimEnd()),
        );
        const note = "[There are more commits, which purr has not read yet.]";
        return inPages(blocks, after, hasMore ? note : "");
      }),
  });

/** The artifacts in a line each, after the key they are read by. */
export const artifactLines = (artifacts: readonly ArtifactEntry[]): string[] =>
  artifacts.map(
    ({ key, title, format, size }) =>
      `${oneLine(key)}: "${oneLine(title)}", ${format}, ${String(size)} bytes`,
  );

const readArtifact = ({ list, read }: NonNullable<AboutChange["artifacts"]>): Tool => {
  /** What the reader knows them by, once they were listed or read. */
  const titles = new Map<string, string>();
  return defineTool({
    name: "read_artifact",
    description:
      `Read an artifact of the change, by its key: a document attached to it, such as a spec, a ` +
      `plan or a report. Without a key, lists them, each after its key. ${PARTS}`,
    input: z.strictObject({
      key: z.string().max(500).optional().describe("The artifact's key, as it is listed."),
      next,
    }),
    label: ({ key = "" }) => titles.get(key) ?? key,
    run: async ({ key, next: after }, signal) =>
      await orUnread(signal, async () => {
        if (key === undefined) {
          const { artifacts, hasMore } = await list();
          titles.clear();
          for (const { key: one, title } of artifacts) titles.set(one, oneLine(title));
          const lines = artifactLines(artifacts).join("\n");
          return inPages(
            artifacts.length === 0 ? [] : [material("artifacts", {}, lines)],
            after,
            hasMore ? "[There are more, which could not be read.]" : "",
          );
        }
        const one = await read(key);
        if (one === null) {
          return refused(`No artifact ${key}. Use read_artifact without a key to list them.`);
        }
        const { title, by, format, text } = one;
        titles.set(key, oneLine(title));
        if (text === null) return refused("This artifact is too long, or not a text.");
        return inPages([material("artifact", { title, by, format }, text)], after);
      }),
  });
};

/** The tools that show what is said of the change between `sides`, as far as `about` has it. */
export const aboutTools = (about: AboutChange, sides: RepoSides): Tool[] => [
  readComments(about),
  readThreads(about, sides),
  readCommits(about),
  ...(about.artifacts ? [readArtifact(about.artifacts)] : []),
];
