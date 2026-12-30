// How walkthroughs ended, as far as the reader knows it: what they closed, went on from or let go is
// not told to them again. It outlives the page, so that purr is told later when it could not be now.
import type { AiConversationSummary } from "@purr/api-types";

/** One asking of a conversation. The list says of it when it was asked, and not which turn that is. */
type Asked = Pick<AiConversationSummary, "id" | "usedAt">;

export interface KnownEnd {
  /** `endOf` what ended. */
  readonly end: string;
  /** There was nothing to go to in it, so it says nothing any more. */
  readonly isEmpty: boolean;
}

/** More than anyone has written of one change while purr cannot be told. */
const MOST = 50;

export const endOf = ({ id, usedAt }: Asked): string => `${String(usedAt)}:${id}`;

export const knownOf = (known: readonly KnownEnd[], its: Asked): KnownEnd | null =>
  known.find(({ end }) => end === endOf(its)) ?? null;

/** `known` with how `its` ended; the same one when it is there already. */
export const withKnown = (
  known: readonly KnownEnd[],
  its: Asked,
  isEmpty: boolean,
): readonly KnownEnd[] => {
  const before = knownOf(known, its);
  if (before !== null && (before.isEmpty || !isEmpty)) return known;
  return [...known.filter((one) => one !== before), { end: endOf(its), isEmpty }].slice(-MOST);
};

/** What was saved, without what is not of this form. */
export const parseKnown = (value: unknown): readonly KnownEnd[] | undefined =>
  Array.isArray(value)
    ? value.flatMap((one: unknown) =>
        typeof one === "object" &&
        one !== null &&
        "end" in one &&
        typeof one.end === "string" &&
        "isEmpty" in one &&
        typeof one.isEmpty === "boolean"
          ? [{ end: one.end, isEmpty: one.isEmpty }]
          : [],
      )
    : undefined;
