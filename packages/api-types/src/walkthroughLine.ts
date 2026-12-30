// Which conversation a walkthrough is in now: for the server, which picks the one to show, and for
// the page, which says how each goes. What a push brings is told in a conversation of its own, which
// keeps the names of all that came before it, so whether one was gone on with is known whatever was
// deleted in between, and whichever of them this purr can read or was used last.
import { z } from "zod";

import type { AiConversationSummary } from "./index.ts";

const whatIsNew = z.object({ about: z.literal("new"), line: z.array(z.string()) });

type Spoken = Pick<AiConversationSummary, "id" | "subject">;

/** The conversations that `one` goes on from, the first of them first. */
export const earlierOf = ({ id, subject }: Spoken): readonly string[] =>
  // A file that names itself would be taken for one that was gone on with.
  whatIsNew.safeParse(subject).data?.line.filter((one) => one !== id) ?? [];

/** `Walkthrough.id` of the one in conversation `one`: the conversation it began in. */
export const walkthroughIdOf = (one: Spoken): string => earlierOf(one)[0] ?? one.id;

const NEWS = "new-";

/**
 * The name of the stop with what a push brought since conversation `id`. What the next push brings
 * is under the name of the conversation that told this, so neither is ever taken for the other.
 */
export const newsStopOf = (id: string): string => `${NEWS}${id}`;

/** Whether a stop of this name has what a push brought. */
export const isNewsStop = (stop: string): boolean => stop.startsWith(NEWS);

/** The last of `all` that the walkthrough in conversation `id` went on in, if it did. */
export const laterThan = <T extends Spoken>(all: readonly T[], id: string): T | undefined =>
  all
    .filter((one) => earlierOf(one).includes(id))
    .toSorted((one, other) => earlierOf(one).length - earlierOf(other).length)
    .at(-1);
