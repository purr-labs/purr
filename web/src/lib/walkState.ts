// Where a reader is in the walkthrough of one view. What is reviewed is not here: marks say that.
import type { WalkPicture, WalkPlace, Walkthrough } from "@purr/api-types";

import type { Place } from "./visitList.ts";
import type { ShownPlace } from "./walkPicture.ts";

/** Lines of `file`, as the stop on the page has it, that something said points at. */
export interface WalkLight {
  /** The versions these lines are of: in others they are lit no more. */
  readonly revs: Walkthrough["revs"];
  readonly stop: string;
  readonly file: string;
  readonly at: WalkPlace;
  /** The mark of a picture that led here: others can have the same lines. */
  readonly from?: { readonly picture: string; readonly mark: string } | undefined;
}

/** The lines of a file that are on screen, as they were when the page was last at rest. */
export interface WalkSeen {
  /** The walkthrough they were seen in: another version of it has other lines. */
  readonly revs: Walkthrough["revs"];
  readonly stop: string;
  readonly file: string;
  readonly at: readonly ShownPlace[];
  /** Whether a jump led there, and the reader has not scrolled since: what it was to is before them. */
  readonly isLanded: boolean;
}

/**
 * The pictures a stop had when its reader came to the step they are at, as they were drawn then:
 * others wait for the next step, and so does another drawing of the same one.
 */
export interface WalkOffer {
  /** The walkthrough of the stop: another one can have a stop of the same name. */
  readonly conversation: string;
  readonly stop: string;
  readonly pictures: readonly OfferedPicture[];
}

export interface OfferedPicture {
  readonly picture: WalkPicture;
  /** The versions its places are of. */
  readonly revs: Walkthrough["revs"];
}

/** Lines shown over the page of a panel, which stays as it is under them. */
export interface WalkBeside {
  /** Another one each time something is opened, also the same again. */
  readonly id: number;
  readonly panelId: string;
  /** The versions its lines are of. */
  readonly revs: Walkthrough["revs"];
  /** What named them: there they are looked up again, in other versions. */
  readonly from: BesideSource;
  /** One place, or the two ends of something. */
  readonly ends: readonly WalkEnd[];
}

export type BesideSource =
  | {
      readonly kind: "mark";
      readonly picture: string;
      /** The key of the mark, and its words: a picture written anew can have another one there. */
      readonly mark: string;
      readonly words: string;
      /** An arrow with one place and no words: these name its boxes, and it opens no two ends. */
      readonly isWordless: boolean;
    }
  | { readonly kind: "test"; readonly stop: string; readonly path: string };

export interface WalkEnd {
  /** What it is of the two; null for the only one. */
  readonly name: string | null;
  readonly at: WalkPlace;
  /** What the mark is about is outside the repository: these lines use it. */
  readonly isOutside?: boolean;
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
  /** The picture the reader chose, of several; null for the first. */
  readonly picture: string | null;
  /** The pictures the reader opened although they take much of the page, by id. */
  readonly tall: readonly string[];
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
  picture: null,
  tall: [],
});

export const isSameRevs = (one: Walkthrough["revs"], other: Walkthrough["revs"]): boolean =>
  one.left === other.left && one.right === other.right;

/** The lines the reader asked to see in `walk`; null for none, or once other versions are there. */
export const lightOf = (
  state: { walks: Readonly<Record<string, WalkState>> },
  scope: string,
  { conversation, revs }: Pick<Walkthrough, "conversation" | "revs">,
): WalkLight | null => {
  const light = walkStateIn(state, scope, conversation)?.light ?? null;
  return light !== null && isSameRevs(light.revs, revs) ? light : null;
};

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
