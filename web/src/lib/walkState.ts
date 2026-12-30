// Where a reader is in the walkthrough of one view. What is reviewed is not here: marks say that.
import type { WalkPlace } from "@purr/api-types";

import type { Place } from "./visitList.ts";

/** Lines of `file`, as the stop on the page has it, that something said points at. */
export interface WalkLight {
  readonly stop: string;
  readonly file: string;
  readonly at: WalkPlace;
}

export interface WalkState {
  /** The conversation it is about: steps are named by what it saved. */
  readonly conversation: string;
  /** What the sidebar lists. A panel that shows a stop is in the walkthrough whatever this says. */
  readonly mode: "files" | "walk";
  /** The step where the course stands (`WalkStep.id`); null before the first. */
  readonly path: string | null;
  /** Where the reader was, to the line, when they left the path; and the step they were at. */
  readonly place: { readonly step: string; readonly at: Place } | null;
  /** The steps put off, by id. */
  readonly skipped: readonly string[];
  /** The steps the reader went on from although nothing there can be marked, by id. */
  readonly passed: readonly string[];
  /** The groups whose other files are on the page, by the id of their stop. */
  readonly opened: readonly string[];
  /** The long excerpts that are on the page with all of their lines (`Excerpt.key`). */
  readonly whole: readonly string[];
  /** The reader went past the last step. */
  readonly isAtEnd: boolean;
  /** What the reader asked to see; without it, the main lines of each file are lit. */
  readonly light: WalkLight | null;
}

/** What a reader did about having a walkthrough of one view written. Without it they did nothing. */
export interface WalkAsk {
  /** The sidebar is the walkthrough's while the reader is in no stop of it. */
  readonly isListed: boolean;
  /** The conversation of the walkthrough they stay with while another one is written. */
  readonly held: string | null;
  /** The conversation whose notice they closed, or went on from. */
  readonly closed: string | null;
}

export const NOT_ASKED: WalkAsk = { isListed: false, held: null, closed: null };

export const freshWalk = (conversation: string): WalkState => ({
  conversation,
  mode: "files",
  path: null,
  place: null,
  skipped: [],
  passed: [],
  opened: [],
  whole: [],
  isAtEnd: false,
  light: null,
});

/**
 * What is known of the walkthrough over `scope` that `conversation` wrote; null before any. What is
 * kept of another one says nothing of this: their stops can have the same names.
 */
export const walkStateIn = (
  { walks }: { walks: Readonly<Record<string, WalkState>> },
  scope: string,
  conversation: string,
): WalkState | null => {
  const known = walks[scope];
  return known?.conversation === conversation ? known : null;
};
