// Which conversation a walkthrough is in now. What a push brings is told in a conversation of its
// own, which names the one it went on with, so a walkthrough is a line of them: the last one nobody
// went on with. That never depends on which was used last, nor on whether this purr can read them.
import type { AiConversationSummary } from "@purr/api-types";
import { z } from "zod";

const whatIsNew = z.object({ about: z.literal("new"), after: z.string() });

type Spoken = Pick<AiConversationSummary, "id" | "subject">;

/** The conversation that `one` went on with, if it did. */
export const wentOnWith = ({ subject }: Pick<Spoken, "subject">): string | null =>
  whatIsNew.safeParse(subject).data?.after ?? null;

/** The one of `all` that went on with conversation `id`. */
export const successorOf = <T extends Spoken>(all: readonly T[], id: string): T | undefined =>
  all.find((one) => wentOnWith(one) === id);
