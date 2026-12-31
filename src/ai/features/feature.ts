// An AI feature: what it is asked about, what the model is told, which tools it gets, and the
// types of the data it answers with. One definition is all the server needs: conversations,
// providers, routes and streams know no feature by name.
import type { AiAskedPlace, AiFollowed, AiOutcome } from "@purr/api-types";
import { z } from "zod";

import { BadRequest } from "../../scope.ts";
import type { AboutChange } from "../about.ts";
import { MATERIAL_RULE, overviewOf, threadsOn } from "../overview.ts";
import { placeProblem, type CodePlace } from "../places.ts";
import { aboutTools } from "../tools/about.ts";
import { changeTools } from "../tools/change.ts";
import { repoTools, type RepoSides } from "../tools/repo.ts";
import {
  answered,
  defineTool,
  refused,
  type ResultRecord,
  type Tool,
  type ToolAnswer,
} from "../tools/tool.ts";

/** The change a conversation is about, as it stood when it started. */
export interface FeatureContext {
  repo: RepoSides;
  title: string;
  description: string;
  /** Whether `repo` is only a part of it, such as one commit. */
  isPart: boolean;
  /** What people said of it, as it is said now. */
  about: AboutChange;
  /** Finds places of other versions in `repo`, each with its lines as they were, or not at all. */
  find: (places: readonly AiAskedPlace[], signal?: AbortSignal) => Promise<AiFollowed[]>;
  /**
   * Places that may be of other versions, as they are in `repo`: refused when a line of one is not
   * there as it was, so that nothing is ever asked about other lines than the reader saw.
   */
  follow: (places: readonly AiAskedPlace[]) => Promise<AiAskedPlace[]>;
  /**
   * What an earlier conversation about the same view saved, as it stands in `repo`: what a new one
   * can begin with. Refused when there is no such conversation, or when it is not the last one.
   */
  carried: (conversation: string) => Promise<Carried>;
  /** Aborts once nothing will be asked any more. */
  signal: AbortSignal;
}

/** What a conversation takes over from the one before it. */
export interface Carried {
  /** Of type `CARRIED`. */
  record: ResultRecord;
  /** The conversations it goes on from, the first of them first. */
  line: readonly string[];
  /** Throws once that is no longer all there is: something was saved since, there or in another one. */
  mustBeLast: () => void;
}

/** A question asked after the first, which brings more of the change to talk about. */
export interface FollowUp<Subject = unknown> {
  /** What the model is asked: the question, and what it needs of what it is about. */
  prompt: string;
  /** The lines it is about: the model is told what people said on them. */
  places?: readonly AiAskedPlace[];
  /** The subject as it is kept. */
  subject: Subject;
}

type FollowUpContext = Omit<FeatureContext, "title" | "description" | "isPart" | "carried">;

/**
 * What a conversation is opened with. As `defineFeature` answers it, it has what is said of the
 * change too, and how to take that.
 */
