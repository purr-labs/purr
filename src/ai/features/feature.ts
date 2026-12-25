// An AI feature: what it is asked about, what the model is told, which tools it gets, and the
// types of the data it answers with. One definition is all the server needs: conversations,
// providers, routes and streams know no feature by name.
import { z } from "zod";

import {
  BlobRangeTooLargeError,
  GitError,
  readBlobRange,
  requireObject,
  treeEntryAt,
} from "../../git.ts";
import { BadRequest } from "../../scope.ts";
import { repoTools, type RepoSides } from "../tools/repo.ts";
import { answered, defineTool, refused, type Tool } from "../tools/tool.ts";

/** The change a conversation is about, as it stood when it started. */
export interface FeatureContext {
  repo: RepoSides;
  title: string;
}

/** What a conversation is opened with. */
export interface FeatureOpening {
  instructions: string;
  /** The first turn's question. */
  prompt: string;
  /** Tools beside those that read the repository. */
  tools?: readonly Tool[];
}

/** The limits of one conversation. */
export interface ConversationLimits {
  /** Tool calls in a turn. */
  steps: number;
  /** How long a turn runs. */
  ms: number;
  /** What a turn may add to the transcript, in characters of the JSON a page gets. */
  chars: number;
  /**
   * Tokens a turn may use, as its provider reports them, those read from the provider's cache
   * counted at a tenth. Some report only once a request is over, or a turn, so it can go past.
   */
  tokens: number;
  turns: number;
}

/** Lines of a file on one side of the change, as a result points at them. */
export interface CodePlace {
  side: "before" | "after";
  path: string;
  from: number;
  to: number;
}

/** A type of data a feature's model answers with, by calling a tool named after it. */
export interface ResultType {
  type: string;
  version: number;
  /** The tool: it checks the data and answers it (`ToolAnswer.data`); the conversation saves it. */
  tool(repo: RepoSides): Tool;
}

export interface Feature {
  id: string;
  results: readonly ResultType[];
  /** Below purr's own ceilings, where the feature needs less. */
  limits: Partial<ConversationLimits>;
  /** What becomes of a turn nobody follows. */
  unwatched: { stopAfterMs: number } | "runs-on";
  /** Checks what a request says the conversation is about; a `BadRequest` when it is wrong. */
  read(subject: unknown): {
    subject: unknown;
    begin: (context: FeatureContext) => FeatureOpening | Promise<FeatureOpening>;
  };
}

export const defineFeature = <Subject>(definition: {
  id: string;
  subject: z.ZodType<Subject>;
  begin: (context: FeatureContext, subject: Subject) => FeatureOpening | Promise<FeatureOpening>;
  results?: readonly ResultType[];
  limits?: Partial<ConversationLimits>;
  unwatched: Feature["unwatched"];
}): Feature => ({
  id: definition.id,
  results: definition.results ?? [],
  limits: definition.limits ?? {},
  unwatched: definition.unwatched,
  read: (raw) => {
    const parsed = definition.subject.safeParse(raw);
    if (!parsed.success) throw new BadRequest(`subject: ${z.prettifyError(parsed.error)}`);
    return {
      subject: parsed.data,
      begin: (context) => definition.begin(context, parsed.data),
    };
  },
});

/** What is wrong with `place` in `repo`, for the model; null when its lines are there. */
const placeProblem = async (
  repo: RepoSides,
  { side, path, from, to }: CodePlace,
  signal: AbortSignal,
): Promise<string | null> => {
  const options = { dir: repo.dir, signal };
  // As git prints a path: any other spelling would name a file the page cannot find.
  const canonical =
    !path.includes("\0") &&
    path.split("/").every((name) => name !== "" && name !== "." && name !== "..");
  const entry = canonical ? await treeEntryAt(repo[side], path, options) : null;
  if (entry === null) return `No file ${path} on the ${side} side.`;
  if (entry.kind !== "file") return `${path} is not a file.`;
  if (from < 1 || to < from) return "The first line is at least 1, and the last not before it.";
  try {
    const { lines } = await readBlobRange(entry.oid, to, to, { ...options, noFetch: true });
    return lines.length > 0 ? null : `${path} has no line ${String(to)} on the ${side} side.`;
  } catch (error) {
    // Too long to read, so there.
    if (error instanceof BlobRangeTooLargeError) return null;
    if (error instanceof GitError) await requireObject(entry.oid, options);
    throw error;
  }
};

export const defineResult = <Data>(definition: {
  type: string;
  /** Raised when the data changes shape. */
  version: number;
  /** For the model: when to add one and what it is. */
  description: string;
  data: z.ZodType<Data>;
  /** The code places in the data, each checked to exist before it is saved. */
  places?: (data: Data) => readonly CodePlace[];
}): ResultType => ({
  type: definition.type,
  version: definition.version,
  tool: (repo) => ({
    isResult: true,
    ...defineTool({
      name: definition.type,
      description: definition.description,
      input: definition.data,
      run: async (data, signal) => {
        for (const place of definition.places?.(data) ?? []) {
          const problem = await placeProblem(repo, place, signal);
          if (problem !== null) return refused(problem);
        }
        return { ...answered(""), data };
      },
    }),
  }),
});

/** Every tool a conversation of `feature` has: the repository's, its own, one for each result. */
export const toolsOf = (
  feature: Feature,
  repo: RepoSides,
  own: readonly Tool[],
): { tool: Tool; result: ResultType | null }[] => [
  ...[...repoTools(repo), ...own].map((tool) => ({ tool, result: null })),
  ...feature.results.map((result) => ({ tool: result.tool(repo), result })),
];
