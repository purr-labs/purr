// An AI feature: what it is asked about, what the model is told, which tools it gets, and the
// types of the data it answers with. One definition is all the server needs: conversations,
// providers, routes and streams know no feature by name.
import type { AiAskedPlace } from "@purr/api-types";
import { z } from "zod";

import { BadRequest } from "../../scope.ts";
import { placeProblem, type CodePlace } from "../places.ts";
import { changeTools } from "../tools/change.ts";
import { repoTools, type RepoSides } from "../tools/repo.ts";
import { answered, defineTool, refused, type Tool } from "../tools/tool.ts";

/** The change a conversation is about, as it stood when it started. */
export interface FeatureContext {
  repo: RepoSides;
  title: string;
  description: string;
  /**
   * Places that may be of other versions, as they are in `repo`: refused when a line of one is not
   * there as it was, so that nothing is ever asked about other lines than the reader saw.
   */
  follow: (places: readonly AiAskedPlace[]) => Promise<AiAskedPlace[]>;
  /** Aborts once nothing will be asked any more. */
  signal: AbortSignal;
}

/** A question asked after the first, which brings more of the change to talk about. */
export interface FollowUp<Subject = unknown> {
  /** What the model is asked: the question, and what it needs of what it is about. */
  prompt: string;
  /** The subject as it is kept. */
  subject: Subject;
}

type FollowUpContext = Pick<FeatureContext, "repo" | "follow" | "signal">;

/** What a conversation is opened with. */
export interface FeatureOpening<Subject = unknown> {
  instructions: string;
  /** What the model is asked first. */
  prompt: string;
  /** The subject as it is kept, where that says more than the request did. */
  subject?: Subject;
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

/** A type of data a feature's model answers with, by calling a tool named after it. */
export interface ResultType {
  type: string;
  version: number;
  /** The tool: it checks the data and answers it (`ToolAnswer.data`); the conversation saves it. */
  tool(repo: RepoSides): Tool;
}

/** How a reader gets more than a short answer. */
export interface MoreOfShort {
  /** What is asked then, as if the reader had written it. */
  text: string;
  /** Whether `question` is answered in short; null when the reader asked none. */
  isShort: (question: string | null) => boolean;
}

export interface Feature {
  id: string;
  results: readonly ResultType[];
  /** Beside those that read the repository. */
  tools: readonly Tool[];
  /** Below purr's own ceilings, where the feature needs less. */
  limits: Partial<ConversationLimits>;
  /** What becomes of a turn nobody follows. */
  unwatched: { stopAfterMs: number } | "runs-on";
  /** For a feature that answers some questions in short. */
  more?: MoreOfShort | undefined;
  /** Checks what a request says the conversation is about; a `BadRequest` when it is wrong. */
  read(subject: unknown): {
    subject: unknown;
    /** `question`: the reader's own, when they asked one. */
    begin: (
      context: FeatureContext,
      question: string | null,
    ) => FeatureOpening | Promise<FeatureOpening>;
    /** A `BadRequest` when a question after the first cannot bring a subject. */
    followUp: (context: FollowUpContext, question: string) => FollowUp | Promise<FollowUp>;
  };
}

export const defineFeature = <Subject>(definition: {
  id: string;
  subject: z.ZodType<Subject>;
  begin: (
    context: FeatureContext,
    subject: Subject,
    question: string | null,
  ) => FeatureOpening<Subject> | Promise<FeatureOpening<Subject>>;
  /** Without it, only the first question has a subject. */
  followUp?: (
    context: FollowUpContext,
    subject: Subject,
    question: string,
  ) => FollowUp<Subject> | Promise<FollowUp<Subject>>;
  results?: readonly ResultType[];
  tools?: readonly Tool[];
  limits?: Partial<ConversationLimits>;
  unwatched: Feature["unwatched"];
  more?: MoreOfShort | undefined;
}): Feature => ({
  id: definition.id,
  results: definition.results ?? [],
  tools: definition.tools ?? [],
  limits: definition.limits ?? {},
  unwatched: definition.unwatched,
  more: definition.more,
  read: (raw) => {
    const parsed = definition.subject.safeParse(raw);
    if (!parsed.success) throw new BadRequest(`subject: ${z.prettifyError(parsed.error)}`);
    return {
      subject: parsed.data,
      begin: (context, question) => definition.begin(context, parsed.data, question),
      followUp: (context, question) => {
        if (definition.followUp === undefined) {
          throw new BadRequest("subject: only the first question has one here.");
        }
        return definition.followUp(context, parsed.data, question);
      },
    };
  },
});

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

/** Every tool a conversation of `feature` has: those that read the repository and the change, its own, one for each result. */
export const toolsOf = (
  feature: Feature,
  repo: RepoSides,
): { tool: Tool; result: ResultType | null }[] => [
  ...[...repoTools(repo), ...changeTools(repo), ...feature.tools].map((tool) => ({
    tool,
    result: null,
  })),
  ...feature.results.map((result) => ({ tool: result.tool(repo), result })),
];