export interface FeatureOpening<Subject = unknown> {
  instructions: string;
  /** What the model is asked first. */
  prompt: string;
  /** As in a `FollowUp`. */
  places?: readonly AiAskedPlace[];
  /** The subject as it is kept, where that says more than the request did. */
  subject?: Subject;
  /** What it has from the start; ids go on from this one's. */
  carried?: Carried;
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

/** What a conversation that a limit stopped has, to go on from. */
export interface GoOnContext {
  repo: RepoSides;
  /** All it saved, in order. */
  saved: readonly ResultRecord[];
  signal: AbortSignal;
}

/** How a reader gets more than a short answer. */
export interface MoreOfShort {
  /** What is asked then, as if the reader had written it. */
  text: string;
  /** Whether `question` is answered in short; null when the reader asked none. */
  isShort: (question: string | null) => boolean;
}

/** How a feature tells whether there is something to go to in what a conversation saved. */
export interface FeatureContent {
  /** Which way of reading what was saved this is: what another one answered says nothing here. */
  by: string;
  /** `last`: how its last turn ended. */
  isIn: (saved: readonly ResultRecord[], last: AiOutcome) => boolean;
}

export interface Feature {
  id: string;
  /** For a feature whose answers are gone to: a list says it of each conversation. */
  content?: FeatureContent | undefined;
  results: readonly ResultType[];
  /** Beside those every feature has (`toolsOf`). */
  tools: (repo: RepoSides) => readonly Tool[];
  /** Below purr's own ceilings, where the feature needs less. */
  limits: Partial<ConversationLimits>;
  /** What becomes of a turn nobody follows. */
  unwatched: { stopAfterMs: number } | "runs-on";
  /** For a feature that answers some questions in short. */
  more?: MoreOfShort | undefined;
  /**
   * What the model is asked when the reader wants the rest of an answer that a limit stopped. It
   * stands by itself: a model that starts again may be told only a part of what came before.
   * Without it, the model is asked to finish what it wrote.
   */
  goOn?: ((context: GoOnContext) => Promise<string>) | undefined;
  /** Throws a `BadRequest` when nothing more can be asked after what was `saved`. */
  mayGoOn?: ((saved: readonly ResultRecord[]) => void) | undefined;
  /**
   * Whether an answer that a limit stopped goes on without a limit on its steps, time and tokens.
   * One that does not has the same limits again, and can go on again.
   */
  goesOnUnlimited: boolean;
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
  content?: FeatureContent | undefined;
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
  tools?: Feature["tools"];
  limits?: Partial<ConversationLimits>;
  unwatched: Feature["unwatched"];
  more?: MoreOfShort | undefined;
  goOn?: Feature["goOn"];
  mayGoOn?: Feature["mayGoOn"];
  goesOnUnlimited?: boolean;
}): Feature => ({
  id: definition.id,
  content: definition.content,
  results: definition.results ?? [],
  tools: definition.tools ?? (() => []),
  limits: definition.limits ?? {},
  unwatched: definition.unwatched,
  more: definition.more,
  goOn: definition.goOn,
  mayGoOn: definition.mayGoOn,
  goesOnUnlimited: definition.goesOnUnlimited ?? false,
  read: (raw) => {
    const parsed = definition.subject.safeParse(raw);
    if (!parsed.success) throw new BadRequest(`subject: ${z.prettifyError(parsed.error)}`);
    return {
      subject: parsed.data,
      begin: async (context, question) => {
        const opening = await definition.begin(context, parsed.data, question);
        const { instructions, prompt, places } = opening;
        return {
          ...opening,
          instructions: `${instructions}\n\n${MATERIAL_RULE}`.trim(),
          prompt: [...(await overviewOf(context, places)), prompt].join("\n\n"),
        };
      },
      followUp: async (context, question) => {
        if (definition.followUp === undefined) {
          throw new BadRequest("subject: only the first question has one here.");
        }
        const next = await definition.followUp(context, parsed.data, question);
        const said = await threadsOn(context, next.places ?? []);
        return { ...next, prompt: [...said, next.prompt].join("\n\n") };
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
  /**
   * For data that has to fit what was saved before it: waits for all it needs, then gives the
   * check (`ToolAnswer.settle`), which answers what is saved, or refuses.
   */
  settle?: (
    data: Data,
    repo: RepoSides,
    signal: AbortSignal,
  ) => Promise<(saved: readonly ResultRecord[]) => ToolAnswer>;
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
        const settle = await definition.settle?.(data, repo, signal);
        return { ...answered(""), data, ...(settle ? { settle } : {}) };
      },
    }),
  }),
});

/**
 * Every tool a conversation of `feature` has: those that read the repository, the change and what
 * is said of it, its own, one for each result.
 */
export const toolsOf = (
  feature: Feature,
  repo: RepoSides,
  about: AboutChange,
): { tool: Tool; result: ResultType | null }[] => [
  ...[
    ...repoTools(repo),
    ...changeTools(repo),
    ...aboutTools(about, repo),
    ...feature.tools(repo),
  ].map((tool) => ({
    tool,
    result: null,
  })),
  ...feature.results.map((result) => ({ tool: result.tool(repo), result })),
];
