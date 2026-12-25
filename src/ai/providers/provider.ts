// What purr needs of whoever runs the model, an agent the user has installed or an API: one
// session a conversation, asked one turn at a time. Everything else about a conversation (its
// transcript, limits, followers, lifetime) is purr's own and the same for all of them.
import type { AiPart } from "@purr/api-types";

import type { Tool } from "../tools/tool.ts";

/**
 * What a provider reports while a turn runs. purr reports its own tools' calls itself; an
 * `activity` from here is something the agent did with a tool of its own.
 */
export type ProviderEvent = Extract<AiPart, { kind: "text" | "activity" | "usage" }>;

export interface ProviderTurn {
  prompt: string;
  /** Aborts when the turn must stop. */
  signal: AbortSignal;
}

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
  /** Starts nothing that costs money: the first turn does. */
  open(options: { instructions: string; tools: readonly Tool[] }): ProviderSession;
}

/** A failure whose message is purr's own words for the reader. Any other is only logged. */
export class ProviderError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProviderError";
  }
}
