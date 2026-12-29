// What the reader is about to ask AI, before it is sent: a new question of a pull request, and a
// follow-up of each question they opened. Kept by the store while the page is open, for each
// account a tab is read as, and never sent or saved before it is asked.
import { hashKey } from "@tanstack/react-query";
import { MAX_AI_PLACES, type AiAskedPlace } from "@purr/api-types";

export interface AskDraft {
  readonly text: string;
  readonly places: readonly AiAskedPlace[];
  /** The view it is asked in, which is that of its first lines; null for the whole change. */
  readonly scope: string | null;
  /** Why its lines are not in a follow-up of the question that was open when they were added. */
  readonly apart?: "older" | "over" | "lines";
}

/** The questions of a tab as one account sees them. */
export interface AskState {
  /** The conversation shown; null for the list of them. */
  readonly open: string | null;
  /**
   * The asking whose answer is shown once it is there, by an id of its own from the click on: the
   * last one, unless another question was opened since.
   */
  readonly awaited: string | null;
  /** By conversation; `NEW_QUESTION`'s is a question of its own. */
  readonly drafts: Readonly<Record<string, AskDraft>>;
  /**
   * The start id of each question that was sent and is not known to be answered (`sentAs`). The
   * same id costs nothing more once it got there (`AiStartBody.start`), so what is asked again
   * while its first request is under way, or after that failed, takes it: a second click is never
   * paid for, nor an answer that was lost on its way here.
   */
  readonly sent: Readonly<Record<string, string>>;
}

export const NEW_QUESTION = "";

export const EMPTY_DRAFT: AskDraft = { text: "", places: [], scope: null };

export const EMPTY_ASK: AskState = { open: null, awaited: null, drafts: {}, sent: {} };

/** Whether two places are the same lines of the same version. */
const isSamePlace = (one: AiAskedPlace, other: AiAskedPlace): boolean =>
  hashKey([one]) === hashKey([other]);

/**
 * `draft` with `place`, picked in `scope`, and what was typed about it on a line of its own. As it
 * was, the very same one, when it takes no more places.
 */
export const withPlace = (
  draft: AskDraft,
  place: AiAskedPlace,
  scope: string | null,
  text: string,
): AskDraft => {
  const isThere = draft.places.some((one) => isSamePlace(one, place));
  if (!isThere && draft.places.length >= MAX_AI_PLACES) return draft;
  return {
    ...draft,
    text: [draft.text.trimEnd(), text.trim()].filter((part) => part !== "").join("\n"),
    places: isThere ? draft.places : [...draft.places, place],
    scope: draft.places.length === 0 ? scope : draft.scope,
  };
};

export const withoutPlace = (draft: AskDraft, place: AiAskedPlace): AskDraft => {
  const places = draft.places.filter((one) => !isSamePlace(one, place));
  if (places.length > 0) return { ...draft, places };
  return { text: draft.text, places, scope: null };
};

/** Whether there is something to ask, `lost` saying which of its places are not there any more. */
export const canAsk = (draft: AskDraft, lost: readonly boolean[]): boolean =>
  (draft.text.trim() !== "" || draft.places.length > 0) && !lost.includes(true);

/** What sending `draft` asks: two that are the same here are one question. */
export const askedBy = ({ text, places, scope }: AskDraft): string =>
  hashKey([text.trim(), places, scope]);

/** The question `body` asks in `conversation`, or as a new one: the same, whichever its start id. */
export const sentAs = (conversation: string | null, body: object): string =>
  hashKey([conversation, { ...body, start: "" }]);

export const withSent = (state: AskState, question: string, start: string): AskState =>
  state.sent[question] === start ? state : { ...state, sent: { ...state.sent, [question]: start } };

/** `state` without that; as it is when the question was sent under another id since. */
export const withoutSent = (state: AskState, question: string, start: string): AskState => {
  const { [question]: known, ...sent } = state.sent;
  return known === start ? { ...state, sent } : state;
};

/** `state` with another draft for `conversation`; one that says nothing is not kept. */
export const withDraft = (state: AskState, conversation: string, draft: AskDraft): AskState => {
  const { [conversation]: _, ...others } = state.drafts;
  const isEmpty = draft.text === "" && draft.places.length === 0;
  return { ...state, drafts: isEmpty ? others : { ...others, [conversation]: draft } };
};
