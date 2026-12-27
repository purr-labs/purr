// What purr needs of whoever runs the model, an agent the user has installed or an API: one
// session a conversation, asked one turn at a time. Everything else about a conversation (its
// transcript, limits, followers, lifetime) is purr's own and the same for all of them.
import type { AiAnsweredBy, AiPart, AiTestResult } from "@purr/api-types";

import type { Tool } from "../tools/tool.ts";
import { traceOf } from "../trace.ts";
import type { Said } from "./retold.ts";

/**
 * What a provider reports while a turn runs. purr reports its own tools' calls itself; an
 * `activity` from here is something the agent did with a tool of its own.
 */
export type ProviderEvent = Extract<AiPart, { kind: "text" | "activity" | "usage" }>;

export interface ProviderTurn {
  prompt: string;
  /** Aborts when the turn must stop. */
  signal: AbortSignal;
  /** The reader wants it whole, whatever it takes: a bound of the provider's own is left off. */
  isUnlimited?: boolean;
  /**
   * Whether the model may be asked once more in this turn, as after a tool answered it. A provider
   * that sends each request itself asks right before every one but the first, having told what the
   * last one used. When it may not, the turn is being stopped.
   */
  mayAskMore?: () => boolean;
}

/** What a session answers with, as far as it is known. */
export type Answering = Omit<AiAnsweredBy, "provider" | "name">;

export interface ProviderSession {
  /**
   * Asks the model. The iteration ends only once nothing of the turn runs any more, stopped or
   * not: no request, no process at work on it, no tool call to come. The next turn waits for
   * that, and so does quitting, but only for a second or two (`closeMs`): a provider bounds how
   * long its own stopping takes to less. Never called while a turn runs.
   *
   * A turn that failed or was stopped may be followed by another: what of it stays in the
   * model's history is the provider's to decide, by what keeps that history valid.
   */
  turn(turn: ProviderTurn): AsyncIterable<ProviderEvent>;
  /** Asked for at every event: some say only once they run, and can change it then. */
  answering(): Answering;
  /**
   * How many characters of the conversation it keeps in purr's memory besides the questions and
   * the text of the answers, such as what tools answered. Asked for at every event.
   */
  held(): number;
  /** Lets go of everything the session holds. Called once, after its last turn ended. */
  close(): Promise<void>;
}

export interface AiProvider {
  /** Who answers, for the reader. */
  name: string;
  /** Whether it may still be asked: its key can be removed, or its command changed. */
  stands: () => boolean;
  /**
   * The most bytes of a tool's answer its model is shown; missing where that is all of it. An
   * agent puts a longer one in a file and shows its model the first lines, or leaves its middle out.
   */
  answerBytes?: number;
  /** Starts nothing that costs money: the first turn does. */
  open(options: {
    instructions: string;
    tools: readonly Tool[];
    /** What was said before, when a conversation goes on in a session of its own. */
    said?: readonly Said[];
  }): ProviderSession;
}

/** A failure whose message is purr's own words for the reader. Any other is only logged. */
export class ProviderError extends Error {
  /** For the log, which gets no message: a word such as the provider's own code for it. */
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
  }
}

/** How long a provider being tried has to answer: an agent may be downloading its adapter. */
const TRY_MS = 150_000;

/** Whether `provider` answers: asks it one short question, in a session of its own. */
export const tryProvider = async (provider: AiProvider): Promise<AiTestResult> => {
  const session = provider.open({ instructions: "Answer with the one word OK.", tools: [] });
  const signal = AbortSignal.timeout(TRY_MS);
  try {
    for await (const event of session.turn({ prompt: "Are you there?", signal })) void event;
    return signal.aborted
      ? { ok: false, message: `${provider.name} did not answer in time.` }
      : { ok: true };
  } catch (error) {
    console.error("purr: trying an AI provider failed:", traceOf(error));
    const known = error instanceof ProviderError;
    return { ok: false, message: known ? error.message : "Something went wrong while asking." };
  } finally {
    await session.close();
  }
};
