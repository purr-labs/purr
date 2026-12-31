// A model whose every turn a test scripts, and two features no build ships: one asks about a line
// and stops when nobody watches; the other is about a whole change, answers with several typed
// results and runs on unwatched. What the base does for both is what it does for any feature.
import { z } from "zod";

import { createAiConversations } from "../../src/ai/conversations.ts";
import { createArtifactService } from "../../src/artifacts/service.ts";
import { createDisposerScope } from "../../src/cache.ts";
import { createAboutOf } from "../../src/changeAbout.ts";
import { defineFeature, defineResult, type Feature } from "../../src/ai/features/feature.ts";
import type {
  AiProvider,
  Answering,
  ProviderEvent,
  ProviderTurn,
} from "../../src/ai/providers/provider.ts";
import type { Said } from "../../src/ai/providers/retold.ts";
import { createSavedConversations } from "../../src/ai/saved.ts";
import type { AiSettings } from "../../src/ai/settings.ts";
import type { Tool, ToolAnswer } from "../../src/ai/tools/tool.ts";
import {
  createChangeConversations,
  type ChangeConversations,
} from "../../src/changeConversations.ts";

export interface ScriptedTurn extends ProviderTurn {
  /** Calls a tool the conversation was given, as the model would. */
  call: (tool: string, input: unknown, signal?: AbortSignal) => Promise<ToolAnswer>;
  /** Has the session keep this many characters more than what was asked and said. */
  keep: (chars: number) => void;
}

export type Script = (turn: ScriptedTurn) => AsyncIterable<ProviderEvent>;

export interface FakeAi {
  provider: AiProvider;
  /** What each conversation was opened with. */
  opened: { instructions: string; tools: readonly Tool[]; said?: readonly Said[] }[];
  /** What the model was asked, turn by turn. */
  prompts: string[];
  closed: number;
  /** Whether it may still be asked. */
  standing: boolean;
  /** What it says it answers with. */
  answering: Answering;
}

const ITS_OWN: Answering = { model: null, modelName: null, effort: null, effortName: null };

export const says = (text: string): ProviderEvent => ({ kind: "text", text });

/** A model that plays `scripts` in order, one a turn, then the last one again. */
export const fakeAi = (...scripts: Script[]): FakeAi => {
  const fake: FakeAi = {
    opened: [],
    prompts: [],
    closed: 0,
    standing: true,
    answering: ITS_OWN,
    provider: {
      name: "Fake",
      stands: () => fake.standing,
      open: (options) => {
        fake.opened.push(options);
        let held = 0;
        const keep = (chars: number): void => {
          held += chars;
        };
        return {
          turn: (turn) => {
            fake.prompts.push(turn.prompt);
            const script = scripts[Math.min(fake.prompts.length, scripts.length) - 1];
            if (!script) throw new Error("no script");
            const call: ScriptedTurn["call"] = (name, input, signal = turn.signal) => {
              const tool = options.tools.find((candidate) => candidate.name === name);
              if (!tool) throw new Error(`no tool ${name}`);
              return tool.call(input, signal);
            };
            return script({ ...turn, call, keep });
          },
          answering: () => fake.answering,
          held: () => held,
          close: async () => {
            fake.closed += 1;
          },
        };
      },
    },
  };
  return fake;
};

/** Settings where the user chose `ai`, and which nothing changes. */
export const settingsFor = (ai: FakeAi): AiSettings => {
  const fixed = async (): Promise<never> => Promise.reject(new Error("fixed settings"));
  return {
    chosen: () => ({ id: "custom", name: ai.provider.name }),
    answerer: () => ({ provider: "custom", model: null, effort: null }),
    whyNot: () => null,
    payload: async () => ({ provider: null, providers: [], keyStorage: "file" }),
    update: fixed,
    setKey: fixed,
    removeKey: fixed,
    provider: async () => ai.provider,
    options: fixed,
    test: fixed,
  };
};

/** Resolves when `signal` aborts: a model that says nothing more until it is stopped. */
export const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

const place = z.strictObject({
  side: z.enum(["before", "after"]),
  path: z.string(),
  from: z.int(),
  to: z.int(),
});

type FeatureOptions = Partial<Pick<Feature, "limits" | "more" | "tools" | "unwatched">>;

/** Asks about one line, and may ask about another one later. */
export const lineFeature = (options: FeatureOptions = {}): Feature =>
  defineFeature({
    id: "line",
    subject: z.strictObject({ path: z.string(), line: z.int().min(1) }),
    begin: ({ title }, { path, line }) => ({
      instructions: `Explain code in "${title}".`,
      prompt: `What does ${path}:${String(line)} do?`,
    }),
    followUp: async ({ follow }, { path, line }, question) => {
      const [found] = await follow([{ path, right: { from: line, to: line } }]);
      const subject = { path: found?.path ?? path, line: found?.right?.from ?? line };
      return { subject, prompt: `About ${subject.path}:${String(subject.line)}: ${question}` };
    },
    unwatched: { stopAfterMs: 60_000 },
    goesOnUnlimited: true,
    ...options,
  });

/** Walks through the whole change, a step at a time. */
export const outlineFeature = (options: FeatureOptions = {}): Feature =>
  defineFeature({
    id: "outline",
    subject: z.strictObject({ depth: z.enum(["short", "long"]) }),
    begin: ({ title }, { depth }) => ({
      instructions: "Outline changes.",
      prompt: `Give a ${depth} outline of ${title}.`,
    }),
    results: [
      defineResult({
        type: "step",
        version: 1,
        description: "Add one step to the outline.",
        data: z.strictObject({ title: z.string().min(1), place, after: z.string().optional() }),
        places: (step) => [step.place],
      }),
    ],
    unwatched: "runs-on",
    ...options,
  });

/** The conversations of a server that offers no AI. */
export const noConversations = (): ChangeConversations => {
  const saved = createSavedConversations({
    features: [],
    exclusively: async () => false,
    setDown: () => true,
  });
  return createChangeConversations(
    createAiConversations({
      features: [],
      answerer: () => null,
      provider: async () => null,
      whyNot: () => "AI is not set up.",
      isShown: () => false,
      saved,
    }),
    saved,
    createAboutOf(createArtifactService({ scope: createDisposerScope() })),
    { peek: async () => null },
  );
};
