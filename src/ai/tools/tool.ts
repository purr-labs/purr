// A tool a model can call: one definition, whoever carries the call (an agent over MCP, or an API
// provider's tool use). Its input comes from a model, so nothing runs before it is validated.
import type { AiTurnRecord } from "@purr/api-types";
import { z } from "zod";

/** The name agents know purr's tools by, which they put in front of each one's own. */
export const TOOL_SERVER_NAME = "purr";

/** Data a conversation saved, under its id. */
export type ResultRecord = Extract<AiTurnRecord, { kind: "result" }>;

export const resultsIn = (turns: readonly { records: readonly AiTurnRecord[] }[]): ResultRecord[] =>
  turns.flatMap(({ records }) => records.filter((record) => record.kind === "result"));

/**
 * The type of what a conversation begins with, of an earlier one: all it had saved, as that stands
 * now. No model said it here, so it is no part of an answer.
 */
export const CARRIED = "carried";

export const isCarried = (record: AiTurnRecord): boolean =>
  record.kind === "result" && record.type === CARRIED;

/** What a call answers the model. `refused`: it asked for something wrong, and `text` says what. */
export interface ToolAnswer {
  text: string;
  refused: boolean;
  /** Not for the model: what a result's tool checked and the conversation saved (`ResultType`). */
  data?: unknown;
  /**
   * Answers in place of this once nothing is waited for any more: with all the conversation saved
   * so far, in order, and in the same step as this answer is saved in. So of two calls at once,
   * one sees what the other saved.
   */
  settle?: (saved: readonly ResultRecord[]) => ToolAnswer;
}

export interface Tool {
  name: string;
  /** For the model: what the tool does and when to use it. */
  description: string;
  /** The input as JSON Schema, for the provider or agent to show the model. */
  inputSchema: Record<string, unknown>;
  /** What a call is about, in a few words for the reader; empty when there is nothing to say. */
  label(input: unknown): string;
  /** What it is given is part of the answer (`ResultType`), not a look at something. */
  isResult?: true;
  /**
   * Runs the tool on whatever the model sent. A mistake the model can correct is a refused answer;
   * a throw (an abort, a revision the clone no longer holds, a failing git) is not for the model.
   * What it finds comes in parts of at most `most` bytes, which is what the model is shown of one
   * answer (`AiProvider.answerBytes`).
   */
  call(input: unknown, signal: AbortSignal, most?: number): Promise<ToolAnswer>;
}

/** The most bytes of an answer for a model that is shown all of it. */
export const ANSWER_BYTES = 60_000;

/** The most characters of what is wrong with an input; it can quote the input itself. */
const MAX_PROBLEM_CHARS = 2000;

export const answered = (text: string): ToolAnswer => ({ text, refused: false });

export const refused = (text: string): ToolAnswer => ({ text, refused: true });

export const defineTool = <Input>(definition: {
  name: string;
  description: string;
  input: z.ZodType<Input>;
  label?: (input: Input) => string;
  run: (input: Input, signal: AbortSignal, most: number) => Promise<ToolAnswer>;
}): Tool => ({
  name: definition.name,
  description: definition.description,
  inputSchema: z.toJSONSchema(definition.input, { io: "input" }),
  label: (input) => {
    const parsed = definition.input.safeParse(input);
    return parsed.success ? (definition.label?.(parsed.data) ?? "") : "";
  },
  call: async (input, signal, most = ANSWER_BYTES) => {
    signal.throwIfAborted();
    const parsed = definition.input.safeParse(input);
    if (!parsed.success) return refused(z.prettifyError(parsed.error).slice(0, MAX_PROBLEM_CHARS));
    return definition.run(parsed.data, signal, most);
  },
});
