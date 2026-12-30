// What a reader closed of what they were told of walkthroughs: it is not told to them again. It
// outlives the page, so that purr can still be told at the next load when it could not be now.
import type { AiConversationSummary } from "@purr/api-types";

/** One turn of a conversation, as the list of them has it. */
type Turn = Pick<AiConversationSummary, "id" | "turn">;

/** What a notice says of a turn: that there is something to go to, or how it ended. */
export type Told = "ready" | "ended";

/** More than anyone has written of one change while purr cannot be told. */
const MOST = 50;

/** The turn's name among those of every conversation. */
export const turnKey = ({ id, turn }: Turn): string => `${id}:${turn}`;

const nameOf = (its: Turn, told: Told): string => `${told}:${turnKey(its)}`;

/** Whether that was closed. Who knows how it ended is told no more that it can be gone to. */
export const isClosed = (closed: readonly string[], its: Turn, told: Told): boolean =>
  closed.includes(nameOf(its, "ended")) || closed.includes(nameOf(its, told));

/** `closed` with that; the same one when it is there already. */
export const withClosed = (closed: readonly string[], its: Turn, told: Told): readonly string[] =>
  isClosed(closed, its, told) ? closed : [...closed, nameOf(its, told)].slice(-MOST);

/** What was saved, without what is not of this form. */
export const parseClosed = (value: unknown): readonly string[] | undefined =>
  Array.isArray(value)
    ? value.filter((one: unknown): one is string => typeof one === "string")
    : undefined;
